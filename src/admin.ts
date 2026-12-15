import { Context } from 'hono'
import {
  getProviders,
  getProvider,
  addProvider,
  updateProvider,
  deleteProvider,
  getProxyKeys,
  addProxyKey,
  updateProxyKey,
  deleteProxyKey,
  resolveProviderBaseUrl,
  getMcps,
  addMcp,
  updateMcp,
  deleteMcp,
  setMcps,
  getUnimodels,
  addUnimodel,
  updateUnimodel,
  deleteUnimodel,
  getCacheEntries,
  deleteCacheEntry,
  clearCache,
  type CacheEntryView,
} from './storage'
import { testModelConnection } from './proxy'
import { probeMcpServers } from './mcp-gateway'
import { MAX_ADMIN_REQUEST_BYTES, readOptionalJSONLimited, readStrictJSONLimited } from './request-body'
import { applyUpstreamHeaders, normalizeUpstreamHeaders, normalizeUpstreamUserAgent } from './upstream-user-agent'
import { isTraeProvider, testTraeCredential, testTraeModel } from './trae/proxy'
import { normalizeSoloFunction, type TraeChatFunction } from './trae/constants'
import { diagnoseOpenCodeKey, fetchOpenCodeModels, isOpenCodeProvider, resolveOpenCodeUrls, testOpenCodeModel } from './opencode'
import type { OpenCodeKeyStatus } from './opencode'
// OpenCode 每个 Key 的检查留档：写 KV、面板读同一份。文案与色调由 key-state 提供，
// 面板不自己拼结论（与 Cline 账号状态同一纪律）。
import { describeOpenCodeKeyState, maskOpenCodeKey, readOpenCodeKeyStates, recordOpenCodeKeyState } from './opencode-key-state'
import type { OpenCodeKeyState } from './opencode-key-state'
import { isQoderFlow, fetchQoderModels, testQoderModel } from './qoder/proxy'
import { isClineProvider, fetchClineRecommendedModels, testClineChat, testClineRefreshToken, probeClineAccount, startClineOAuth, pollClineOAuth, probeClineProviderUpstream, validateClineProviderUpstream, verifyClineProviderUpstream, readClineUpstreamCache, readClineTraffic, MIN_GAP_MS, DEFAULT_MODEL } from './cline/proxy'
import type { ClineTrafficRecord } from './cline/proxy'
// 账号冷却/额度耗尽状态：留档在 KV、展示在本面板。口径与渲染文案都由 account-state 提供，
// 面板与服务端不各算一套（时间、标签、过期判定只有一处实现）。
import { describeClineAccountState, maskClineToken, readClineAccountStates, rekeyClineAccountState } from './cline/account-state'
import type { ClineAccountStateKind } from './cline/account-state'
import { isGeminiProvider, testGeminiModel, GEMINI_MODELS } from './gemini/proxy'
import { fetchGeminiQuota } from './gemini/quota'
import { isCnbProvider, testCnbConnection, CNB_MODELS } from './cnb/proxy'
import { PROXY_KEY_PREFIX, EXPIRY_OPTIONS, OPENCODE_DEFAULT_URL } from './config'
import { startOauthDeviceFlow, pollOauthDeviceFlow, readOauthToken, deleteOauthToken, getOauthAccessToken, buildOauthHeaders, detectTokenRealm, submitOauthGeminiCallback, submitOauthM365Callback, submitOauthM365ROPC, OAUTH_POOL_KV_PREFIX } from './oauth'
import { isOAuthPoolProvider, seedOauthPoolFromSingle, listOauthPoolStatus, removeOauthAccount, readOauthPool, setOauthAccountEnabled, disableOauthAccount, isOauthAccountHealthy } from './oauth-pool'
import { seedQoderPoolFromSingle, listQoderPoolStatus, removeQoderAccount, readQoderPool, setQoderAccountEnabled } from './qoder/pool'
import { isM365Provider, M365_MODELS, testM365Model } from './m365/proxy'
import { isZcodeProvider, testZcodeModel, buildZcodeHeaders, ZCODE_MODELS, fetchZcodeModels } from './zcode/proxy'
import { injectWorkbuddyChatHeaders, ensureGlobalFallbackSystem, isAccountBanned } from './workbuddy-upstream'
import { probeWorkbuddyModelCatalogForProvider, __resetWorkbuddyCatalogCacheForTests } from './workbuddy-models'
import { inFlightOf, resolveMaxInFlight, resolveMaxInFlightGlobal } from './workbuddy-inflight'
import { isKukuProvider, isKukuRequest, testKukuModel } from './kuku/proxy'
import { probeKukuNetwork } from './kuku/probe'
import { startKukuQrLogin, pollKukuQrLogin } from './kuku/qr'
import { listSessions as listM365Sessions, deleteSession as deleteM365Session } from './m365/session'
import { listConversations as listM365Conversations, whitelistConversation, unwhitelistConversation, getCleanupMode, setCleanupMode, getCleanupConfig, setCleanupConfig, deleteConversationRecord } from './m365/conversation-manager'
import { autoCleanupProvider } from './m365/auto-cleanup'
import { getM365AccountInfos, listM365Accounts, removeM365Account, m365PoolDiagnostic, refreshM365TokenDetail } from './m365/oauth'
import { clearAccountHealth, isAccountAvailable, accountCooldownSeconds, readHealth } from './m365/account-health'
import { fluxSnapshot } from './m365/account-flux'
import type {
  AppEnv,
  Env,
  ApiResponse,
  Provider,
  ClinePinConfig,
  ApiKeyEntry,
  Model,
  CreateProviderRequest,
  UpdateProviderRequest,
  UpsertProviderRequest,
  CreateProxyKeyRequest,
  TestModelRequest,
  OAuthDeviceConfig,
  OAuthTokenState,
  McpServer,
  UniModel,
} from './types'

// ===== 系统状态 =====

/**
 * 将 string[] 或正规对象数组统一转换为正规对象数组
 * 例: ["k1","k2"] → [{key:"k1",enabled:true},{key:"k2",enabled:true}]
 */
function normalizeArray<T>(
  items: unknown,
  mapFn: (val: string) => T
): T[] {
  if (!Array.isArray(items)) return []
  if (items.length === 0 || typeof items[0] === 'string') {
    return (items as string[]).map(mapFn)
  }
  return items as T[]
}

/**
 * SSRF 防护：校验待 fetch 的 URL 是否安全（baseUrl / 测试 URL / OAuth 端点）。
 * - 只允许 http/https
 * - 拒绝带用户名/密码凭据的 URL
 * - 拒绝指向本机/内网/保留地址段的 IP 字面量（IPv4 / IPv6）
 * - 拒绝 localhost 等常见本机域名
 * 说明：纯域名无法在 Worker 端做 DNS 反查，依赖平台出网隔离兜底 DNS 重绑定。
 */
export function isSafeHttpUrl(value: string): boolean {
  if (!value || value.length > 2048) return false
  let u: URL
  try { u = new URL(value) } catch { return false }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  if (u.username || u.password) return false
  const host = u.hostname.toLowerCase()
  // 常见本机/内网域名直接拒绝
  if (host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') ||
      host === 'metadata.google.internal') return false
  // IP 字面量 → 按网段判断；否则（正常域名）放行
  return !/^[\d.]+$/.test(host) ? true : !isPrivateIp(host)
}

/**
 * 校验提供商协议格式（`apiType`）。
 *
 * 缺省（undefined）表示沿用 `openai`，因此不算非法；显式传值必须在允许集合内。
 * 收紧的理由：`apiType` 直接决定出站路径与请求体格式，写入一个拼错的值
 * （如 `openai-responses ` 带空格、`responses`）会让分派全部落空、退回通用
 * chat 路径，表现为「配置看起来成功、实际每次被上游 400」——比直接拒绝更难排查。
 */
const PROVIDER_API_TYPES = new Set(['openai', 'anthropic', 'openai-responses'])

export function validateProviderApiType(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (PROVIDER_API_TYPES.has(text)) return null
  return `API 格式「${text}」不受支持，可选值：${[...PROVIDER_API_TYPES].join(' / ')}`
}

function isPrivateIp(host: string): boolean {
  if (host.includes(':')) {
    // IPv6（可能带 []）；::ffff:a.b.c.d 映射回 IPv4 判断
    let v6 = host
    if (v6.startsWith('[') && v6.endsWith(']')) v6 = v6.slice(1, -1)
    const low = v6.toLowerCase()
    if (low.startsWith('::ffff:')) return isPrivateIp(low.slice(7))
    if (low === '::' || low === '::1') return true
    if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true // 链路本地
    if (low.startsWith('fc') || low.startsWith('fd')) return true // ULA
    return false
  }
  const parts = host.split('.').map((n) => parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 127) return true            // 本机/保留
  if (a === 10) return true                        // 10/8
  if (a === 169 && b === 254) return true          // 链路本地（含云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16/12
  if (a === 192 && b === 168) return true          // 192.168/16
  if (a === 192 && b === 0) return true            // 192.0.0.0/24（保留，含 192.0.0.9/10 任意播）
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18/15 基准测试网段
  if (a >= 224) return true                        // 组播/广播/保留
  return false
}

/** 校验 OAuth 中会被服务端 fetch 的端点 URL；不合法返回错误文案，全部合法返回 null */
function validateOAuthUrls(oauth?: OAuthDeviceConfig): string | null {
  if (!oauth) return null
  const names: Array<[string, string | undefined]> = [
    ['deviceCodeUrl', oauth.deviceCodeUrl],
    ['deviceTokenUrl', oauth.deviceTokenUrl],
    ['refreshTokenUrl', oauth.refreshTokenUrl],
    ['modelsUrl', oauth.modelsUrl],
    ['globalBaseUrl', oauth.globalBaseUrl],
    ['globalModelsUrl', oauth.globalModelsUrl],
    ['globalDeviceCodeUrl', oauth.globalDeviceCodeUrl],
    ['globalDeviceTokenUrl', oauth.globalDeviceTokenUrl],
    ['globalRefreshTokenUrl', oauth.globalRefreshTokenUrl],
  ]
  for (const [name, v] of names) {
    if (v && !isSafeHttpUrl(v)) return `OAuth ${name} 必须是合法的 http/https 公网地址`
  }
  return null
}

function validateKukuSettings(
  type: Provider['type'] | null | undefined,
  thinkMode: number | null | undefined,
): string | null {
  if (
    type === 'kuku' &&
    thinkMode != null &&
    (!Number.isInteger(thinkMode) || thinkMode < 0 || thinkMode > 10)
  ) {
    return 'kukuThinkMode 必须是 0 到 10 的整数'
  }
  return null
}

export async function handleStatus(c: Context<AppEnv>) {
  const providers = await getProviders(c.env)
  const proxyKeys = await getProxyKeys(c.env)

  const totalModels = providers.reduce((sum, p) => sum + p.models.length, 0)
  const enabledModels = providers.reduce(
    (sum, p) => sum + p.models.filter((m) => m.enabled).length,
    0
  )

  return c.json<ApiResponse>({
    success: true,
    data: {
      providersCount: providers.length,
      enabledProvidersCount: providers.filter((p) => p.enabled).length,
      modelsCount: totalModels,
      enabledModelsCount: enabledModels,
      proxyKeysCount: proxyKeys.filter((k) => k.enabled).length,
      adminConfigured: !!(c.env.ADMIN_USERNAME && c.env.ADMIN_PASSWORD),
      baseUrl: new URL(c.req.url).origin,
    },
  })
}

// ===== 提供商 CRUD =====

/** S8a：对外管理 API 脱敏——只保留 Key 末尾 4 位，绝不把完整 apiKey 泄出到 /api/manage/* */
function maskApiKeys(providers: Provider[]): Provider[] {
  return providers.map((p) => ({
    ...p,
    apiKeys: p.apiKeys.map((k) => ({ enabled: k.enabled, key: k.key.length > 4 ? `****${k.key.slice(-4)}` : '****' })),
  }))
}

export async function handleGetProviders(c: Context<AppEnv>) {
  const providers = await getProviders(c.env)
  // /api/manage/*（外部管理 API）一律脱敏；/admin/api/*（浏览器后台）保持原样以便编辑
  if (new URL(c.req.url).pathname.startsWith('/api/manage/')) {
    return c.json<ApiResponse<Provider[]>>({ success: true, data: maskApiKeys(providers) })
  }
  return c.json<ApiResponse<Provider[]>>({ success: true, data: providers })
}

/** OpenCode reasoning 档位白名单（与 src/opencode.ts OPENCODE_REASONING_EFFORTS 对齐） */
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** 归一 reasoning 档位：非法值 / 空值一律视为「不设置」，避免脏值写进配置后被上游 400 */
function normalizeReasoningEffort(value: unknown): string | undefined {
  return typeof value === 'string' && REASONING_EFFORTS.includes(value) ? value : undefined
}

