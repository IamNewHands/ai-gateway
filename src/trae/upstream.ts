/**
 * upstream.ts — SOLO 上游 HTTP 客户端（移植自 traework2api/internal/upstream/client.go + headers.go）。
 * llm_utils_chat / get_detail_param / ExchangeToken / checkin_credits / ide_user_ent_usage + 错误分类。
 */
import { TRAE_CHAT_CONNECT_TIMEOUT_MS, TRAE_CHAT_FUNCTIONS, TRAE_CONSTANTS, TRAE_DEVICE_EXCHANGE, TRAE_UA, TRAE_WORK_CONSTANTS, TRAE_WORK_UA, resolveSoloFunction, soloFunctionNeedsHeader } from './constants'
import { ensureTraeDeviceIdentity, generateTraeDeviceKey, hasTraeDeviceKey, signTraeDeviceProof } from './device'
import { prepareBody } from './payload'
import type { TraeAccount, TraeCreditsSnapshot, TraeEntPackInfo, TraeEntUsageDetails, TraeErrKind, TraeModelInfo } from './types'

// ===== 错误分类（SPEC §4.3） =====

const sessionDeadMarkers = ['login', 'token 失效', 'token invalid', 'session', 'unauthorized', '401']

/**
 * 上下文超限文案例外（OpenAI / Trae 两种口径的实测措辞）。
 *
 * 与 `invalid_parameter` 同性质：同一 body 换任何账号都会超限，属**请求侧**问题。
 * 若不认，上游 400/413 会落 `client` → `noteTraeError` 累计 3 次冷却账号 10 分钟
 * （`proxy.ts` applyChatError 的 default 分支），即把「该缩短请求」误导成「账号坏了」。
 */
const contextOverflowMarkers = [
  'context_length_exceeded',
  'context_window_exceeded', // 覆盖 model_context_window_exceeded
  'prompt_too_long',
  'prompt is too long',
  'maximum context length',
]

/**
 * 是否为**请求侧**错误（同一 body 换任何账号都会撞同一个校验）。
 *
 * 判据（对齐 WorkBuddy 通路 bad_params / prompt_too_long / image_invalid 的哲学：
 * 请求的问题不是账号的问题——轮转只会白扔健康号配额，罚号更会把整个池刷成不可用）：
 *  - SOLO 业务码 4027：上游参数校验失败（实测 `developer` 角色被拒时返回
 *    `tool call failed: invalid_parameter_error:developer is not one of [...]`）；
 *  - 文案含 `invalid_parameter` / `invalid parameter`（HTTP 形态的同类错误）；
 *  - 文案含 `contextOverflowMarkers` 之一（上下文超限，见上）。
 *
 * **刻意只认这三类**：账号级故障（1005 plan / 4008 配额 / 401 session / 429 限流 / 5xx）
 * 全部不命中，罚号与轮转语义保持不变。
 */
export function isTraeRequestSideError(code: number, msg: string): boolean {
  if (code === 4027) return true
  const lower = String(msg || '').toLowerCase()
  if (lower.includes('invalid_parameter') || lower.includes('invalid parameter')) return true
  return contextOverflowMarkers.some((m) => lower.includes(m))
}

/** 按 HTTP 状态码 + body 判定错误类别。 */
export function classifyTraeError(status: number, body: string): TraeErrKind {
  const lower = body.toLowerCase()
  // 通道级访问拒绝（HTTP 403 + {"code":4011,"message":"access_rejected [U002]"}）：上游对第三方
  // 客户端收紧了 SOLO llm_utils_chat（2026-12-23 起），同账号官方客户端走 create_agent_task 仍正常。
  // 不是账号限流/额度问题，必须判在 hasTraeRateLimitCode 之前（否则业务码 4011 被归成 soft_rate，
  // 面板写成「429 rate limit」并把全部健康账号各罚一次软冷却）。
  if (isTraeAccessRejected(body)) return 'access_rejected'
  // 1005 plan 权益不足 或 4008 配额耗尽
  if (status === 4008 || status === 1005 || body.includes('"code":1005') || (body.includes('1005') && lower.includes('plan'))) return 'plan_limit'
  if (body.includes('"code":4008') || body.includes('4008') || lower.includes('exceeded the quota')) return 'plan_limit'
  if (status === 401) {
    for (const m of sessionDeadMarkers) {
      if (lower.includes(m.toLowerCase())) return 'session_dead'
    }
    return 'session_dead'
  }
  if (status === 429) return 'soft_rate'
  if (status === 404) return 'not_found'
  if (status >= 500) return 'server'
  // 请求侧参数错（400 家族 + invalid_parameter 判据）：独立分类供调用方走「不罚号、不轮转」
  // 的 4xx 终态出口。判在通用 client 兜底之前——两者的账号策略相同（都不罚号），
  // 差别在出口：client_params 必须立即终止本请求，而不是继续换号重试。
  if (status >= 400 && isTraeRequestSideError(status, body)) return 'client_params'
  // 业务码 4011 / 3004：账号×通道限流（实测 SOLO 主要以 HTTP 200 + 流内 error 下发，
  // 但 HTTP 错误体也可能携带同一业务码）→ 与 HTTP 429 同档软冷却，而不是累计错误。
  // 这里**只认结构化业务码**：HTTP 错误体里的自由文本（如 "rate limit on this model"）
  // 仍是客户端侧语义（见 request-side.test.ts 的收窄判据），不据文案改判账号限流。
  if (status >= 400 && hasTraeRateLimitCode(body)) return 'soft_rate'
  if (status >= 400) return 'client'
  return 'none'
}

/**
 * 账号级**额度耗尽**判据（SOLO 流内 error 用）。
 *
 * 上游把配额耗尽放在两种形态里：业务码 4008（实测也会下发成数字字符串 `"4008"`），
 * 以及只有文案没有码的 `requests have exceeded the quota` / `quota exceeded` /
 * `exceeded the quota`。对齐 Trae2api-cn `_is_account_quota_error`（2026-10-10 `85978c3`）。
 *
 * **只认结构化码与这三条英文原文**，不做模糊关键词匹配：把模型侧的空回答误判成额度耗尽，
 * 会让健康账号吃一次 planMs 长冷却，代价远大于漏判一次。
 *
 * 与 1005（plan 权益不足）分开：两者都走 planMs 冷却，但日志原因不同，排查时要能分辨。
 */
export function isTraeQuotaError(code: number | string, msg: string): boolean {
  const text = typeof code === 'number' ? String(code) : String(code ?? '').trim()
  if (text === '4008') return true
  const lower = String(msg || '').toLowerCase()
  return (
    lower.includes('requests have exceeded the quota') ||
    lower.includes('quota exceeded') ||
    lower.includes('exceeded the quota')
  )
}

/**
 * 通道级访问拒绝判据：上游 message 含 `access_rejected`（实测 `access_rejected [U002]`，
 * HTTP 403 + 业务码 4011）。与账号限流（`exceeded the rate limit`）同码不同因：
 * 同账号官方客户端正常，属通道/客户端收紧，不罚号。
 */
export function isTraeAccessRejected(text: string): boolean {
  return /access_rejected/i.test(String(text || ''))
}

/** 错误体里带限流业务码（4011 / 3004 / 429）——只认带 `"code"` 键的结构化形态。 */
function hasTraeRateLimitCode(text: string): boolean {
  return /"code"\s*:\s*"?\s*(?:4011|3004|429)\b/.test(String(text || '').toLowerCase())
}

