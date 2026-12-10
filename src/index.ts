import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { adminAuthMiddleware, cloudflareAccessMiddleware, proxyKeyAuthMiddleware, managementAuthMiddleware, handleLogin, handleLogout } from './auth'
import { handleProxy, handleModels, handleAnthropicMessages, handleResponses } from './proxy'
import { RequestBodyError, readJSONLimited, readFormDataLimited, MAX_IMAGE_REQUEST_BYTES, MAX_IMAGE_BINARY_BYTES } from './request-body'
import { handleImageGeneration, handleImageFile } from './m365/images'
import { isM365Provider } from './m365/proxy'
import { handleProxyWebSocket } from './ws'
import {
  handleStatus,
  handleGetProviders,
  handleCreateProvider,
  handleUpdateProvider,
  handleUpsertProvider,
  handleDeleteProvider,
  handleTestModel,
  handleTestKeyNew,
  handleTestModelNew,
  handleGetProxyKeys,
  handleCreateProxyKey,
  handleUpdateProxyKey,
  handleDeleteProxyKey,
  handleOAuthStatus,
  handleOAuthConnect,
  handleOAuthPoll,
  handleOAuthDisconnect,
  handleKukuQrConnect,
  handleKukuQrPoll,
  handleOAuthPoolRemove,
  handleOAuthPoolToggle,
  handleOAuthPoolSetPrefer,
  handleOAuthPoolExport,
  handleOAuthModels,
  handleClineModelSync,
  handleZcodeModelSync,
  handleOAuthGeminiCallback,
  handleGeminiQuota,
  handleOAuthM365Callback,
  handleOAuthM365ROPC,
  handleClineOAuthConnect,
  handleClineOAuthPoll,
  handleClineAccountCheck,
  handleClineAccountStates,
  handleClineAccountLabel,
  handleOpenCodeKeyCheck,
  handleOpenCodeKeyStates,
  handleOpenCodeKeyLabel,
  handleClineUpstreams,
  handleClineUpstreamProbe,
  handleClineUpstreamValidate,
  handleClineUpstreamVerify,
  handleLogs,
  handleLogsClear,
  handleLogConfig,
  handleM365DebugConfig,
  writeLog,
  handleGetMcps,
  handleCreateMcp,
  handleUpdateMcp,
  handleDeleteMcp,
  handleMcpsBatch,
  handleMcpHealthAdmin,
  handleGetUnimodels,
  handleCreateUnimodel,
  handleUpdateUnimodel,
  handleDeleteUnimodel,
  handleGetCache,
  handleDeleteCache,
  handleClearCache,
  handleM365Sessions,
  handleM365SessionDelete,
  handleM365Conversations,
  handleM365ConversationWhitelist,
  handleM365ConversationConfig,
  handleM365ConversationCleanup,
  handleM365TokenHealth,
  handleM365ClearCooldown,
  handleM365Accounts,
  handleM365RefreshAccounts,
  handleM365Diag,
  handleGetThinkingPrompt,
  handleSetThinkingPrompt,
  handleGetCachePrefix,
  handleSetCachePrefix,
  handleGetPerfSettings,
  handleSetPerfSettings,
  handleGetQoderDevice,
  handleSetQoderDevice,
} from './admin'
import { handleMcpJsonRpc, handleMcpHealth } from './mcp-gateway'
import { renderLoginPage, renderAdminPage } from './pages'
import { seedInitialData, getProviders } from './storage'
import {
  handleAnalyticsOverview,
  handleAnalyticsTrend,
  handleAnalyticsBreakdown,
  handleUsageLogs,
} from './analytics/admin-api'
import { refreshAllOauthTokens } from './oauth'
import {
  runAllCheckins,
  handleCheckinTrigger,
  handleCheckinStatus,
  handleAdminOverview,
  handleOAuthActivity,
  handleOAuthTravel,
  handleOAuthDaily,
  handleOAuthProClaim,
  handleOAuthCouponClaim,
} from './checkin'
import { autoCleanupAll, healthCheckM365All } from './m365/auto-cleanup'
import { healthCheckClineAll } from './cline/proxy'
import {
  handleTraeLoginConnect,
  handleTraeLoginCallback,
  handleTraeCheckin,
  handleTraeModels,
  handleTraeStatus,
  handleTraeAccountRemove,
  handleTraeAccountToggle,
  handleTraeSetPrefer,
  handleTraeCreditsRefresh,
  handleTraeExport,
  runTraeCheckins,
  refreshTraeTokens,
} from './trae/admin'
import { reapRemoteSessions } from './trae/session-registry'
import {
  handleDeepseekTokenAdd,
  handleDeepseekTokenRemove,
  handleDeepseekTokenUnpark,
  handleDeepseekTokenVerify,
  handleDeepseekTokensList,
} from './deepseek/admin'
import { runSessionCleanup, runSessionPurge } from './deepseek/sessions'
import {
  handleAgentRouterAccounts,
  handleAgentRouterAccountSave,
  handleAgentRouterAccountDelete,
  handleAgentRouterCheckin,
  runAgentRouterCheckins,
} from './agentrouter'
import { M365Session } from './m365/durable'
import { AccountFlux } from './m365/account-flux'
import type { AppEnv, Env, Provider } from './types'