/** 归一按模型的 reasoning 覆盖表：丢弃非法档位与空 key；无有效项返回 undefined */
function normalizeReasoningEffortByModel(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [model, effort] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeReasoningEffort(effort)
    if (model && normalized) out[model] = normalized
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** TRAE 上游端点合法值。默认 `'solo'` —— 未显式选择 = 现有路径，行为零变化。 */
const TRAE_UPSTREAM_ENDPOINTS = ['solo', 'remote']

/** 归一 TRAE 上游端点：非法值 / 空值一律视为「未设置」（= 走默认 solo）。 */
function normalizeTraeEndpoint(value: unknown): 'solo' | 'remote' | undefined {
  return typeof value === 'string' && TRAE_UPSTREAM_ENDPOINTS.includes(value)
    ? (value as 'solo' | 'remote')
    : undefined
}

/** 归一 Remote executor 档位：非法值视为「未设置」（= 默认 agent）。 */
function normalizeTraeRemoteAgentType(value: unknown): 'agent' | 'work' | undefined {
  return value === 'agent' || value === 'work' ? value : undefined
}

/**
 * 归一 Remote 思考强度默认档位。
 *
 * 只认上游真正存在的三档（`light`/`high`/`extra_high`），**不**接受 `low`/`max`
 * 之类的客户端别名 —— 那些是请求侧别名，由 `reasoning-effort.ts` 在请求路径上归一。
 * 配置面存上游口径，避免同一个值在不同层有不同含义。
 */
function normalizeTraeRemoteEffort(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return ['light', 'high', 'extra_high'].includes(text) ? text : undefined
}

/**
 * 归一 SOLO/IDE 函数作用域（`solo_work_remote` / `solo_work_lite` / `solo_agent_remote` /
 * `chat_v3` / `solo_coder`）。
 *
 * 非法值 / 空值一律视为「未设置」= 走默认作用域（`solo_work_lite`），保证旧配置与
 * 前端未渲染该字段时行为不变。见 `Provider.traeSoloFunction`。
 *
 * 名单对齐 `dsh-connect-trae` 的 `TRAE_CHANNEL_PRIORITY`（`llm_utils_chat` 真正接受的
 * chat function）。**`solo_agent` 不在名单里**：它是 Remote-agent roster，用它发 chat
 * 请求一律 4011（实测见 constants.ts 的 TRAE_CHAT_FUNCTIONS 注释）。
 */
function normalizeTraeSoloFunction(value: unknown): TraeChatFunction | undefined {
  return normalizeSoloFunction(value)
}

/**
 * 归一「按模型的 function 覆盖表」：只保留合法的模型名 → 合法 function 对。
 *
 * 为什么需要：作用域目录互不包含，提供商级只能选一个，选完必然有一批模型 4001。
 * `dsh-connect-trae` 给每个模型单独记 `wireFunction`，这里用同样的语义落成一张表。
 * 非法项丢弃（不报错），全空则返回 undefined（= 不启用覆盖）。
 */
function normalizeTraeModelFunctions(value: unknown): Record<string, TraeChatFunction> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, TraeChatFunction> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const model = typeof k === 'string' ? k.trim() : ''
    if (!model) continue
    const fn = normalizeSoloFunction(v)
    if (fn) out[model] = fn
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 归一 Cline 上游钉住表（移植 cline-pass-switcher）：丢弃非法 pinMode/sort 与空 key，
 * `upstreams` / `exclude` 只留非空字符串并去重；三项都空的配置不落库。
 * 无有效项返回 undefined（= 完全注入，回落网关自动选渠道）。
 */
export function normalizeClinePinByModel(value: unknown): Record<string, ClinePinConfig> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const clean = (raw: unknown) =>
    Array.isArray(raw)
      ? [...new Set(raw.filter((u) => typeof u === 'string' && u.trim() !== '').map((u) => String(u).trim()))]
      : []
  const out: Record<string, ClinePinConfig> = {}
  for (const [model, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!model || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const cfg = raw as Record<string, unknown>
    const upstreams = clean(cfg.upstreams)
    const exclude = clean(cfg.exclude)
    const pinMode = cfg.pinMode === 'preferred' ? 'preferred' : cfg.pinMode === 'strict' ? 'strict' : undefined
    const sort = cfg.sort === 'cost' || cfg.sort === 'ttft' || cfg.sort === 'tps' ? cfg.sort : undefined
    if (upstreams.length === 0 && exclude.length === 0 && !sort) continue
    const entry: ClinePinConfig = {}
    if (upstreams.length > 0) entry.upstreams = upstreams
    // exclude 单独存在也合法：只否决坏渠道、其余交给网关自动选，是这个字段的主要用法
    if (exclude.length > 0) entry.exclude = exclude
    if (pinMode) entry.pinMode = pinMode
    if (sort) entry.sort = sort
    out[model] = entry
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * opencode 的 `/admin/api/test-key` 意图判定：只有显式 `intent='diagnose'` 且带了 key
 * 才跑单 key 推理诊断；其余（含缺省）一律返回模型列表。
 *
 * 为什么要有这个开关：「获取模型」按钮与新建表单的测试都依赖**模型列表**（前端用
 * `result.data` 渲染模型网格），如果被诊断逻辑顶掉，按钮会既拿不到列表、又因探测用的
 * 模型可能已下架而报错（2026-09-24 回归）。
 */
export function openCodeTestIntent(intent: unknown, apiKey: string): 'fetchModels' | 'diagnose' {
  return intent === 'diagnose' && apiKey ? 'diagnose' : 'fetchModels'
}

export async function handleCreateProvider(c: Context<AppEnv>) {
  const body = await readStrictJSONLimited<CreateProviderRequest>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  // opencode 未传地址时自动填充
  if (body.id === 'opencode' && !body.baseUrl) {
    body.baseUrl = OPENCODE_DEFAULT_URL
  }

  if (!body.id || !body.name || !body.baseUrl) {
    return c.json<ApiResponse>({ success: false, message: 'id、name、baseUrl 为必填项' }, 400)
  }
  const kukuErr = validateKukuSettings(body.type, body.kukuThinkMode)
  if (kukuErr) {
    return c.json<ApiResponse>({ success: false, message: kukuErr }, 400)
  }
  // 协议格式非法直接拒绝：它决定出站路径与请求体格式，写错会静默退回 chat 路径
  const apiTypeErr = validateProviderApiType(body.apiType)
  if (apiTypeErr) {
    return c.json<ApiResponse>({ success: false, message: apiTypeErr }, 400)
  }
  if (!isSafeHttpUrl(body.baseUrl)) {
    return c.json<ApiResponse>({ success: false, message: 'baseUrl 必须是合法的 http/https 公网地址' }, 400)
  }
  if (body.geminiBaseUrl && !isSafeHttpUrl(body.geminiBaseUrl)) {
    return c.json<ApiResponse>({ success: false, message: 'geminiBaseUrl 必须是合法的 http/https 公网地址' }, 400)
  }
  const oauthErr = validateOAuthUrls(body.oauth)
  if (oauthErr) {
    return c.json<ApiResponse>({ success: false, message: oauthErr }, 400)
  }

  // 出站 User-Agent 覆写：非法值直接拒绝，避免落库后每次请求都被上游按指纹拒绝
  const upstreamUserAgent = body.upstreamUserAgent === undefined || body.upstreamUserAgent === null
    ? undefined
    : normalizeUpstreamUserAgent(body.upstreamUserAgent)
  if (upstreamUserAgent === null) {
    return c.json<ApiResponse>({
      success: false,
      message: '出站 User-Agent 必须是单行可打印 ASCII（不含换行/控制字符），且不超过 512 字节',
    }, 400)
  }

  // 出站请求头覆写表：同上，非法头名/值（含 host、content-length、accept-encoding 等）直接拒绝
  const upstreamHeaders = normalizeUpstreamHeaders(body.upstreamHeaders)
  if (!upstreamHeaders.ok) {
    return c.json<ApiResponse>({ success: false, message: upstreamHeaders.message }, 400)
  }

  const providers = await getProviders(c.env)
  if (providers.some((p) => p.id === body.id)) {
    return c.json<ApiResponse>({ success: false, message: `提供商 id "${body.id}" 已存在` }, 409)
  }

  const now = new Date().toISOString()
  const provider: Provider = {
    id: body.id,
    name: body.name,
    baseUrl: body.baseUrl.replace(/\/$/, ''),
    apiType: body.apiType || 'openai',
    authType: body.authType || 'api-key',
    oauth: body.oauth,
    type: body.type,
    kukuThinkMode: body.kukuThinkMode,
    visionBridge: body.visionBridge,
    toolBridge: body.toolBridge,
    cnbPool: body.cnbPool,
    cooldown: body.cooldown,
    allowUnlistedModels: body.allowUnlistedModels,
    reasoningEffort: normalizeReasoningEffort(body.reasoningEffort),
    reasoningEffortByModel: normalizeReasoningEffortByModel(body.reasoningEffortByModel),
    clinePinByModel: normalizeClinePinByModel(body.clinePinByModel),
    deepseekThinkingOff: body.deepseekThinkingOff,
    thinkingInject: body.thinkingInject,
    cachePrefixInject: body.cachePrefixInject,
    geminiBaseUrl: body.geminiBaseUrl?.replace(/\/$/, ''),
    traeEnableRemoteBudget: body.traeEnableRemoteBudget,
    traeRemoteOnlyModels: body.traeRemoteOnlyModels,
    traeMaxMessages: body.traeMaxMessages,
    traeMaxHistoryChars: body.traeMaxHistoryChars,
    traeMaxToolSchemaChars: body.traeMaxToolSchemaChars,
    traeUpstreamEndpoint: normalizeTraeEndpoint(body.traeUpstreamEndpoint),
    traeRemoteAgentType: normalizeTraeRemoteAgentType(body.traeRemoteAgentType),
    traeRemoteReasoningEffort: normalizeTraeRemoteEffort(body.traeRemoteReasoningEffort),
    traeRemoteMaxMode: body.traeRemoteMaxMode,
    traeSoloFunction: normalizeTraeSoloFunction(body.traeSoloFunction),
    traeModelFunctions: normalizeTraeModelFunctions(body.traeModelFunctions),
    traeEffortHighAsMax: body.traeEffortHighAsMax ?? undefined,
    traeThinkEffortPrompt: body.traeThinkEffortPrompt ?? undefined,
    accountSpread: body.accountSpread,
    upstreamUserAgent: upstreamUserAgent || undefined,
    upstreamHeaders: Object.keys(upstreamHeaders.value).length > 0 ? upstreamHeaders.value : undefined,
    apiKeys: normalizeArray(body.apiKeys, (k) => ({ key: k, enabled: true })),
    models: body.models
      ? normalizeArray(body.models, (m) => ({ id: m, enabled: true }))
      : [],
    enabled: body.enabled !== undefined ? body.enabled : true,
    createdAt: now,
    updatedAt: now,
  }

  await addProvider(c.env, provider)
  return c.json<ApiResponse<Provider>>({ success: true, data: provider }, 201)
}

export async function handleUpdateProvider(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<UpdateProviderRequest>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)

  const existing = await getProvider(c.env, id)
  if (!existing) {
    return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  }
  const kukuErr = validateKukuSettings(
    body.type !== undefined ? body.type : existing.type,
    body.kukuThinkMode,
  )
  if (kukuErr) {
    return c.json<ApiResponse>({ success: false, message: kukuErr }, 400)
  }
  // 协议格式非法直接拒绝（同创建路径的理由）
  const apiTypeErr = validateProviderApiType(body.apiType)
  if (apiTypeErr) {
    return c.json<ApiResponse>({ success: false, message: apiTypeErr }, 400)
  }

  const updates: Partial<Provider> = {}
  if (body.name !== undefined) updates.name = body.name
  if (body.baseUrl !== undefined) {
    if (!isSafeHttpUrl(body.baseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'baseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    updates.baseUrl = body.baseUrl.replace(/\/$/, '')
  }
  if (body.apiType !== undefined) updates.apiType = body.apiType
  if (body.authType !== undefined) updates.authType = body.authType
  if (body.oauth !== undefined) {
    const oauthErr = validateOAuthUrls(body.oauth)
    if (oauthErr) return c.json<ApiResponse>({ success: false, message: oauthErr }, 400)
    updates.oauth = body.oauth
  }
  if (body.type !== undefined) updates.type = body.type ?? undefined
  if (body.kukuThinkMode !== undefined) updates.kukuThinkMode = body.kukuThinkMode ?? undefined
  if (body.visionBridge !== undefined) updates.visionBridge = body.visionBridge ?? undefined
  if (body.toolBridge !== undefined) updates.toolBridge = body.toolBridge ?? undefined
  if (body.cnbPool !== undefined) updates.cnbPool = body.cnbPool ?? undefined
  if (body.cooldown !== undefined) updates.cooldown = body.cooldown ?? undefined
  if (body.allowUnlistedModels !== undefined) updates.allowUnlistedModels = body.allowUnlistedModels
  if (body.reasoningEffort !== undefined) updates.reasoningEffort = normalizeReasoningEffort(body.reasoningEffort)
  if (body.reasoningEffortByModel !== undefined) updates.reasoningEffortByModel = normalizeReasoningEffortByModel(body.reasoningEffortByModel)
  if (body.clinePinByModel !== undefined) updates.clinePinByModel = normalizeClinePinByModel(body.clinePinByModel)
  if (body.deepseekThinkingOff !== undefined) updates.deepseekThinkingOff = body.deepseekThinkingOff ?? undefined
  if (body.thinkingInject !== undefined) updates.thinkingInject = body.thinkingInject ?? undefined
  if (body.cachePrefixInject !== undefined) updates.cachePrefixInject = body.cachePrefixInject ?? undefined
  if (body.geminiBaseUrl !== undefined) {
    if (body.geminiBaseUrl && !isSafeHttpUrl(body.geminiBaseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'geminiBaseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    updates.geminiBaseUrl = body.geminiBaseUrl ? body.geminiBaseUrl.replace(/\/$/, '') : undefined
  }
  if (body.traeEnableRemoteBudget !== undefined) updates.traeEnableRemoteBudget = body.traeEnableRemoteBudget ?? undefined
  if (body.traeRemoteOnlyModels !== undefined) updates.traeRemoteOnlyModels = body.traeRemoteOnlyModels ?? undefined
  if (body.traeMaxMessages !== undefined) updates.traeMaxMessages = body.traeMaxMessages ?? undefined
  if (body.traeMaxHistoryChars !== undefined) updates.traeMaxHistoryChars = body.traeMaxHistoryChars ?? undefined
  if (body.traeMaxToolSchemaChars !== undefined) updates.traeMaxToolSchemaChars = body.traeMaxToolSchemaChars ?? undefined
  if (body.traeUpstreamEndpoint !== undefined) updates.traeUpstreamEndpoint = normalizeTraeEndpoint(body.traeUpstreamEndpoint) ?? undefined
  if (body.traeRemoteAgentType !== undefined) updates.traeRemoteAgentType = normalizeTraeRemoteAgentType(body.traeRemoteAgentType) ?? undefined
  if (body.traeRemoteReasoningEffort !== undefined) updates.traeRemoteReasoningEffort = normalizeTraeRemoteEffort(body.traeRemoteReasoningEffort) ?? undefined
  if (body.traeRemoteMaxMode !== undefined) updates.traeRemoteMaxMode = body.traeRemoteMaxMode ?? undefined
  if (body.traeSoloFunction !== undefined) updates.traeSoloFunction = normalizeTraeSoloFunction(body.traeSoloFunction) ?? undefined
  if (body.traeModelFunctions !== undefined) updates.traeModelFunctions = normalizeTraeModelFunctions(body.traeModelFunctions)
  if (body.traeEffortHighAsMax !== undefined) updates.traeEffortHighAsMax = body.traeEffortHighAsMax ?? undefined
  if (body.traeThinkEffortPrompt !== undefined) updates.traeThinkEffortPrompt = body.traeThinkEffortPrompt ?? undefined
  if (body.accountSpread !== undefined) updates.accountSpread = body.accountSpread ?? undefined
  // 提示词模式三值（移植 ff64ecd 的 append）：非法值不落库，回落 undefined（=passthrough）
  if (body.promptMode !== undefined) {
    updates.promptMode = body.promptMode === 'custom' || body.promptMode === 'append' ? body.promptMode : undefined
  }
  if (body.promptText !== undefined) updates.promptText = body.promptText ?? undefined
  if (body.upstreamUserAgent !== undefined) {
    // 传 '' / null 清除；非法（含换行、不可打印字符、超长）不落库
    const ua = normalizeUpstreamUserAgent(body.upstreamUserAgent ?? '')
    if (ua === null) {
      return c.json<ApiResponse>({
        success: false,
        message: '出站 User-Agent 必须是单行可打印 ASCII（不含换行/控制字符），且不超过 512 字节',
      }, 400)
    }
    updates.upstreamUserAgent = ua === '' ? undefined : ua
  }
  if (body.upstreamHeaders !== undefined) {
    // 传 null / {} 清除；非法头名或值不落库
    const normalized = normalizeUpstreamHeaders(body.upstreamHeaders)
    if (!normalized.ok) {
      return c.json<ApiResponse>({ success: false, message: normalized.message }, 400)
    }
    updates.upstreamHeaders = Object.keys(normalized.value).length > 0 ? normalized.value : undefined
  }
  if (body.apiKeys !== undefined) {
    updates.apiKeys = normalizeArray(body.apiKeys, (k) => ({ key: k, enabled: true }))
  }
  if (body.enabled !== undefined) updates.enabled = body.enabled
  if (body.models !== undefined) {
    updates.models = normalizeArray(body.models, (m) => ({ id: m, enabled: true }))
  }

  const updated = await updateProvider(c.env, id, updates)
  if (!updated) {
    return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  }

  return c.json<ApiResponse<Provider>>({ success: true, data: updated })
}

/**
 * 对外管理 API：upsert + 合并。
 * - id 不存在 → 创建（需 name + baseUrl）
 * - id 存在 → 合并：name/baseUrl/apiType/authType/enabled 传了覆盖；
 *   apiKeys 按 key 字符串去重追加（保留原 enabled，永不删除）；
 *   models 按 id 去重追加（永不删除）；oauth 保留不动。
 * 供 /api/manage/providers/upsert 使用（需 managementAuthMiddleware）。
 */
export async function handleUpsertProvider(c: Context<AppEnv>) {
  const body = await readStrictJSONLimited<UpsertProviderRequest>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  if (!body.id) {
    return c.json<ApiResponse>({ success: false, message: 'id 为必填项' }, 400)
  }

  // opencode 未传地址时自动填充（与 handleCreateProvider 一致）
  if (body.id === 'opencode' && !body.baseUrl) {
    body.baseUrl = OPENCODE_DEFAULT_URL
  }

  // 归一化入参 keys/models 为对象数组，确保 enabled 有值（normalizeArray 对象路径不补 enabled）
  const incomingKeys: ApiKeyEntry[] = (body.apiKeys || []).map((k) =>
    typeof k === 'string'
      ? { key: k, enabled: true }
      : { key: k.key, enabled: k.enabled !== undefined ? k.enabled : true, label: normalizeApiKeyLabel(k.label) }
  )
  const incomingModels: Model[] = (body.models || []).map((m) =>
    typeof m === 'string'
      ? { id: m, enabled: true }
      : { id: m.id, enabled: m.enabled !== undefined ? m.enabled : true }
  )

  const existing = await getProvider(c.env, body.id)
  const kukuErr = validateKukuSettings(body.type ?? existing?.type, body.kukuThinkMode)
  if (kukuErr) {
    return c.json<ApiResponse>({ success: false, message: kukuErr }, 400)
  }
  // 协议格式非法直接拒绝（同创建/更新路径的理由）
  const apiTypeErr = validateProviderApiType(body.apiType)
  if (apiTypeErr) {
    return c.json<ApiResponse>({ success: false, message: apiTypeErr }, 400)
  }

  // ===== 不存在 → 创建 =====
  if (!existing) {
    if (!body.name || !body.baseUrl) {
      return c.json<ApiResponse>({ success: false, message: '新建时 name、baseUrl 为必填项' }, 400)
    }
    if (!isSafeHttpUrl(body.baseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'baseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    if (body.geminiBaseUrl && !isSafeHttpUrl(body.geminiBaseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'geminiBaseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    const now = new Date().toISOString()
    const provider: Provider = {
      id: body.id,
      name: body.name,
      baseUrl: body.baseUrl.replace(/\/$/, ''),
      apiType: body.apiType || 'openai',
      authType: body.authType || 'api-key',
      apiKeys: incomingKeys,
      models: incomingModels,
      enabled: body.enabled !== undefined ? body.enabled : true,
      type: body.type,
      kukuThinkMode: body.kukuThinkMode,
      toolBridge: body.toolBridge,
      cnbPool: body.cnbPool,
      cooldown: body.cooldown,
      promptMode: body.promptMode,
      promptText: body.promptText,
      thinkingInject: body.thinkingInject,
      cachePrefixInject: body.cachePrefixInject,
      reasoningEffort: normalizeReasoningEffort(body.reasoningEffort),
      reasoningEffortByModel: normalizeReasoningEffortByModel(body.reasoningEffortByModel),
      clinePinByModel: normalizeClinePinByModel(body.clinePinByModel),
      deepseekThinkingOff: body.deepseekThinkingOff,
      geminiBaseUrl: body.geminiBaseUrl?.replace(/\/$/, ''),
      traeEnableRemoteBudget: body.traeEnableRemoteBudget,
      traeRemoteOnlyModels: body.traeRemoteOnlyModels,
      traeMaxMessages: body.traeMaxMessages,
      traeMaxHistoryChars: body.traeMaxHistoryChars,
      traeMaxToolSchemaChars: body.traeMaxToolSchemaChars,
      traeUpstreamEndpoint: normalizeTraeEndpoint(body.traeUpstreamEndpoint),
      traeRemoteAgentType: normalizeTraeRemoteAgentType(body.traeRemoteAgentType),
      traeRemoteReasoningEffort: normalizeTraeRemoteEffort(body.traeRemoteReasoningEffort),
      traeRemoteMaxMode: body.traeRemoteMaxMode,
      accountSpread: body.accountSpread,
      createdAt: now,
      updatedAt: now,
    }
    await addProvider(c.env, provider)
    return c.json<ApiResponse<Provider>>({ success: true, data: provider }, 201)
  }

  // ===== 存在 → 合并 =====
  const updates: Partial<Provider> = {}
  if (body.name !== undefined) updates.name = body.name
  if (body.baseUrl !== undefined) {
    if (!isSafeHttpUrl(body.baseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'baseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    updates.baseUrl = body.baseUrl.replace(/\/$/, '')
  }
  if (body.apiType !== undefined) updates.apiType = body.apiType
  if (body.authType !== undefined) updates.authType = body.authType
  if (body.type !== undefined) updates.type = body.type
  if (body.kukuThinkMode !== undefined) updates.kukuThinkMode = body.kukuThinkMode
  if (body.geminiBaseUrl !== undefined) {
    if (body.geminiBaseUrl && !isSafeHttpUrl(body.geminiBaseUrl)) {
      return c.json<ApiResponse>({ success: false, message: 'geminiBaseUrl 必须是合法的 http/https 公网地址' }, 400)
    }
    updates.geminiBaseUrl = body.geminiBaseUrl ? body.geminiBaseUrl.replace(/\/$/, '') : undefined
  }
  if (body.toolBridge !== undefined) updates.toolBridge = body.toolBridge
  if (body.cnbPool !== undefined) updates.cnbPool = body.cnbPool
  if (body.cooldown !== undefined) updates.cooldown = body.cooldown
  // 提示词模式三值（custom / append / passthrough），非法值不落库
  if (body.promptMode !== undefined) {
    updates.promptMode = body.promptMode === 'custom' || body.promptMode === 'append' ? body.promptMode : 'passthrough'
  }
  if (body.promptText !== undefined) updates.promptText = body.promptText
  if (body.thinkingInject !== undefined) updates.thinkingInject = body.thinkingInject
  if (body.cachePrefixInject !== undefined) updates.cachePrefixInject = body.cachePrefixInject
  if (body.reasoningEffort !== undefined) updates.reasoningEffort = normalizeReasoningEffort(body.reasoningEffort)
  if (body.reasoningEffortByModel !== undefined) updates.reasoningEffortByModel = normalizeReasoningEffortByModel(body.reasoningEffortByModel)
  if (body.clinePinByModel !== undefined) updates.clinePinByModel = normalizeClinePinByModel(body.clinePinByModel)
  if (body.enabled !== undefined) updates.enabled = body.enabled
  if (body.traeEnableRemoteBudget !== undefined) updates.traeEnableRemoteBudget = body.traeEnableRemoteBudget ?? undefined
  if (body.traeRemoteOnlyModels !== undefined) updates.traeRemoteOnlyModels = body.traeRemoteOnlyModels ?? undefined
  if (body.traeMaxMessages !== undefined) updates.traeMaxMessages = body.traeMaxMessages ?? undefined
  if (body.traeMaxHistoryChars !== undefined) updates.traeMaxHistoryChars = body.traeMaxHistoryChars ?? undefined
  if (body.traeMaxToolSchemaChars !== undefined) updates.traeMaxToolSchemaChars = body.traeMaxToolSchemaChars ?? undefined
  if (body.traeUpstreamEndpoint !== undefined) updates.traeUpstreamEndpoint = normalizeTraeEndpoint(body.traeUpstreamEndpoint) ?? undefined
  if (body.traeRemoteAgentType !== undefined) updates.traeRemoteAgentType = normalizeTraeRemoteAgentType(body.traeRemoteAgentType) ?? undefined
  if (body.traeRemoteReasoningEffort !== undefined) updates.traeRemoteReasoningEffort = normalizeTraeRemoteEffort(body.traeRemoteReasoningEffort) ?? undefined
  if (body.traeRemoteMaxMode !== undefined) updates.traeRemoteMaxMode = body.traeRemoteMaxMode ?? undefined
  if (body.traeSoloFunction !== undefined) updates.traeSoloFunction = normalizeTraeSoloFunction(body.traeSoloFunction) ?? undefined
  if (body.traeModelFunctions !== undefined) updates.traeModelFunctions = normalizeTraeModelFunctions(body.traeModelFunctions)
  if (body.traeEffortHighAsMax !== undefined) updates.traeEffortHighAsMax = body.traeEffortHighAsMax ?? undefined
  if (body.traeThinkEffortPrompt !== undefined) updates.traeThinkEffortPrompt = body.traeThinkEffortPrompt ?? undefined
  if (body.accountSpread !== undefined) updates.accountSpread = body.accountSpread ?? undefined

  // keys 合并：以现有为底，按 key 字符串去重追加，保留原 enabled
  if (body.apiKeys !== undefined) {
    const merged: ApiKeyEntry[] = [...existing.apiKeys]
    const existingKeySet = new Set(merged.map((k) => k.key))
    for (const k of incomingKeys) {
      if (existingKeySet.has(k.key)) continue  // 已存在：保留原项，不覆盖、不重复
      merged.push({ key: k.key, enabled: k.enabled, label: k.label })
      existingKeySet.add(k.key)
    }
    updates.apiKeys = merged
  }

  // models 合并：以现有为底，按 id 去重追加
  if (body.models !== undefined) {
    const merged: Model[] = [...existing.models]
    const existingModelSet = new Set(merged.map((m) => m.id))
    for (const m of incomingModels) {
      if (existingModelSet.has(m.id)) continue
      merged.push({ id: m.id, enabled: m.enabled })
      existingModelSet.add(m.id)
    }
    updates.models = merged
  }

  // oauth 不在 updates 中 → updateProvider 浅合并时保留 existing.oauth
  const updated = await updateProvider(c.env, body.id, updates)
  if (!updated) {
    return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  }
  return c.json<ApiResponse<Provider>>({ success: true, data: updated })
}

export async function handleDeleteProvider(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const deleted = await deleteProvider(c.env, id)
  if (!deleted) {
    return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  }
  // 同时删除 OAuth token 和设备码状态，避免残留数据干扰
  await deleteOauthToken(c.env, id)
  return c.json<ApiResponse>({ success: true, message: '提供商已删除' })
}

export async function handleTestModel(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const { modelId } = await readStrictJSONLimited<TestModelRequest>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)

  if (!modelId) {
    return c.json<ApiResponse>({ success: false, message: 'modelId 为必填项' }, 400)
  }

  const provider = await getProvider(c.env, id)
  if (!provider) {
    return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  }

  // 注意：不校验模型是否已保存到 KV。测试的目的是验证"这个模型 ID 能否在上游用"，
  // 用户在编辑表单里新加的模型（尚未点保存）也应能直接测试，避免"先保存才能测"的割裂体验。
  // modelId 仅作为字符串透传给上游 chat/completions，与是否已入库无关。

  // Gemini：走 cloudcode-pa 上游（OAuth token + project_id），发送最小请求验证
  if (isGeminiProvider(provider)) {
    const result = await testGeminiModel(c.env, provider, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // M365：走完整 ChatHub WS 链路发最小请求验证（网络代理配置异常时给出明确提示）
  if (isM365Provider(provider)) {
    const result = await testM365Model(c.env, provider, modelId)
    // 写系统日志，便于排查连通性失败根因（token 失效 / DO 会话 / ChatHub WS 异常等）
    if (!result.success) {
      try {
        await writeLog(c.env, 'error', `[m365-test-model] provider=${id} model=${modelId} → ${result.message}`)
      } catch { /* ignore */ }
    }
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // QoderWork：COSY 签名的私有协议，**必须**在通用 oauth-device 分支之前拦下。
  // 通用分支会 POST ${baseUrl}/chat/completions（gateway.qoder.com.cn/chat/completions），
  // 该路径不是 Qoder 接口，边缘 ALB 直接回 503 HTML 错误页（与账号可用性无关）。
  // 真实链路是 /algo/api/v2/service/pro/sse/agent_chat_generation + COSY 签名。
  if (isQoderFlow(provider)) {
    const result = await testQoderModel(c.env, provider, modelId)
    if (!result.success) {
      try {
        await writeLog(c.env, 'error', `[qoder-test-model] provider=${id} model=${modelId} → ${result.message}`)
      } catch { /* ignore */ }
    }
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // OAuth 提供商：用 KV 中的 access_token 测试，无需 API Key
  if (provider.authType === 'oauth-device' && provider.oauth) {
    const cfg = provider.oauth
    let token = await getOauthAccessToken(c.env, provider.id, cfg)
    let tokenState = await readOauthToken(c.env, provider.id)

    // 池感知：若为 OAuth 账号池（如 WorkBuddy flowType=browser）
    // 单账号 token 若失效/缺失/已在池中被标记禁用，尝试从账号池寻找可用健康账号测试
    let testedUid = tokenState?.uid || ''
    if (isOAuthPoolProvider(provider)) {
      const pool = await readOauthPool(c.env, provider.id)
      if (pool && pool.length > 0) {
        const healthy = pool.find(acc => isOauthAccountHealthy(acc, Date.now(), modelId))
        const mainAccInPool = tokenState?.uid ? pool.find(a => a.uid === tokenState?.uid) : null
        if (!token || (mainAccInPool && (!mainAccInPool.enabled || mainAccInPool.state?.disabled)) || (tokenState as unknown as { disabled?: boolean })?.disabled) {
          if (healthy?.token?.access_token) {
            token = healthy.token.access_token
            tokenState = healthy.token as typeof tokenState
            testedUid = healthy.uid
          }
        }
      }
    }
    if (!token) {
      return c.json<ApiResponse>({ success: false, message: 'OAuth 未连接或 Token 已失效，请先发起连接或检查账号池' }, 400)
    }
    const cookies = tokenState?.cookies
    // 域路由 + 401 自动切换：先尝试主域，401 时自动切换到备用域
    // CN token 不应尝试 Global 域（iss 不匹配，APISIX 必然 401）
    // aigateway 内部始终用 OpenAI chat/completions 格式与上游通信
    const endpoint = 'chat/completions'
    const tokenRealm = detectTokenRealm(token)
    const realms: Array<'cn' | 'global'> = tokenRealm === 'global' && cfg.globalBaseUrl
      ? ['global', 'cn']
      : tokenRealm === 'cn'
        ? ['cn']
        : ['cn', ...(cfg.globalBaseUrl ? ['global' as const] : [])]
    // WorkBuddy（browser 流）连通性测试必须补全官方协议头（X-CodeBuddy-Request / WorkBuddy UA /
    // X-Domain / X-Machine-ID 等）——否则全球域 WAF/限流把请求判为"非官方客户端形态"而返 429/403，
    // 与真实转发（proxy 侧注入同一套头）不一致，测出来的 429 是**假阴性**（实际 chat 可用）。
    const isWorkbuddyPool = provider.oauth?.flowType === 'browser' || (typeof provider.id === 'string' && provider.id.startsWith('workbuddy'))
    // WorkBuddy global 域 GPT/推理模型（如 gpt-5.4、gpt-6-sol）上游模型提供商要求 max_tokens ≥ 100
    // （否则上游报 400 11133 integer_below_min_value；对齐 workbuddy2api c6e849f / global_e2e_test.go:308），
    // 统一设为 100 保证全部模型均可通过
    const testMaxTokens = isWorkbuddyPool ? 100 : 1
    const testBody = JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: testMaxTokens, stream: true })
    for (const realm of realms) {
      const realmBase = (realm === 'global' && cfg.globalBaseUrl ? cfg.globalBaseUrl : provider.baseUrl).replace(/\/$/, '')
      const origin = realm === 'global' && cfg.globalOrigin ? cfg.globalOrigin : (cfg.extraHeaders?.Origin)
      const url = `${realmBase}/${endpoint}`
      const headers = buildOauthHeaders(cfg, token, { origin, apiType: provider.apiType, cookies })
      if (isWorkbuddyPool) {
        // 会话头族必须一并注入：injectWorkbuddyChatHeaders 只在收了 chatMeta 时才调
        // injectConversationHeaders（workbuddy-upstream.ts 的 `if (opts?.chatMeta && isChat)`），
        // 而 `X-Conversation-ID` 缺失会被上游渠道校验直接判 400 / code 11-128
        // （`conversation id missing`，见 workbuddy-session-ids.ts 的关键契约）。
        // 这里是**直连上游**的最小探测请求、不走 forwardProxy，所以真实转发路径的
        // chatMeta 不会自动带过来 —— 漏传就会稳定假阴性（chat 实际可用却测出 400）。
        // 传空串即可：injectConversationHeaders 会就地补带连字符的 UUID 与 32 hex 请求 id。
        injectWorkbuddyChatHeaders(headers, token, realm, tokenState ? { uid: tokenState.uid, enterprise_id: tokenState.enterprise_id, domain: tokenState.domain, device_token: tokenState.device_token } : undefined, cfg, {
          chatPath: true,
          chatMeta: { conversationId: '', conversationRequestId: '' },
        })
      }
      // 此处**直连上游**，不走 forwardProxy，故缺失真实转发管线里的
      // ensureGlobalFallbackSystem。global 域要求首条为 system，缺省会
      // 400 code 11128「first message is not system prompt」（补丁仅对 global）。
      const sendBody = realm === 'global'
        ? (() => {
            const obj = JSON.parse(testBody) as Record<string, unknown>
            ensureGlobalFallbackSystem(obj)
            return JSON.stringify(obj)
          })()
        : testBody
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: sendBody,
          signal: AbortSignal.timeout(20000),
        })
        // 401 且有备用域 → 自动切换重试
        if (response.status === 401 && realms.length > 1 && realm !== realms[realms.length - 1]) {
          console.log(`[test-model] ${realm} 域返回 401，自动切换到下一个域`)
          continue
        }
        // 非 2xx 时回显上游 body（截断），便于分辨 14017 未激活 / 6004 模型限流 / 普通 rate limit / 403 封禁
        let diag = ''
        if (!response.ok) {
          try {
            const raw = (await response.text()) || ''
            diag = raw && raw.length > 200 ? `${raw.slice(0, 200)}…` : raw
            if (isWorkbuddyPool && response.status === 403 && isAccountBanned(raw)) {
              if (testedUid) {
                await disableOauthAccount(c.env, provider.id, testedUid, 'account banned by upstream (11140 request illegal), re-login required')
              }
              diag += ' [上游风控封禁：该账号因异常行为已被腾讯限制，已触发防连坐机制，需在官方客户端提交申诉或更换新账号]'
            }
          } catch { /* 读 body 失败忽略 */ }
        }
        const message = response.ok ? '' : `HTTP ${response.status}${diag ? `：${diag}` : ''}`
        return c.json<ApiResponse>({ success: true, data: { success: response.ok, statusCode: response.status, message } })
      } catch (err) {
        if (realms.length > 1 && realm !== realms[realms.length - 1]) continue
        return c.json<ApiResponse>({ success: true, data: { success: false, statusCode: 0, message: (err as Error).message || '连接失败' } })
      }
    }
    return c.json<ApiResponse>({ success: true, data: { success: false, statusCode: 0, message: '所有域均请求失败' } })
  }

  // Cline：用 refreshToken 账号池发送最小请求测试模型
  if (isClineProvider(provider.id)) {
    const tokens = provider.apiKeys.filter(k => k.enabled).map(k => k.key)
    const result = await testClineChat(tokens, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // TRAE SOLO：账号池 + SOLO 协议测试（不能走通用 OpenAI /chat/completions——
  // 上游是 SOLO 私有协议，账号凭证在 provider.apiKeys，Bearer 直发必然失败）
  if (isTraeProvider(provider)) {
    const result = await testTraeModel(c.env, provider, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // CNB：免 Key（CSRF 凭证池），由凭证池 + 最小 chat 请求验证完整链路，不走通用 API Key
  if (isCnbProvider(provider)) {
    const result = await testCnbConnection(c.env, provider, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  // ZCode：标准 OpenAI 兼容 API，注入身份头后测试
  if (isZcodeProvider(provider.id)) {
    const result = await testZcodeModel(c.env, provider, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  if (isKukuProvider(provider)) {
    const probe = await probeKukuNetwork(provider)
    if (!probe.ok) {
      return c.json<ApiResponse>({
        success: true,
        data: {
          success: false,
          statusCode: probe.status ?? 0,
          message: `Kuku network probe failed at ${probe.stage}: ${probe.message}`,
        },
      })
    }
    const result = await testKukuModel(provider, modelId)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  const enabledKeys = provider.apiKeys.filter(k => k.enabled)
  if (!isOpenCodeProvider(provider.id) && enabledKeys.length === 0) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置可用的 API Key' }, 400)
  }

  const resolvedBase = resolveProviderBaseUrl(c.env, provider.baseUrl)
  if (!resolvedBase) {
    return c.json<ApiResponse>({ success: false, message: `提供商 "${provider.name}" 的 baseUrl 含 {CF_ACCOUNT_ID} 占位符，但环境变量 CF_ACCOUNT_ID 未配置` }, 400)
  }
  const result = isOpenCodeProvider(provider.id)
    ? await testOpenCodeModel(resolvedBase, enabledKeys, modelId, resolveOpenCodeUrls(c.env))
    : await testModelConnection(resolvedBase, enabledKeys[0].key, modelId, provider.apiType, {
      upstreamUserAgent: provider.upstreamUserAgent,
      upstreamHeaders: provider.upstreamHeaders,
    })

  return c.json<ApiResponse>({
    success: true,
    data: result,
  })
}

// ===== Key / 模型连通性测试（通过服务端代理，避免 CORS） =====

/**
 * 管理面探测（「测试 Key」/「获取模型」/「测试模型」）的出站头解析。
 *
 * 这几个按钮走的是**直连探测**路径（`GET /models`、`POST /chat/completions`），与正式
 * 转发是两套代码。按客户端指纹鉴权的上游（如 agentrouter 的 `unauthorized_client_error`）
 * 在探测阶段同样只认 UA/特征头——不覆写的话后台永远显示 401，而实际转发其实是通的。
 *
 * 优先级：请求体显式值（新建/编辑表单尚未保存时的当前输入）> 已落库的 provider 值。
 */
function probeOutbound(
  stored: Provider | null,
  rawUserAgent: unknown,
  rawHeaders: unknown,
): { ok: true; value: { upstreamUserAgent?: string; upstreamHeaders?: Record<string, string> } }
  | { ok: false; message: string } {
  let upstreamUserAgent: string | undefined
  if (typeof rawUserAgent === 'string' && rawUserAgent.trim() !== '') {
    const normalized = normalizeUpstreamUserAgent(rawUserAgent)
    if (normalized === null) {
      return { ok: false, message: '出站 User-Agent 必须是单行可打印 ASCII（不含换行/控制字符），且不超过 512 字节' }
    }
    upstreamUserAgent = normalized
  } else {
    upstreamUserAgent = stored?.upstreamUserAgent
  }

  let upstreamHeaders: Record<string, string> | undefined
  if (rawHeaders !== undefined && rawHeaders !== null) {
    const normalized = normalizeUpstreamHeaders(rawHeaders)
    if (!normalized.ok) return { ok: false, message: normalized.message }
    upstreamHeaders = Object.keys(normalized.value).length > 0 ? normalized.value : undefined
  } else {
    upstreamHeaders = stored?.upstreamHeaders
  }

  return { ok: true, value: { upstreamUserAgent, upstreamHeaders } }
}

export async function handleTestKeyNew(c: Context<AppEnv>) {
  const { url, apiKey, apiType, providerId, model, intent, upstreamUserAgent: rawUserAgent, upstreamHeaders: rawHeaders } = await readStrictJSONLimited<{
    url: string
    apiKey: string
    apiType?: string
    providerId?: string
    /** 单 key 诊断（opencode）用的模型 ID；缺省从上游实时模型列表里挑免费档模型 */
    model?: string
    /** 'fetchModels'（缺省）要模型列表；'diagnose' 要单 key 推理诊断（opencode 专属） */
    intent?: string
    /** 出站 UA 覆写；新建表单尚未保存时由前端带上，缺省回落到落库值 */
    upstreamUserAgent?: string
    /** 出站请求头覆写表；同上，未保存时以表单当前值为准 */
    upstreamHeaders?: Record<string, string>
  }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  // 落库 provider 读一次：CNB 免 Key 判定与出站头解析共用
  const storedProvider = providerId ? await getProvider(c.env, providerId) : null
  const cnbProvider = storedProvider && isCnbProvider(storedProvider) ? storedProvider : null
  const outbound = probeOutbound(storedProvider, rawUserAgent, rawHeaders)
  if (!outbound.ok) {
    return c.json<ApiResponse>({ success: false, message: outbound.message }, 400)
  }
  if (!url || (!apiKey && !(providerId && (isOpenCodeProvider(providerId) || cnbProvider)))) {
    return c.json<ApiResponse>({ success: false, message: 'url 和 apiKey 为必填项' }, 400)
  }
  if (!isSafeHttpUrl(url)) {
    return c.json<ApiResponse>({ success: false, message: 'url 必须是合法的 http/https 公网地址' }, 400)
  }

  // TRAE SOLO：账号凭证是 JSON，不能像普通 OpenAI Key 一样 GET /models（会 404）。
  // 「测试」按钮走账号凭证连通性验证：解析 JSON → 该账号发最小 llm_utils_chat 请求。
  if (providerId && isTraeProvider({ id: providerId, baseUrl: url } as Provider)) {
    const result = await testTraeCredential(apiKey)
    return c.json<ApiResponse>({
      success: true,
      data: { success: result.success, statusCode: result.statusCode || 0, message: result.message },
    })
  }

  if (providerId && isOpenCodeProvider(providerId)) {
    const mirrors = resolveOpenCodeUrls(c.env)
    // 同一端点被两个按钮复用，靠 intent 区分：
    //  - 'fetchModels'（「获取模型」按钮 / 新建表单的测试）：要模型列表，与 key 可用性无关
    //  - 'diagnose'（编辑表单的「测试密钥」）：要单 key 推理诊断
    // 缺省按 fetchModels 处理，保证未显式声明的调用方行为不变。
    if (openCodeTestIntent(intent, apiKey) === 'fetchModels') {
      // 没填 key 时检查是否配了镜像，避免迷惑性报错
      if (!apiKey && mirrors.length === 0) {
        return c.json<ApiResponse>({
          success: true,
          data: { success: false, statusCode: 0, message: '请先填写 API Key 或配置 OPENCODE_MIRRORS_URL 环境变量' },
        })
      }
      const result = await fetchOpenCodeModels(url, [{ key: apiKey, enabled: true }], mirrors)
      return c.json<ApiResponse>({
        success: true,
        data: {
          success: result.success,
          statusCode: result.statusCode || 0,
          message: result.message,
          data: result.data,
        },
      })
    }
    // P1-3 单 key 诊断：先用该 key 直连官方拉实时模型列表，再拿列表里的免费档模型
    // 发一次最小推理请求并分类。**不能用后台配置里存的模型**——配置可能停留在已下架的
    // id 上，会把「模型下架」误报成「key 有问题」。
    const diag = await diagnoseOpenCodeKey(url, apiKey, model)
    return c.json<ApiResponse>({
      success: true,
      data: {
        success: diag.status === 'usable',
        statusCode: diag.httpStatus || 0,
        message: `[${diag.status}]${diag.model ? ` (model=${diag.model})` : ''} ${diag.message}（${diag.latencyMs}ms）`,
        keyStatus: diag.status,
        // 顺带把拉到的模型列表回给前端，测试密钥时也能刷新模型网格（与旧行为一致）
        data: diag.models ? { data: diag.models.map((id) => ({ id })) } : undefined,
      },
    })
  }

  // Cline：校验 refreshToken 是否有效，成功时一并返回实测可用模型列表
  if (providerId && isClineProvider(providerId)) {
    const result = await testClineRefreshToken(apiKey || '')
    // 探测本身可能触发上游轮换：若该 token 已在池里，立刻写回，否则旧值当场作废
    if (result.rotatedTo) {
      try {
        const provider = await getProvider(c.env, providerId)
        const keys = provider?.apiKeys || []
        if (keys.some((k) => k.key === (apiKey || '').trim())) {
          const apiKeys = keys.map((k) => (k.key === (apiKey || '').trim() ? { ...k, key: result.rotatedTo! } : k))
          await updateProvider(c.env, providerId, { apiKeys })
        }
      } catch (err) {
        console.error(`[cline-test] 轮换回写失败 ${providerId}：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return c.json<ApiResponse>({
      success: true,
      data: {
        success: result.success,
        statusCode: result.statusCode || 0,
        message: result.message,
        email: result.email || '',
        // 这里是「测这条 refreshToken 是否有效」，**不回模型列表**：
        // 面板的 testKeyRow 会用返回的 data 渲染模型网格，把模型列表塞进来会让
        // 「测试」按钮顺手改模型列表（2026-10-02 反馈）。要模型列表请用「获取模型」。
      },
    })
  }

  // Kuku uses a browser Cookie credential and has no OpenAI-compatible /models endpoint.
  // Validate the selected credential through userreport without logging its contents.
  // 按 providerId / kuku 域名判定的 isKukuRequest 不依赖已持久化的提供商，
  // 保证在「新增表单直接点测试」的未保存场景也能走 Kuku 适配器，而不是落到通用 GET /models 404。
  if (isKukuRequest(providerId, url)) {
    const probe = await probeKukuNetwork({
      baseUrl: url,
      apiKeys: [{ key: apiKey, enabled: true }],
    } as Provider)
    return c.json<ApiResponse>({
      success: true,
      data: {
        success: probe.ok,
        statusCode: probe.status ?? (probe.ok ? 200 : 0),
        message: probe.message,
      },
    })
  }

  // CNB：CSRF 凭证连通性测试（免 Key）
  if (cnbProvider) {
    const result = await testCnbConnection(c.env, cnbProvider)
    return c.json<ApiResponse>({
      success: true,
      data: {
        success: result.success,
        statusCode: result.statusCode || 0,
        message: result.message,
        data: result.data,
      },
    })
  }

  // Cloudflare Workers AI：OpenAI 兼容端点不支持 GET /models，
  // 改走原生模型搜索接口（同一 Bearer token），既能测试连通性也能拉取模型列表。
  if (providerId === 'cloudflare-ai') {
    const resolvedUrl = resolveProviderBaseUrl(c.env, url)
    if (!resolvedUrl) {
      return c.json<ApiResponse>({ success: false, message: 'baseUrl 含 {CF_ACCOUNT_ID} 占位符，但环境变量 CF_ACCOUNT_ID 未配置' }, 400)
    }
    // baseUrl: .../accounts/{ACCOUNT_ID}/ai/v1 → 原生搜索接口 .../ai/models/search
    const searchUrl = resolvedUrl.replace(/\/ai\/v1\/?$/, '/ai/models/search?per_page=100')
    try {
      const response = await fetch(searchUrl, {
        method: 'GET', headers: { 'Authorization': `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000),
      })
      let errBody = ''
      if (response.ok) {
        const body = (await response.json()) as { result?: Array<{ name?: string; id?: string }> }
        const models = (body.result || [])
          .map((m) => ({ id: m.name || m.id || '' }))
          .filter((m) => !!m.id)
        return c.json<ApiResponse>({
          success: true,
          data: { success: true, statusCode: 200, data: { data: models }, message: '' },
        })
      }
      try {
        const raw = await response.text()
        errBody = raw.substring(0, 1000)
        await writeLog(c.env, 'error', `[test-key] ${searchUrl} → ${response.status}`, errBody)
      } catch { /* ignore */ }
      return c.json<ApiResponse>({
        success: true,
        data: { success: false, statusCode: response.status, message: `HTTP ${response.status}: ${errBody}` },
      })
    } catch (err) {
      return c.json<ApiResponse>({
        success: true,
        data: { success: false, statusCode: 0, message: (err as Error).message || '连接失败' },
      })
    }
  }

  // 商汤日日新（SenseNova）：模型列表统一在 https://token.sensenova.cn/v1/models。
  // OpenAI 配置 baseUrl 已带 /v1（拼 /models 正确）；Anthropic 配置 baseUrl 为根域
  // https://token.sensenova.cn（无 /v1），直接拼 /models 会 404。这里统一从 origin 拼 /v1/models。
  // 鉴权 OpenAI 与 Anthropic 共用同一 API Key，均以 Authorization: Bearer 传递。
  if (providerId === 'sensenova' || /token\.sensenova\.cn/.test(url)) {
    let origin = ''
    try { origin = new URL(url).origin } catch { /* ignore */ }
    if (!origin) origin = 'https://token.sensenova.cn'
    const modelsUrl = `${origin}/v1/models`
    try {
      const response = await fetch(modelsUrl, {
        method: 'GET',
        headers: applyUpstreamHeaders({ 'Authorization': `Bearer ${apiKey}` }, outbound.value),
        signal: AbortSignal.timeout(15000),
      })
      let errBody = ''
      if (response.ok) {
        const body = await response.json().catch(() => null)
        const models = parseModelList(body)
        return c.json<ApiResponse>({
          success: true,
          data: { success: true, statusCode: 200, data: { data: models }, message: '' },
        })
      }
      try {
        const raw = await response.text()
        errBody = raw.substring(0, 1000)
        await writeLog(c.env, 'error', `[test-key] ${modelsUrl} → ${response.status}`, errBody)
      } catch { /* ignore */ }
      return c.json<ApiResponse>({
        success: true,
        data: { success: false, statusCode: response.status, message: `HTTP ${response.status}: ${errBody}` },
      })
    } catch (err) {
      return c.json<ApiResponse>({
        success: true,
        data: { success: false, statusCode: 0, message: (err as Error).message || '连接失败' },
      })
    }
  }

  const resolvedUrl = resolveProviderBaseUrl(c.env, url)
  if (!resolvedUrl) {
    return c.json<ApiResponse>({ success: false, message: 'baseUrl 含 {CF_ACCOUNT_ID} 占位符，但环境变量 CF_ACCOUNT_ID 未配置' }, 400)
  }
  const cleanBase = resolvedUrl.replace(/\/$/, '')
  try {
    const response = await fetch(`${cleanBase}/models`, {
      method: 'GET',
      headers: applyUpstreamHeaders({ 'Authorization': `Bearer ${apiKey}` }, outbound.value),
      signal: AbortSignal.timeout(15000),
    })

    let data: unknown = null
    let errBody = ''
    if (response.ok) {
      try { data = await response.json() } catch { /* ignore */ }
    } else {
      // 读取上游错误体，写入日志便于排查（如 400/401 的具体原因）
      try {
        const raw = await response.text()
        errBody = raw.substring(0, 1000)
        await writeLog(c.env, 'error', `[test-key] ${cleanBase}/models → ${response.status}`, errBody)
      } catch { /* ignore */ }
    }

    return c.json<ApiResponse>({
      success: true,
      data: {
        success: response.ok,
        statusCode: response.status,
        data,
        message: response.ok ? '' : `HTTP ${response.status}: ${errBody}`,
      },
    })
  } catch (err) {
    return c.json<ApiResponse>({
      success: true,
      data: { success: false, statusCode: 0, message: (err as Error).message || '连接失败' },
    })
  }
}

export async function handleTestModelNew(c: Context<AppEnv>) {
  const { url, apiKey, apiType, model, providerId, upstreamUserAgent: rawUserAgent, upstreamHeaders: rawHeaders } = await readStrictJSONLimited<{
    url: string
    apiKey: string
    apiType?: string
    model: string
    providerId?: string
    /** 出站 UA 覆写；新建表单尚未保存时由前端带上，缺省回落到落库值 */
    upstreamUserAgent?: string
    /** 出站请求头覆写表；同上，未保存时以表单当前值为准 */
    upstreamHeaders?: Record<string, string>
  }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  // 落库 provider 读一次：CNB 适配器判定与出站头解析共用
  const storedProvider = providerId ? await getProvider(c.env, providerId) : null
  const outbound = probeOutbound(storedProvider, rawUserAgent, rawHeaders)
  if (!outbound.ok) {
    return c.json<ApiResponse>({ success: false, message: outbound.message }, 400)
  }
  if (!url || !model || (!apiKey && !(isOpenCodeProvider(providerId || '') || (providerId && isCnbProvider({ id: providerId } as Provider))))) {
    return c.json<ApiResponse>({ success: false, message: 'url、apiKey、model 为必填项' }, 400)
  }
  if (!isSafeHttpUrl(url)) {
    return c.json<ApiResponse>({ success: false, message: 'url 必须是合法的 http/https 公网地址' }, 400)
  }

  // Kuku uses a private Cookie-authenticated workflow. Its public host does not
  // expose OpenAI-compatible /models or /chat/completions endpoints, so model
  // testing must execute the provider adapter's minimal real chat request.
  // 同样按 isKukuRequest 判定，未持久化提供商也能测。
  if (isKukuRequest(providerId, url)) {
    const result = await testKukuModel({
      baseUrl: url,
      apiKeys: [{ key: apiKey, enabled: true }],
    } as Provider, model)
    return c.json<ApiResponse>({ success: true, data: result })
  }

  if (providerId && isOpenCodeProvider(providerId)) {
    const apiKeys = apiKey ? [{ key: apiKey, enabled: true }] : []
    const result = await testOpenCodeModel(url, apiKeys, model, resolveOpenCodeUrls(c.env))
    return c.json<ApiResponse>({
      success: true,
      data: { success: result.success, statusCode: result.statusCode || 0, message: result.message },
    })
  }

  // Cline：用 refreshToken 发送最小请求测试模型可用性
  if (providerId && isClineProvider(providerId)) {
    const tokens = apiKey ? apiKey.split('\n').filter(Boolean) : []
    const result = await testClineChat(tokens, model)
    return c.json<ApiResponse>({
      success: true,
      data: { success: result.success, statusCode: result.statusCode || 0, message: result.message },
    })
  }

  // CNB：CSRF 凭证 + 最小 chat 请求测试模型可用性（完整链路）
  if (storedProvider && isCnbProvider(storedProvider)) {
    const result = await testCnbConnection(c.env, storedProvider, model)
    return c.json<ApiResponse>({
      success: true,
      data: { success: result.success, statusCode: result.statusCode || 0, message: result.message, data: result.data },
    })
  }

  const resolvedUrl = resolveProviderBaseUrl(c.env, url)
  if (!resolvedUrl) {
    return c.json<ApiResponse>({ success: false, message: 'baseUrl 含 {CF_ACCOUNT_ID} 占位符，但环境变量 CF_ACCOUNT_ID 未配置' }, 400)
  }
  const cleanBase = resolvedUrl.replace(/\/$/, '')
  // aigateway 内部始终用 OpenAI chat/completions 格式与上游通信
  const endpoint = 'chat/completions'

  try {
    const response = await fetch(`${cleanBase}/${endpoint}`, {
      method: 'POST',
      headers: applyUpstreamHeaders({ 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` }, outbound.value),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(15000),
    })

    let errBody = ''
    if (!response.ok) {
      // 读取上游错误体并写日志，便于排查 4xx/5xx 具体原因
      try {
        const raw = await response.text()
        errBody = raw.substring(0, 1000)
        await writeLog(c.env, 'error', `[test-model] ${cleanBase}/${endpoint} model=${model} → ${response.status}`, errBody)
      } catch { /* ignore */ }
    }

    return c.json<ApiResponse>({
      success: true,
      data: {
        success: response.ok,
        statusCode: response.status,
        message: response.ok ? '' : `HTTP ${response.status}: ${errBody}`,
      },
    })
  } catch (err) {
    return c.json<ApiResponse>({
      success: true,
      data: { success: false, statusCode: 0, message: (err as Error).message || '连接失败' },
    })
  }
}

// ===== MCP Server 管理（MCP 聚合网关） =====

/** 校验并归一化 httpHeaders：必须为普通对象，值统一转为字符串；非法返回 null */
function normalizeHttpHeaders(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = String(v)
  }
  return out
}

interface McpInputValidation {
  ok: boolean
  message?: string
  /** 失败是否为名称冲突（用于区分 409 / 400） */
  isDup?: boolean
}

/** 校验单个 MCP 输入，供单条新增与批量新增复用 */
function validateMcpInput(raw: Partial<McpServer> | undefined | null, takenNames: Set<string>): McpInputValidation {
  if (!raw || !raw.name || !raw.url) return { ok: false, message: 'name、url 为必填项' }
  if (!isSafeHttpUrl(raw.url)) return { ok: false, message: 'url 必须是合法的 http/https 公网地址' }
  if (normalizeHttpHeaders(raw.httpHeaders) === null) {
    return { ok: false, message: 'httpHeaders 必须是普通对象（如 {"Authorization":"Bearer xxx"}）' }
  }
  if (takenNames.has(raw.name)) return { ok: false, message: `MCP 名称 "${raw.name}" 已存在`, isDup: true }
  return { ok: true }
}

/** 根据校验结果构造 McpServer 记录 */
function buildMcpRecord(raw: Partial<McpServer>, now: string): McpServer {
  return {
    id: raw.id || crypto.randomUUID(),
    name: raw.name as string,
    url: (raw.url as string).replace(/\/$/, ''),
    httpHeaders: normalizeHttpHeaders(raw.httpHeaders) ?? {},
    enabled: raw.enabled !== undefined ? raw.enabled : true,
    createdAt: now,
    updatedAt: now,
  }
}

/** 校验 uni-model 候选模型列表：必须为数组、元素为非空字符串；非法的过滤并返回 */
function normalizeUnimodelModels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
}

export async function handleGetMcps(c: Context<AppEnv>) {
  const mcps = await getMcps(c.env)
  return c.json<ApiResponse<McpServer[]>>({ success: true, data: mcps })
}

export async function handleCreateMcp(c: Context<AppEnv>) {
  const body = await readStrictJSONLimited<Partial<McpServer>>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const mcps = await getMcps(c.env)
  const v = validateMcpInput(body, new Set(mcps.map((m) => m.name)))
  if (!v.ok) {
    return c.json<ApiResponse>({ success: false, message: v.message as string }, v.isDup ? 409 : 400)
  }

  const now = new Date().toISOString()
  const mcp = buildMcpRecord(body, now)
  await addMcp(c.env, mcp)
  return c.json<ApiResponse<McpServer>>({ success: true, data: mcp }, 201)
}

/**
 * 批量注册 MCP Server。请求体可为数组或 { mcps: [...] }，最多 200 个。
 * 逐个校验，非法项跳过并在 errors 中说明；已创建的整批一次性写入 KV。
 */
export async function handleMcpsBatch(c: Context<AppEnv>) {
  const rawBody = await readStrictJSONLimited<Array<Partial<McpServer>> | { mcps?: Array<Partial<McpServer>> }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const items = Array.isArray(rawBody) ? rawBody : rawBody?.mcps
  if (!Array.isArray(items) || items.length === 0) {
    return c.json<ApiResponse>({ success: false, message: '请求体必须是非空数组（或 { mcps: [...] }）' }, 400)
  }
  if (items.length > 200) {
    return c.json<ApiResponse>({ success: false, message: '单次批量最多 200 个' }, 400)
  }

  const now = new Date().toISOString()
  const existing = await getMcps(c.env)
  const takenNames = new Set(existing.map((m) => m.name))
  const created: McpServer[] = []
  const errors: Array<{ name?: string; error: string }> = []

  for (const raw of items) {
    const v = validateMcpInput(raw, takenNames)
    if (!v.ok) {
      errors.push({ name: raw?.name, error: v.message as string })
      continue
    }
    const mcp = buildMcpRecord(raw, now)
    takenNames.add(mcp.name)
    created.push(mcp)
  }

  if (created.length > 0) await setMcps(c.env, [...existing, ...created])
  return c.json<ApiResponse>({ success: true, data: { created: created.length, failed: errors } })
}

/** MCP 健康检查（管理后台用）：逐个探测已配置 MCP 的可达性与工具数 */
export async function handleMcpHealthAdmin(c: Context<AppEnv>) {
  const servers = await probeMcpServers(c.env)
  const active = servers.filter((s) => s.status === 'ok')
  const enabledCount = servers.filter((s) => s.enabled).length
  return c.json<ApiResponse>({
    success: true,
    data: {
      healthy: enabledCount > 0 && active.length === enabledCount,
      total: servers.length,
      enabled: enabledCount,
      healthyCount: active.length,
      servers,
    },
  })
}

export async function handleUpdateMcp(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<Partial<McpServer>>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)

  const updates: Partial<McpServer> = {}
  if (body.name !== undefined) {
    if (!body.name) return c.json<ApiResponse>({ success: false, message: 'name 不能为空' }, 400)
    const mcps = await getMcps(c.env)
    if (mcps.some((m) => m.name === body.name && m.id !== id)) {
      return c.json<ApiResponse>({ success: false, message: `MCP 名称 "${body.name}" 已存在` }, 409)
    }
    updates.name = body.name
  }
  if (body.url !== undefined) {
    if (!isSafeHttpUrl(body.url)) {
      return c.json<ApiResponse>({ success: false, message: 'url 必须是合法的 http/https 公网地址' }, 400)
    }
    updates.url = body.url.replace(/\/$/, '')
  }
  if (body.httpHeaders !== undefined) {
    const httpHeaders = normalizeHttpHeaders(body.httpHeaders)
    if (!httpHeaders) return c.json<ApiResponse>({ success: false, message: 'httpHeaders 必须是普通对象' }, 400)
    updates.httpHeaders = httpHeaders
  }
  if (body.enabled !== undefined) updates.enabled = body.enabled

  const updated = await updateMcp(c.env, id, updates)
  if (!updated) return c.json<ApiResponse>({ success: false, message: 'MCP 不存在' }, 404)
  return c.json<ApiResponse<McpServer>>({ success: true, data: updated })
}

export async function handleDeleteMcp(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const deleted = await deleteMcp(c.env, id)
  if (!deleted) return c.json<ApiResponse>({ success: false, message: 'MCP 不存在' }, 404)
  return c.json<ApiResponse>({ success: true })
}

// ===== 联合模型（uni-model）管理 =====

export async function handleGetUnimodels(c: Context<AppEnv>) {
  const unimodels = await getUnimodels(c.env)
  return c.json<ApiResponse<UniModel[]>>({ success: true, data: unimodels })
}

export async function handleCreateUnimodel(c: Context<AppEnv>) {
  const body = await readStrictJSONLimited<Partial<UniModel>>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  if (!body.name) {
    return c.json<ApiResponse>({ success: false, message: 'name 为必填项' }, 400)
  }
  const models = normalizeUnimodelModels(body.models)
  if (models.length === 0) {
    return c.json<ApiResponse>({ success: false, message: 'models 必须是非空数组（元素为 providerId/modelId）' }, 400)
  }

  const unimodels = await getUnimodels(c.env)
  if (unimodels.some((u) => u.name === body.name)) {
    return c.json<ApiResponse>({ success: false, message: `联合模型名称 "${body.name}" 已存在` }, 409)
  }

  const now = new Date().toISOString()
  const unimodel: UniModel = {
    id: body.id || crypto.randomUUID(),
    name: body.name,
    models,
    enabled: body.enabled !== undefined ? body.enabled : true,
    createdAt: now,
    updatedAt: now,
  }
  await addUnimodel(c.env, unimodel)
  return c.json<ApiResponse<UniModel>>({ success: true, data: unimodel }, 201)
}

export async function handleUpdateUnimodel(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<Partial<UniModel>>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)

  const updates: Partial<UniModel> = {}
  if (body.name !== undefined) {
    if (!body.name) return c.json<ApiResponse>({ success: false, message: 'name 不能为空' }, 400)
    const unimodels = await getUnimodels(c.env)
    if (unimodels.some((u) => u.name === body.name && u.id !== id)) {
      return c.json<ApiResponse>({ success: false, message: `联合模型名称 "${body.name}" 已存在` }, 409)
    }
    updates.name = body.name
  }
  if (body.models !== undefined) {
    const models = normalizeUnimodelModels(body.models)
    if (models.length === 0) {
      return c.json<ApiResponse>({ success: false, message: 'models 必须是非空数组（元素为 providerId/modelId）' }, 400)
    }
    updates.models = models
  }
  if (body.enabled !== undefined) updates.enabled = body.enabled

  const updated = await updateUnimodel(c.env, id, updates)
  if (!updated) return c.json<ApiResponse>({ success: false, message: '联合模型不存在' }, 404)
  return c.json<ApiResponse<UniModel>>({ success: true, data: updated })
}

export async function handleDeleteUnimodel(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const deleted = await deleteUnimodel(c.env, id)
  if (!deleted) return c.json<ApiResponse>({ success: false, message: '联合模型不存在' }, 404)
  return c.json<ApiResponse>({ success: true })
}

// ===== 内存缓存管理（P4）=====

export async function handleGetCache(c: Context<AppEnv>) {
  return c.json<ApiResponse<CacheEntryView[]>>({ success: true, data: getCacheEntries() })
}

export async function handleDeleteCache(c: Context<AppEnv>) {
  const key = c.req.param('key')
  if (!key) return c.json<ApiResponse>({ success: false, message: '缺少 key 参数' }, 400)
  const deleted = deleteCacheEntry(decodeURIComponent(key))
  if (!deleted) return c.json<ApiResponse>({ success: false, message: `缓存项 "${key}" 不存在` }, 404)
  return c.json<ApiResponse>({ success: true, message: `已清除缓存 "${key}"` })
}

export async function handleClearCache(c: Context<AppEnv>) {
  const { cleared, total } = clearCache()
  return c.json<ApiResponse>({ success: true, message: `已清空缓存（${cleared}/${total}）`, data: { cleared, total } })
}

// ===== 转发 Key 管理 =====

export async function handleGetProxyKeys(c: Context<AppEnv>) {
  const keys = await getProxyKeys(c.env)
  const maskedKeys = keys.map((k) => ({
    ...k,
    key: k.key.length > 12
      ? k.key.substring(0, 8) + '****' + k.key.substring(k.key.length - 4)
      : k.key,
  }))
  return c.json<ApiResponse>({ success: true, data: maskedKeys })
}

export async function handleCreateProxyKey(c: Context<AppEnv>) {
  const body = await readStrictJSONLimited<CreateProxyKeyRequest>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const id = crypto.randomUUID()
  const randomPart = crypto.randomUUID().replace(/-/g, '')
  const key = `${PROXY_KEY_PREFIX}${randomPart}`

  // 计算过期时间：自定义天数 > 自定义小时数 > 预设选项 > 永久
  let expiresAt: string | null = null
  let ttlSeconds = 0

  if (typeof body.expiresInDays === 'number' && body.expiresInDays > 0) {
    ttlSeconds = body.expiresInDays * 24 * 60 * 60
  } else if (typeof body.expiresInHours === 'number' && body.expiresInHours > 0) {
    ttlSeconds = body.expiresInHours * 60 * 60
  } else if (body.expiresIn && body.expiresIn !== 'forever') {
    const ttl = EXPIRY_OPTIONS[body.expiresIn]
    if (ttl) ttlSeconds = ttl
  }

  if (ttlSeconds > 0) {
    expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString()
  }

  const proxyKey = {
    id,
    key,
    name: body.name || `Key-${new Date().toLocaleDateString()}`,
    enabled: true,
    createdAt: new Date().toISOString(),
    expiresAt,
  }

  await addProxyKey(c.env, proxyKey)
  return c.json<ApiResponse>({
    success: true,
    data: proxyKey,
    message: '请立即保存此 Key，关闭后将不再显示',
  }, 201)
}

export async function handleDeleteProxyKey(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const deleted = await deleteProxyKey(c.env, id)
  if (!deleted) {
    return c.json<ApiResponse>({ success: false, message: '转发 Key 不存在' }, 404)
  }
  return c.json<ApiResponse>({ success: true, message: '转发 Key 已删除' })
}

export async function handleUpdateProxyKey(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<{
    enabled?: boolean
    allowedModels?: string[]
    expiresIn?: string
    expiresInDays?: number
    expiresInHours?: number
  }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const updates: Partial<import('./types').ProxyKey> = {}
  if (body.enabled !== undefined) updates.enabled = body.enabled
  if (body.allowedModels !== undefined) updates.allowedModels = body.allowedModels
  // 续期/修改过期时间：传了任一有效期字段时重算 expiresAt。
  // 语义为「从当前时间起重新计算新有效期」——已过期的 Key 也能直接续期恢复，
  // 无需删掉重加（新增会生成全新的 Key 字符串，客户端配置全要改）。
  // 优先级：自定义天数 > 自定义小时数 > 预设选项；'forever' 或全部无效 → 永久有效。
  if (body.expiresIn !== undefined || body.expiresInDays !== undefined || body.expiresInHours !== undefined) {
    let ttlSeconds = 0
    if (typeof body.expiresInDays === 'number' && body.expiresInDays > 0) {
      ttlSeconds = body.expiresInDays * 24 * 60 * 60
    } else if (typeof body.expiresInHours === 'number' && body.expiresInHours > 0) {
      ttlSeconds = body.expiresInHours * 60 * 60
    } else if (body.expiresIn && body.expiresIn !== 'forever') {
      const ttl = EXPIRY_OPTIONS[body.expiresIn]
      if (ttl) ttlSeconds = ttl
    }
    updates.expiresAt = ttlSeconds > 0 ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null
  }
  const updated = await updateProxyKey(c.env, id, updates)
  if (!updated) {
    return c.json<ApiResponse>({ success: false, message: '转发 Key 不存在' }, 404)
  }
  return c.json<ApiResponse>({ success: true, data: updated })
}

// ===== OAuth 设备码管理 =====

/** 查询某 OAuth 提供商的连接状态（token 是否存在/过期时间；池提供商额外返回账号池状态） */
export async function handleOAuthStatus(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (provider.authType !== 'oauth-device') {
    return c.json<ApiResponse>({ success: false, message: '该提供商未启用 OAuth 认证' }, 400)
  }

  const token = await readOauthToken(c.env, id)
  const data: Record<string, unknown> = {
    connected: !!token,
    expiresAt: token?.expires_at ?? null,
    updatedAt: token?.updated_at ?? null,
    // 只暴露是否有 Cookie，绝不返回 Cookie 片段（会话凭据）
    hasCookies: !!(token?.cookies),
    email: token?.email ?? null,
    projectId: token?.projectId ?? null,
    // M365：账号标识（来自 access_token JWT，非敏感凭据）
    oid: token?.oid ?? null,
    tid: token?.tid ?? null,
  }
  // M365：token 存于账号池（oauth:token:{id}:pool）。旧实现只取最久未用的首个账号，
  // 易误导（最久未用的账号往往已失效）。改为列出全部账号及其健康状态。
  if (isM365Provider(provider)) {
    const infos = await getM365AccountInfos(c.env, id)
    const accounts = []
    for (const info of infos) {
      const oid = info.oid || ''
      const available = info.connected ? (oid ? await isAccountAvailable(c.env, oid) : false) : false
      const cooldownSeconds = info.connected ? (oid ? await accountCooldownSeconds(c.env, oid) : 0) : 0
      accounts.push({
        connected: info.connected ?? false,
        email: info.email ?? null,
        oid: oid || null,
        tid: info.tid ?? null,
        tokenExpiresAt: info.expiresAt ?? null,
        available,
        cooldownSeconds,
        healthy: available && cooldownSeconds === 0,
      })
    }
    const first = infos[0] || null
    data.connected = first ? first.connected : false
    data.expiresAt = first?.expiresAt ?? null
    data.email = first?.email ?? null
    data.oid = first?.oid ?? null
    data.tid = first?.tid ?? null
    data.updatedAt = null
    data.hasCookies = false
    data.accountCount = infos.length
    data.accounts = accounts
  }
  // WorkBuddy 多账号池：返回池账号状态（脱敏）供面板展示
  if (isOAuthPoolProvider(provider)) {
    try { await seedOauthPoolFromSingle(c.env, id) } catch { /* ignore */ }
    const wbPool = await listOauthPoolStatus(c.env, id)
    // 在途观测（2026-12-15）：单号并发上限（默认 3，global 域可单独配）是挑号的**静默排除**条件——
    // 池里只剩 1 个可用号时，并发一高整池就 503，而面板全绿看不出原因。这里把当前在途数
    // 与生效上限一并下发，面板按「在途 N/上限」显示。运行态内存值（跨 isolate 各自记账），仅作观测。
    const poolSnapshot = await readOauthPool(c.env, id)
    data.pool = wbPool.map((row) => {
      const uid = String(row.uid || '')
      const acc = poolSnapshot.find((x) => x.uid === uid)
      const realm = acc?.token?.access_token ? detectTokenRealm(acc.token.access_token) : null
      const limit = resolveMaxInFlight(provider)
      const limitGlobal = resolveMaxInFlightGlobal(provider)
      return {
        ...row,
        inFlight: inFlightOf(id, uid),
        inFlightLimit: realm === 'global' && limitGlobal > 0 ? limitGlobal : limit,
      }
    })
    data.preferUid = provider.preferOauthUid || ''
  }
  // QoderWork 多账号池：返回池账号状态（脱敏）供面板展示
  if (isQoderFlow(provider)) {
    try { await seedQoderPoolFromSingle(c.env, id) } catch { /* ignore */ }
    // ?credits=1：面板「刷新账号池」顺便探一次额度（Qoder 的额度只有签到会拉，
    // 不探的话「额度包明细 / 到期天数」最多滞后一天，挑号依据也就可能是昨天的）。
    // 显式参数而不是默认行为：这是 N 次真实上游请求，其他调用方（脚本/探活）不该被动付这个代价。
    if (c.req.query('credits') === '1') {
      const { probeQoderPoolQuota } = await import('./qoder/probe')
      try {
        data.quotaProbe = await probeQoderPoolQuota(c.env, provider)
      } catch (e) {
        // 探测失败不能让整个状态查询失败——面板至少还要能显示池状态
        data.quotaProbe = { error: (e as Error).message || '额度探测失败' }
      }
    }
    const qpool = await listQoderPoolStatus(c.env, id)
    data.pool = qpool
    data.connected = qpool.length > 0
    data.accountCount = qpool.length
    // 首选账号（面板下拉框）：Qoder 池的首选与 WorkBuddy 池同机制同字段，
    // 由 handleOAuthPoolSetPrefer 写入，挑号时作为客户端 X-Qoder-Account 之后的兜底。
    // 重新读一次而不是用上面的 provider：额度探测可能刚把「兜底 uid」归正成权威 uid
    // 并同步迁移了 preferOauthUid（见 qoder/identity.ts），沿用旧值会让面板下拉框
    // 悄悄弹回「自动挑选」，看不出发生了迁移。provider 列表有内存缓存，这次读几乎不花钱。
    data.preferUid = (await getProvider(c.env, id))?.preferOauthUid || ''
  }
  return c.json<ApiResponse>({ success: true, data })
}

/** 删除 WorkBuddy / Qoder 池内指定 uid 账号。 */
export async function handleOAuthPoolRemove(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const isQoder = isQoderFlow(provider)
  if (!isOAuthPoolProvider(provider) && !isQoder) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是多账号池模式' }, 400)
  }
  const body = await readOptionalJSONLimited<{ uid?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const uid = String(body?.uid || '').trim()
  if (!uid) return c.json<ApiResponse>({ success: false, message: '缺少 uid 参数' }, 400)
  const removed = isQoder
    ? await removeQoderAccount(c.env, id, uid)
    : await removeOauthAccount(c.env, id, uid)
  if (!removed) return c.json<ApiResponse>({ success: false, message: '账号不存在' }, 404)
  return c.json<ApiResponse>({ success: true, message: '已从账号池删除 ' + uid })
}

/**
 * POST /admin/api/oauth/:id/pool/toggle：人工启用/禁用池内账号。
 *
 * WorkBuddy（国内 `codebuddy.cn` / 国际 `workbuddy.ai`）与 Qoder 共用本端点：两者都是
 * 「一个 provider 一个账号池」的同一形态（见 handleOAuthPoolRemove 的 isQoderFlow 分流）。
 *
 * 与「移除」的分工：禁用是**可逆暂停**（保留凭证、额度与昵称，只是不再被挑号），移除才是删除。
 * 写的是顶层 `enabled`（人工决定），面板刷新、签到解冻、token 刷新都不会覆盖它；
 * 恢复只能再点一次「启用」——这正是「我自己停掉的号不会被自动流程偷偷放回来」的保证。
 */
export async function handleOAuthPoolToggle(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const isQoder = isQoderFlow(provider)
  if (!isOAuthPoolProvider(provider) && !isQoder) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是多账号池模式' }, 400)
  }
  const body = await readOptionalJSONLimited<{ uid?: string; enabled?: boolean }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const uid = String(body?.uid || '').trim()
  if (!uid) return c.json<ApiResponse>({ success: false, message: '缺少 uid 参数' }, 400)
  // enabled 必须显式给 boolean：缺省按 true 处理的话，一个手滑的空 body 就会把账号「启用」，
  // 与禁用/启用对称、且失败安全的语义不符（停用是保守方向，恢复必须是有意为之）。
  if (typeof body?.enabled !== 'boolean') {
    return c.json<ApiResponse>({ success: false, message: '缺少 enabled 参数（true=启用 / false=禁用）' }, 400)
  }
  const ok = isQoder
    ? await setQoderAccountEnabled(c.env, id, uid, body.enabled)
    : await setOauthAccountEnabled(c.env, id, uid, body.enabled)
  if (!ok) return c.json<ApiResponse>({ success: false, message: '账号不存在' }, 404)
  return c.json<ApiResponse>({ success: true, message: (body.enabled ? '已启用 ' : '已禁用 ') + uid })
}

/** POST /admin/api/oauth/:id/pool/prefer：设置首选账号（面板下拉框指定，留空则恢复自动挑选）。 */
export async function handleOAuthPoolSetPrefer(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const isQoder = isQoderFlow(provider)
  if (!isOAuthPoolProvider(provider) && !isQoder) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是多账号池模式' }, 400)
  }
  const body = await readOptionalJSONLimited<{ uid?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const uid = String(body?.uid || '').trim()
  // 校验 uid 必须是池内账号，防止乱填。
  // 两个池的 KV 是分开的（oauth:pool: / qoder:pool:）：拿错池校验会让 Qoder 面板的
  // 每一次「指定」都返回「账号不存在」——功能看起来在、实际永远用不了。
  if (uid) {
    const uids = (isQoder
      ? await listQoderPoolStatus(c.env, id)
      : await listOauthPoolStatus(c.env, id)
    ).map(a => String(a.uid))
    if (!uids.includes(uid)) return c.json<ApiResponse>({ success: false, message: '账号不存在' }, 400)
  }
  await updateProvider(c.env, id, { preferOauthUid: uid || undefined })
  return c.json<ApiResponse>({ success: true, message: uid ? '已指定首选账号 ' + uid : '已恢复自动挑选' })
}

/** GET /admin/api/oauth/:id/pool/export：导出账号池完整凭证与 Token。
 *  支持 query param ?uid=... 过滤单账号，?download=1 直接下发 JSON 附件。
 *  输出数据同时兼容 scripts/workbuddy/ 脚本库读取与外部调用。
 */
export async function handleOAuthPoolExport(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)

  const isQoder = isQoderFlow(provider)
  const isWb = isOAuthPoolProvider(provider)

  let rawList: Array<{ uid: string; nickname?: string; token?: OAuthTokenState }> = []

  if (isWb) {
    try { await seedOauthPoolFromSingle(c.env, id) } catch { /* ignore */ }
    const pool = await readOauthPool(c.env, id)
    for (const a of pool) {
      rawList.push({ uid: a.uid, nickname: a.nickname, token: a.token })
    }
  } else if (isQoder) {
    try { await seedQoderPoolFromSingle(c.env, id) } catch { /* ignore */ }
    const pool = await readQoderPool(c.env, id)
    for (const a of pool) {
      rawList.push({ uid: a.uid, nickname: a.nickname, token: a.token })
    }
  }

  // 若池为空，回退尝试读取单 token
  if (rawList.length === 0) {
    const single = await readOauthToken(c.env, id)
    if (single) {
      rawList.push({
        uid: single.uid || id,
        nickname: single.email || single.uid || id,
        token: single,
      })
    }
  }

  const reqUid = c.req.query('uid')?.trim()
  if (reqUid) {
    rawList = rawList.filter(x => x.uid === reqUid)
    if (rawList.length === 0) {
      return c.json<ApiResponse>({ success: false, message: '未找到指定 UID 的账号凭证' }, 404)
    }
  }

  const exported = rawList.map(item => {
    const t = (item.token || {}) as OAuthTokenState
    const tokenStr = t.access_token || ''
    const domain = t.domain || ''
    return {
      uid: item.uid,
      nickname: item.nickname || item.uid,
      access_token: tokenStr,
      refresh_token: t.refresh_token || '',
      expires_at: t.expires_at || 0,
      domain,
      enterprise_id: t.enterprise_id || '',
      device_token: t.device_token || '',
      // workbuddy2api 格式
      auth: {
        accessToken: tokenStr,
        refreshToken: t.refresh_token || '',
        domain: domain,
      },
      account: {
        uid: item.uid,
        nickname: item.nickname || item.uid,
      },
      // ai-gateway 原始 token 结构
      token: t,
    }
  })

  if (c.req.query('download') === '1') {
    const filename = reqUid ? `workbuddy-${reqUid}.json` : `${id}-accounts.json`
    return new Response(JSON.stringify(reqUid && exported[0] ? exported[0] : exported, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  }

  return c.json<ApiResponse>({ success: true, data: exported })
}

/** GET /admin/api/oauth/:id/gemini-quota：Gemini（Antigravity 链路）账号额度（订阅档位 + 5h/周窗口 + 按模型剩余）。
 *  查询参数 force=1 跳过 5 分钟 KV 缓存强制刷新。 */
export async function handleGeminiQuota(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isGeminiProvider(provider)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 Gemini 授权码（Gemini CLI）模式' }, 400)
  }
  const force = c.req.query('force') === '1'
  const snapshot = await fetchGeminiQuota(c.env, provider, force)
  return c.json<ApiResponse>({ success: true, data: snapshot })
}

/** 发起 OAuth 设备码授权流程，返回授权链接与用户码 */
export async function handleOAuthConnect(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)

  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }

  const result = await startOauthDeviceFlow(c.env, id, provider.oauth)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 500)
  }
  return c.json<ApiResponse>({ success: true, data: result.device })
}

/** 轮询 OAuth 设备码授权结果 */
export async function handleOAuthPoll(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }

  const result = await pollOauthDeviceFlow(c.env, id, provider.oauth)
  return c.json<ApiResponse>({
    success: result.status === 'success',
    message: result.message,
    data: result.status === 'success' ? { connected: true } : { connected: false },
  })
}

/** 断开 OAuth 连接，删除 KV 中的 token（池提供商一并清空账号池） */
export async function handleOAuthDisconnect(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  await deleteOauthToken(c.env, id)
  // WorkBuddy 多账号池：断开即清空池内全部账号
  const p = await getProvider(c.env, id).catch(() => null)
  if (p && isOAuthPoolProvider(p)) {
    await c.env.KV.delete(OAUTH_POOL_KV_PREFIX + id).catch(() => {})
  }
  // M365：一并清理该提供商的会话绑定（云端对话随账号断开失效）
  if (p && isM365Provider(p)) {
    await c.env.KV.delete(`m365:sessions:${id}`).catch(() => {})
  }
  return c.json<ApiResponse>({ success: true, message: '已断开 OAuth 连接' })
}

/** 发起 Kuku 百度扫码登录：返回二维码图片地址（Kuku 无 OAuth，走 passport 扫码换取 Cookie）。 */
export async function handleKukuQrConnect(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const result = await startKukuQrLogin(c.env, id)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 500)
  }
  return c.json<ApiResponse>({ success: true, data: result.qr })
}

/** 轮询 Kuku 扫码结果；确认后自动把 Cookie 写入 provider.apiKeys（已保存时）。 */
export async function handleKukuQrPoll(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const result = await pollKukuQrLogin(c.env, id)
  return c.json<ApiResponse>({
    success: result.status === 'success',
    message: result.message,
    data: {
      connected: result.status === 'success',
      cookie: result.status === 'success' ? result.cookie : undefined,
    },
  })
}

/**
 * 提交 Gemini 授权回调 URL：用户在浏览器完成 Google 授权后，把地址栏的
 * 回调 URL（含 ?code=...&state=...）粘贴回后台，此处校验 state 并换 token。
 * 对应 startOauthGeminiFlow 生成的授权链接。
 */
export async function handleOAuthGeminiCallback(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }
  if (provider.oauth.flowType !== 'gemini') {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 Gemini 授权模式' }, 400)
  }

  const body = await readStrictJSONLimited<{ callbackUrl?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const callbackUrl = String(body?.callbackUrl || '').trim()
  if (!callbackUrl) {
    return c.json<ApiResponse>({ success: false, message: 'callbackUrl 为必填项' }, 400)
  }

  const result = await submitOauthGeminiCallback(c.env, id, provider.oauth, callbackUrl)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 400)
  }
  return c.json<ApiResponse>({
    success: true,
    message: result.message,
    data: { email: result.email, projectId: result.projectId },
  })
}

/**
 * 提交 M365 PKCE 授权回调：用户在浏览器完成微软授权后，把地址栏的回调 URL
 * （含 ?code=...&state=...）粘贴回后台，此处校验 state 并换 token。
 * 对应 startOauthDeviceFlow（flowType=m365-pkce）生成的授权链接。
 */
export async function handleOAuthM365Callback(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }
  if (provider.oauth.flowType !== 'm365-pkce') {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 M365 PKCE 授权模式' }, 400)
  }

  const body = await readStrictJSONLimited<{ callbackUrl?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const callbackUrl = String(body?.callbackUrl || '').trim()
  if (!callbackUrl) {
    return c.json<ApiResponse>({ success: false, message: 'callbackUrl 为必填项' }, 400)
  }

  const result = await submitOauthM365Callback(c.env, id, provider.oauth, callbackUrl)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 400)
  }
  return c.json<ApiResponse>({
    success: true,
    message: result.message,
    data: { email: result.email },
  })
}

/** M365 ROPC 登录：直接用企业订阅账号/密码换 token（flowType=m365-ropc） */
export async function handleOAuthM365ROPC(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }
  if (provider.oauth.flowType !== 'm365-ropc') {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 M365 ROPC 授权模式' }, 400)
  }

  const body = await readStrictJSONLimited<{ username?: string; password?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const username = String(body?.username || '').trim()
  const password = String(body?.password || '')
  if (!username || !password) {
    return c.json<ApiResponse>({ success: false, message: 'username 与 password 为必填项' }, 400)
  }

  const result = await submitOauthM365ROPC(c.env, id, provider.oauth, username, password)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 400)
  }
  return c.json<ApiResponse>({
    success: true,
    message: result.message,
    data: { email: result.email },
  })
}

/** Cline 一键授权：发起 WorkOS 设备码流程，返回授权链接与设备码（与原项目 cline_oauth.py 一致） */
export async function handleClineOAuthConnect(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商一键授权' }, 400)
  }
  const result = await startClineOAuth(c.env, id)
  if (!result.success) {
    return c.json<ApiResponse>({ success: false, message: result.message }, 500)
  }
  return c.json<ApiResponse>({ success: true, data: result.device })
}

/** Cline 一键授权：轮询 WorkOS 授权结果，成功后自动把 refreshToken 存入账号池 */
export async function handleClineOAuthPoll(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商一键授权' }, 400)
  }
  const result = await pollClineOAuth(c.env, provider)
  return c.json<ApiResponse>({
    success: result.status === 'success',
    message: result.message,
    data: result.status === 'success' ? { connected: true } : { connected: false },
  })
}

// ===== Cline 账号检测（refreshToken 有效性 + 关联账号） =====
//
// 每个 apiKey 就是一条 Cline 账号凭据。探测 = 对该 refreshToken 打一次
// POST /auth/refresh：能换到 accessToken 即有效，响应里的 data.userInfo.email
// 就是该 token 对应的账号。自动关联不到（上游没给 email / token 已失效）时，
// 面板留了手工填账号名的入口（label），两者都只是显示用，不参与鉴权。

/** label 归一化：仅去空白、限长 120；空串视为清除（undefined）。 */
export function normalizeApiKeyLabel(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, 120)
  return s ? s : undefined
}

/** 面板用掩码：只露末 4 位，绝不回传完整 refreshToken。口径与状态留档共用一处（account-state）。 */
const maskSecret = maskClineToken

/** 并发受限的 map，避免几十个账号同时打上游被限流。 */
async function mapWithLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

export interface ClineAccountRow {
  /** 对应 provider.apiKeys 的下标；面板按这个回填徽章与账号输入框。 */
  index: number
  /** 掩码后的 token，面板用它对号入座（不传完整 token）。 */
  masked: string
  enabled: boolean
  valid: boolean
  /** 上游返回的账号 email；上游没给时为空串。 */
  email: string
  /** 最终显示的账号名：已填的手工 label 优先，否则回落到自动关联到的 email。 */
  label: string
  /** 显示名来源：'manual' 手工填 | 'auto' 自动关联 | 'none' 未关联。 */
  labelSource: 'manual' | 'auto' | 'none'
  message: string
  /**
   * 该账号此刻是否处于冷却（额度耗尽 / 限流 / 凭据失效 / 推理空转）。
   *
   * 来源是**冷却发生时落下的 KV 留档**（见 cline/account-state.ts），不是面板当场的探测：
   * 探测只能证明 token 能不能换，证明不了账号有没有被流量打上冷却。
   */
  cooling: boolean
  /** 冷却分类；未冷却时为 null。面板用它决定徽章颜色。 */
  stateKind: ClineAccountStateKind | null
  /** 面板徽章文案（如「额度耗尽 · 冷却 52s」）；未冷却时为空串。文案由服务端生成，见 describeClineAccountState。 */
  stateLabel: string
  /** 徽章 tooltip：原因 + 模型 + 冷却截止时刻，并点明它不等于额度恢复时刻。 */
  stateTitle: string
}

/**
 * GET /admin/api/providers/:id/cline-account-states
 *
 * 只读冷却留档（KV），**不打上游**：面板展开 Cline 卡片时调用，让「额度耗尽被冷却」一眼可见，
 * 不必先点「检测全部账号」——那个动作会用每个 refreshToken 换一次 accessToken，属于有副作用的探测，
 * 不该是「看一眼状态」的代价。
 */
export async function handleClineAccountStates(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }
  const states = await readClineAccountStates(c.env, id)
  const byIndex = new Map(states.map((s) => [s.index, s]))
  const now = Date.now()
  const keys = provider.apiKeys || []
  const accounts = keys.map((k, i) => {
    const masked = maskSecret(k.key)
    const state = byIndex.get(i)
    // 掩码不符 = 这行已经换过号，那条留档讲的是别的账号，丢弃（与检测端点同一判据）
    const view = state && state.masked === masked ? describeClineAccountState(state, now) : null
    return {
      index: i,
      enabled: !!k.enabled,
      cooling: !!view?.active,
      stateKind: view?.active ? state!.kind : null,
      stateLabel: view?.label || '',
      stateTitle: view?.detail || '',
      // 冷却截止与剩余时长：面板据此写「到点重取一次」的时刻。
      // 为什么必须下发 remainingMs（而不是让客户端解析 stateLabel 或自己算）：
      // 文案是服务端的唯一真源（「冷却 52s」在下一毫秒就过期了），客户端只负责画与定时。
      until: view?.active ? state!.until : 0,
      remainingMs: view?.active ? view.remainingMs : 0,
    }
  })
  return c.json<ApiResponse>({ success: true, data: { accounts, checkedAt: now } })
}

/**
 * POST /admin/api/providers/:id/cline-accounts/check
 * 探测该 Cline 提供商全部 refreshToken 的有效性并关联账号；关联不到的返回给面板手工补名。
 * 副作用：① 上游轮换出的新 token 立即落库；② label 为空且能拿到 email 的账号自动写入 label。
 */
export async function handleClineAccountCheck(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }

  const keys = provider.apiKeys || []
  const probes = await mapWithLimit(keys, 4, (k) => probeClineAccount(k.key))
  // 冷却留档一次读全（按提供商单键），再按 index + 掩码逐行匹配：留档里的掩码与当前 token
  // 不符说明这行已经被换过号，那条记录讲的是**另一个账号**，必须丢弃而不是硬套（面板不猜）。
  //
  // 例外：**上游轮换**（probe.rotatedTo）是同一个账号换了钥匙，不是换号——那时按旧掩码匹配，
  // 并把留档改写成新掩码（rekey），否则一次轮换就会把「额度耗尽被冷却」显示成健康。
  const states = await readClineAccountStates(c.env, id)
  const stateByIndex = new Map(states.map((s) => [s.index, s]))
  const now = Date.now()
  let apiKeys = keys
  const dirty = new Set<number>()
  /** 需要改写掩码的留档：index → 新掩码（轮换后）。 */
  const rekeys = new Map<number, string>()
  const rows: ClineAccountRow[] = keys.map((k, i) => {
    const probe = probes[i]
    const entry: ApiKeyEntry = { ...k }
    const maskedBefore = maskSecret(k.key)
    // 轮换：探测本身就可能让旧 token 失效，必须立刻写回，否则下次就是 invalid_grant
    if (probe.rotatedTo) {
      entry.key = probe.rotatedTo
      dirty.add(i)
    }
    // 自动关联：没手工填过才写 email（手工名优先，绝不覆盖用户填的）
    if (!entry.label && probe.email) {
      entry.label = probe.email
      dirty.add(i)
    }
    if (dirty.has(i)) apiKeys = apiKeys.map((cur, idx) => (idx === i ? entry : cur))
    const masked = maskSecret(entry.key)
    const state = stateByIndex.get(i)
    const stateMask = probe.rotatedTo ? maskedBefore : masked
    const matched = state && state.masked === stateMask ? state : null
    if (matched && probe.rotatedTo && masked !== stateMask) rekeys.set(i, masked)
    const view = matched ? describeClineAccountState(matched, now) : null
    return {
      index: i,
      masked,
      enabled: !!k.enabled,
      valid: probe.valid,
      email: probe.email,
      label: entry.label || '',
      labelSource: !entry.label ? 'none' : (entry.label === probe.email && probe.email ? 'auto' : 'manual'),
      message: probe.message,
      cooling: !!view?.active,
      stateKind: view?.active ? matched!.kind : null,
      stateLabel: view?.label || '',
      stateTitle: view?.detail || '',
      // 与只读留档端点同口径：面板两条路径（展开卡片 / 点检测）都要能排「到点重取」，
      // 否则「点检测看到冷却 52s」之后就再也不会自己更新了。
      until: view?.active ? matched!.until : 0,
      remainingMs: view?.active ? view.remainingMs : 0,
    }
  })

  if (dirty.size > 0) {
    try {
      await updateProvider(c.env, id, { apiKeys })
      provider.apiKeys = apiKeys
    } catch (err) {
      console.error(`[cline-check] 回写 provider ${id} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // 轮换后把留档的掩码改成新值（同一个账号、同一份冷却），否则下次读留档会认不出它
  for (const [index, masked] of rekeys) await rekeyClineAccountState(c.env, id, index, masked)

  const valid = rows.filter((r) => r.valid).length
  const disabled = rows.filter((r) => !r.enabled).length
  const cooling = rows.filter((r) => r.cooling).length
  const quotaCooling = rows.filter((r) => r.cooling && r.stateKind === 'quota_empty').length
  // 汇总顺序按「影响可用性的强弱」排：失效/禁用 > 冷却（额度耗尽单独点数，因为它是免费档最常见的死法）
  const extra = [
    disabled ? `已禁用 ${disabled}` : '',
    cooling ? `冷却中 ${cooling}${quotaCooling ? `（额度耗尽 ${quotaCooling}）` : ''}` : '',
    rows.length - valid ? `失效或不可达 ${rows.length - valid}` : '',
  ].filter(Boolean)
  return c.json<ApiResponse>({
    success: true,
    data: {
      accounts: rows,
      checkedAt: Date.now(),
      summary: `有效 ${valid} / 共 ${rows.length}${extra.length ? `，${extra.join('，')}` : ''}`,
    },
  })
}

// ===== Cline 上游渠道探测 / 校验（对应面板「上游渠道与固定」区块） =====

/** 面板要探测的模型：provider.models 里启用的，并入已配固定的模型；都为空时回落默认模型。 */
function clinePanelModels(provider: Provider): string[] {
  const ids = (provider.models || []).filter((m) => m.enabled !== false).map((m) => m.id).filter(Boolean)
  const pinned = Object.keys(provider.clinePinByModel || {})
  const all = [...new Set([...ids, ...pinned])]
  return all.length > 0 ? all : [DEFAULT_MODEL]
}

/**
 * GET /admin/api/providers/:id/cline-upstreams
 * 面板渲染用：**不打上游**，只回当前固定配置与 KV 里的探测/校验留档，
 * 所以可以安全地随面板打开调用。
 */
export async function handleClineUpstreams(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }
  const cache = await readClineUpstreamCache(c.env, id)
  const models = clinePanelModels(provider)
  // 真实流量的路由留档：按模型 1 次 KV.get（不是 list 全量扫——流量键是聚合后的单键/模型）。
  // 并发读而不是串行：面板模型数不多（启用模型 + 已固定模型），但串行会线性叠加 KV 往返延迟。
  const records = await Promise.all(models.map((m) => readClineTraffic(c.env, id, m)))
  const traffic: Record<string, ClineTrafficRecord> = {}
  models.forEach((m, i) => { const r = records[i]; if (r) traffic[m] = r })
  return c.json<ApiResponse>({
    success: true,
    data: {
      providerId: id,
      models,
      pins: provider.clinePinByModel || {},
      probes: cache.probes,
      checks: cache.checks,
      verifies: cache.verifies || {},
      traffic,
      updatedAt: cache.updatedAt,
      minGapMs: MIN_GAP_MS,
    },
  })
}

/**
 * POST /admin/api/providers/:id/cline-upstreams/verify  body: { model }
 * 验证「**已保存的**钉住配置」是否真的生效：发 1 次最小真实请求，读回响应里的路由元数据
 * （`provider_metadata.gateway.routing.finalProvider`）再判定。
 *
 * 为什么必须有这个动作：出站偏好是网关自己拼的，`[cline-pin]` 日志只能证明**我们发出去了**；
 * 而规划器管道会静默丢弃顶层 provider.only（照常 200 出流、不报错、routing 里也看不出你钉过），
 * 所以"没报错"不能当验收。唯一硬证据是响应里的路由元数据——只有这里能看到。
 */
export async function handleClineUpstreamVerify(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readOptionalJSONLimited<{ model?: unknown }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }
  if (!model) return c.json<ApiResponse>({ success: false, message: '缺少 model 参数' }, 400)
  if (!(provider.apiKeys || []).some((k) => k.enabled)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商没有启用的 Cline 账号，无法验证钉住' }, 400)
  }
  // 结论由 verifyClineProviderUpstream 落 KV（缓存里的 verifies）：重载面板后仍能看到上次结论
  const result = await verifyClineProviderUpstream(c.env, provider, model)
  return c.json<ApiResponse>({ success: true, data: result })
}

/**
 * POST /admin/api/providers/:id/cline-upstreams/probe  body: { model }
 * 探测**一个**模型的可用渠道：发一个不存在的渠道名，让网关在路由层拒绝并回吐完整清单（零 token）。
 * 有意按模型拆分而不是一次探测全部：每个请求都快、面板能逐行刷新，串行队列的占用也最小。
 */
export async function handleClineUpstreamProbe(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readOptionalJSONLimited<{ model?: unknown }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }
  if (!model) return c.json<ApiResponse>({ success: false, message: '缺少 model 参数' }, 400)
  if (!(provider.apiKeys || []).some((k) => k.enabled)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商没有启用的 Cline 账号，无法探测渠道' }, 400)
  }
  // 探测失败（上游不可达 / 该管道不认假渠道）也回 success:true + ok:false + note，
  // 让面板把原因直接显示在该行，而不是给一个看不出所以然的通用错误。
  const result = await probeClineProviderUpstream(c.env, provider, model)
  return c.json<ApiResponse>({ success: true, data: result })
}

/**
 * POST /admin/api/providers/:id/cline-upstreams/validate  body: { model }
 * 逐渠道实测可用性。**每个渠道一次真实最小请求、且必须串行**（免费通道并发 >1 会返回空响应），
 * 时长约 渠道数 × MIN_GAP_MS，期间其它 Cline 请求会排队——面板已就该成本明确提示。
 */
export async function handleClineUpstreamValidate(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readOptionalJSONLimited<{ model?: unknown }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 Cline 提供商' }, 400)
  }
  if (!model) return c.json<ApiResponse>({ success: false, message: '缺少 model 参数' }, 400)
  if (!(provider.apiKeys || []).some((k) => k.enabled)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商没有启用的 Cline 账号，无法校验渠道' }, 400)
  }
  const { checks, total } = await validateClineProviderUpstream(c.env, provider, model)
  if (total === 0) {
    return c.json<ApiResponse>({ success: false, message: '还没有该模型的渠道清单，请先探测' }, 400)
  }
  const ok = checks.filter((x) => x.status === 'ok').length
  const limited = checks.filter((x) => x.status === 'limited').length
  return c.json<ApiResponse>({
    success: true,
    data: { model, checks, total, summary: `可用 ${ok} / 共 ${total}${limited ? `（限流 ${limited}）` : ''}` },
  })
}

/**
 * POST /admin/api/providers/:id/cline-accounts/label
 * body: { index, label } —— 手工维护账号名（关联不到上游 email 时的兜底口子）。传空串即清除。
 */
export async function handleClineAccountLabel(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<{ index?: unknown; label?: unknown }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const index = typeof body.index === 'number' ? body.index : Number(body.index)
  if (!Number.isInteger(index) || index < 0) {
    return c.json<ApiResponse>({ success: false, message: 'index 必须是非负整数' }, 400)
  }
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const keys = provider.apiKeys || []
  if (index >= keys.length) {
    return c.json<ApiResponse>({ success: false, message: `index 越界（当前共 ${keys.length} 个账号）` }, 400)
  }
  const label = normalizeApiKeyLabel(body.label)
  const apiKeys = keys.map((k, i) => (i === index ? { ...k, label } : k))
  const updated = await updateProvider(c.env, id, { apiKeys })
  if (!updated) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  return c.json<ApiResponse>({ success: true, data: { index, label: label || '' } })
}

// ===== OpenCode 每个 Key 的检查情况（有效性 + 关联账号名） =====
//
// 与 Cline 那套的差别（为什么不是照抄）：Cline 的 refreshToken 能换回 userInfo.email，所以「关联账号」
// 可以是上游事实；OpenCode 的兼容面**没有账号身份端点**（2026-10-22 实测 /zen/v1/me、/zen/v1/usage、
// /inference/v1/me 全 404，只有 /zen/v1/models 公开可读），所以账号名只能是用户自己填的显示名。
// 检查情况则是真的：对每个 Key 各发一次最小推理请求，结论落 KV，展开卡片时只读回显、不打上游。

export interface OpenCodeKeyRow {
  /** 对应 provider.apiKeys 的下标；面板按它回填徽章与账号输入框。 */
  index: number
  /** 掩码后的 Key，面板用它对号入座（不传完整 Key）。 */
  masked: string
  enabled: boolean
  /** 手工填的账号名（OpenCode 拿不到上游邮箱，只能手填）；空串 = 未命名。 */
  label: string
  /** 'manual' 手工填 | 'none' 未命名。刻意没有 'auto'：没有上游账号事实就不假装有。 */
  labelSource: 'manual' | 'none'
  /** 最近一次检查的结论；'unchecked' = 从未检测（或该行换过 Key，旧结论作废）。 */
  status: OpenCodeKeyStatus | 'unchecked'
  /** 面板徽章文案（如「可用 · 312ms」）；未检测时为空串。 */
  statusLabel: string
  /** 徽章色调。 */
  tone: 'on' | 'warn' | 'danger' | 'off'
  /** 上游原文摘要或网关自述。 */
  message: string
  httpStatus: number
  latencyMs: number
  model: string | null
  /** 检查时刻（毫秒）；未检测为 0。 */
  checkedAt: number
  /** 距今多久（毫秒）；未检测为 0。 */
  ageMs: number
  /** tooltip：状态 + 模型 + HTTP 码 + 报文 + 检查时刻。 */
  detail: string
}

/** 一行 key 的展示态：留档匹配不上（换过号 / 从未检测）时给「未检测」，绝不复用旧结论。 */
function openCodeKeyRow(
  providerId: string,
  index: number,
  entry: ApiKeyEntry,
  state: OpenCodeKeyState | undefined,
  now: number
): OpenCodeKeyRow {
  const masked = maskOpenCodeKey(entry.key)
  const matched = state && state.masked === masked ? state : undefined
  const view = matched ? describeOpenCodeKeyState(matched, now) : null
  return {
    index,
    masked,
    enabled: !!entry.enabled,
    label: entry.label || '',
    labelSource: entry.label ? 'manual' : 'none',
    status: matched ? matched.status : 'unchecked',
    statusLabel: view?.label || '',
    tone: view?.tone || 'off',
    message: matched?.message || '',
    httpStatus: matched?.httpStatus || 0,
    latencyMs: matched?.latencyMs || 0,
    model: matched?.model || null,
    checkedAt: matched?.at || 0,
    ageMs: view?.ageMs || 0,
    detail: view?.detail || '',
  }
}

/**
 * GET /admin/api/providers/:id/opencode-key-states
 *
 * 只读检查留档（KV），**不打上游**：面板展开 OpenCode 卡片时调用。为什么必须有一个只读入口：
 * 真正的检测会为每个 Key 发一次推理请求（有代价），而「看一眼上次检查是什么结论」不该付这个代价，
 * 也不该等用户先想到去点它。
 */
export async function handleOpenCodeKeyStates(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isOpenCodeProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 OpenCode 提供商' }, 400)
  }
  const states = await readOpenCodeKeyStates(c.env, id)
  const byIndex = new Map(states.map((s) => [s.index, s]))
  const now = Date.now()
  const keys = provider.apiKeys || []
  const rows = keys.map((k, i) => openCodeKeyRow(id, i, k, byIndex.get(i), now))
  return c.json<ApiResponse>({ success: true, data: { keys: rows, checkedAt: now } })
}

/**
 * POST /admin/api/providers/:id/opencode-keys/check
 *
 * 逐个 Key 诊断并落档。每个 Key 打两次上游：一次模型列表（判 401/429）、一次最小推理（判「真能用」）。
 * 结论写 KV，下一轮面板展开即可读到同一份事实（跨 isolate）。
 *
 * 只检测**启用的** Key：禁用的 Key 不参与转发，为它烧一次免费额度没有意义；面板对它们显示「已禁用」。
 */
export async function handleOpenCodeKeyCheck(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isOpenCodeProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 OpenCode 提供商' }, 400)
  }
  const baseUrl = provider.baseUrl || OPENCODE_DEFAULT_URL
  const keys = provider.apiKeys || []
  const targets = keys.map((k, i) => ({ k, i })).filter((x) => x.k.enabled && !!x.k.key)
  if (targets.length === 0) {
    return c.json<ApiResponse>({ success: false, message: '没有启用的 Key 可检测' }, 400)
  }

  // 并发 2：免费档同一账号下并发过高会互相触发 429，把「限流」误报成 key 问题。
  const probed = await mapWithLimit(targets, 2, async ({ k, i }) => {
    const diag = await diagnoseOpenCodeKey(baseUrl, k.key)
    return { i, diag }
  })

  const now = Date.now()
  const states = await readOpenCodeKeyStates(c.env, id)
  const byIndex = new Map(states.map((s) => [s.index, s]))
  for (const { i, diag } of probed) {
    const state: OpenCodeKeyState = {
      index: i,
      masked: maskOpenCodeKey(keys[i].key),
      status: diag.status,
      message: diag.message,
      httpStatus: diag.httpStatus || 0,
      latencyMs: diag.latencyMs || 0,
      model: diag.model || null,
      at: now,
    }
    byIndex.set(i, state)
    await recordOpenCodeKeyState(c.env, id, state)
  }

  const rows = keys.map((k, i) => openCodeKeyRow(id, i, k, byIndex.get(i), now))
  const usable = rows.filter((r) => r.status === 'usable').length
  const rejected = rows.filter((r) => r.status === 'rejected').length
  const limited = rows.filter((r) => r.status === 'rate_limited').length
  const broken = rows.filter((r) => r.status === 'transport_error' || r.status === 'upstream_error').length
  const disabled = rows.filter((r) => !r.enabled).length
  const extra = [
    rejected ? `被拒 ${rejected}` : '',
    limited ? `限流 ${limited}` : '',
    broken ? `上游异常 ${broken}` : '',
    disabled ? `已禁用 ${disabled}` : '',
  ].filter(Boolean)
  return c.json<ApiResponse>({
    success: true,
    data: {
      keys: rows,
      checkedAt: now,
      summary: `可用 ${usable} / 共 ${rows.length}${extra.length ? `，${extra.join('，')}` : ''}`,
    },
  })
}

/**
 * POST /admin/api/providers/:id/opencode-keys/label
 * body: { index, label } —— 手工维护账号名。传空串即清除。
 *
 * 为什么需要这个口子：OpenCode 不返回账号邮箱，多个 Key 之间唯一的区别就是掩码尾号；
 * 让用户给每个 Key 起个名字（如「主号」「备用 Gmail」）是分辨账号的唯一可靠办法。
 */
export async function handleOpenCodeKeyLabel(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const body = await readStrictJSONLimited<{ index?: unknown; label?: unknown }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const index = typeof body.index === 'number' ? body.index : Number(body.index)
  if (!Number.isInteger(index) || index < 0) {
    return c.json<ApiResponse>({ success: false, message: 'index 必须是非负整数' }, 400)
  }
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isOpenCodeProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '仅支持 OpenCode 提供商' }, 400)
  }
  const keys = provider.apiKeys || []
  if (index >= keys.length) {
    return c.json<ApiResponse>({ success: false, message: `index 越界（当前共 ${keys.length} 个 Key）` }, 400)
  }
  const label = normalizeApiKeyLabel(body.label)
  const apiKeys = keys.map((k, i) => (i === index ? { ...k, label } : k))
  const updated = await updateProvider(c.env, id, { apiKeys })
  if (!updated) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  return c.json<ApiResponse>({ success: true, data: { index, label: label || '' } })
}

/**
 * 解析上游模型列表响应，兼容三种格式：
 * ① WorkBuddy：{ code, data: { agents:[{name,models:[]}], models:[{id,disabled}] } }
 * ② OpenAI：{ data: [{id}] }
 * ③ 根级 models 数组：{ models: [{id}] }
 */
function parseModelList(json: any): Array<{ id: string }> {
  const models: Array<{ id: string }> = []
  if (json?.data?.agents && Array.isArray(json.data.agents)) {
    const cliAgent = json.data.agents.find((a: any) => a && a.name === 'cli' && Array.isArray(a.models))
    const cliModelIds: string[] = cliAgent?.models || []
    const modelMeta = new Map<string, any>(
      (json.data.models || []).map((m: any) => [m?.id, m] as [string, any]).filter(([k]: [string, any]) => k)
    )
    if (cliModelIds.length > 0) {
      models.push(...cliModelIds
        .filter((mid) => modelMeta.has(mid) && !modelMeta.get(mid)?.disabled)
        .map((mid) => ({ id: mid })))
    }
    if (models.length === 0) {
      models.push(...(json.data.models || [])
        .filter((m: any) => m && m.id && !m.disabled)
        .map((m: any) => ({ id: m.id })))
    }
  } else if (Array.isArray(json?.data)) {
    models.push(...json.data.filter((m: any) => m && m.id).map((m: any) => ({ id: m.id })))
  } else if (Array.isArray(json?.models)) {
    models.push(...json.models.filter((m: any) => m && m.id).map((m: any) => ({ id: m.id })))
  }
  return models
}

/**
 * Cline 「获取模型」：从官方 recommended-models 拉最新模型清单，仅返回给管理面板预览，
 * 不写入 provider.models —— 由用户在面板里手工「+ / 一键全部添加」确认后再保存入库。
 */
/**
 * ZCode：动态拉取上游模型列表（GET {baseUrl}/models + ZCode 身份头）。
 * 与 Cline sync 同构：仅返回清单，由用户勾选/「一键全部添加」保存入库。
 */
export async function handleZcodeModelSync(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isZcodeProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 ZCode' }, 400)
  }
  try {
    const result = await fetchZcodeModels(c.env, provider)
    const entries = result.models
    return c.json<ApiResponse>({
      success: result.ok,
      data: { data: entries, from: result.from },
      message: `${result.message}，请勾选后点「+」或「一键全部添加」保存`,
    }, result.ok ? 200 : 502)
  } catch (err) {
    return c.json<ApiResponse>({ success: false, message: `拉取模型失败：${(err as Error).message || '未知错误'}` }, 502)
  }
}

export async function handleClineModelSync(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)
  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isClineProvider(provider.id)) {
    return c.json<ApiResponse>({ success: false, message: '该提供商不是 Cline' }, 400)
  }
  try {
    const remote = await fetchClineRecommendedModels()
    const entries = remote.map((m) => ({ id: m.id }))
    return c.json<ApiResponse>({
      success: true,
      data: { data: entries, sync: { changed: false } },
      message: `已获取 ${entries.length} 个候选模型，请勾选后点「+」或「一键全部添加」保存`,
    })
  } catch (err) {
    return c.json<ApiResponse>({ success: false, message: `拉取模型失败：${(err as Error).message || '未知错误'}` }, 502)
  }
}

/**
 * 拉取 OAuth 提供商的上游模型列表（登录后动态发现，替代写死的预设模型）。
 * - 401 自动域切换：Global token 打到 CN 域会被 APISIX 拒绝（反之亦然），
 *   当 JWT 域判断不确定或配置缺失时，自动尝试另一个域。
 * - 参考 cpa-plugin/models.go 的 callModelsAPI 实现。
 */

/** WorkBuddy/CodeBuddy 静态候选模型与目录探测：**统一 owner** = workbuddy-models.ts。
 *
 *  P1 修正：此处原为 `WORKBUDDY_MODELS`（`glm-4.5/glm-4.6/.../doubao-1.5-pro`，上一代模型名）
 *  + `WORKBUDDY_GLOBAL_MODELS`，且注释称「上游无公开 models 端点，实测 /models 类路径均 404」
 *  「CN 域 /console/…/models 实测 404，无公开端点」。这两条结论**都与事实不符**：
 *  workbuddy2api 长期用同一 URL（与 pages.ts `_modelsUrl` 完全一致）做 CN 动态源且可用。
 *  该"404"很可能是当初未带 WorkBuddy 三段式 UA / `CommonHeaders` 探测所致。
 *
 *  现在 CN 与 global **对称**走动态探测（主路 `/v3/config` + 企业端点补缺），静态清单
 *  降级为"仅动态失败时的兜底"并标注 `stale`（见文件顶部 import 与 handleOAuthModels）。 */

// ===== WorkBuddy 模型目录动态探测（移植 workbuddy2api 0adc345 v3-config-merge） =====
// 目标：CN/global 对称走「/v3/config（主）+ 企业端点（补缺）」并发并集探测；
// 静态清单只是兜底（动态全失败时使用，并在响应里标注 stale）。
// 仅探测**模型名/元数据**，不做倍率/成本推断；结果只返回清单，入库仍靠用户「+」/保存。

/** 供测试清空模型目录探测缓存（转发到 workbuddy-models 的 owner）。 */
export function __resetGlobalModelsCacheForTests(): void {
  __resetWorkbuddyCatalogCacheForTests()
}

export async function handleOAuthModels(c: Context<AppEnv>) {
  const id = c.req.param('id')
  if (!id) return c.json<ApiResponse>({ success: false, message: '缺少 id 参数' }, 400)

  const provider = await getProvider(c.env, id)
  if (!provider) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)

  // CNB：cnb.cool 无公开模型列表端点（实测 /ai/models 等均返回 404 HTML），
  // 与 Gemini 一致使用内置静态清单；仅返回清单，用户手工「+」/保存后才入库。
  if (isCnbProvider(provider)) {
    const models = CNB_MODELS.map((m) => ({ id: m }))
    return c.json<ApiResponse>({ success: true, data: { data: models } })
  }

  if (provider.authType !== 'oauth-device' || !provider.oauth) {
    return c.json<ApiResponse>({ success: false, message: '该提供商未配置 OAuth 认证' }, 400)
  }

  const cfg = provider.oauth

  // QoderWork：模型发现走 COSY 签名的网关端点（GET /algo/api/v2/model/list），
  // 返回 {chat:[{key,display_name,enable}]}，只取启用模型。
  if (isQoderFlow(provider)) {
    try {
      const result = await fetchQoderModels(c.env, provider)
      if (!result.ok) {
        const status = result.status && result.status >= 400 ? result.status : 502
        const dbg = result.debug || {}
        const debugInfo = [
          `identityJSON=${dbg.identityJSON || '(missing)'}`,
          `tempKey=${dbg.tempKey || '(missing)'}`,
          `sigInput=${dbg.sigInput || '(missing)'}`,
          `full=${JSON.stringify(dbg).substring(0, 3000)}`,
        ].join(' | ')
        return c.json<ApiResponse>({ success: false, message: result.message + ' --- 调试信息 --- ' + debugInfo, data: { providerId: provider.id } }, status as Parameters<typeof c.json>[1])
      }
      const models = result.models || []
      // 仅返回清单，用户手工「+」/保存后才入库
      return c.json<ApiResponse>({ success: true, data: { data: models } })
    } catch (err) {
      console.error(`[oauth-models] qoder exception:`, err)
      const msg = (err as Error)?.stack || (err as Error)?.message || String(err)
      return c.json<ApiResponse>({ success: false, message: `Qoder 模型拉取异常: ${msg}` }, 500)
    }
  }

  // Gemini：动态从 fetchAvailableModels 获取可用模型，降级使用完整静态清单
  if (isGeminiProvider(provider)) {
    try {
      const snapshot = await fetchGeminiQuota(c.env, provider, true)
      if (snapshot.models && snapshot.models.length > 0) {
        const dynamicModels = snapshot.models.map((m) => ({
          id: m.name,
          displayName: m.displayName || m.name,
        }))
        return c.json<ApiResponse>({ success: true, data: { data: dynamicModels } })
      }
    } catch (e) {
      console.warn('[oauth-models] fetchGeminiQuota failed, falling back to static GEMINI_MODELS:', e)
    }
    const models = GEMINI_MODELS.map((m) => ({ id: m.id, displayName: m.displayName }))
    return c.json<ApiResponse>({ success: true, data: { data: models } })
  }

  // M365 Copilot：模型清单为静态（订阅账号无公开 models 端点），
  // 与 gemini 一致使用内置清单；仅返回清单，用户手工「+」/保存后才入库。
  if (isM365Provider(provider)) {
    const models = M365_MODELS.map((m) => ({ id: m.id }))
    return c.json<ApiResponse>({ success: true, data: { data: models } })
  }

  // WorkBuddy/CodeBuddy：CN 与 global **对称**走动态目录探测
  // （主路 /v3/config + 企业端点补缺，并发并集；移植 workbuddy2api 0adc345 v3-config-merge）。
  //
  // P1 修正：此处原为「国内版仍用内置静态清单（CN 域 /console/…/models 实测 404，无公开端点）」。
  // 该结论与事实不符——workbuddy2api 长期用同一 URL 做 CN 动态源且可用（与本仓 pages.ts
  // `_modelsUrl` 完全一致）；"404"很可能是当初未带三段式 UA 探测所致。而旧静态清单
  // （glm-4.5/glm-4.6/deepseek-v3/…）与上游 CN 实际清单几乎完全不相交，用户据此入库后
  // 每次调用都撞 11102。现在 CN 也走动态，静态只在动态全失败时兜底并标注 stale。
  //
  // 结果只返回清单，入库仍靠用户「+」/保存。
  if ((provider.authType === 'oauth-device' && provider.oauth?.flowType === 'browser') || provider.id.startsWith('workbuddy')) {
    const wbToken = await getOauthAccessToken(c.env, provider.id, cfg)
    const wbRealm: 'cn' | 'global' = wbToken && detectTokenRealm(wbToken) === 'global' ? 'global' : 'cn'
    const probe = await probeWorkbuddyModelCatalogForProvider(c.env, provider, wbRealm)
    const models = probe.entries.map((m) => ({ id: m.id }))
    return c.json<ApiResponse>({
      success: true,
      data: {
        data: models,
        realm: wbRealm,
        // stale=true 表示两路动态探测全失败、这份清单是静态兜底（可能过期）
        stale: probe.stale,
        ...(probe.warnings.length > 0 ? { warnings: probe.warnings } : {}),
      },
    })
  }

  const token = await getOauthAccessToken(c.env, provider.id, cfg)
  if (!token) {
    return c.json<ApiResponse>({ success: false, message: 'OAuth 未连接或 Token 已失效，请先发起连接' }, 400)
  }
  const tokenState = await readOauthToken(c.env, provider.id)
  const cookies = tokenState?.cookies

  const debug: Record<string, unknown> = {
    realm: detectTokenRealm(token),
    tokenHeader: cfg.tokenHeader || 'x-api-key',
    tokenHeaderPrefix: cfg.tokenHeaderPrefix || '（前缀值不打印）',
    hasCookies: !!cookies,
    modelsUrl: cfg.modelsUrl || `${provider.baseUrl.replace(/\/$/, '')}/models`,
    baseUrl: provider.baseUrl,
    // extraHeaders 可能含 Origin/Referer 之外的敏感值（如 client_secret），只记头名
    extraHeaderNames: cfg.extraHeaders ? Object.keys(cfg.extraHeaders) : undefined,
    tokenExpiresAt: tokenState?.expires_at ? new Date(tokenState.expires_at).toISOString() : 'unknown',
  }

  const cleanBase = provider.baseUrl.replace(/\/$/, '')
  const realm = detectTokenRealm(token)

  // 构建候选端点：主域优先，备用域兜底（401 时自动切换）
  const cnEndpoint = {
    url: cfg.modelsUrl || `${cleanBase}/models`,
    origin: cfg.extraHeaders?.Origin as string | undefined,
    label: 'CN',
  }
  const globalUrl = cfg.globalModelsUrl
    || (cfg.globalBaseUrl ? `${cfg.globalBaseUrl.replace(/\/$/, '')}/models` : '')
  const globalEndpoint = globalUrl
    ? { url: globalUrl, origin: cfg.globalOrigin as string | undefined, label: 'Global' }
    : null

  // JWT 明确判定域时，对应端点优先；null/不确定时 CN 优先（baseUrl 默认 CN）
  // CN token 不应尝试 Global 域（iss 不匹配，APISIX 必然 401）
  const candidates = realm === 'global' && globalEndpoint
    ? [globalEndpoint, cnEndpoint]
    : realm === 'cn'
      ? [cnEndpoint]
      : [cnEndpoint, globalEndpoint].filter(Boolean) as typeof cnEndpoint[]

  const errors: string[] = []
  for (const ep of candidates) {
    try {
      const reqHeaders = buildOauthHeaders(cfg, token, { origin: ep.origin, cookies })
      debug['requestUrl'] = ep.url
      // 只记请求头名与是否有 Cookie（值长度），绝不打印 token / cookie 值
      debug['requestHeaders'] = Object.keys(reqHeaders).reduce((acc, k) => {
        const v = reqHeaders[k] || ''
        const lk = k.toLowerCase()
        if (lk === 'cookie') acc[k] = `yes (${v.length} chars)`
        else if (lk === 'x-api-key' || lk === 'authorization') acc[k] = v.length > 0 ? '***' : ''
        else acc[k] = v
        return acc
      }, {} as Record<string, string>)

      const response = await fetch(ep.url, {
        method: 'GET',
        headers: reqHeaders,
        signal: AbortSignal.timeout(20000),
      })

      if (response.ok) {
        const json: any = await response.json().catch(() => null)
        if (!json) {
          return c.json<ApiResponse>({ success: false, message: '上游响应不是有效 JSON', data: debug }, 502)
        }
        const models = parseModelList(json)
        if (models.length === 0) {
          return c.json<ApiResponse>({ success: false, message: '上游未返回任何模型', data: debug }, 502)
        }
        // 仅返回清单，用户手工「+」添加并保存后才入库（不自动写 provider.models）
        return c.json<ApiResponse>({ success: true, data: { data: models } })
      }

      let detail = ''
      try { detail = (await response.text()).substring(0, 500) } catch { /* ignore */ }
      const errMsg = `[${ep.label}] HTTP ${response.status}${detail ? '：' + detail : ''}`
      errors.push(errMsg)

      if ((response.status === 401 || response.status === 400) && candidates.length > 1) {
        continue
      }

      return c.json<ApiResponse>({
        success: false,
        message: `上游返回 HTTP ${response.status}${detail ? '：' + detail : ''} --- 调试信息 --- ${JSON.stringify(debug)}`,
        data: { debug, allErrors: errors },
      }, 502)
    } catch (err) {
      const errMsg = `[${ep.label}] ${(err as Error).message || '请求异常'}`
      errors.push(errMsg)
      if (candidates.length > 1) continue
      return c.json<ApiResponse>({ success: false, message: (err as Error).message || '拉取模型列表失败', data: { debug, allErrors: errors } }, 502)
    }
  }

  return c.json<ApiResponse>({
    success: false,
    message: `所有域均请求失败: ${errors.join(' | ')}`,
    data: { debug, allErrors: errors },
  }, 502)
}

// ===== 日志系统 =====

export interface LogEntry {
  id: string
  time: string
  type: 'info' | 'error' | 'warn' | 'request' | 'response'
  message: string
  details?: string
}

const LOG_PREFIX = 'log:'
const DEFAULT_LOG_RETENTION_DAYS = 7 // 默认日志保留天数
// 搜索模式下 KV.get 次数上限（与 KV.list 页数合计 ≤950 subrequest，动态收紧，见 handleLogs）
const SEARCH_SCAN = 990

/**
 * 从日志 key 名解析写入时间戳（毫秒）。
 * key 格式 = 'log:' + Date.now().toString(36) + Math.random().toString(36).slice(2,8)
 * 去掉 'log:' 前缀和 6 位随机后缀，剩余即 base36 时间戳。解析失败返回 NaN。
 * 用于搜索时按日期预过滤 key 名，免去对不相关时间段日志的 KV.get。
 */
function tsFromLogKey(name: string): number {
  const ts36 = name.slice(LOG_PREFIX.length, name.length - 6)
  const ts = parseInt(ts36, 36)
  return Number.isFinite(ts) ? ts : NaN
}

/**
 * 日志内容脱敏：日志里绝不落盘密钥原文。
 * 覆盖：Bearer token、sk_cf_* 类转发 Key、API Key、x-api-key / Authorization 值、
 * Cookie（会话凭据）、token / refresh_token / secret 类的 JSON 值。
 */
function sanitizeLogText(text: string): string {
  if (!text) return text
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1***')
    .replace(/\bsk[-_][A-Za-z0-9_-]{8,}/gi, 'sk_***')
    .replace(/("?(?:x-api-key|authorization|api[-_]?key|refresh_token|access_token|client_secret|token)"?\s*[:=]\s*")[^"]{6,}(")/gi, '$1***$3')
    .replace(/(cookie[^=:=]*[:=]\s*"?)["',;][^"',;]{4,}["',;]/gi, '$1***')
    .replace(/(Set-Cookie[^,;]*=)[^,;]{4,}/gi, '$1***')
}

// ===== 日志 KV 写入 =====
// P4：log_enabled 开关做内存缓存（5s TTL），消除每请求 1 次 KV.get；开关切换时同步刷新。
let logEnabledCache = { at: 0, value: true }
const LOG_ENABLED_CACHE_TTL_MS = 5_000

/**
 * 日志开关判断（默认开启）：只有 KV 明确存 'false' 才关闭日志，
 * 'true'、缺失、空值或任何非 'false' 值均视为开启。
 * 修复"日志突然不记录"：原实现严格 === 'true'，一旦 KV 值异常/被覆盖
 * （如某次误写 '0'、'false 前导空格'、或 KV 为空）就会静默停止全部日志。
 */
async function isLogEnabled(env: Env): Promise<boolean> {
  if (Date.now() - logEnabledCache.at < LOG_ENABLED_CACHE_TTL_MS) return logEnabledCache.value
  const raw = await env.KV.get('config:log_enabled')
  const value = raw !== 'false' // 仅显式 'false' 视为关闭，其余均开启
  logEnabledCache = { at: Date.now(), value }
  return value
}

// 日志保留天数：KV config:log_retention_days 存储，5s 内存缓存，避免每请求 1 次 KV.get。
// 保留天数变化后最多 5 秒生效；超期日志由 KV expirationTtl 自动过期删除。
let logRetentionCache = { at: 0, days: DEFAULT_LOG_RETENTION_DAYS }

/** 读取日志保留天数（钳制到 1..365），带内存缓存 */
export async function getLogRetentionDays(env: Env): Promise<number> {
  if (Date.now() - logRetentionCache.at >= LOG_ENABLED_CACHE_TTL_MS) {
    const raw = await env.KV.get('config:log_retention_days')
    const n = Number(raw)
    logRetentionCache = {
      at: Date.now(),
      days: Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), 365) : DEFAULT_LOG_RETENTION_DAYS,
    }
  }
  return logRetentionCache.days
}

/** 写日志到 KV */
export async function writeLog(env: Env, type: LogEntry['type'], message: string, details?: string) {
  // 检查是否启用日志
  if (!(await isLogEnabled(env))) return

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const entry: LogEntry = {
    id,
    time: new Date().toISOString(),
    type,
    message: sanitizeLogText(message),
    details: details ? sanitizeLogText(details).substring(0, 4000) : undefined,
  }
  // 保留天数动态设置过期时间：超期日志由 KV 自动删除
  const days = await getLogRetentionDays(env)
  await env.KV.put(LOG_PREFIX + id, JSON.stringify(entry), { expirationTtl: days * 24 * 60 * 60 })
}

/** 安全解析分页参数：非数字/缺失时回退默认值（R8：parseInt 遇 NaN 会污染 slice/limit） */
const toInt = (raw: string | null | undefined, fallback: number): number => {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

/**
 * 获取日志列表（支持 limit / offset 分页 + type / keyword / 日期范围搜索）。
 * 无搜索条件时只读本页窗口的 key（P5：subrequest 最小化）；
 * 有搜索条件时先用 key 名时间戳做日期预过滤（免 KV.get），再对命中 key 读取过滤——
 * 日期搜索可覆盖全部日志，关键词搜索扫描上限 SEARCH_SCAN 控 subrequest 在 1000 内。
 */
export async function handleLogs(c: Context<AppEnv>) {
  const limit = Math.min(Math.max(toInt(c.req.query('limit'), 50), 1), 200)
  const type = c.req.query('type') || ''
  const offset = Math.max(toInt(c.req.query('offset'), 0), 0)
  // 搜索条件：关键词（小写匹配 message+details）、日期范围（按 entry.time 绝对时间戳比较）
  const keyword = (c.req.query('keyword') || '').trim().toLowerCase().slice(0, 100)
  const startRaw = c.req.query('start') || ''
  const endRaw = c.req.query('end') || ''
  const startTime = startRaw ? new Date(startRaw).getTime() : NaN
  const endTime = endRaw ? new Date(endRaw).getTime() : NaN
  const hasFilter = !!(type || keyword || !Number.isNaN(startTime) || !Number.isNaN(endTime))

  // P5：KV.list 只拉 key 名（便宜）。
  // 注意：KV.list 按字典序升序返回（旧→新），新日志写在字典序末尾。
  // 旧实现按 MAX_KEY_SCAN=10 万条截断，一旦保留窗口内日志超过该数量，
  // 会漏掉字典序末尾的「最新日志」，导致系统日志停在旧窗口、看起来"突然不记录了"。
  // 因此必须遍历到 list_complete，保证最新日志一定能查到；
  // 只设 MAX_LIST_PAGES 防单请求 subrequest 超限（每页 1 次 KV.list）。
  const MAX_LIST_PAGES = 700 // 700 页 × 1000 = 70 万条，为后续 KV.get 留足 subrequest 余量
  const names: string[] = []
  let cursor: string | undefined
  let listPages = 0
  do {
    const list = await c.env.KV.list({ prefix: LOG_PREFIX, limit: 1000, cursor })
    cursor = list.list_complete ? undefined : list.cursor
    for (const k of list.keys) names.push(k.name)
    listPages++
  } while (cursor && listPages < MAX_LIST_PAGES)
  // key 名 = 'log:' + Date.now().toString(36) + 随机，字典序正序 = 旧→新；取最新在前
  names.reverse()
  const kvTotal = names.length

  // 无搜索：只读 offset..offset+limit 窗口的 key（原逻辑，type 过滤保持向后兼容）
  if (!hasFilter) {
    const logs: LogEntry[] = []
    const slice = names.slice(offset, offset + limit)
    for (let i = 0; i < slice.length; i += 25) {
      const raws = await Promise.all(slice.slice(i, i + 25).map((n) => c.env.KV.get(n)))
      for (const raw of raws) {
        if (!raw) continue
        try {
          const entry = JSON.parse(raw) as LogEntry
          if (!type || entry.type === type) logs.push(entry)
        } catch { /* skip corrupt entries */ }
      }
    }
    return c.json<ApiResponse>({ success: true, data: { logs: logs.slice(0, limit), total: kvTotal, offset } })
  }

  // 搜索：先用 key 名时间戳做日期预过滤（免 KV.get），大幅减少需读取的 key 数
  const startMs = Number.isNaN(startTime) ? -Infinity : startTime
  const endMs = Number.isNaN(endTime) ? Infinity : endTime
  const byDate = names.filter((n) => {
    const ts = tsFromLogKey(n)
    // 解析失败的 key 保留（保险，后续用 entry.time 兜底过滤）
    if (Number.isNaN(ts)) return true
    return ts >= startMs && ts <= endMs
  })
  // 控 subrequest：候选 key 上限 SEARCH_SCAN，并按已用 KV.list 页数动态收紧，
  // 保证 listPages + KV.get 总数不超 Workers 单请求 1000 subrequest 上限。
  const scan = byDate.slice(0, Math.min(SEARCH_SCAN, Math.max(0, 950 - listPages)))
  const matched: LogEntry[] = []
  for (let i = 0; i < scan.length; i += 25) {
    const raws = await Promise.all(scan.slice(i, i + 25).map((n) => c.env.KV.get(n)))
    for (const raw of raws) {
      if (!raw) continue
      try {
        const entry = JSON.parse(raw) as LogEntry
        if (type && entry.type !== type) continue
        // 日期已在 key 名预过滤，但解析失败的 key 仍需用 entry.time 兜底精确过滤
        if (!Number.isNaN(startTime) || !Number.isNaN(endTime)) {
          const ts = new Date(entry.time).getTime()
          if (!Number.isNaN(startTime) && ts < startTime) continue
          if (!Number.isNaN(endTime) && ts > endTime) continue
        }
        if (keyword) {
          const hay = ((entry.message || '') + '\n' + (entry.details || '')).toLowerCase()
          if (!hay.includes(keyword)) continue
        }
        matched.push(entry)
      } catch { /* skip corrupt entries */ }
    }
  }
  return c.json<ApiResponse>({
    success: true,
    data: {
      logs: matched.slice(offset, offset + limit),
      total: matched.length,
      offset,
      scanned: scan.length,
      kvTotal,
      truncated: byDate.length > scan.length,
    },
  })
}

/**
 * 清除日志。
 * - 带 expired=1：按保留天数清理——以当前时间为起点往前推，删除超过保留天数的日志。
 *   保留天数取 KV config:log_retention_days（与写日志时的过期策略一致），无需前端传日期。
 * - 不带参数：全量删除。
 * 均按 cursor 循环删除直至删完，设单次上限防止日志量过大时 subrequest 超限。
 */
export async function handleLogsClear(c: Context<AppEnv>) {
  const DELETE_CAP = 20000
  const expiredOnly = c.req.query('expired') === '1'
  let deleted = 0
  let skipped = 0
  if (expiredOnly) {
    const days = await getLogRetentionDays(c.env)
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    let cursor: string | undefined
    do {
      const list = await c.env.KV.list({ prefix: LOG_PREFIX, limit: 1000, cursor })
      cursor = list.list_complete ? undefined : list.cursor
      const targets = list.keys.filter((k) => {
        const ts = tsFromLogKey(k.name)
        return Number.isNaN(ts) ? false : ts < cutoff
      })
      for (let i = 0; i < targets.length; i += 50) {
        await Promise.all(targets.slice(i, i + 50).map((k) => c.env.KV.delete(k.name)))
      }
      deleted += targets.length
      skipped += list.keys.length - targets.length
    } while (cursor)
    return c.json<ApiResponse>({
      success: true,
      message: `已删除 ${deleted} 条超过保留天数（${days} 天）的日志${skipped ? `，保留范围内 ${skipped} 条` : ''}`,
    })
  }
  let cursor: string | undefined
  do {
    const list = await c.env.KV.list({ prefix: LOG_PREFIX, limit: 1000, cursor })
    cursor = list.list_complete ? undefined : list.cursor
    for (let i = 0; i < list.keys.length; i += 50) {
      await Promise.all(list.keys.slice(i, i + 50).map((k) => c.env.KV.delete(k.name)))
    }
    deleted += list.keys.length
  } while (cursor && deleted < DELETE_CAP)
  return c.json<ApiResponse>({
    success: true,
    message: deleted >= DELETE_CAP ? `已清除 ${deleted} 条（达到单次上限，可再次执行）` : '日志已清除',
  })
}

/** 获取/设置日志开关状态 + 保留天数 */
export async function handleLogConfig(c: Context<AppEnv>) {
  if (c.req.method === 'POST') {
    const body = await readOptionalJSONLimited(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
    // enabled 字段可选：未传时保持现有值（兼容只改保留天数的调用）
    if (body.enabled !== undefined) {
      const enabled = body.enabled ? 'true' : 'false'
      await c.env.KV.put('config:log_enabled', enabled)
      logEnabledCache = { at: Date.now(), value: enabled === 'true' }  // 立即刷新缓存
    }
    // 保留天数：1..365，非法值忽略
    if (body.retentionDays !== undefined) {
      const n = Number(body.retentionDays)
      if (Number.isFinite(n) && n > 0) {
        const days = Math.min(Math.trunc(n), 365)
        await c.env.KV.put('config:log_retention_days', String(days))
        logRetentionCache = { at: Date.now(), days }  // 立即刷新缓存
      }
    }
    const enabled = await c.env.KV.get('config:log_enabled')
    const retention = await getLogRetentionDays(c.env)
    return c.json<ApiResponse>({ success: true, data: { enabled: enabled !== 'false', retentionDays: retention } })
  }
  const enabled = await c.env.KV.get('config:log_enabled')
  const retention = await getLogRetentionDays(c.env)
  return c.json<ApiResponse>({ success: true, data: { enabled: enabled !== 'false', retentionDays: retention } })
}

// ===== M365 SSE 调试日志开关（界面可配置，存储 KV，5s 内存缓存） =====
// KV config:m365_debug_sse：'true'/'false'。未设置时回退环境变量 M365_DEBUG_SSE。
let m365DebugCache = { at: 0, value: false }
const M365_DEBUG_CACHE_TTL_MS = 5_000

/** 读取 M365 SSE 调试日志开关（durable 侧亦复用，避免每 delta 一次 KV.get） */
export async function isM365DebugSseEnabled(env: Env): Promise<boolean> {
  if (Date.now() - m365DebugCache.at < M365_DEBUG_CACHE_TTL_MS) return m365DebugCache.value
  const raw = await env.KV.get('config:m365_debug_sse').catch(() => null)
  const value = raw === 'true' || (raw === null && env.M365_DEBUG_SSE === 'true')
  m365DebugCache = { at: Date.now(), value }
  return value
}

/** GET/POST /admin/api/m365/debug-sse —— 获取/设置 M365 SSE 调试日志开关 */
export async function handleM365DebugConfig(c: Context<AppEnv>) {
  if (c.req.method === 'POST') {
    const body = await readOptionalJSONLimited(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
    const enabled = !!body.enabled
    await c.env.KV.put('config:m365_debug_sse', enabled ? 'true' : 'false')
    m365DebugCache = { at: Date.now(), value: enabled }  // 立即刷新缓存
    return c.json<ApiResponse>({ success: true, data: { enabled } })
  }
  const enabled = await isM365DebugSseEnabled(c.env)
  return c.json<ApiResponse>({ success: true, data: { enabled } })
}

// ============================================================
//  M365 会话绑定管理  /v1/sessions
//  （对标原版会话管理：查询 / 按 session_id 查询 / 解除绑定）
// ============================================================

/** 校验 provider_id 是否为已存在的 M365 提供商；合法则返回它，否则返回 null */
async function resolveM365ProviderIdByStr(c: Context<AppEnv>, providerId: string): Promise<string | null> {
  if (!providerId) return null
  const p = await getProvider(c.env, providerId).catch(() => null)
  if (!p) return null
  if (p.authType !== 'oauth-device' || !isM365Provider(p)) return null
  return providerId
}

/**
 * GET /v1/sessions?provider_id=xxx      —— 列出该 provider 的会话绑定
 * POST /v1/sessions {provider_id, session_id} —— 按 session_id 查询指定绑定
 */
export async function handleM365Sessions(c: Context<AppEnv>) {
  // 请求体只读一次：有界读取消费的是原始流（非 Hono 的 bodyCache），重复读取会拿到空流。
  // GET 无 body；POST 读一次供 provider_id 与 session_id 共用。
  const body: Record<string, unknown> = c.req.method === 'POST'
    ? await readOptionalJSONLimited(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
    : {}
  // provider_id：query 优先，POST 也支持 body 传入
  let providerId = c.req.query('provider_id') || ''
  if (!providerId && c.req.method === 'POST') {
    if (typeof body['provider_id'] === 'string') providerId = body['provider_id']
  }
  const resolved = await resolveM365ProviderIdByStr(c, providerId)
  if (!resolved) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const providerIdResolved = resolved
  try {
    // 租户隔离（#57）：只返回调用方 API Key 自己的会话绑定
    const tenant = c.get('proxyKeyHash') || ''
    const sessions = await listM365Sessions(c.env, providerIdResolved, tenant)
    if (c.req.method === 'POST') {
      const sid = typeof body['session_id'] === 'string' ? body['session_id'] : ''
      if (sid) {
        const hit = sessions.find((s) => s.sessionId === sid)
        if (!hit) {
          return c.json({ error: { message: 'session not found', type: 'not_found' } }, 404)
        }
        return c.json({
          object: 'session',
          session_id: hit.sessionId,
          conversation_id: hit.conversationId,
          account_id: hit.accountId,
          matched_by: 'explicit',
          created_at: hit.createdAt,
          last_used_at: hit.lastUsedAt,
        })
      }
    }
    // GET：返回脱敏的会话绑定列表
    return c.json({
      object: 'list',
      data: sessions.map((s) => ({
        session_id: s.sessionId,
        conversation_id: s.conversationId,
        account_id: s.accountId,
        created_at: s.createdAt,
        last_used_at: s.lastUsedAt,
      })),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    try { await writeLog(c.env, 'error', `[m365-sessions] provider=${providerIdResolved} list failed`, msg) } catch { /* ignore */ }
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** DELETE /v1/sessions/:id?provider_id=xxx —— 解除会话绑定 */
export async function handleM365SessionDelete(c: Context<AppEnv>) {
  const providerId = await resolveM365ProviderIdByStr(c, c.req.query('provider_id') || '')
  if (!providerId) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const id = c.req.param('id')
  if (!id) {
    return c.json({ error: { message: '缺少 session id 参数', type: 'invalid_request_error' } }, 400)
  }
  try {
    // 租户隔离（#57）：仅当该 sessionId 属于调用方 API Key 时才解除，防止跨 Key 删除他人会话
    const tenant = c.get('proxyKeyHash') || ''
    const ok = await deleteM365Session(c.env, providerId, id, tenant)
    if (!ok) {
      return c.json({ error: { message: 'session not found', type: 'not_found' } }, 404)
    }
    return c.json({ success: true, deleted: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    try { await writeLog(c.env, 'error', `[m365-sessions] provider=${providerId} delete failed`, msg) } catch { /* ignore */ }
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

// ============================================================
//  M365 对话管理  /admin/api/m365/conversations
//  （对标原版对话管理器：列表/白名单/清理配置/手动清理）
// ============================================================

/** GET /admin/api/m365/conversations?provider_id=xxx —— 列出该 provider 的对话记录 */
export async function handleM365Conversations(c: Context<AppEnv>) {
  const providerId = c.req.query('provider_id') || ''
  const resolved = await resolveM365ProviderIdByStr(c, providerId)
  if (!resolved) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  try {
    const conversations = await listM365Conversations(c.env, resolved)
    const mode = await getCleanupMode(c.env, resolved)
    const config = await getCleanupConfig(c.env, resolved)
    return c.json({
      success: true,
      data: conversations.map((c) => ({
        id: c.id,
        account_id: c.accountId,
        created_at: c.createdAt,
        last_used_at: c.lastUsedAt,
        title: c.title || '',
      })),
      config: { mode, keep_n: config.keepN, max_age_hours: config.maxAgeHours },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** POST /admin/api/m365/conversations/whitelist —— 白名单管理 {provider_id, conversation_id, action} */
export async function handleM365ConversationWhitelist(c: Context<AppEnv>) {
  const body = await readOptionalJSONLimited(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const providerId = typeof body['provider_id'] === 'string' ? body['provider_id'] : ''
  const resolved = await resolveM365ProviderIdByStr(c, providerId)
  if (!resolved) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const convId = typeof body['conversation_id'] === 'string' ? body['conversation_id'] : ''
  if (!convId) {
    return c.json({ error: { message: '缺少 conversation_id', type: 'invalid_request_error' } }, 400)
  }
  const action = body['action'] === 'remove' ? 'remove' : 'add'
  try {
    if (action === 'add') {
      await whitelistConversation(c.env, resolved, convId)
    } else {
      await unwhitelistConversation(c.env, resolved, convId)
    }
    return c.json({ success: true, action, conversation_id: convId })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** GET|POST /admin/api/m365/conversations/config?provider_id=xxx —— 获取/设置清理配置 */
export async function handleM365ConversationConfig(c: Context<AppEnv>) {
  const providerId = c.req.query('provider_id') || ''
  const resolved = await resolveM365ProviderIdByStr(c, providerId)
  if (!resolved) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  if (c.req.method === 'POST') {
    const body = await readOptionalJSONLimited(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
    const mode = body['mode']
    if (mode && (mode === 'after_response' || mode === 'keep_n' || mode === 'max_age' || mode === 'on_exit')) {
      await setCleanupMode(c.env, resolved, mode)
    }
    const keepN = typeof body['keep_n'] === 'number' ? body['keep_n'] : undefined
    const maxAgeHours = typeof body['max_age_hours'] === 'number' ? body['max_age_hours'] : undefined
    if (keepN !== undefined || maxAgeHours !== undefined) {
      const cfg = await getCleanupConfig(c.env, resolved)
      await setCleanupConfig(c.env, resolved, keepN ?? cfg.keepN, maxAgeHours ?? cfg.maxAgeHours)
    }
  }
  const mode = await getCleanupMode(c.env, resolved)
  const config = await getCleanupConfig(c.env, resolved)
  return c.json({ success: true, mode, keep_n: config.keepN, max_age_hours: config.maxAgeHours })
}

/** POST /admin/api/m365/conversations/cleanup?provider_id=xxx —— 手动触发清理 */
export async function handleM365ConversationCleanup(c: Context<AppEnv>) {
  const providerId = c.req.query('provider_id') || ''
  const resolved = await resolveM365ProviderIdByStr(c, providerId)
  if (!resolved) {
    return c.json({ error: { message: '缺少有效的 M365 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  try {
    const provider = await getProvider(c.env, resolved)
    if (!provider) {
      return c.json({ error: { message: 'provider not found', type: 'not_found' } }, 404)
    }
    const deleted = await autoCleanupProvider(c.env, provider as Provider)
    return c.json({ success: true, deleted })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** M365 Token 健康状态查询 */
export async function handleM365TokenHealth(c: Context<AppEnv>) {
  const providerId = c.req.param('id')
  if (!providerId) {
    return c.json({ error: { message: '缺少 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const provider = await getProvider(c.env, providerId).catch(() => null)
  if (!provider) {
    return c.json({ error: { message: '提供商不存在', type: 'not_found' } }, 404)
  }
  if (!isM365Provider(provider)) {
    return c.json({ error: { message: '该提供商不是 M365 类型', type: 'invalid_request_error' } }, 400)
  }
  try {
    const infos = await getM365AccountInfos(c.env, providerId)
    const accounts = []
    for (const info of infos) {
      const oid = info.oid || ''
      const available = info.connected ? (oid ? await isAccountAvailable(c.env, oid) : false) : false
      const cooldownSeconds = info.connected ? (oid ? await accountCooldownSeconds(c.env, oid) : 0) : 0
      accounts.push({
        connected: info.connected ?? false,
        email: info.email ?? null,
        oid: oid || null,
        tid: info.tid ?? null,
        tokenExpiresAt: info.expiresAt ?? null,
        available,
        cooldownSeconds,
        healthy: available && cooldownSeconds === 0,
      })
    }
    return c.json({
      success: true,
      data: {
        provider: providerId,
        accountCount: accounts.length,
        accounts,
      },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** 手动清除 M365 账号冷却状态（可按 ?oid= 指定账号，缺省清除该 provider 下全部账号） */
export async function handleM365ClearCooldown(c: Context<AppEnv>) {
  const providerId = c.req.param('id')
  if (!providerId) {
    return c.json({ error: { message: '缺少 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const provider = await getProvider(c.env, providerId).catch(() => null)
  if (!provider) {
    return c.json({ error: { message: '提供商不存在', type: 'not_found' } }, 404)
  }
  if (!isM365Provider(provider)) {
    return c.json({ error: { message: '该提供商不是 M365 类型', type: 'invalid_request_error' } }, 400)
  }
  try {
    const oid = c.req.query('oid') || ''
    if (oid) {
      await clearAccountHealth(c.env, oid)
    } else {
      const infos = await getM365AccountInfos(c.env, providerId)
      for (const info of infos) {
        if (info.oid) await clearAccountHealth(c.env, info.oid)
      }
      // 旧版以 providerId 为键的健康也一并清理
      await clearAccountHealth(c.env, providerId)
    }
    return c.json({ success: true, message: oid ? '冷却状态已清除' : '全部账号冷却状态已清除' })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** 账号超过该时长未被使用即视为"休眠"（对齐 M365-Gateway 的休眠待命语义） */
const M365_DORMANT_MS = 24 * 60 * 60 * 1000

/** M365 账号池管理：GET 列出；DELETE 移除指定账号(?oid=) */
export async function handleM365Accounts(c: Context<AppEnv>) {
  const providerId = c.req.param('id')
  if (!providerId) {
    return c.json({ error: { message: '缺少 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const provider = await getProvider(c.env, providerId).catch(() => null)
  if (!provider) {
    return c.json({ error: { message: '提供商不存在', type: 'not_found' } }, 404)
  }
  if (!isM365Provider(provider)) {
    return c.json({ error: { message: '该提供商不是 M365 类型', type: 'invalid_request_error' } }, 400)
  }
  try {
    if (c.req.method === 'DELETE') {
      const oid = c.req.query('oid') || ''
      if (!oid) {
        return c.json({ error: { message: '缺少 oid 参数', type: 'invalid_request_error' } }, 400)
      }
      const removed = await removeM365Account(c.env, providerId, oid)
      // 联动清除该账号健康与相关会话
      await clearAccountHealth(c.env, oid).catch(() => {})
      return c.json({ success: removed, message: removed ? '账号已移除' : '未找到该账号' }, removed ? 200 : 404)
    }
    const infos = await getM365AccountInfos(c.env, providerId)
    // 并发快照：inflight 按 oid 计数，用于判断账号"使用中"
    const snap = await fluxSnapshot(c.env, providerId).catch(() => ({ limit: 1, inflight: {} as Record<string, number> }))
    const now = Date.now()
    const accounts = []
    for (const info of infos) {
      const oid = info.oid || ''
      const healthKey = oid || (info.email ? `email:${String(info.email).toLowerCase().trim()}` : '')
      const health = healthKey ? await readHealth(c.env, healthKey) : null
      const cooldownUntil = health?.cooldownUntil && health.cooldownUntil > now ? health.cooldownUntil : 0
      const imageLimitedUntil = health?.imageLimitedUntil && health.imageLimitedUntil > now ? health.imageLimitedUntil : 0
      const trippedUntil = health?.trippedUntil && health.trippedUntil > now ? health.trippedUntil : 0
      const authFailed = !!health?.authFailed
      const authError = health?.authError || null
      const inflight = oid ? (snap.inflight[oid] || 0) : 0
      const available = info.connected ? (healthKey ? await isAccountAvailable(c.env, healthKey) : false) : false
      const cooldownSeconds = info.connected ? (healthKey ? await accountCooldownSeconds(c.env, healthKey) : 0) : 0
      // 账号状态语义：使用中(inflight>0) > 未连接 > 授权失效 > 已隔离(图片额度耗尽/鉴权) > 冷却中 > 休眠(长期未用) > 空闲
      const idleMs = info.lastUsedAt ? now - info.lastUsedAt : -1
      let state: 'in_use' | 'idle' | 'dormant' | 'cooldown' | 'auth_failed' | 'isolated' | 'disconnected'
      if (!info.connected) state = 'disconnected'
      else if (inflight > 0) state = 'in_use'
      else if (authFailed) state = 'auth_failed'
      else if (imageLimitedUntil > 0) state = 'isolated'
      else if (cooldownUntil > 0 || trippedUntil > 0) state = 'cooldown'
      else if (idleMs < 0 || idleMs > M365_DORMANT_MS) state = 'dormant'
      else state = 'idle'
      accounts.push({
        connected: info.connected ?? false,
        email: info.email ?? null,
        oid: oid || null,
        tid: info.tid ?? null,
        tokenExpiresAt: info.expiresAt ?? null,
        lastUsedAt: info.lastUsedAt ?? null,
        hasRefreshToken: !!info.hasRefreshToken,
        inflight,
        state,
        authFailed,
        authError,
        available,
        cooldownSeconds,
        cooldownUntil: cooldownUntil || null,
        imageLimitedUntil: imageLimitedUntil || null,
        trippedUntil: trippedUntil || null,
        healthy: available && cooldownSeconds === 0,
      })
    }
    const summary = {
      total: accounts.length,
      inUse: accounts.filter((a) => a.state === 'in_use').length,
      idle: accounts.filter((a) => a.state === 'idle').length,
      dormant: accounts.filter((a) => a.state === 'dormant').length,
      cooling: accounts.filter((a) => a.state === 'cooldown').length,
      authFailed: accounts.filter((a) => a.state === 'auth_failed').length,
      unhealthy: accounts.filter((a) => !a.healthy).length,
      concurrencyLimit: snap.limit,
    }
    return c.json({ success: true, data: { provider: providerId, accounts, summary } })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** 手动检测/刷新 M365 账号（可指定 ?oid= 单个账号，缺省刷新池内全部账号） */
export async function handleM365RefreshAccounts(c: Context<AppEnv>) {
  const providerId = c.req.param('id')
  if (!providerId) {
    return c.json({ error: { message: '缺少 provider_id 参数', type: 'invalid_request_error' } }, 400)
  }
  const provider = await getProvider(c.env, providerId).catch(() => null)
  if (!provider) {
    return c.json({ error: { message: '提供商不存在', type: 'not_found' } }, 404)
  }
  if (!isM365Provider(provider)) {
    return c.json({ error: { message: '该提供商不是 M365 类型', type: 'invalid_request_error' } }, 400)
  }
  try {
    const targetOid = c.req.query('oid') || ''
    const accounts = await listM365Accounts(c.env, providerId)
    const targets = targetOid ? accounts.filter((a) => a.oid === targetOid) : accounts
    if (targets.length === 0) {
      return c.json({ error: { message: targetOid ? '未找到该账号' : '账号池为空', type: 'not_found' } }, 404)
    }
    const oauthCfg = provider.oauth || ({} as OAuthDeviceConfig)
    let refreshed = 0
    let failed = 0
    const results = []
    for (const acc of targets) {
      const res = await refreshM365TokenDetail(c.env, providerId, oauthCfg, acc.oid, acc.email)
      if (res.success) {
        refreshed++
      } else {
        failed++
      }
      results.push({
        oid: acc.oid,
        email: acc.email,
        success: res.success,
        error: res.error || null,
        tokenExpiresAt: res.expiresAt || null,
      })
    }
    return c.json({
      success: true,
      data: {
        total: targets.length,
        refreshed,
        failed,
        results,
      },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** M365 账号池底层存储诊断（只读）——排查"面板显示空"：池/旧单 token key 是否存在、账号数、oid 是否缺失、TTL 是否可能过期 */
export async function handleM365Diag(c: Context<AppEnv>) {
  try {
    const providers = (await getProviders(c.env)) as Provider[]
    const m365 = providers.filter((p) => isM365Provider(p))
    const results: Array<Awaited<ReturnType<typeof m365PoolDiagnostic>>> = []
    for (const p of m365) {
      results.push(await m365PoolDiagnostic(c.env, p.id))
    }
    return c.json({
      success: true,
      data: {
        totalM365Providers: m365.length,
        note: 'pool key 与 single key 均不存在 → 该 provider 账号存储缺失（30 天 KV TTL 过期或从未写入）。若 singleKeyExists=true 而 poolKeyExists=false，会在下次读取时自动迁移。',
        providers: results,
      },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return c.json({ error: { message: msg, type: 'internal_error' } }, 500)
  }
}

/** 读取当前生效的思维引导提示词（含是否自定义标记） */
export async function handleGetThinkingPrompt(c: Context<AppEnv>) {
  const { getThinkingPrompt, isThinkingPromptCustom, DEFAULT_THINKING_PROMPT } = await import('./thinking')
  const [prompt, isCustom] = await Promise.all([getThinkingPrompt(c.env), isThinkingPromptCustom(c.env)])
  return c.json<ApiResponse>({ success: true, data: { prompt, isCustom, defaultPrompt: DEFAULT_THINKING_PROMPT } })
}

/** 保存（或清空）思维引导提示词。body.prompt 为空 → 清空回退默认。 */
export async function handleSetThinkingPrompt(c: Context<AppEnv>) {
  const { setThinkingPrompt } = await import('./thinking')
  const body = await readStrictJSONLimited<{ prompt?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const prompt = typeof body?.prompt === 'string' ? body.prompt : ''
  await setThinkingPrompt(c.env, prompt)
  return c.json<ApiResponse>({ success: true, message: '已保存' })
}

// ===== 缓存前缀设置（KV 存储，管理后台可编辑）=====

/** 读取当前生效的缓存前缀（含是否自定义标记） */
export async function handleGetCachePrefix(c: Context<AppEnv>) {
  const { getCachePrefix, isCachePrefixCustom, DEFAULT_CACHE_PREFIX } = await import('./cache-prefix')
  const [prefix, isCustom] = await Promise.all([getCachePrefix(c.env), isCachePrefixCustom(c.env)])
  return c.json<ApiResponse>({ success: true, data: { prefix, isCustom, defaultPrefix: DEFAULT_CACHE_PREFIX } })
}

/** 保存（或清空）缓存前缀。body.prefix 为空 → 清空回退默认。 */
export async function handleSetCachePrefix(c: Context<AppEnv>) {
  const { setCachePrefix } = await import('./cache-prefix')
  const body = await readStrictJSONLimited<{ prefix?: string }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const prefix = typeof body?.prefix === 'string' ? body.prefix : ''
  await setCachePrefix(c.env, prefix)
  return c.json<ApiResponse>({ success: true, message: '已保存' })
}

// ===== 性能设置（超时分级，KV 存储，管理后台可编辑）=====

/** 读取当前性能设置（含是否自定义与内置默认值） */
export async function handleGetPerfSettings(c: Context<AppEnv>) {
  const { getPerfSettings, isPerfSettingsCustom, DEFAULT_PERF_SETTINGS } = await import('./perf')
  const [settings, isCustom] = await Promise.all([getPerfSettings(c.env), isPerfSettingsCustom(c.env)])
  return c.json<ApiResponse>({ success: true, data: { settings, isCustom, defaults: DEFAULT_PERF_SETTINGS } })
}

/** 保存性能设置（部分字段合并，空对象 → 清空回退默认） */
export async function handleSetPerfSettings(c: Context<AppEnv>) {
  const { setPerfSettings } = await import('./perf')
  const body = await readStrictJSONLimited<{ settings?: Partial<import('./perf').PerfSettings> }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const settings = body?.settings ?? {}
  await setPerfSettings(c.env, settings)
  return c.json<ApiResponse>({ success: true, message: '已保存（最多 10s 生效）' })
}

// ===== Qoder 真机设备身份（KV 存储，管理后台可配置）=====

/**
 * 读取 Qoder 设备身份配置。
 *
 * 这些值原本要求用户配 8 个 `COSY_*` Secret（改一次要重新部署，且面板上完全看不到当前
 * 生效的是真机身份还是 uid 派生值）。改成 KV + 面板后：不重新部署即可改，且 `isCustom`
 * 直接告诉面板「现在发的是真机身份」。
 *
 * `isCustom` 由 `hasQoderDevice` 判定——与签到判定「走真机还是派生」是**同一个函数**，
 * 所以不会出现「面板说已配置、签到却在发派生值」这种自相矛盾。
 */
export async function handleGetQoderDevice(c: Context<AppEnv>) {
  const { getQoderDeviceConfig, hasQoderDevice, QODER_DEVICE_FIELDS } = await import('./qoder/device')
  const device = await getQoderDeviceConfig(c.env)
  // 字段元数据随响应返回：面板的 8 个输入框与「留空时用什么」的说明都由它渲染，
  // 避免服务端/客户端各写一份字段清单而漂移。
  return c.json<ApiResponse>({ success: true, data: { device, isCustom: hasQoderDevice(device), fields: QODER_DEVICE_FIELDS } })
}

/**
 * 保存 Qoder 设备身份（覆盖式；全空 → 清空 KV，回退 uid 派生值）。
 *
 * 键名不匹配的保护（2026-10-02 真实事故）：请求体里有非空值、但归一后一个已知字段都不剩，
 * 说明客户端用的键名与 QODER_DEVICE_FIELDS 的 key 不一致。这种情况**必须 400**——
 * 直接交给 setQoderDevice 会被当成「用户清空」而删掉 KV，把已配置的真机身份静默清掉，
 * 面板上只表现为「保存后一片空白」，没有任何报错可查。
 */
export async function handleSetQoderDevice(c: Context<AppEnv>) {
  const { setQoderDevice, normalizeQoderDevice, hasQoderDevice, hasAnyNonEmptyStringValue } = await import('./qoder/device')
  const body = await readStrictJSONLimited<{ device?: Record<string, unknown> }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const raw = body?.device ?? {}
  if (!hasQoderDevice(normalizeQoderDevice(raw)) && hasAnyNonEmptyStringValue(raw)) {
    return c.json<ApiResponse>(
      { success: false, message: '设备身份字段名不被识别（有非空值但没有任何已知字段）——已拒绝保存，以免清空已配置的身份' },
      400
    )
  }
  await setQoderDevice(c.env, raw)
  return c.json<ApiResponse>({ success: true, message: '已保存' })
}