/**
 * 账号×通道**限流**判据（SOLO 流内 error 用）。
 *
 * 实测（2026-12-18，trae/deepseek-v4.1-flash，SOLO）：上游以 HTTP 200 + SSE
 * `event: error {"code":4011,"message":"We're sorry, your requests have exceeded the rate limit..."}`
 * 下发限流，耗时 0s（推理开始前）。它与积分余额无关：面板显示 2781 积分的账号照样 4011。
 * 社区受控实验（dingminhua/dsh-connect-trae#133）证明这是「账号 × 通道」维度的限流，
 * 静默 53 小时首发仍 4011；同账号官方 IDE 正常出字。
 *
 * 与 4008（额度耗尽，planMs 长冷却）分开：这里只走 softMs 短冷却。3004 是同类
 * 容量限流码（对齐 Trae2api-cn `_is_account_quota_error` 的 `3004/4008/4011/429`）。
 *
 * 此前 4011 落到 `noteTraeError` 的通用累计：连续 3 次才冷却 10 分钟，而且流式路径
 * 建连成功时还会先把 errCount 清零（见 proxy.ts 的 noteTraeSuccess 时机），导致
 * 「每次都撞 4011、账号永远不冷却、下次还是挑它」。
 */
export function isTraeRateLimitError(code: number | string, msg: string): boolean {
  // 同码 4011 也可能是通道级访问拒绝（access_rejected [U002]）：不是限流，不罚号。
  if (isTraeAccessRejected(msg)) return false
  const text = typeof code === 'number' ? String(code) : String(code ?? '').trim()
  if (text === '4011' || text === '3004' || text === '429') return true
  const lower = String(msg || '').toLowerCase()
  if (hasTraeRateLimitCode(lower)) return true
  return (
    lower.includes('rate limit') ||
    lower.includes('rate-limit') ||
    lower.includes('too many requests')
  )
}

/** ExchangeToken 的 TokenExpireAt 归一化为 Unix 秒（上游毫秒 ~1.7e12，秒 ~1.7e9）。 */
export function normalizeExpiresAt(v: number): number {
  if (v > 1e12) return Math.floor(v / 1000)
  return v
}

// ===== 请求头（headers.go） =====

/**
 * 请求头可选项。
 *
 * `soloFunction`：函数作用域。**只有非默认作用域**才补 `X-Ide-Function` /
 * `X-App-Function`（见 constants.ts 的 `soloFunctionNeedsHeader`）——默认作用域一个头都不加，
 * 保证「未配置 = 与改动前逐字节一致」。
 */
export interface SoloHeaderOptions {
  soloFunction?: string
}

export function soloHeaders(
  account: TraeAccount,
  stream: boolean,
  opts?: SoloHeaderOptions
): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': TRAE_UA,
    Authorization: `Cloud-IDE-JWT ${account.accessToken}`,
    'X-Cloudide-Token': account.accessToken,
    'X-Ide-Token': account.accessToken,
    'X-App-Id': TRAE_CONSTANTS.AppID,
    'X-App-Version': 'default',
    'X-Ide-Version': TRAE_CONSTANTS.IdeVersion,
    'X-Ide-Version-Code': TRAE_CONSTANTS.IdeVersionCode,
    'X-App-Version-Code': TRAE_CONSTANTS.IdeVersionCode,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'windows',
    'X-OS-Version': TRAE_CONSTANTS.OSVersion,
    'X-Device-Brand': TRAE_CONSTANTS.DeviceBrand,
    'Request-Traffic-Type': 'prod',
    // CN/SOLO 原生客户端同款头（对齐 Trae2api-cn `4f9451e` 的 SOLO 头补齐）。
    //
    // ⚠️ **未经验证的实验，不是缺陷修复**：目标侧不带这四个头今天也能跑通，加它们只是
    // 「与原生客户端对齐」。**回退方式**：删掉下面四行即可（`git revert` 亦可）。
    //
    // 只取「纯别名 + 设备元数据」四头。刻意**不**复刻源侧的 x-lscbd-aid / x-lscbd-platform /
    // x-ss-dp / x-plugin-channel（账号与插件渠道元数据，我们不知道真实值）、
    // x-bridge-transport: aha / x-ahanet-timeout（ZMQ 传输层）、x-lgw-req-sdk-type /
    // x-net-sdk-domain-dispatch / x-ttnet-bypass-*（腾讯网络 SDK 内部量）——这些在 Workers
    // 的 fetch 里没有对应实体，照抄没有依据。
    //
    // 判读指标（本仓已有插桩，见 CODING_NOTES「建连死线阶梯」）：上线后对比
    // `[trae-stream] ... connect=<ms>` 分布与 `rescued=true failedStages=` 救援率；
    // 若死连接率或救援率无改善，直接删掉这四行。
    'X-Device-Platform': 'windows',
    'X-Version-Code': TRAE_CONSTANTS.IdeVersionCode,
    'app-version': TRAE_CONSTANTS.IdeVersion,
    'package-type': 'stable_cn',
  }
  if (account.uid) h['X-Uid'] = account.uid
  if (account.machineId) h['X-Machine-Id'] = account.machineId
  if (account.deviceId) h['X-Device-Id'] = account.deviceId

  // 函数作用域头：与请求体的 `function` 同值（源侧 `build_traecode_headers` 同款，
  // 两个头都要写 —— 客户端确实是成对发的，只写一个可能被当成不一致）。
  // 默认作用域刻意不写（保持改动前的字节序列）。
  const fn = resolveSoloFunction(opts?.soloFunction)
  if (soloFunctionNeedsHeader(fn)) {
    h['X-App-Function'] = fn
    h['X-Ide-Function'] = fn
  }
  return h
}

export function ugHeaders(account: TraeAccount): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': TRAE_UA,
    Authorization: `Cloud-IDE-JWT ${account.accessToken}`,
    'X-User-Region': 'CN',
  }
  // 设备指纹头（checkin_credits/* 与积分接口必需）：官方客户端 bb() 注入。
  // 缺失或与账号绑定的 device_id 不一致会被上游以 9074 拒绝。
  if (account.deviceId) h['x-device-id'] = account.deviceId
  h['x-device-brand'] = TRAE_CONSTANTS.DeviceBrand
  h['x-device-type'] = 'windows'
  h['x-os-version'] = TRAE_CONSTANTS.OSVersion
  h['x-app-version'] = TRAE_CONSTANTS.IdeVersion
  return h
}

export function oauthHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': TRAE_UA,
  }
}

export function workHeaders(account: TraeAccount, stream: boolean, useChatAppId = false): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream, application/json' : 'application/json',
    'User-Agent': TRAE_WORK_UA,
    Authorization: `Cloud-IDE-JWT ${account.accessToken}`,
    'X-Cloudide-Token': account.accessToken,
    'X-Ide-Token': account.accessToken,
    'X-App-Id': useChatAppId ? TRAE_WORK_CONSTANTS.WorkAppIDChat : TRAE_WORK_CONSTANTS.WorkAppID,
    'X-Ide-Version': TRAE_WORK_CONSTANTS.WorkIdeVersion,
    'X-Ide-Version-Code': TRAE_WORK_CONSTANTS.WorkIdeVersionCode,
    'X-App-Version-Code': TRAE_WORK_CONSTANTS.WorkIdeVersionCode,
    'X-Version-Code': TRAE_WORK_CONSTANTS.WorkIdeVersionCode,
    'X-Device-Type': 'macos',
    'X-Device-Platform': 'darwin',
    'X-Platform': 'darwin',
    'X-OS': 'darwin',
    'X-OSType': 'darwin',
    'X-System': 'darwin',
    'Request-Traffic-Type': 'prod',
  }
  if (account.uid) h['X-Uid'] = account.uid
  if (account.machineId) h['X-Machine-Id'] = account.machineId
  if (account.deviceId) h['X-Device-Id'] = account.deviceId
  return h
}