export { M365Session, AccountFlux }

const app = new Hono<AppEnv>()

// ===== 全局中间件 =====
app.use('*', cors())
app.use('*', logger())

// ===== API 路径归一化（移植自 M365-2api gateway-handler.ts:657-662，2026-09-06） =====
// 1) 折叠重复前缀 /v1/v1/… → /v1/…；2) 常见根路径端点自动补 /v1。
// 用 308 重定向（保留方法与请求体），客户端只需跟随重定向一次。
const API_ROOT_ALIASES = [
  '/chat/completions', '/completions', '/messages', '/responses',
  '/models', '/embeddings', '/images/generations', '/images/edits', '/mcp', '/sessions',
]
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (path === '/v1' || path.startsWith('/v1/')) {
    const folded = path.replace(/^\/v1(?:\/v1)+\//, '/v1/')
    if (folded !== path) return c.redirect(new URL(folded, c.req.url).toString(), 308)
  } else if (API_ROOT_ALIASES.includes(path)) {
    return c.redirect(new URL('/v1' + path, c.req.url).toString(), 308)
  }
  return next()
})

// 首次请求时填充虚拟数据
let seeded = false
app.use('*', async (c, next) => {
  if (!seeded) {
    await seedInitialData(c.env)
    seeded = true
  }
  return next()
})

// ===== 健康检查（无需鉴权，供 LB/探活/监控） =====
app.get('/health', async (c) =>
  c.json({ status: 'ok', ts: Date.now(), uptime: (globalThis as any).__startAt ? Date.now() - (globalThis as any).__startAt : 0 })
)

// ===== 根路径：直达管理控制台（无独立前台首页） =====
// 未登录时 adminAuthMiddleware 会自动 302 到 /admin/login，已登录则直接进入控制台
app.get('/', async (c) => c.redirect('/admin'))

// ===== 登录/退出 =====
app.get('/admin/login', async (c) => renderLoginPage(c))
app.post('/admin/login', handleLogin)
// S5：logout 改 POST-only——GET 会被链接型 CSRF 触发（SameSite=Lax 对顶层导航 GET 仍带 Cookie）
app.post('/admin/logout', handleLogout)

// ===== 管理后台（需 Session 验证） =====
// Cloudflare Access 加固：配置 CF_ACCESS_AUD + CF_ACCESS_TEAM_DOMAIN 后，
// 管理后台额外强制校验 Cf-Access-Jwt（未配置则放行）。只挂 /admin/*，
// 与客户端 /v1/* 的转发 Key 鉴权完全无关。
app.use('/admin/*', cloudflareAccessMiddleware)
app.use('/admin/*', adminAuthMiddleware)
// S5：CSRF 防护——管理面写操作校验 Origin 与 Host 同源。
// 同源 fetch/表单都带 Origin；跨站提交（含旧浏览器无 Origin）另有 SameSite=Lax 兜底。
app.use('/admin/*', async (c, next) => {
  const method = c.req.method
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next()
  const origin = c.req.header('Origin')
  if (origin) {
    let originHost: string
    try { originHost = new URL(origin).host }
    catch { return c.json({ success: false, message: '请求来源不合法' }, 403) }
    const host = c.req.header('Host') || ''
    if (originHost !== host) {
      return c.json({ success: false, message: '跨站请求被拒绝（CSRF 防护）' }, 403)
    }
  }
  return next()
})

app.get('/admin', async (c) => {
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate')
  return renderAdminPage(c)
})

// 系统状态
app.get('/admin/api/status', handleStatus)

// 提供商 CRUD
app.get('/admin/api/providers', handleGetProviders)
app.post('/admin/api/providers', handleCreateProvider)
app.put('/admin/api/providers/:id', handleUpdateProvider)
app.delete('/admin/api/providers/:id', handleDeleteProvider)
app.post('/admin/api/providers/:id/test-model', handleTestModel)
app.post('/admin/api/test-key', handleTestKeyNew)
app.post('/admin/api/test-model', handleTestModelNew)

// 转发 Key 管理
app.get('/admin/api/proxy-keys', handleGetProxyKeys)
app.post('/admin/api/proxy-keys', handleCreateProxyKey)
app.delete('/admin/api/proxy-keys/:id', handleDeleteProxyKey)
app.patch('/admin/api/proxy-keys/:id', handleUpdateProxyKey)

// OAuth 设备码管理
app.get('/admin/api/oauth/:id/status', handleOAuthStatus)
app.post('/admin/api/oauth/:id/connect', handleOAuthConnect)
app.post('/admin/api/oauth/:id/poll', handleOAuthPoll)
app.post('/admin/api/oauth/:id/disconnect', handleOAuthDisconnect)
// Kuku 百度扫码登录（自动抓 Cookie）
app.post('/admin/api/kuku/:id/qr/connect', handleKukuQrConnect)
app.post('/admin/api/kuku/:id/qr/poll', handleKukuQrPoll)
// WorkBuddy 多账号池：删除池内指定 uid 账号
app.post('/admin/api/oauth/:id/pool/remove', handleOAuthPoolRemove)
// WorkBuddy 多账号池：设置首选账号（面板手工指定，留空恢复自动挑选）
app.post('/admin/api/oauth/:id/pool/prefer', handleOAuthPoolSetPrefer)
// WorkBuddy / Qoder 账号池：人工启用/禁用单个账号（可逆暂停，与 remove 的删除语义分开）
app.post('/admin/api/oauth/:id/pool/toggle', handleOAuthPoolToggle)
// 账号池凭证导出（Token / JSON）
app.get('/admin/api/oauth/:id/pool/export', handleOAuthPoolExport)
// WorkBuddy 生态任务：活跃上报、猫猫旅行巡检、一键日常（签到+活跃+旅行）
app.post('/admin/api/oauth/:id/activity', handleOAuthActivity)
app.post('/admin/api/oauth/:id/travel', handleOAuthTravel)
app.post('/admin/api/oauth/:id/daily', handleOAuthDaily)
// Qoder 专用：Pro 升级包（一次性 +1800）与券类福利（兑换码，不可恢复资产）。
// 各自单开入口的理由见 checkin.ts 的 handleOAuthProClaim / handleOAuthCouponClaim。
app.post('/admin/api/oauth/:id/pro-claim', handleOAuthProClaim)
app.post('/admin/api/oauth/:id/coupons', handleOAuthCouponClaim)
// S5：模型拉取有副作用（请求上游并自动合并保存到 provider.models），改 POST 防链接型 CSRF
app.post('/admin/api/oauth/:id/models', handleOAuthModels)
// Cline 动态模型同步（item6）
app.post('/admin/api/providers/:id/cline-models/sync', handleClineModelSync)
app.post('/admin/api/providers/:id/zcode-models/sync', handleZcodeModelSync)
// Gemini 授权回调：浏览器授权后把地址栏 URL 粘贴回后台提交（POST { callbackUrl }）
app.post('/admin/api/oauth/:id/callback', handleOAuthGeminiCallback)
// Gemini（Antigravity 链路）账号额度：订阅档位 + 5h/周窗口摘要 + 按模型剩余（force=1 跳过缓存）
app.get('/admin/api/oauth/:id/gemini-quota', handleGeminiQuota)
// M365 PKCE 授权回调（POST { callbackUrl }）与 M365 ROPC 账号密码登录（POST { username, password }）
app.post('/admin/api/oauth/:id/m365-callback', handleOAuthM365Callback)
app.post('/admin/api/oauth/:id/m365-ropc', handleOAuthM365ROPC)

// Cline 一键授权（WorkOS 设备码流程，登录后自动把 refreshToken 存入账号池）
app.post('/admin/api/cline/oauth/:id/connect', handleClineOAuthConnect)
app.post('/admin/api/cline/oauth/:id/poll', handleClineOAuthPoll)
// Cline 账号检测：探测每个 refreshToken 的有效性并关联账号 email / 手工补账号名
app.post('/admin/api/providers/:id/cline-accounts/check', handleClineAccountCheck)
// Cline 账号冷却/额度留档：只读 KV，不打上游（面板展开卡片时调用）
app.get('/admin/api/providers/:id/cline-account-states', handleClineAccountStates)
app.post('/admin/api/providers/:id/cline-accounts/label', handleClineAccountLabel)
// OpenCode 每个 Key 的检查情况：只读留档（不打上游）/ 逐个检测并落档 / 手工维护账号名
app.get('/admin/api/providers/:id/opencode-key-states', handleOpenCodeKeyStates)
app.post('/admin/api/providers/:id/opencode-keys/check', handleOpenCodeKeyCheck)
app.post('/admin/api/providers/:id/opencode-keys/label', handleOpenCodeKeyLabel)
// Cline 上游渠道探测与固定：读留档（GET，不打上游）/ 探测单模型渠道 / 校验该模型全部渠道 /
// 验证已保存的钉住配置是否真的生效（读响应路由元数据）
app.get('/admin/api/providers/:id/cline-upstreams', handleClineUpstreams)
app.post('/admin/api/providers/:id/cline-upstreams/probe', handleClineUpstreamProbe)
app.post('/admin/api/providers/:id/cline-upstreams/validate', handleClineUpstreamValidate)
app.post('/admin/api/providers/:id/cline-upstreams/verify', handleClineUpstreamVerify)

// TRAE SOLO 管理：登录闭环 / 签到 / 模型发现 / 账号状态（面板）
app.post('/admin/api/trae/:id/login/connect', handleTraeLoginConnect)
app.post('/admin/api/trae/:id/login/callback', handleTraeLoginCallback)
app.post('/admin/api/trae/:id/checkin', handleTraeCheckin)
app.post('/admin/api/trae/:id/models', handleTraeModels)
app.get('/admin/api/trae/:id/status', handleTraeStatus)
app.post('/admin/api/trae/:id/account/remove', handleTraeAccountRemove)
app.post('/admin/api/trae/:id/account/toggle', handleTraeAccountToggle)
app.post('/admin/api/trae/:id/account/prefer', handleTraeSetPrefer)
app.post('/admin/api/trae/:id/credits/refresh', handleTraeCreditsRefresh)
// 导出账号凭据（trae-accounts-*.json 结构，含已禁用账号；?download=1 下发附件）
app.get('/admin/api/trae/:id/export', handleTraeExport)