// ===== 凭证解析 / 序列化（auth.go + login.sh 落盘格式） =====

/** 解码 JWT payload（不验签），用于缺 uid 时兜底。 */
function decodeJwtClaims(token: string): Record<string, any> | null {
  const parts = token.split('.')
  if (parts.length < 2) return null
  let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
  switch (payload.length % 4) {
    case 0: break
    case 2: payload += '=='; break
    case 3: payload += '='; break
    default: return null
  }
  try {
    return JSON.parse(atob(payload))
  } catch {
    return null
  }
}

function pickStr(obj: Record<string, any> | null | undefined, keys: string[]): string {
  if (!obj) return ''
  for (const k of keys) {
    const v = obj[k]
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
  }
  return ''
}

/**
 * 解析账号 JSON（兼容三种形态）：
 *  ① 嵌套形 {"auth":{accessToken,...},"account":{uid,...}}（登录脚本产出的 trae-*.json，camelCase）
 *  ② 扁平形 {"accessToken":...,"uid":...}（camelCase 或 snake_case）
 *  ③ 极简形 {"token":...,"machine_id":...,"device_id":...}
 * uid/nickname 缺失时从 accessToken JWT 兜底。
 */
export function parseAuth(jsonText: string): TraeAccount {
  let obj: Record<string, any>
  try {
    obj = JSON.parse(jsonText)
  } catch {
    throw new Error('不是合法的 JSON')
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON 结构不正确')

  const a: Record<string, any> = {}
  if (obj['auth'] && typeof obj['auth'] === 'object' && !Array.isArray(obj['auth'])) {
    // 嵌套形
    const auth = obj['auth']
    const account = obj['account'] && typeof obj['account'] === 'object' ? obj['account'] : {}
    a.accessToken = pickStr(auth, ['accessToken', 'access_token'])
    a.refreshToken = pickStr(auth, ['refreshToken', 'refresh_token'])
    a.expiresAt = auth['expiresAt'] ?? auth['expires_at'] ?? 0
    a.domain = pickStr(auth, ['domain'])
    a.apiHost = pickStr(auth, ['apiHost', 'api_host'])
    a.machineId = pickStr(auth, ['machineId', 'machine_id'])
    a.deviceId = pickStr(auth, ['deviceId', 'device_id'])
    a.devicePublicKey = pickStr(auth, ['devicePublicKey', 'device_public_key'])
    a.devicePrivateKey = pickStr(auth, ['devicePrivateKey', 'device_private_key'])
    a.uid = pickStr(account, ['uid', 'user_id', 'userId'])
    a.enterpriseId = pickStr(account, ['enterpriseId', 'enterprise_id'])
    a.nickname = pickStr(account, ['nickname'])
  } else {
    // 扁平形 / 极简形
    a.accessToken = pickStr(obj, ['accessToken', 'access_token', 'token'])
    a.refreshToken = pickStr(obj, ['refreshToken', 'refresh_token'])
    a.expiresAt = obj['expiresAt'] ?? obj['expires_at'] ?? 0
    a.domain = pickStr(obj, ['domain'])
    a.apiHost = pickStr(obj, ['apiHost', 'api_host'])
    a.machineId = pickStr(obj, ['machineId', 'machine_id'])
    a.deviceId = pickStr(obj, ['deviceId', 'device_id'])
    a.devicePublicKey = pickStr(obj, ['devicePublicKey', 'device_public_key'])
    a.devicePrivateKey = pickStr(obj, ['devicePrivateKey', 'device_private_key'])
    a.uid = pickStr(obj, ['uid', 'user_id', 'userId'])
    a.enterpriseId = pickStr(obj, ['enterpriseId', 'enterprise_id'])
    a.nickname = pickStr(obj, ['nickname'])
  }

  const account: TraeAccount = {
    accessToken: a.accessToken || '',
    refreshToken: a.refreshToken || '',
    expiresAt: typeof a.expiresAt === 'number' && Number.isFinite(a.expiresAt) ? a.expiresAt : 0,
    uid: a.uid || '',
  }
  if (a.apiHost) account.apiHost = a.apiHost
  if (a.domain) account.domain = a.domain
  if (a.machineId) account.machineId = a.machineId
  if (a.deviceId) account.deviceId = a.deviceId
  if (a.devicePublicKey) account.devicePublicKey = a.devicePublicKey
  if (a.devicePrivateKey) account.devicePrivateKey = a.devicePrivateKey
  if (a.enterpriseId) account.enterpriseId = a.enterpriseId
  if (a.nickname) account.nickname = a.nickname

  if (!account.accessToken) throw new Error('缺少 accessToken')
  // JWT 兜底 uid/nickname/enterpriseId
  if (!account.uid || !account.nickname || !account.enterpriseId) {
    const claims = decodeJwtClaims(account.accessToken)
    if (claims) {
      if (!account.uid) account.uid = pickStr(claims, ['uid', 'user_id', 'userId', 'sub', 'UserID'])
      if (!account.nickname) account.nickname = pickStr(claims, ['nickname', 'name', 'ScreenName'])
      if (!account.enterpriseId) account.enterpriseId = pickStr(claims, ['enterprise_id', 'enterpriseId', 'tenant_id', 'EnterpriseID'])
    }
  }
  return account
}

/** 序列化为存储用的规范化 JSON（扁平形，camelCase）。 */
export function serializeAccount(a: TraeAccount): string {
  const obj: Record<string, any> = {
    accessToken: a.accessToken,
    refreshToken: a.refreshToken,
    expiresAt: a.expiresAt,
    uid: a.uid,
  }
  if (a.nickname) obj.nickname = a.nickname
  if (a.enterpriseId) obj.enterpriseId = a.enterpriseId
  if (a.apiHost) obj.apiHost = a.apiHost
  if (a.domain) obj.domain = a.domain
  if (a.machineId) obj.machineId = a.machineId
  if (a.deviceId) obj.deviceId = a.deviceId
  if (a.devicePublicKey) obj.devicePublicKey = a.devicePublicKey
  if (a.devicePrivateKey) obj.devicePrivateKey = a.devicePrivateKey
  return JSON.stringify(obj)
}

// ===== HTTP 辅助 =====

/** 短 JSON 请求（ExchangeToken/模型/签到/积分）；非 2xx 抛 {kind,status,msg}。 */
async function doJson(
  url: string,
  headers: Record<string, string>,
  bodyObj: Record<string, any>,
  timeoutMs = 30000
): Promise<any> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    // 连接层失败（DNS/TLS/建连超时/被掐断）打 transport 标记，与 chatStream/chatWorkStream 同纪律：
    // 调用方据此「不罚号」——一次网络抖动不该把健康账号刷进冷却（见 CODING_NOTES
    //「连接层/收尾层失败不是账号故障，禁止罚号」）。此前这里抛裸 Error，token 预刷新阶段的
    // 抖动会被 proxy 的 refresh catch 当成账号故障冷却 10 分钟。
    const err = new Error(`request failed: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
    ;(err as any).kind = 'transport'
    throw err
  }
  const raw = await response.text()
  if (response.status >= 400) {
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`upstream ${kind} (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number; msg?: string }
    ;(err as any).kind = kind
    ;(err as any).status = response.status
    ;(err as any).msg = raw.substring(0, 200)
    throw err
  }
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    throw new Error(`parse failed ${url}: ${raw.substring(0, 200)}`)
  }
}