// DeepSeek App（token 注入型）：注入 / 判活 / 删除 / 池状态 / 解除处罚 park
app.get('/admin/api/deepseek/:id/tokens', handleDeepseekTokensList)
app.post('/admin/api/deepseek/:id/tokens', handleDeepseekTokenAdd)
app.post('/admin/api/deepseek/:id/tokens/verify', handleDeepseekTokenVerify)
app.post('/admin/api/deepseek/:id/tokens/remove', handleDeepseekTokenRemove)
app.post('/admin/api/deepseek/:id/tokens/unpark', handleDeepseekTokenUnpark)

// AgentRouter site credentials are separate from API keys and shared across
// the chat/Responses provider cards. Read endpoints never return passwords.
app.get('/admin/api/agentrouter/accounts', handleAgentRouterAccounts)
app.post('/admin/api/agentrouter/accounts', handleAgentRouterAccountSave)
app.put('/admin/api/agentrouter/accounts/:id', handleAgentRouterAccountSave)
app.delete('/admin/api/agentrouter/accounts/:id', handleAgentRouterAccountDelete)
app.post('/admin/api/agentrouter/checkin', handleAgentRouterCheckin)
app.post('/admin/api/agentrouter/checkin/:id', handleAgentRouterCheckin)

// Analytics Engine 总览与详细日志
app.get('/admin/api/analytics/overview', handleAnalyticsOverview)
app.get('/admin/api/analytics/trend', handleAnalyticsTrend)
app.get('/admin/api/analytics/breakdown', handleAnalyticsBreakdown)
app.get('/admin/api/usage-logs', handleUsageLogs)

// 日志管理
app.get('/admin/api/logs', handleLogs)
app.delete('/admin/api/logs', handleLogsClear)
app.get('/admin/api/logs/config', handleLogConfig)
app.post('/admin/api/logs/config', handleLogConfig)

// M365 SSE 调试日志开关
app.get('/admin/api/m365/debug-sse', handleM365DebugConfig)
app.post('/admin/api/m365/debug-sse', handleM365DebugConfig)

// MCP Server 管理（MCP 聚合网关）
app.get('/admin/api/mcps', handleGetMcps)
app.post('/admin/api/mcps', handleCreateMcp)
app.post('/admin/api/mcps/batch', handleMcpsBatch)
app.get('/admin/api/mcps/health', handleMcpHealthAdmin)
app.put('/admin/api/mcps/:id', handleUpdateMcp)
app.delete('/admin/api/mcps/:id', handleDeleteMcp)

// 联合模型（uni-model）管理
app.get('/admin/api/unimodels', handleGetUnimodels)
app.post('/admin/api/unimodels', handleCreateUnimodel)
app.put('/admin/api/unimodels/:id', handleUpdateUnimodel)
app.delete('/admin/api/unimodels/:id', handleDeleteUnimodel)

// 内存缓存管理（P4）
app.get('/admin/api/cache', handleGetCache)
app.delete('/admin/api/cache', handleClearCache)
app.delete('/admin/api/cache/:key', handleDeleteCache)
app.get('/admin/api/thinking-prompt', handleGetThinkingPrompt)
app.put('/admin/api/thinking-prompt', handleSetThinkingPrompt)
app.get('/admin/api/cache-prefix', handleGetCachePrefix)
app.put('/admin/api/cache-prefix', handleSetCachePrefix)
app.get('/admin/api/perf-settings', handleGetPerfSettings)
app.put('/admin/api/perf-settings', handleSetPerfSettings)
// Qoder 真机设备身份（原 COSY_* Secret，改为 KV + 面板配置）
app.get('/admin/api/qoder-device', handleGetQoderDevice)
app.put('/admin/api/qoder-device', handleSetQoderDevice)

// 签到（浏览器面板用，需 session 认证）
app.get('/admin/api/checkin/status', handleCheckinStatus)
app.post('/admin/api/checkin', handleCheckinTrigger)

// 概览驾驶舱聚合（P2）：签到额度 + 24h 调用概况
app.get('/admin/api/overview', handleAdminOverview)

// ===== 对外管理 API（需管理 Token 验证，供手机脚本等外部调用） =====
app.use('/api/manage/*', managementAuthMiddleware)
app.get('/api/manage/providers', handleGetProviders)
app.post('/api/manage/providers/upsert', handleUpsertProvider)
app.delete('/api/manage/providers/:id', handleDeleteProvider)
// 签到（手机脚本手动触发，需管理 Token）
app.post('/api/manage/checkin', handleCheckinTrigger)
app.post('/api/manage/checkin/:id', handleCheckinTrigger)
// TRAE 签到（手机脚本手动触发，需管理 Token）
app.post('/api/manage/trae/checkin', async (c) => {
  const summary = await runTraeCheckins(c.env, true)
  return c.json({ success: true, data: summary })
})
app.post('/api/manage/trae/checkin/:id', handleTraeCheckin)
app.get('/api/manage/agentrouter/accounts', handleAgentRouterAccounts)
app.post('/api/manage/agentrouter/checkin', handleAgentRouterCheckin)
app.post('/api/manage/agentrouter/checkin/:id', handleAgentRouterCheckin)