/** 同 doJson 但返回原始响应文本（诊断/需要保留 JSON 原始结构时用）。 */
async function doJsonText(
  url: string,
  headers: Record<string, string>,
  bodyObj: Record<string, any>,
  timeoutMs = 30000
): Promise<string> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    // 同 doJson：连接层失败打 transport 标记（调用方据此不罚号）。
    const err = new Error(`request failed: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
    ;(err as any).kind = 'transport'
    throw err
  }
  const raw = await response.text()
  if (response.status >= 400) {
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`upstream ${kind} (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number; msg?: string }
    ;(err as any).kind = kind
    ;(err as any).status = response.status
    ;(err as any).msg = raw.substring(0, 200)
    throw err
  }
  return raw
}

// ===== ExchangeToken / 用户信息 =====

export interface TokenExchangeResult {
  accessToken: string
  refreshToken: string
  expiresAt: number
  /** 设备绑定续期时生成/沿用的设备公钥 PEM（调用方需写回账号） */
  devicePublicKey?: string
  /** 设备绑定续期时生成/沿用的设备私钥 PEM（调用方需写回账号） */
  devicePrivateKey?: string
  /** 设备绑定续期时规范化后的 device_id（调用方需写回账号，供后续请求头使用） */
  deviceId?: string
  /** 设备绑定续期时规范化后的 machine_id（调用方需写回账号，供后续请求头使用） */
  machineId?: string
}

function parseTokenExchangeResult(data: any, fallbackRefresh: string): TokenExchangeResult | null {
  const result = data?.Result ?? data?.result
  if (!result || !result.Token) return null
  let expiresAt = 0
  if (Number(result.TokenExpireAt) > 0) {
    expiresAt = normalizeExpiresAt(Number(result.TokenExpireAt))
  } else if (Number(result.TokenExpireDuration) > 0) {
    expiresAt = Math.floor(Date.now() / 1000) + Number(result.TokenExpireDuration)
  }
  return {
    accessToken: result.Token,
    refreshToken: result.RefreshToken || result.refreshToken || fallbackRefresh,
    expiresAt,
  }
}

/** host / domain 是否为 Trae CN 站点（只有 CN 走设备绑定 ExchangeToken）。 */
function isTraeCnEndpoint(account: TraeAccount): boolean {
  if (account.domain === 'trae.cn' || account.domain === 'trae.com.cn') return true
  const host = account.apiHost || TRAE_CONSTANTS.OAuthHost
  try {
    const h = new URL(host).hostname.toLowerCase()
    return h === 'trae.cn' || h.endsWith('.trae.cn') || h === 'trae.com.cn' || h.endsWith('.trae.com.cn')
  } catch {
    return false
  }
}

/**
 * 设备绑定续期：POST /trae/api/v3/oauth/ExchangeToken，携带 DeviceInfo + DeviceProof。
 * 续出的 JWT 绑定到账号设备；每轮尝试 SOLO_PC / IDE_PC 两种客户端身份（对齐官方客户端）。
 * 没有设备密钥时先现场生成一对（返回值由调用方持久化）。
 */
async function deviceBoundExchange(account: TraeAccount): Promise<TokenExchangeResult> {
  const identity = await ensureTraeDeviceIdentity(account.deviceId, account.machineId, account.uid)
  const deviceId = identity.deviceId
  const machineId = identity.machineId
  let devicePublicKey = account.devicePublicKey || ''
  let devicePrivateKey = account.devicePrivateKey || ''
  if (!hasTraeDeviceKey({ devicePublicKey, devicePrivateKey })) {
    const key = await generateTraeDeviceKey()
    devicePublicKey = key.devicePublicKey
    devicePrivateKey = key.devicePrivateKey
  }
  const host = TRAE_DEVICE_EXCHANGE.Host.replace(/\/+$/, '')
  let lastErr: Error | null = null
  for (const id of TRAE_DEVICE_EXCHANGE.Identities) {
    let response: Response
    try {
      const proof = await signTraeDeviceProof(
        TRAE_DEVICE_EXCHANGE.Path,
        id.ClientID,
        account.refreshToken,
        devicePrivateKey
      )
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(account.accessToken ? { Authorization: `Cloud-IDE-JWT ${account.accessToken}` } : {}),
      }
      response = await fetch(host + TRAE_DEVICE_EXCHANGE.Path, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ClientID: id.ClientID,
          ClientSecret: '',
          RefreshToken: account.refreshToken,
          DeviceInfo: {
            DeviceID: deviceId,
            MachineID: machineId,
            PlatformCode: id.PlatformCode,
            DeviceType: 'PC',
            DeviceName: '',
            DeviceModel: '',
            ClientVersion: id.ClientVersion,
            DevicePublicKey: devicePublicKey,
            DeviceBrand: TRAE_DEVICE_EXCHANGE.DeviceBrand,
            DeviceCPU: TRAE_DEVICE_EXCHANGE.DeviceCPU,
            OSInfo: TRAE_DEVICE_EXCHANGE.OSInfo,
            OSVersion: TRAE_DEVICE_EXCHANGE.OSVersion,
          },
          DeviceProof: proof,
          IDEVersion: id.ClientVersion,
        }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (e) {
      const err = new Error(`device exchange transport error: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
      ;(err as any).kind = 'transport'
      // 网络层失败换客户端身份/端点都没有信息增益：直接抛出，由调用方按 transport 处理
      throw err
    }
    const raw = await response.text().catch(() => '')
    let data: any = null
    try { data = raw ? JSON.parse(raw) : null } catch { data = null }
    const parsed = parseTokenExchangeResult(data, account.refreshToken)
    if (response.status < 400 && parsed) {
      return { ...parsed, devicePublicKey, devicePrivateKey, deviceId, machineId }
    }
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`device exchange failed (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number }
    ;(err as any).kind = kind
    ;(err as any).status = response.status
    lastErr = err
  }
  throw lastErr || new Error('device exchange failed')
}

/**
 * 刷新 access token：Trae CN 优先走设备绑定续期（ExchangeToken + DeviceProof），
 * 失败则回退旧 /cloudide ExchangeToken（不绑定设备，保持向后兼容）。
 * 失败时抛错且不返回部分结果（旧 refreshToken 可重试）。
 */
export async function exchangeToken(account: TraeAccount): Promise<TokenExchangeResult> {
  if (!account.refreshToken || !account.refreshToken.trim()) throw new Error('no refreshToken')
  if (isTraeCnEndpoint(account)) {
    try {
      return await deviceBoundExchange(account)
    } catch (e) {
      // transport 失败不换端点重试（网络断了换端点只会再等一次超时）
      if ((e as any).kind === 'transport') throw e
      /* 回退旧端点：设备绑定接口拒绝/不可用时保持原有能力 */
    }
  }
  const host = account.apiHost || TRAE_CONSTANTS.OAuthHost
  const data = await doJson(
    host + TRAE_CONSTANTS.EpExchange,
    oauthHeaders(),
    {
      ClientID: TRAE_CONSTANTS.ClientID,
      RefreshToken: account.refreshToken,
      ClientSecret: '-',
      UserID: '',
    }
  )
  const result = parseTokenExchangeResult(data, account.refreshToken)
  if (!result) throw new Error('refresh_failed: no token in response — re-login required')
  return result
}

/** 判断 token 是否将在 withinSec 内过期（或已过期/无 expiry）。 */
export function needsTraeRefresh(account: TraeAccount, withinSec = 24 * 60 * 60): boolean {
  if (account.expiresAt <= 0) return true
  return Math.floor(Date.now() / 1000) + withinSec >= account.expiresAt
}

/** 查询账号信息（登录/校验用）。失败抛错。 */
export async function getUserInfo(account: TraeAccount): Promise<{ uid: string; nickname: string; enterpriseId: string }> {
  const host = account.apiHost || TRAE_CONSTANTS.OAuthHost
  const headers = oauthHeaders()
  headers['X-Cloudide-Token'] = account.accessToken
  const data = await doJson(host + TRAE_CONSTANTS.EpUserInfo, headers, {
    ReqSource: 'IDE',
    IDEVersion: TRAE_CONSTANTS.IdeVersion,
  })
  const r = data?.Result || data
  return {
    uid: pickStr(r, ['UserID', 'uid', 'user_id']),
    nickname: pickStr(r, ['ScreenName', 'nickname', 'name']),
    enterpriseId: pickStr(r, ['EnterpriseID', 'enterprise_id', 'TenantID']),
  }
}

// ===== 模型 =====

/**
 * 拉 SOLO 模型表（get_detail_param）。
 *
 * ## 为什么现在要传 function（而不是固定 solo_work_lite）
 *
 * `get_detail_param` 的目录**按 function 隔离**：同一个 `config_name` 可能只在某一个
 * 作用域里存在（源侧实测 `kimi-k3` / `kimi-k2.7-code` / doubao 系在 `chat_v3` 池里
 * 直接 4001，而 `solo_work_lite` 有）。把目录固定读一个作用域，再拿它去给另一个作用域
 * 的请求挑模型，就会出现「模型列表里明明有，调用却 4001」。
 *
 * 默认值仍是 `solo_work_lite`，所以未配置的部署行为不变。
 */
export async function fetchTraeModels(
  account: TraeAccount,
  opts?: { soloFunction?: string }
): Promise<TraeModelInfo[]> {
  const fn = resolveSoloFunction(opts?.soloFunction)
  const data = await doJson(
    TRAE_CONSTANTS.AgentHost + TRAE_CONSTANTS.EpModels,
    soloHeaders(account, false, { soloFunction: opts?.soloFunction }),
    {
      function: fn,
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
      mode_type: null,
      agent_type: null,
    },
    30000
  )
  const list = data?.config_info_list
  if (!Array.isArray(list)) throw new Error('models api parse: missing config_info_list')
  const out: TraeModelInfo[] = []
  for (const cfg of list) {
    const id = typeof cfg?.config_name === 'string' ? cfg.config_name : ''
    if (!id) continue
    out.push({
      id,
      name: cfg?.display_config?.display_name || '',
      contextWindow: Number(cfg?.max_input_tokens) || 0,
      maxTokens: Number(cfg?.max_output_tokens) || 0,
      endpoint: fn,
      endpoints: [fn],
    })
  }
  if (out.length === 0) {
    // 空列表**不是失败**：不抛错，把「要不要负缓存」的决定权交给调用方。
    // 对齐 Trae2api-cn `get_models`（83a782d）：上游目录为空时不写缓存，下次请求立刻重试
    // —— 抛错会让 admin 侧按「失败」负缓存 5min，把一次空响应放大成 5 分钟看不见新模型。
    return out
  }
  return out
}

/**
 * 拉**多个** function 作用域的目录并合并成一张表（去重 + 记录来源）。
 *
 * ## 为什么值得多打几次上游
 *
 * 作用域的目录互不包含（`glm-5.3` 只在 `solo_work_remote`、`Doubao-Seed-Code` 只在
 * `solo_agent_remote`、`kimi-k2.8-preview` 只在 `chat_v3`）。只读一个作用域时，面板上
 * 「模型列表」会缺掉其它作用域的独占模型 —— 用户看到的是
 * 「客户端明明有这个模型，网关列表里没有」。
 *
 * ## 为什么顺序就是优先级
 *
 * 合并时**保留先到的条目**，而默认遍历顺序是 `TRAE_CHAT_FUNCTIONS`（`solo_work_remote`
 * 打头）。这与 `dsh-connect-trae` 的 `TRAE_CHANNEL_PRIORITY` 同口径：一个 config 被多个
 * function 列出时，归**排在前面的那个** function 所有，后续调用也用它。
 *
 * ## 失败语义
 *
 * 单个作用域失败**不让整体失败**：只要有一个作用域返回了非空目录就返回它。全部失败才抛错，
 * 让 admin 侧按既有逻辑负缓存/回退静态表。
 */
export async function fetchTraeModelsForFunctions(
  account: TraeAccount,
  functions: readonly string[] = TRAE_CHAT_FUNCTIONS
): Promise<TraeModelInfo[]> {
  const merged = new Map<string, TraeModelInfo>()
  let lastErr: Error | null = null
  let anyOk = false
  for (const fn of functions) {
    try {
      const list = await fetchTraeModels(account, { soloFunction: fn })
      anyOk = true
      for (const mi of list) {
        const existing = merged.get(mi.id)
        if (!existing) {
          merged.set(mi.id, { ...mi, endpoint: fn, endpoints: [fn] })
          continue
        }
        // 同一模型被多个作用域声明：保留先到的（顺序即优先级，默认 solo_work_lite 优先，
        // 与「未配置时走的正是它」一致），只补 endpoints 列表。
        const eps = existing.endpoints ?? (existing.endpoint ? [existing.endpoint] : [])
        if (!eps.includes(fn)) eps.push(fn)
        existing.endpoints = eps
      }
    } catch (e) {
      lastErr = e as Error
    }
  }
  if (merged.size === 0) {
    if (!anyOk && lastErr) throw lastErr
    return []
  }
  return [...merged.values()]
}

// ===== 签到 / 积分（api.trae.cn） =====

export interface TraeCheckinStatus {
  checkedIn: boolean
  credits: number
  enable: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 从签到/积分响应里取业务 code（可能顶层也可能在 data 里）。 */
function checkinCode(data: any): number {
  if (data && typeof data === 'object') {
    if (typeof data.code === 'number') return data.code
    if (data.data && typeof data.data === 'object' && typeof data.data.code === 'number') return data.data.code
  }
  return 0
}

/** success 字段显式为 false 视为业务失败。 */
function checkinRejected(data: any): boolean {
  return !!(data && typeof data === 'object' && data.success === false)
}

function checkinMessage(message?: string, msg?: string): string {
  const m = (message || '').trim()
  return m || (msg || '').trim()
}

/** 把业务 code 转成可读错误；9074 是设备指纹失败（需重新登录换合法 device_id）。 */
function checkinBizError(code: number, msg: string): string {
  if (code === 9074 || /9074/.test(msg)) {
    return `设备指纹校验失败（9074）：账号绑定的 device_id 无效，请重新登录该账号以更新设备标识（${msg || ''}）`.trim()
  }
  const trimmed = msg || `code=${code}`
  return code !== 0 ? `code=${code} msg=${trimmed}` : trimmed
}

export async function fetchCheckinStatus(account: TraeAccount): Promise<TraeCheckinStatus> {
  const data = await doJson(TRAE_CONSTANTS.UgHost + TRAE_CONSTANTS.EpCheckinStatus, ugHeaders(account), {})
  const code = checkinCode(data)
  if (code !== 0 || checkinRejected(data)) {
    throw new Error(checkinBizError(code, checkinMessage(data?.message, data?.msg)))
  }
  return {
    checkedIn: data?.checked_in === true,
    credits: Number(data?.credits) || 0,
    enable: data?.enable === true,
  }
}

/** 9074 限流/指纹失败后的重试等待（对齐 workbuddy-wild 生产默认 8s）。 */
const CHECKIN_RETRY_DELAY_MS = 8000

/** 业务码 9095 = TRAE 官方「当前设备今日已签到」 */
export const TRAE_CHECKIN_IDEMPOTENT_CODES = [9095]

/**
 * 专属中文关键词（对齐 workbuddy-billing.ts BARE_MARKERS 纪律）。
 * 刻意排除泛词「今日」（会误伤「今日限流」「今日系统维护」）以及英文「already」
 * （会误伤网络层 EADDRINUSE 或 5xx WAF 报错）。
 */
export const TRAE_CHECKIN_IDEMPOTENT_MARKERS = [
  '今天已签到',
  '今日已签到',
  '已签到',
  '已经签到',
  '重复签到',
  '已完成签到',
]

/**
 * 判定 TRAE 签到抛出的错误是否可能表示「已签到/幂等重复」。
 * 仅用于决定是否触发 status 后置复核，绝不单独作为直接成功的依据。
 */
export function isAlreadyTraeCheckin(err: unknown): boolean {
  if (err === null || err === undefined) return false
  const anyErr = err as any
  // 传输层/网络层失败直接排除
  if (anyErr?.kind === 'transport') return false
  // HTTP 非 200 响应直接排除（即使 body 包含 already 等词）
  if (typeof anyErr?.status === 'number' && anyErr.status >= 400) return false

  const msg = err instanceof Error ? err.message : String(err)
  // 业务码 9095
  for (const code of TRAE_CHECKIN_IDEMPOTENT_CODES) {
    if (msg.includes(String(code))) return true
  }
  // 中文专属签到文案匹配
  for (const m of TRAE_CHECKIN_IDEMPOTENT_MARKERS) {
    if (msg.includes(m)) return true
  }
  return false
}

export async function performCheckinClaim(account: TraeAccount): Promise<{ already: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await doJson(TRAE_CONSTANTS.UgHost + TRAE_CONSTANTS.EpCheckinClaim, ugHeaders(account), {})
    const code = checkinCode(data)
    const rejected = checkinRejected(data)
    // 9074 → 稍候重试一次（幂等，重试后仍失败再抛错）
    if (code === 9074 && attempt === 0) {
      await sleep(CHECKIN_RETRY_DELAY_MS)
      continue
    }
    // 9095 = 当前设备今日已签到（幂等，视为成功，交由后置 status 校验最终状态）
    if (code === 9095) return { already: true }
    if (code !== 0 || rejected) {
      const msg = checkinMessage(data?.message, data?.msg)
      throw new Error(checkinBizError(code, msg) + (rejected && code === 0 ? ' (success=false)' : ''))
    }
    return { already: false }
  }
  throw new Error('checkin claim failed: code=9074 持续限流/指纹失败')
}

/** 聚合剩余积分（ide_user_ent_usage）：每包 credits_limit（总量）− credits_amount（已用），负值按 0。 */
export async function fetchUserEntUsage(account: TraeAccount): Promise<number> {
  const details = await fetchUserEntUsageDetails(account)
  return details.total
}

/**
 * 权益包时间戳归一化为 Unix 秒。
 * 上游 `entitlement_base_info.end_time` / `start_time` 实测为秒（如 1763038285），
 * 但社区样本存在毫秒变体，故 >1e12 视为毫秒除以 1000（同 normalizeExpiresAt 口径）。
 * 0 / 非数 / 负数 → 0（长期有效或未下发，由面板渲染为「长期」）。
 */
function normalizePackEpoch(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n)
}

/** 取可选数字：非数/NaN → undefined（不写假 0，避免面板显示误导性状态）。 */
function toOptionalNum(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 详细查询各权益包积分，区分 ideCredits 与 workCredits */
export async function fetchUserEntUsageDetails(account: TraeAccount): Promise<TraeEntUsageDetails> {
  const raw = await doJsonText(TRAE_CONSTANTS.UgHost + TRAE_CONSTANTS.EpEntUsage, ugHeaders(account), {})
  let data: any
  try { data = JSON.parse(raw) } catch { data = null }
  const packs = data?.user_entitlement_pack_list
  if (!Array.isArray(packs)) throw new Error('ent usage parse: missing user_entitlement_pack_list')
  let total = 0
  let workCredits = 0
  let ideCredits = 0
  const packList: TraeEntPackInfo[] = []
  for (const p of packs) {
    const quota: Record<string, any> = p?.entitlement_base_info?.quota || {}
    const used = Number(p?.usage?.credits_amount) || 0
    const limit = Number(quota?.credits_limit) || 0
    const rem = Math.max(0, limit - used)
    total += rem
    const packName = (
      p?.entitlement_base_info?.name ||
      p?.entitlement_base_info?.pack_name ||
      p?.pack_name ||
      p?.pack_type_name ||
      ''
    ).toLowerCase()
    const isWorkPack =
      packName.includes('work') ||
      packName.includes('agent') ||
      packName.includes('工作') ||
      packName.includes('专属') ||
      packName.includes('专享') ||
      p?.pack_type === 2 ||
      p?.biz_type === 'work' ||
      p?.entitlement_base_info?.biz_type === 'work'
    if (isWorkPack) {
      workCredits += rem
    } else {
      ideCredits += rem
    }
    const idStr = p?.entitlement_base_info?.entitlement_id || p?.entitlement_id || p?.pack_id || ''
    const fallbackName = limit === 150 ? '每日签到包(150)' : limit === 200 ? '每日签到包(200)' : limit === 500 ? '赠送通用包(500)' : '通用权益包'
    const rawName = p?.entitlement_base_info?.name || p?.entitlement_base_info?.pack_name || p?.pack_name || p?.pack_type_name || (idStr ? `权益包(${idStr})` : fallbackName)
    packList.push({
      name: rawName,
      limit,
      used,
      rem,
      isWork: isWorkPack,
      packType: p?.pack_type ?? p?.entitlement_base_info?.pack_type,
      bizType: p?.biz_type ?? p?.entitlement_base_info?.biz_type,
      // 到期/生效时刻：上游 entitlement_base_info.end_time / start_time（Unix 秒）。
      // 兼容毫秒时间戳（>1e12 视为 ms）；0/非数 = 长期有效，保留 0 由面板渲染成「长期」。
      expireAt: normalizePackEpoch(p?.entitlement_base_info?.end_time),
      startAt: normalizePackEpoch(p?.entitlement_base_info?.start_time),
      status: toOptionalNum(p?.status),
      productType: p?.entitlement_base_info?.product_type ?? p?.product_type,
      entitlementId: idStr ? String(idStr) : undefined,
    })
  }
  return { ideCredits, workCredits, total, packs: packList }
}

// ===== 对话（llm_utils_chat） =====

/**
 * 连接阶段（fetch 发起 → 收到响应头）耗时采样。由调用方传入，用于把
 * 「30s 建连超时」写进 KV 日志/错误文案——2026-10-07 定责发现这类 503 原先
 * 只有一句含糊的 `The operation was aborted`，且在面板上完全不可见。
 */
export interface TraeConnectTiming {
  /** 本次连接阶段实际耗时 ms（成功=到响应头；失败=已等待时长） */
  connectMs?: number
  /** true = 到点被网关自己的建连死线（`TRAE_CONNECT_DEADLINES_MS` 当前段 / 默认 `TRAE_CHAT_CONNECT_TIMEOUT_MS`）掐断，而非上游/网络自己断 */
  connectTimeout?: boolean
}

/**
 * `chatStream` 的可选项（全部可选；不传 = 与改动前逐字节一致）。
 *
 * `soloFunction`：函数作用域（请求体 `function` + `X-Ide-Function`/`X-App-Function`）。
 * `sessionId`：会话/账单键；不传由 `prepareBody` 现生成一个 UUID。
 * `modelName`：目录 raw model 名，仅在不同于 `config_name` 时才写入。
 */
export interface ChatStreamOptions {
  soloFunction?: string
  sessionId?: string
  modelName?: string
}

/**
 * 发 llm_utils_chat 请求（body 为已改写对象，内部再 prepareBody 序列化）。
 * 非 2xx 时抛带 kind/status/msg 的错误；成功返回 Response（stream=true 时为 SSE 流）。
 *
 * `connectTimeoutMs`：本段的建连死线。调用方按 `TRAE_CONNECT_DEADLINES_MS` 逐段传入；
 * 不传则用默认单段上限（行为与改前一致）。
 */
export async function chatStream(
  account: TraeAccount,
  bodyObj: Record<string, any>,
  timing?: TraeConnectTiming,
  connectTimeoutMs: number = TRAE_CHAT_CONNECT_TIMEOUT_MS,
  opts?: ChatStreamOptions
): Promise<Response> {
  const payload = prepareBody(JSON.stringify(bodyObj), {
    soloFunction: opts?.soloFunction,
    sessionId: opts?.sessionId,
    modelName: opts?.modelName,
  })
  // 流式响应不能设总超时：思考模型（glm-5.2/DeepSeek-V4-Pro 等）可能思考数十秒
  // 才出首字节，AbortSignal.timeout(30s) 会从 fetch 开始计时、在思考期间把整个流
  // 掐断（用户实测思考 ~25s 后输出被截断）。只对"建立连接 + 响应头"设超时，
  // 响应头到达后取消计时，body 流交给上层 withSSEKeepAlive（180s idle 兜底）自然结束。
  const controller = new AbortController()
  const startedAt = Date.now()
  const connectTimer = setTimeout(() => {
    if (timing) timing.connectTimeout = true
    // 自描述 abort reason：不再是裸 abort() 的含糊 "The operation was aborted"，
    // 线上据此一眼区分「我们掐的 30s 建连超时」与「上游/网络自己断的」。
    // （workerd 是否把 reason 透传成 fetch 的拒绝原因未在本地验证；不透传时行为不变。）
    controller.abort(new Error(`connect timeout ${connectTimeoutMs}ms`))
  }, connectTimeoutMs)
  let response: Response
  try {
    response = await fetch(TRAE_CONSTANTS.AgentHost + TRAE_CONSTANTS.EpChat, {
      method: 'POST',
      headers: soloHeaders(account, true, { soloFunction: opts?.soloFunction }),
      body: payload,
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(connectTimer)
    if (timing) timing.connectMs = Date.now() - startedAt
    // 网络/连接中断（建立连接超时、客户端掐断、DNS/网络异常等）→ 标记为 transport。
    // 这类错误与账号健康无关（token/权益没问题），不能计入账号错误冷却，否则
    // 一次网络抖动会把整个账号池刷成 no_healthy_account。
    const err = new Error(`chat transport error: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
    ;(err as any).kind = 'transport'
    throw err
  }
  clearTimeout(connectTimer)
  if (timing) timing.connectMs = Date.now() - startedAt
  if (response.status >= 400) {
    const raw = await response.text().catch(() => '')
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`upstream ${kind} (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number; msg?: string }
    ;(err as any).kind = kind
    ;(err as any).status = response.status
    ;(err as any).msg = raw.substring(0, 200)
    throw err
  }
  return response
}

// ===== Work 通道对话（create_agent_task）与双通道积分探测 =====

/** 从 messages 列表中提取最后一条 user 输入文本 */
export function extractLastUserPrompt(messages: any[]): string {
  if (!Array.isArray(messages)) return '你好'
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    if (m.role === 'user') {
      if (typeof m.content === 'string' && m.content.trim() !== '') {
        return m.content
      }
      if (Array.isArray(m.content)) {
        let text = ''
        for (const part of m.content) {
          if (part && typeof part === 'object' && typeof part.text === 'string') {
            text += part.text
          }
        }
        if (text.trim() !== '') return text
      }
    }
  }
  return '你好'
}

/** 构造 Work 通道 create_agent_task 原生上行载荷（对齐 trae2api BuildNativeTaskPayload） */
export function buildNativeTaskPayload(
  account: TraeAccount,
  model: string,
  prompt: string,
  convId?: string,
  sessId?: string
): Record<string, any> {
  const conversationId = convId || crypto.randomUUID()
  const sessionId = sessId || crypto.randomUUID()
  const msgId = crypto.randomUUID()

  const rawModel = (model || TRAE_WORK_CONSTANTS.DefaultWorkModel).trim()
  let internalModelName = rawModel
  if (!internalModelName.endsWith('__dev')) {
    internalModelName = rawModel + '__dev'
  }

  const queryJson = JSON.stringify([
    {
      type: 'text',
      data: { content: prompt },
    },
  ])

  return {
    conversation_id: conversationId,
    session_id: sessionId,
    user_id: account.uid,
    device_id: account.deviceId || '',
    agent_type: TRAE_WORK_CONSTANTS.WorkAgentType,
    model_name: internalModelName,
    config_name: model,
    ide_version: TRAE_WORK_CONSTANTS.WorkIdeVersion,
    version_code: Number(TRAE_WORK_CONSTANTS.WorkIdeVersionCode) || 20260901,
    mode_type: 1,
    plugin_channel: 'stable',
    history_id_list: [],
    user_input: {
      id: msgId,
      query: queryJson,
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
    },
  }
}

/**
 * 发送 Work 通道请求（create_agent_task，纯协议 HTTP/2 直连）。
 * `connectTimeoutMs` 同 `chatStream`：按 `TRAE_CONNECT_DEADLINES_MS` 逐段传入。
 */
export async function chatWorkStream(
  account: TraeAccount,
  model: string,
  prompt: string,
  timing?: TraeConnectTiming,
  connectTimeoutMs: number = TRAE_CHAT_CONNECT_TIMEOUT_MS
): Promise<Response> {
  const payload = buildNativeTaskPayload(account, model, prompt)
  const controller = new AbortController()
  const startedAt = Date.now()
  const connectTimer = setTimeout(() => {
    if (timing) timing.connectTimeout = true
    controller.abort(new Error(`connect timeout ${connectTimeoutMs}ms`)) // 同 chatStream：自描述 abort reason
  }, connectTimeoutMs)
  let response: Response
  try {
    response = await fetch(TRAE_WORK_CONSTANTS.WorkTargetHost + TRAE_WORK_CONSTANTS.EpCreateAgentTask, {
      method: 'POST',
      headers: workHeaders(account, true, true),
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(connectTimer)
    if (timing) timing.connectMs = Date.now() - startedAt
    const err = new Error(`chat work transport error: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
    ;(err as any).kind = 'transport'
    throw err
  }
  clearTimeout(connectTimer)
  if (timing) timing.connectMs = Date.now() - startedAt
  if (response.status >= 400) {
    const raw = await response.text().catch(() => '')
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`upstream work ${kind} (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number; msg?: string }
    ;(err as any).kind = kind
    ;(err as any).status = response.status
    ;(err as any).msg = raw.substring(0, 200)
    throw err
  }
  return response
}

/** 从 SSE 数据块或 JSON 响应中提取 cn_credits_remain_info (双通道积分快照) */
export function extractCreditsFromChunk(text: string): TraeCreditsSnapshot | null {
  if (!text) return null
  // 1. 正则匹配 cn_credits_remain_info 对象（兼容常规 JSON 与转义引号）
  const hit = /\\?"cn_credits_remain_info\\?"\s*:\s*\\?\{([^}]+)\\?\}/.exec(text)
  if (hit) {
    const inner = hit[1]
    const ideHit = /\\?"ide_credits\\?"\s*:\s*([0-9.]+)/.exec(inner)
    const workHit = /\\?"work_credits\\?"\s*:\s*([0-9.]+)/.exec(inner)
    if (ideHit || workHit) {
      return {
        ideCredits: ideHit ? Number(ideHit[1]) : 0,
        workCredits: workHit ? Number(workHit[1]) : 0,
      }
    }
  }

  // 2. SSE data 行切分反序列化
  const lines = text.split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const obj = JSON.parse(payload)
      const info =
        obj?.cn_credits_remain_info ||
        obj?.data?.cn_credits_remain_info ||
        obj?.payload?.cn_credits_remain_info
      if (info && typeof info === 'object') {
        const ide = Number(info.ide_credits)
        const work = Number(info.work_credits)
        return {
          ideCredits: Number.isFinite(ide) ? ide : 0,
          workCredits: Number.isFinite(work) ? work : 0,
        }
      }
    } catch {
      // 容错非标准 JSON
    }
  }

  return null
}

/**
 * 实时探测双通道积分余额 (ide_credits vs work_credits)。
 * 1. 优先通过 Work 专有节点 (api5-normal.mchost.guru) 以 workHeaders 发送 ping 请求；
 * 2. 次选备用节点 (trae-api-cn.mchost.guru) 探测；若返回 4008 则确认账号有效但 Work 额度为 0；
 * 3. 严格禁止发起普通 SOLO 模型 (glm-5.2) ping，彻底杜绝探针扣减用户通用积分；
 * 4. 结合官方免扣费接口 fetchUserEntUsageDetails 获取权威通用积分与权益包详情。
 */
export async function probeTraeCredits(account: TraeAccount): Promise<TraeCreditsSnapshot | null> {
  const pingWorkPayload = {
    function: TRAE_WORK_CONSTANTS.WorkAgentType,
    config_name: TRAE_WORK_CONSTANTS.DefaultWorkModel,
    model: TRAE_WORK_CONSTANTS.DefaultWorkModel,
    stream: true,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'ping' }],
      },
    ],
  }

  let lastHost = ''
  let lastStatus = 0
  let lastErrInfo = ''

  // 仅针对 Work 专有通道节点探测 (api5-normal.mchost.guru / trae-api-cn.mchost.guru)
  // 严禁发送普通 SOLO 模型 (glm-5.2) ping，彻底杜绝探针额外消耗用户通用积分
  const workHosts = [TRAE_WORK_CONSTANTS.WorkTargetHost, TRAE_WORK_CONSTANTS.WorkSoloHost]
  for (const host of workHosts) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6000)
    try {
      const resp = await fetch(host + TRAE_CONSTANTS.EpChat, {
        method: 'POST',
        headers: workHeaders(account, true, true),
        body: JSON.stringify(pingWorkPayload),
        signal: controller.signal,
      })
      clearTimeout(timer)

      // 4008/1005: 账号凭证有效，但 Work 专属额度用尽 (归零)
      if (resp.status === 4008 || resp.status === 1005) {
        const ent = await fetchUserEntUsageDetails(account).catch(() => ({ ideCredits: 0, workCredits: 0, total: 0, packs: [] }))
        return {
          ideCredits: ent.ideCredits,
          workCredits: 0,
          host,
          status: resp.status,
          info: 'Work 专属额度用尽 (4008/1005)',
        }
      }

      if (resp.status >= 400) {
        const errText = await resp.text().catch(() => '')
        if (errText.includes('4008') || errText.includes('1005') || errText.toLowerCase().includes('quota')) {
          const ent = await fetchUserEntUsageDetails(account).catch(() => ({ ideCredits: 0, workCredits: 0, total: 0, packs: [] }))
          return {
            ideCredits: ent.ideCredits,
            workCredits: 0,
            host,
            status: resp.status,
            info: 'Work 专属额度用尽 (quota exceeded)',
          }
        }
        lastHost = host
        lastStatus = resp.status
        lastErrInfo = `HTTP ${resp.status}: ${errText.slice(0, 120)}`
        continue
      }

      if (!resp.body) continue

      lastHost = host
      lastStatus = resp.status
      lastErrInfo = `HTTP ${resp.status}: 上游未下发 Work 配额（账号在官方确无 Work 额度）`

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (buffer.length < 65536) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const snap = extractCreditsFromChunk(buffer)
          if (snap) {
            await reader.cancel().catch(() => {})
            return {
              ...snap,
              host,
              status: resp.status,
              info: '成功提取 cn_credits_remain_info',
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    } catch (e) {
      clearTimeout(timer)
      lastHost = host
      lastErrInfo = `网络异常: ${(e as Error).message || String(e)}`
    }
  }

  // Work 端点不可达或未返回有效流时，回退到免扣费的官方权益包接口。
  // 回退也失败时返回 null（余额未知），不再伪造 {0,0}：调用方会把 0 当成「Work 余额不足」
  // 写回面板并给账号上 12h 冷却（2026-09-16「面板 Work 积分显示 0」的同类问题）。
  const ent = await fetchUserEntUsageDetails(account).catch(() => null)
  if (!ent) return null
  return {
    ideCredits: ent.ideCredits,
    workCredits: ent.workCredits,
    host: lastHost || workHosts[0],
    status: lastStatus,
    info: lastErrInfo || 'Work 专属端点未响应有效流',
  }
}