// ===== API 转发路由（需转发 Key 验证） =====
app.use('/v1/*', proxyKeyAuthMiddleware)
app.get('/v1/models', handleModels)

// MCP 聚合网关（JSON-RPC，OpenAI 兼容端点之外的独立协议）
app.post('/v1/mcp', handleMcpJsonRpc)
// MCP 健康排障端点
app.get('/v1/mcp/health', handleMcpHealth)

// Anthropic Messages API — 必须在 /v1/* 通配之前注册
app.post('/v1/messages', handleAnthropicMessages)

// OpenAI Responses API — 必须在 /v1/* 通配之前注册
app.post('/v1/responses', handleResponses)

// M365 会话绑定管理（GET/POST 查询、DELETE 解除）—— 需在通用转发 handleProxy 之前注册
app.all('/v1/sessions', handleM365Sessions)
app.delete('/v1/sessions/:id', handleM365SessionDelete)

// M365 对话管理（列表/白名单/清理配置/手动清理）—— 需在通用转发之前注册
app.get('/admin/api/m365/conversations', handleM365Conversations)
app.post('/admin/api/m365/conversations/whitelist', handleM365ConversationWhitelist)
app.all('/admin/api/m365/conversations/config', handleM365ConversationConfig)
app.post('/admin/api/m365/conversations/cleanup', handleM365ConversationCleanup)

// M365 Token 健康状态与冷却管理
app.get('/admin/api/m365/token-health/:id', handleM365TokenHealth)
app.delete('/admin/api/m365/cooldown/:id', handleM365ClearCooldown)
app.all('/admin/api/m365/cooldown/:id', handleM365ClearCooldown)
// M365 账号池管理（GET 列出账号；DELETE ?oid= 移除账号）
app.all('/admin/api/m365/accounts/:id', handleM365Accounts)
// M365 账号手动检测/刷新（POST ?oid= 刷新单个或全部账号）
app.post('/admin/api/m365/accounts/:id/refresh', handleM365RefreshAccounts)
// M365 账号池底层存储诊断（只读，排查"面板空"）
app.get('/admin/api/m365/diag', handleM365Diag)

/** multipart 字段读取：非字符串（缺省或文件）一律按未提供处理，与修复前 parseBody 的取值语义一致 */
function formString(form: FormData, name: string): string | undefined {
  const value = form.get(name)
  return typeof value === 'string' ? value : undefined
}

// M365 DALL-E 图片生成（/v1/images/generations, /v1/images/edits）—— 需在通用转发之前注册
app.post('/v1/images/generations', async (c) => {
  const providers = (await getProviders(c.env)) as Provider[]
  const m365 = providers.find((p) => isM365Provider(p))
  if (!m365) {
    return c.json({ error: { message: 'no M365 account configured for image generation', type: 'configuration_error' } }, 503)
  }
  // 有界读取：图片入口此前用裸 c.req.json()，超大请求体会被完整缓冲后才解析。
  const body = await readJSONLimited<Record<string, unknown>>(c.req.raw, MAX_IMAGE_REQUEST_BYTES)
  if (typeof body['prompt'] !== 'string' || !body['prompt'].trim()) {
    return c.json({ error: { message: 'prompt is required', type: 'invalid_request_error' } }, 400)
  }
  return handleImageGeneration(c.env, m365, {
    prompt: body['prompt'],
    // 其余字段不做 wire 校验（与修复前一致），交由 handleImageGeneration 校验参数
    model: body['model'] as string | undefined,
    n: body['n'] as number | undefined,
    size: body['size'] as string | undefined,
    response_format: body['response_format'] as 'url' | 'b64_json' | undefined,
    user: body['user'] as string | undefined,
    operation: 'generation',
    baseUrl: new URL(c.req.url).origin,
  })
})
app.post('/v1/images/edits', async (c) => {
  const providers = (await getProviders(c.env)) as Provider[]
  const m365 = providers.find((p) => isM365Provider(p))
  if (!m365) {
    return c.json({ error: { message: 'no M365 account configured for image generation', type: 'configuration_error' } }, 503)
  }
  const ct = c.req.header('Content-Type') || ''
  if (ct.includes('multipart/form-data')) {
    // 有界读取：c.req.parseBody() 直接读原始流、无任何上界。
    const form = await readFormDataLimited(c.req.raw, MAX_IMAGE_REQUEST_BYTES)
    // @cloudflare/workers-types 把 FormData.get 标注为 string|null，但 multipart 文件字段运行时是 File；
    // 这里显式区分：字符串字段（含把 image 当文本字段误传）按"缺少图片"处理，与 OpenAI edits 契约一致。
    const fileField = form.get('image') as unknown
    if (!fileField || typeof fileField === 'string') {
      return c.json({ error: { message: 'image is required', type: 'invalid_request_error' } }, 400)
    }
    const file = fileField as File
    // 单图体积上界：在 arrayBuffer()/base64 之前判断，避免对超大文件做一次全量拷贝与 4/3 膨胀。
    if (file.size === 0) {
      return c.json({ error: { message: 'image must be non-empty', type: 'invalid_request_error' } }, 400)
    }
    if (file.size > MAX_IMAGE_BINARY_BYTES) {
      return c.json({ error: { message: `image exceeds ${MAX_IMAGE_BINARY_BYTES} bytes`, type: 'invalid_request_error', code: 'IMAGE_TOO_LARGE' } }, 413)
    }
    const buf = await file.arrayBuffer()
    // 分块转 base64：展开运算符对真实图片（几十万字节）会超出参数上限直接 RangeError
    const bytes = new Uint8Array(buf)
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[])
    }
    const b64 = btoa(binary)
    return handleImageGeneration(c.env, m365, {
      prompt: formString(form, 'prompt') ?? '',
      model: formString(form, 'model'),
      n: (() => { const raw = formString(form, 'n'); return raw !== undefined ? parseInt(raw) : undefined })(),
      size: formString(form, 'size'),
      response_format: formString(form, 'response_format') as 'url' | 'b64_json' | undefined,
      operation: 'edit',
      image: b64,
      imageType: file.type,
      baseUrl: new URL(c.req.url).origin,
    })
  }
  // JSON body
  const body = await readJSONLimited<Record<string, unknown>>(c.req.raw, MAX_IMAGE_REQUEST_BYTES)
  // 与 generations 分支对齐：prompt 必填。此前 edits 分支缺失该校验，空 prompt 会被拼进
  // 上游指令模板（"...Instructions: . Preserve everything..."）后才由 M365 以难以归因的
  // 方式失败，客户端拿到的是上游错误而不是明确的 400。
  if (typeof body['prompt'] !== 'string' || !body['prompt'].trim()) {
    return c.json({ error: { message: 'prompt is required', type: 'invalid_request_error' } }, 400)
  }
  return handleImageGeneration(c.env, m365, {
    prompt: body['prompt'],
    model: body['model'] as string | undefined,
    n: body['n'] as number | undefined,
    size: body['size'] as string | undefined,
    response_format: body['response_format'] as 'url' | 'b64_json' | undefined,
    operation: 'edit',
    image: body['image'] as string | undefined,
    imageType: body['image_type'] as string | undefined,
    baseUrl: new URL(c.req.url).origin,
  })
})
app.get('/v1/images/files/:id', async (c) => {
  const id = c.req.param('id')
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
    return c.json({ error: { message: 'not found', type: 'not_found' } }, 404)
  }
  return handleImageFile(c.env, id)
})

// WebSocket 桥接 — Trae 等客户端自定义模型直连网关时用 WS 传输（GET 升级请求无 body，
// 不能让 handleProxy 用 c.req.json() 读取，否则抛 "Unexpected end of JSON input" → 500 → 握手失败）。
// 必须在通用转发 handleProxy 之前注册。
app.all('/v1/*', async (c, next) => {
  const upgrade = (c.req.header('Upgrade') || '').toLowerCase()
  if (upgrade === 'websocket' || c.req.header('Sec-WebSocket-Key')) {
    return handleProxyWebSocket(c)
  }
  return next()
})

// 通用转发（Chat Completions 及其他）
app.all('/v1/*', handleProxy)

// ===== 404 处理 =====
app.notFound((c) => {
  return c.json({ error: { message: '接口不存在', type: 'not_found' } }, 404)
})

// ===== 错误处理 =====
app.onError((err, c) => {
  // 请求体 JSON 解析失败（原生 Request.json() 会抛 SyntaxError）：返回 400 而非 500。
  // 覆盖 admin/auth 等所有 `await c.req.json()` 无 try/catch 的路径（R6）。
  if (err instanceof SyntaxError && /Unexpected (end of JSON input|token)/i.test(err.message)) {
    return c.json({ error: { message: '请求体 JSON 格式错误', type: 'bad_request' } }, 400)
  }
  // 入站请求体有界读取错误（移植 M365-Gateway request-body.ts）：超限 413，非法 JSON/multipart 400。
  if (err instanceof RequestBodyError) {
    if (err.code === 'REQUEST_TOO_LARGE') {
      return c.json({ error: { message: 'request body exceeds configured limit', type: 'invalid_request_error', code: 'REQUEST_TOO_LARGE' } }, 413)
    }
    if (err.code === 'INVALID_MULTIPART') {
      return c.json({ error: { message: 'multipart 请求体格式错误', type: 'invalid_request_error', code: 'INVALID_MULTIPART' } }, 400)
    }
    return c.json({ error: { message: '请求体 JSON 格式错误', type: 'invalid_request_error', code: 'INVALID_JSON' } }, 400)
  }
  console.error('未捕获的错误:', err)
  return c.json({ error: { message: '服务器内部错误', type: 'server_error' } }, 500)
})

// ===== Cron：定时任务（按 event.cron 分发） =====
// crons（见 wrangler.toml）：
//   "0 */2 * * *"   —— 每 2 小时刷新 OAuth token（**唯一**的刷新驱动，见下）
//   "5 2,14 * * *"  —— 每日 10:05/22:05（北京时间）WorkBuddy/Qoder/TRAE/AgentRouter 签到
//   "0 * * * *"     —— 每小时 M365 对话自动清理 + DeepSeek 会话维护（**不再顺带刷新 token**）
//   "0 20 * * *"    —— 每日 04:00（北京时间）M365 账号健康检查（临期刷新 + 复活误判不可用账号）
//
// 2026-12-10：`0 * * * *` 曾"顺带"执行一遍 token 刷新，与 `0 */2 * * *` 在偶数整点同时触发
// 两条独立 Worker 调用 → 同一账号被并发刷新两次。WorkBuddy 的 refresh 是真实凭据轮换，
// 并发刷新的后者必得 12153 invalid_grant，写回顺序不定还会把已轮换的旧 RT 覆盖回去。
// 现改为单一驱动：只有 `0 */2 * * *` 刷新，`0 * * * *` 处理完自己的维护任务即返回。
//
// ⚠️ Cloudflare ES Module Workers 只认 default export 上的 handler：
//    scheduled 若写成 named export（export async function scheduled），运行时找不到
//    default.scheduled，cron 触发后会被静默丢弃 → 定时签到/token 刷新均不执行。
async function scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
  if (event.cron === '5 2,14 * * *' || event.cron === '0 1,13 * * *') {
    // Product families are isolated so one upstream/storage failure cannot
    // prevent the remaining daily jobs from running.
    try {
      const summary = await runAllCheckins(env)
      console.log(`[checkin] cron done: total=${summary.total} ok=${summary.success} already=${summary.already} fail=${summary.fail} skipped=${summary.skipped}`)
    } catch { console.error('[checkin] daily job failed') }
    try {
      const trae = await runTraeCheckins(env, true)
      console.log(`[trae-checkin] cron done: total=${trae.total} ok=${trae.ok} already=${trae.already} fail=${trae.fail}`)
    } catch { console.error('[trae-checkin] daily job failed') }
    try {
      const agentrouter = await runAgentRouterCheckins(env)
      console.log(JSON.stringify({ job: 'agentrouter-checkin', total: agentrouter.total, ok: agentrouter.ok, already: agentrouter.already, fail: agentrouter.fail, skipped: agentrouter.skipped }))
      if (agentrouter.total) {
        await writeLog(env, agentrouter.fail ? 'warn' : 'info', '[agentrouter-checkin] cron', JSON.stringify(agentrouter))
      }
    } catch { console.error('[agentrouter-checkin] daily job failed') }
    return
  }
  if (event.cron === '30 15 * * *') {
    // 夜猫子窗口（CST 23:30）：签到链里的 runWorkbuddyNightCat 只在 23:00–08:00 计数，
    // 而日常签到 cron 的 10:05/22:05 都不在窗口内，故必须单开一条窗口内 cron，
    // 否则夜猫子永远点不亮（函数早已实现但无触发时机）。
    // 复用签到链：它内部按 realm 分流，夜猫子只对 CN 账号发上报（global 无该体系）。
    try {
      const summary = await runAllCheckins(env)
      console.log(`[night-cat] cron done: total=${summary.total} ok=${summary.success} already=${summary.already} fail=${summary.fail}`)
    } catch (err) {
      console.error(`[night-cat] cron error: ${(err as Error).message}`)
    }
    return
  }
  if (event.cron === '0 * * * *') {
    // M365 对话自动清理
    try {
      const result = await autoCleanupAll(env)
      console.log(`[auto-cleanup] cron done: total=${result.total} providers=${result.providers} errors=${result.errors}`)
    } catch (err) {
      console.error(`[auto-cleanup] cron error: ${(err as Error).message}`)
    }
    // DeepSeek App 会话维护：每小时醒一次，但**是否真的动手**由 sessions.ts 内部的
    // KV 标记 + 抖动决定（人类节奏清理：base 1h ±50%，且每次只有 0.5 概率动一个账号）；
    // purge 同一入口处理「窗口到期」与「启动补跑」（错过 24h 内补一次，失败不风暴重试）。
    try {
      const dsCleanup = await runSessionCleanup(env)
      console.log(`[deepseek-cleanup] cron done: reason=${dsCleanup.reason} ran=${dsCleanup.ran} deleted=${dsCleanup.deleted} accounts=${dsCleanup.outcomes.length}`)
      const dsPurge = await runSessionPurge(env)
      console.log(`[deepseek-purge] cron done: reason=${dsPurge.reason} ran=${dsPurge.ran} purged=${dsPurge.purged} failed=${dsPurge.failed}`)
    } catch (err) {
      // 维护失败绝不能影响同一 cron 上的其他任务
      console.error(`[deepseek-maintenance] cron failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    // ===== 必须在此 return（2026-12-10，重复刷新收敛）=====
    // 旧实现刻意不 return，让每小时整点"顺带"执行 token 刷新与保活——理由是"确保各池
    // 的主动保活绝不被截断跳过"。但 `0 * * * *` 与 `0 */2 * * *` 在**每个偶数整点**同时触发
    // 两条**互相独立**的 Worker 调用，两条都会遍历刷新同一批账号池 → 同一账号被并发刷新
    // 两次。WorkBuddy 的 refresh 是真实凭据轮换（上游每次换新就把旧 RT 作废），并发刷新
    // 的后者必得 `12153 invalid_grant`，写回顺序不定还会把已轮换的旧 RT 覆盖回去，
    // 之后该账号刷新恒失败、只能重新登录。
    // 保活并不依赖这条顺带：`0 */2 * * *` 本身就是每 2 小时的完整刷新，下面的刷新段就是它。
    return
  }
  if (event.cron === '0 20 * * *') {
    // M365 账号每日健康检查（04:00 北京时间）：临期/过期 token 自动刷新 + 复活被误判不可用的账号
    try {
      const result = await healthCheckM365All(env)
      console.log(`[m365-health] cron done: providers=${result.providers} accounts=${result.accounts} ok=${result.ok} recovered=${result.recovered} failed=${result.failed} errors=${result.errors}`)
    } catch (err) {
      console.error(`[m365-health] cron error: ${(err as Error).message}`)
    }
    return
  }
  if (event.cron === '*/5 * * * *') {
    // TRAE Remote 僵尸会话回收（见 src/trae/session-registry.ts）。
    // 隔离进程在「建好会话」与「发出 stop」之间死掉时，会话 id 再无人知晓；而槽位积满后
    // 上游不报错、只让新会话排队（executor 不启动），所以这条兜底是必需的。
    try {
      const providers = (await getProviders(env)) as Provider[]
      let scanned = 0
      let reaped = 0
      let orphaned = 0
      let errors = 0
      for (const p of providers) {
        if (p.traeUpstreamEndpoint !== 'remote') continue
        try {
          const r = await reapRemoteSessions(env, p)
          scanned += r.scanned
          reaped += r.reaped
          orphaned += r.failed
        } catch { errors++ }
      }
      console.log(`[trae-remote-reap] cron done: scanned=${scanned} reaped=${reaped} orphaned=${orphaned} errors=${errors}`)
    } catch (err) {
      console.error(`[trae-remote-reap] cron error: ${(err as Error).message}`)
    }
    return
  }
  // token 刷新（仅 "0 */2 * * *" 到达这里）——OAuth 提供商 + TRAE SOLO 预刷新 + Cline 账号探活
  try {
    const providers = (await getProviders(env)) as Provider[]
    const oauthProviders = providers.filter((p) => p.authType === 'oauth-device' && p.oauth)
    const result = await refreshAllOauthTokens(env, oauthProviders)
    console.log(`[oauth] cron refresh done: ${result.ok} ok, ${result.fail} fail`)
    const traeRefresh = await refreshTraeTokens(env)
    console.log(`[trae] cron refresh done: ${traeRefresh.ok} ok, ${traeRefresh.fail} fail`)
  } catch (err) {
    console.error(`[oauth-cron] error: ${(err as Error).message}`)
  }
  // Cline 账号健康检查（item10）：并发独立执行，失败不影响 OAuth/TRAE 刷新；随本 cron 一起跑
  try {
    const clineHealth = await healthCheckClineAll(env)
    console.log(`[cline-health] cron done: providers=${clineHealth.providers} accounts=${clineHealth.accounts} ok=${clineHealth.ok} failed=${clineHealth.failed} errors=${clineHealth.errors}`)
  } catch (err) {
    console.error(`[cline-health] cron error: ${(err as Error).message}`)
  }
}

// fetch 与 scheduled 必须都挂在 default export 上，Cloudflare 才会注册并调用。
// Hono 的 fetch 为实例箭头属性，解构后 this 仍绑定 app，可安全赋值。
// 外层包装：X-Request-Id 全链路追踪——
//   - 取客户端 x-request-id / x-correlation-id，缺失则生成 UUID；
//   - 写回请求头（经 proxy 的白名单 x- 前缀自动透传到上游）；
//   - 响应头回写同 ID，客户端/日志可按 ID 串联网关与上游。
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    // WebSocket 升级请求原样透传：重建 Request/Response 会丢失 webSocket 升级属性
    const upgrade = (req.headers.get('Upgrade') || '').toLowerCase()
    if (upgrade === 'websocket' || req.headers.has('Sec-WebSocket-Key')) {
      return app.fetch(req, env, ctx)
    }
    const reqId = req.headers.get('x-request-id') || req.headers.get('x-correlation-id') || crypto.randomUUID()
    const reqHeaders = new Headers(req.headers)
    reqHeaders.set('x-request-id', reqId)
    const newReq = new Request(req, { headers: reqHeaders })
    const res = await app.fetch(newReq, env, ctx)
    const resHeaders = new Headers(res.headers)
    resHeaders.set('x-request-id', reqId)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: resHeaders })
  },
  scheduled,
}
