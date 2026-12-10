import { KV_KEYS, OAUTH_TOKEN_REFRESH_MARGIN_MS } from './config'
import type { Env, OAuthDeviceConfig, OAuthTokenState, DeviceFlowState } from './types'
import { startM365PKCE, submitM365PKCECallback, m365ROPC, refreshM365Token, getM365AccountInfos, maskEmail } from './m365/oauth'
import { readHealth } from './m365/account-health'
import { fetchQoderUserInfo } from './qoder/billing'
import { injectWorkbuddyClientIdentity, workbuddyClientVersion, WORKBUDDY_CLI_VERSION } from './workbuddy-upstream'

// ===== KV 读写 =====

const deviceKey = (providerId: string) => KV_KEYS.OAUTH_DEVICE_PREFIX + providerId
const tokenKey = (providerId: string) => KV_KEYS.OAUTH_TOKEN_PREFIX + providerId

/** WorkBuddy 多账号池 KV 前缀（oauth-pool.ts 复用，避免循环依赖）。 */
export const OAUTH_POOL_KV_PREFIX = 'oauth:pool:'

/** 从 JWT payload 提取 uid（不验签；非 JWT 或无法解析返回空串）。 */
export function decodeJwtUid(token: string): string {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return ''
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (b64.length % 4) b64 += '='
    const payload = JSON.parse(atob(b64)) as Record<string, any>
    if (!payload || typeof payload !== 'object') return ''
    for (const k of ['uid', 'user_id', 'userId', 'sub', 'UserID']) {
      const v = payload[k]
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
    }
    return ''
  } catch {
    return ''
  }
}

async function readJson<T>(env: Env, key: string): Promise<T | null> {
  const raw = await env.KV.get(key)
  if (!raw) return null
  try { return JSON.parse(raw) as T } catch { return null }
}

export async function readOauthToken(env: Env, providerId: string): Promise<OAuthTokenState | null> {
  return readJson<OAuthTokenState>(env, tokenKey(providerId))
}

async function writeOauthToken(env: Env, providerId: string, state: OAuthTokenState): Promise<void> {
  // R4：有 refresh_token 时 TTL 放宽到 30 天——access_token 2h 过期不能连带删除
  // 刷新凭据，否则离线续期功能失效；只有无 refresh_token（一次性 token）才随
  // access 过期清理，KV 到期自动回收避免残留。
  const ttlSeconds = state.refresh_token
    ? 86400 * 30
    : Math.min(Math.max(Math.ceil((state.expires_at - Date.now()) / 1000), 60), 86400 * 30)
  await env.KV.put(tokenKey(providerId), JSON.stringify(state), { expirationTtl: ttlSeconds })
}

export async function deleteOauthToken(env: Env, providerId: string): Promise<void> {
  await env.KV.delete(tokenKey(providerId))
}

/**
 * 构造转发到上游时使用的认证头：注入 tokenHeader + prefix + extraHeaders + cookies。
 * 供 proxy 转发、模型列表拉取、模型连通性测试复用，保证三者一致。
 * opts.origin 可覆盖 Origin/Referer（用于 Global 域路由）。
 */
export function buildOauthHeaders(
  cfg: OAuthDeviceConfig,
  token: string,
  opts?: { contentType?: string; origin?: string; apiType?: string; cookies?: string }
): Record<string, string> {
  const tokenHeader = cfg.tokenHeader || 'x-api-key'
  const prefix = cfg.tokenHeaderPrefix || ''
  // 自动补全：如果 prefix 非空且不以空格结尾，补一个空格（常见错误：Bearer 漏了空格）
  const safePrefix = prefix && !prefix.endsWith(' ') ? prefix + ' ' : prefix
  const headers: Record<string, string> = {
    'Content-Type': opts?.contentType ?? 'application/json',
    'Accept': 'application/json',
    [tokenHeader]: safePrefix + token,
    ...(cfg.extraHeaders || {}),
  }
  if (opts?.origin) {
    headers['Origin'] = opts.origin
    headers['Referer'] = opts.origin + '/'
  }
  if (opts?.cookies) {
    headers['Cookie'] = opts.cookies
  }
  if (opts?.apiType === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  return headers
}

/**
 * 解析 access_token (JWT) 的 iss 判断账户领域。
 * WorkBuddy: Global (iss 含 workbuddy.ai) 必须走 www.workbuddy.ai，
 *            否则 copilot.tencent.com 的 APISIX 会返回 401；
 *            CN (iss 含 codebuddy.cn) 走 copilot.tencent.com。
 * 非 JWT 或无法解析时返回 null，调用方按 CN 默认处理。
 */
export function detectTokenRealm(token: string): 'global' | 'cn' | null {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return null
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (b64.length % 4) b64 += '='
    const payload = JSON.parse(atob(b64)) as { iss?: string }
    const iss = String(payload?.iss || '').toLowerCase()
    if (iss.includes('workbuddy.ai')) return 'global'
    if (iss.includes('codebuddy.cn')) return 'cn'
    return null
  } catch {
    return null
  }
}

/** 是否为 Global 域 token（便捷封装） */
export function isGlobalToken(token: string): boolean {
  return detectTokenRealm(token) === 'global'
}

// ===== OAuth 流程入口（根据 flowType 分发） =====

export interface DeviceFlowResult {
  success: boolean
  message: string
  device?: DeviceFlowState
}

/**
 * 发起 OAuth 登录流程。根据 cfg.flowType 分发到设备码或浏览器登录模式。
 */
export async function startOauthDeviceFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<DeviceFlowResult> {
  if (cfg.flowType === 'gemini') {
    return startOauthGeminiFlow(env, providerId, cfg)
  }
  if (cfg.flowType === 'qoder') {
    return startOauthQoderFlow(env, providerId, cfg)
  }
  if (cfg.flowType === 'browser') {
    return startOauthBrowserFlow(env, providerId, cfg)
  }
  if (cfg.flowType === 'm365-pkce') {
    const r = await startM365PKCE(env, providerId, cfg)
    return { success: r.success, message: r.message, device: r.authUrl ? { device_code: '', user_code: '', verification_uri: r.authUrl, interval: cfg.pollInterval || 5, expires_at: 0, flowType: 'm365-pkce' } : undefined }
  }
  if (cfg.flowType === 'm365-ropc') {
    // ROPC 需要账号密码，走后台表单单独提交，不经过此处
    return { success: false, message: 'm365-ropc 请使用账号密码直接登录（见后台表单）' }
  }
  return startOauthDeviceCodeFlow(env, providerId, cfg)
}

export type PollResult =
  | { status: 'pending'; message: string }
  | { status: 'success'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'error'; message: string }

/**
 * 轮询 OAuth 授权结果。根据 KV 中存储的 flowType 分发。
 */
export async function pollOauthDeviceFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<PollResult> {
  const device = await readJson<DeviceFlowState>(env, deviceKey(providerId))
  if (!device) return { status: 'error', message: '没有进行中的登录流程，请重新发起' }

  // KV 中有 flowType 就按它走；没有则按 cfg 走（兼容旧数据）
  const flowType = device.flowType || cfg.flowType || 'device'
  if (flowType === 'gemini') {
    return pollOauthGeminiFlow(env, providerId, cfg, device)
  }
  if (flowType === 'qoder') {
    return pollOauthQoderFlow(env, providerId, cfg, device)
  }
  if (flowType === 'browser') {
    return pollOauthBrowserFlow(env, providerId, cfg, device)
  }
  if (flowType === 'm365-pkce') {
    // PKCE 回调由后台「提交回调 URL」完成换 token；轮询只兜底检测 token 是否已写入
    const token = await readOauthToken(env, providerId)
    if (token) return { status: 'success', message: 'OAuth 连接成功' }
    return { status: 'pending', message: '请授权后把回调 URL 粘贴回后台' }
  }
  return pollOauthDeviceCodeFlow(env, providerId, cfg, device)
}

// ===== 设备码流程（RFC 8628） =====

async function startOauthDeviceCodeFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<DeviceFlowResult> {
  try {
    const params = new URLSearchParams({ client_id: cfg.clientId })
    if (cfg.scope) params.set('scope', cfg.scope)

    const res = await fetch(cfg.deviceCodeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) {
      return { success: false, message: `申请设备码失败 HTTP ${res.status}: ${(await res.text()).substring(0, 200)}` }
    }

    const data = (await res.json()) as {
      device_code: string
      user_code: string
      verification_uri?: string
      interval?: number
      expires_in?: number
    }

    if (!data.device_code || !data.user_code) {
      return { success: false, message: '设备码接口返回格式异常' }
    }

    const device: DeviceFlowState = {
      device_code: data.device_code,
      user_code: data.user_code,
      verification_uri: data.verification_uri || cfg.deviceCodeUrl,
      interval: data.interval || 5,
      expires_at: Date.now() + (data.expires_in || 600) * 1000,
      flowType: 'device',
    }
    await env.KV.put(deviceKey(providerId), JSON.stringify(device), { expirationTtl: 900 })
    return { success: true, message: '设备码已生成', device }
  } catch (err) {
    return { success: false, message: `申请设备码异常: ${(err as Error).message || '未知错误'}` }
  }
}

async function pollOauthDeviceCodeFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig, device: DeviceFlowState): Promise<PollResult> {
  if (Date.now() > device.expires_at) {
    await env.KV.delete(deviceKey(providerId))
    return { status: 'failed', message: '设备码已过期，请重新发起' }
  }

  try {
    const params = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.device_code,
      client_id: cfg.clientId,
    })
    const res = await fetch(cfg.deviceTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(15000),
    })

    if (res.ok) {
      const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number }
      if (!data.access_token) return { status: 'error', message: '轮询接口返回异常：缺少 access_token' }
      const expiresInSec = data.expires_in || 3600
      await writeOauthToken(env, providerId, {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: Date.now() + expiresInSec * 1000,
        updated_at: Date.now(),
      })
      await env.KV.delete(deviceKey(providerId))
      return { status: 'success', message: 'OAuth 连接成功' }
    }

    const errorData = (await res.json().catch(() => ({ error: 'unknown' }))) as { error?: string; error_description?: string }
    switch (errorData.error) {
      case 'authorization_pending':
        return { status: 'pending', message: '等待用户授权…' }
      case 'slow_down':
        return { status: 'pending', message: '轮询过快，请稍候重试' }
      case 'expired_token':
        await env.KV.delete(deviceKey(providerId))
        return { status: 'failed', message: '设备码已过期，请重新发起' }
      case 'access_denied':
        await env.KV.delete(deviceKey(providerId))
        return { status: 'failed', message: '用户拒绝了授权' }
      default:
        return { status: 'error', message: `轮询异常: ${errorData.error_description || errorData.error || res.status}` }
    }
  } catch (err) {
    return { status: 'error', message: `轮询异常: ${(err as Error).message || '未知错误'}` }
  }
}

// ===== 浏览器登录流程（WorkBuddy/CodeBuddy 自定义 OAuth） =====
//
// 流程参考 cpa-plugin/workbuddy：
//   1. POST {deviceCodeUrl} body={}  → {code:0, data:{state, authUrl}}
//   2. 用户在浏览器打开 authUrl 完成登录
//   3. GET  {deviceTokenUrl}?state=xxx  → {code:0, data:{accessToken, refreshToken, expiresIn, domain}}
//   4. 刷新 POST {refreshTokenUrl} header X-Refresh-Token  → 同上

/** 构造 browser 模式的公共请求头；realm='global' 时用 globalOrigin 覆盖 Origin/Referer */
function browserCommonHeaders(cfg: OAuthDeviceConfig, realm?: 'cn' | 'global'): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    ...cfg.extraHeaders,
  }
  // 登录发起 / 轮询 / 刷新令牌这三类请求，官方由**桌面端后台服务**发出（不是内置 CLI），
  // 因此带两段应用名形态的 UA 与客户端身份头组。此前这里完全没有 UA，出站落到
  // Workers 运行时默认值（`Cloudflare-Workers` 一类），是最直白的「非官方客户端」特征。
  const r = realm === 'global' ? 'global' : 'cn'
  const product = r === 'global' ? 'workbuddy-ai' : 'WorkBuddy'
  const ver = workbuddyClientVersion(r)
  if (!headers['User-Agent']) {
    headers['User-Agent'] = `${product}/${ver} ${product}/${ver} CLI/${WORKBUDDY_CLI_VERSION}`
  }
  injectWorkbuddyClientIdentity(headers, r)
  if (realm === 'global' && cfg.globalOrigin) {
    headers['Origin'] = cfg.globalOrigin
    headers['Referer'] = cfg.globalOrigin + '/'
  }
  return headers
}

/** browser 模式：解析本次登录使用的域（device 优先，其次 cfg，默认 cn） */
function browserRealm(cfg: OAuthDeviceConfig, device?: DeviceFlowState): 'cn' | 'global' {
  return (device?.loginRealm || cfg.loginRealm) === 'global' ? 'global' : 'cn'
}

/** browser 模式：按域解析发起/轮询/刷新端点；Global 端点缺失时返回空串（由调用方报错，不再静默回退国内端点） */
function browserCodeUrl(cfg: OAuthDeviceConfig, realm: 'cn' | 'global'): string {
  return realm === 'global' ? (cfg.globalDeviceCodeUrl || '') : cfg.deviceCodeUrl
}
function browserTokenUrl(cfg: OAuthDeviceConfig, realm: 'cn' | 'global'): string {
  return realm === 'global' ? (cfg.globalDeviceTokenUrl || '') : cfg.deviceTokenUrl
}
function browserRefreshUrl(cfg: OAuthDeviceConfig, realm: 'cn' | 'global'): string {
  return realm === 'global' ? (cfg.globalRefreshTokenUrl || '') : cfg.refreshTokenUrl
}

/** CodeBuddy/WorkBuddy 的响应信封：{code, msg, data} */
interface CodeBuddyEnvelope<T = unknown> {
  code: number
  msg: string
  data?: T
}

interface CodeBuddyTokenData {
  accessToken: string
  refreshToken?: string
  expiresIn?: number
  domain?: string
}

interface CodeBuddyAuthStateData {
  state: string
  authUrl: string
}

async function startOauthBrowserFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<DeviceFlowResult> {
  try {
    // 发起登录前先确定域：WorkBuddy 国际版账号必须走 www.workbuddy.ai 端点
    const realm = browserRealm(cfg)
    const codeUrl = browserCodeUrl(cfg, realm)
    if (!codeUrl) {
      return { success: false, message: '登录域为国际版但未配置 Global 域发起端点（globalDeviceCodeUrl），请在 OAuth 配置中补全或改回国内版' }
    }
    const res = await fetch(codeUrl, {
      method: 'POST',
      headers: browserCommonHeaders(cfg, realm),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) {
      return { success: false, message: `发起登录失败 HTTP ${res.status}: ${(await res.text()).substring(0, 200)}` }
    }

    const env_resp = (await res.json()) as CodeBuddyEnvelope<CodeBuddyAuthStateData>
    if (env_resp.code !== 0 || !env_resp.data?.state || !env_resp.data?.authUrl) {
      return { success: false, message: `登录发起返回异常: code=${env_resp.code} msg=${env_resp.msg}` }
    }

    // cpa-plugin 核心要求：保存 Set-Cookie，轮询时必须复用同一个 cookie jar
    const setCookie = res.headers.get('Set-Cookie') || ''
    const allSetCookies: string[] = []
    res.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') allSetCookies.push(value)
    })
    // 只记录数量，绝不打印 Cookie 原文（上游 Cookie 属账号会话凭据）
    console.log(`[oauth-start] provider=${providerId} Set-Cookie count: ${allSetCookies.length}`)
    const { state, authUrl } = env_resp.data
    const device: DeviceFlowState = {
      device_code: state,        // browser 模式下 device_code 字段存 state
      user_code: '',             // browser 模式无用户码
      verification_uri: authUrl, // 存登录页 URL
      interval: cfg.pollInterval || 5,
      expires_at: Date.now() + 5 * 60 * 1000, // 5 分钟超时（参考插件 loginTTL）
      flowType: 'browser',
      cookies: setCookie || undefined,
      loginRealm: realm,
    }
    await env.KV.put(deviceKey(providerId), JSON.stringify(device), { expirationTtl: 900 })
    return { success: true, message: '登录链接已生成', device }
  } catch (err) {
    return { success: false, message: `发起登录异常: ${(err as Error).message || '未知错误'}` }
  }
}

async function pollOauthBrowserFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig, device: DeviceFlowState): Promise<PollResult> {
  if (Date.now() > device.expires_at) {
    await env.KV.delete(deviceKey(providerId))
    return { status: 'failed', message: '登录已超时（5 分钟），请重新发起' }
  }

  const state = device.device_code // browser 模式下存的是 state
  try {
    // 轮询必须与发起登录同域（device.loginRealm 固化），否则 state 在另一域无效
    const realm = browserRealm(cfg, device)
    const tokenUrl = browserTokenUrl(cfg, realm)
    if (!tokenUrl) {
      return { status: 'error', message: '登录域为国际版但未配置 Global 域轮询端点（globalDeviceTokenUrl），请在 OAuth 配置中补全或改回国内版' }
    }
    const sep = tokenUrl.includes('?') ? '&' : '?'
    const pollUrl = `${tokenUrl}${sep}state=${encodeURIComponent(state)}`
    const pollHeaders: Record<string, string> = {
      'Accept': 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      ...cfg.extraHeaders,
    }
    // Global 域用 workbuddy.ai Origin/Referer 覆盖（extraHeaders 里是 codebuddy.cn）
    if (realm === 'global' && cfg.globalOrigin) {
      pollHeaders['Origin'] = cfg.globalOrigin
      pollHeaders['Referer'] = cfg.globalOrigin + '/'
    }
    // cpa-plugin 核心要求：轮询必须复用同一个 cookie jar，否则 token 无效导致 401
    if (device.cookies) {
      pollHeaders['Cookie'] = device.cookies
    }
    const res = await fetch(pollUrl, {
      method: 'GET',
      headers: pollHeaders,
      signal: AbortSignal.timeout(15000),
    })

    // 4xx 或业务码非 0 = 还在等待用户登录
    if (!res.ok) {
      return { status: 'pending', message: '等待用户在浏览器完成登录…' }
    }

    const env_resp = (await res.json().catch(() => null)) as CodeBuddyEnvelope<CodeBuddyTokenData> | null
    if (!env_resp || env_resp.code !== 0 || !env_resp.data?.accessToken) {
      return { status: 'pending', message: '等待用户在浏览器完成登录…' }
    }

    const tok = env_resp.data
    const now = Date.now()
    const expiresInSec = tok.expiresIn || 7200
    const expiresInMs = expiresInSec * 1000
    // 同 refreshBrowserTokenState：超 10 年量级的 expiresIn 视为脏值，回落 7200s 默认，
    // 避免 expires_at 被推到荒谬未来导致永不刷新（移植 2cd466e）。
    const safeExpiresMs = expiresInMs > 0 && expiresInMs < OAUTH_EXPIRES_IN_MAX_MS ? expiresInMs : 7200 * 1000
    // 保存 cookies 到 token 状态，后续模型拉取和 API 转发需要复用
    const newCookies = res.headers.get('Set-Cookie') || device.cookies || undefined
    // 只记录是否有 Cookie（长度），绝不打印原文
    console.log(`[oauth-poll] provider=${providerId} set-cookie from poll response: ${newCookies ? `yes (${newCookies.length} chars)` : '(none)'}`)
    console.log(`[oauth-poll] provider=${providerId} device.cookies from login: ${device.cookies ? `yes (${device.cookies.length} chars)` : '(none)'}`)
    const tokenState: OAuthTokenState = {
      access_token: tok.accessToken,
      refresh_token: tok.refreshToken,
      expires_at: now + safeExpiresMs,
      updated_at: now,
      cookies: newCookies,
    }
    await writeOauthToken(env, providerId, tokenState)
    // WorkBuddy 多账号池：每次成功登录把一个账号 upsert 进池（按 JWT uid 去重），
    // 池内多个账号按剩余积分自动挑选、错误冷却轮换。
    await browserPoolUpsert(env, providerId, tokenState)
    await env.KV.delete(deviceKey(providerId))
    return { status: 'success', message: 'OAuth 连接成功' }
  } catch (err) {
    return { status: 'error', message: `轮询异常: ${(err as Error).message || '未知错误'}` }
  }
}

/** 池内账号的最小结构（与 src/oauth-pool.ts 的 OAuthPoolAccount 保持字段兼容）。 */
interface BrowserPoolAccount {
  uid: string
  nickname?: string
  token: OAuthTokenState
  enabled: boolean
  state: { credits: number; disabled: boolean; reason?: string; until: number; errCount: number }
  updatedAt: number
}

/** 把一次成功登录的 browser token upsert 进 WorkBuddy 账号池（按 uid）。 */
async function browserPoolUpsert(env: Env, providerId: string, token: OAuthTokenState): Promise<void> {
  const uid = decodeJwtUid(token.access_token)
  if (!uid) return // 非 JWT（无法确定账号身份）不进池
  try {
    const key = OAUTH_POOL_KV_PREFIX + providerId
    const raw = await env.KV.get(key)
    let pool: BrowserPoolAccount[] = []
    try { pool = raw ? JSON.parse(raw) : [] } catch { pool = [] }
    if (!Array.isArray(pool)) pool = []
    const existing = pool.find((a) => a.uid === uid)
    if (existing) {
      existing.token = token
      existing.enabled = true
      existing.updatedAt = Date.now()
    } else {
      pool.push({
        uid,
        token,
        enabled: true,
        state: { credits: 0, disabled: false, until: 0, errCount: 0 },
        updatedAt: Date.now(),
      })
    }
    await env.KV.put(key, JSON.stringify(pool))
  } catch (e) {
    console.warn(`[oauth-pool] upsert failed: ${(e as Error).message}`)
  }
}

// ===== QoderWork 设备授权流程（PKCE，参考 cpa-plugin/qoderwork/oauth.go） =====
//
// 流程（无需 PAT）：
//   1. 本地生成 PKCE verifier/challenge (S256) + nonce + machine_id，
//      构造授权链接 qoder.com.cn / qoder.com 的 /device/selectAccounts（按 loginRealm 分域）
//   2. 用户在浏览器打开链接完成授权
//   3. GET  {deviceTokenUrl}?nonce&verifier&challenge_method=S256  → 404/202=待授权；200 返回 {token:dt-, refresh_token:drt-, user_id}
//   4. 刷新 POST {refreshTokenUrl} body {refresh_token: drt-}  → 新的 dt-/drt- 对
//
// 授权链接参数与 keirouter QoderInitiateDeviceFlow 一致：仅 challenge/challenge_method/machine_id/nonce。
// 不携带 client_id / redirect_uri。（国内原始实现曾带这两项，已对齐移除。）

const QODER_WEBSITE_CN = 'https://qoder.com.cn'
const QODER_WEBSITE_INTL = 'https://qoder.com'

/** 根据配置的登录域决定授权页域名（keirouter 国际版用 qoder.com；本地 CN 用 qoder.com.cn）。 */
function qoderWebsite(cfg: OAuthDeviceConfig): string {
  return cfg.loginRealm === 'global' ? QODER_WEBSITE_INTL : QODER_WEBSITE_CN
}

/** 生成 PKCE verifier/challenge（RFC 7636 S256，对齐 keirouter QoderInitiateDeviceFlow）。
 *  verifier = 32 字节随机数 base64url（无填充）；challenge = S256(verifier) base64url。 */
export async function makeQoderPKCE(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  const verifier = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  const dbytes = new Uint8Array(digest)
  let dbin = ''
  for (const b of dbytes) dbin += String.fromCharCode(b)
  const challenge = btoa(dbin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return { verifier, challenge }
}

/** deviceToken 响应中的过期字段（对齐 keirouter qoderExpiresIn 入参）。 */
interface QoderExpiryData {
  expires_in?: number
  /** 毫秒时间戳（number）或 RFC3339 字符串（string）。 */
  expires_at?: number | string
}

/**
 * 解析 Qoder deviceToken / refresh 响应的过期时间 → epoch ms（对齐 keirouter
 * qoderExpiresIn，均为秒语义）：expires_at 优先，其次 expires_in（秒），
 * 低于 1 天的值被忽略，缺省 30 天。返回的是未来某个绝对时刻（ms）。
 */
export function qoderExpiryUnix(data: QoderExpiryData): number {
  const DAY = 24 * 60 * 60
  const now = Date.now()
  // expires_at 优先：number 为毫秒；string 为 RFC3339
  const at = data.expires_at
  if (typeof at === 'number' && at > 0) {
    const remaining = Math.floor(at / 1000 - now / 1000)
    if (remaining > DAY) return now + remaining * 1000
  }
  if (typeof at === 'string') {
    const trimmed = at.trim()
    if (trimmed) {
      const t = Date.parse(trimmed)
      if (!Number.isNaN(t)) {
        const remaining = Math.floor((t - now) / 1000)
        if (remaining > DAY) return now + remaining * 1000
      }
    }
  }
  // expires_in 单位为秒
  if (typeof data.expires_in === 'number' && data.expires_in > DAY) {
    return now + data.expires_in * 1000
  }
  return now + 30 * DAY * 1000
}

export async function startOauthQoderFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<DeviceFlowResult> {
  try {
    const { verifier, challenge } = await makeQoderPKCE()
    const nonce = crypto.randomUUID()
    const machineId = crypto.randomUUID()

    // 授权链接参数对齐 keirouter QoderInitiateDeviceFlow：challenge/challenge_method/machine_id/nonce。
    const realm = cfg.loginRealm === 'global' ? 'global' : 'cn'
    const params = new URLSearchParams({
      challenge,
      challenge_method: 'S256',
      machine_id: machineId,
      nonce,
    })
    const authUrl = `${qoderWebsite(cfg)}/device/selectAccounts?${params.toString()}`

    const device: DeviceFlowState = {
      device_code: '',
      user_code: '',
      verification_uri: authUrl,
      interval: cfg.pollInterval || 5,
      expires_at: Date.now() + 10 * 60 * 1000, // 10 分钟超时（参考插件 loginTTL）
      flowType: 'qoder',
      verifier,
      nonce,
      machine_id: machineId,
      loginRealm: realm,
    }
    await env.KV.put(deviceKey(providerId), JSON.stringify(device), { expirationTtl: 900 })
    return { success: true, message: '登录链接已生成', device }
  } catch (err) {
    return { success: false, message: `发起登录异常: ${(err as Error).message || '未知错误'}` }
  }
}

export async function pollOauthQoderFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig, device: DeviceFlowState): Promise<PollResult> {
  if (Date.now() > device.expires_at) {
    await env.KV.delete(deviceKey(providerId))
    return { status: 'failed', message: '登录已超时（10 分钟），请重新发起' }
  }

  try {
    // 轮询端点按登录域选（device.loginRealm 固化，对齐 browser 模式路由）
    const realm = (device.loginRealm || cfg.loginRealm) === 'global' ? 'global' : 'cn'
    const tokenUrl = realm === 'global' ? (cfg.globalDeviceTokenUrl || '') : cfg.deviceTokenUrl
    if (!tokenUrl) {
      return { status: 'error', message: '登录域为国际版但未配置 Global 域轮询端点（globalDeviceTokenUrl），请在 OAuth 配置中补全或改回国内版' }
    }
    const params = new URLSearchParams({
      nonce: device.nonce || '',
      verifier: device.verifier || '',
      challenge_method: 'S256',
    })
    const sep = tokenUrl.includes('?') ? '&' : '?'
    const pollUrl = `${tokenUrl}${sep}${params.toString()}`
    const res = await fetch(pollUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'QoderWork' },
      signal: AbortSignal.timeout(15000),
    })

    // 404 / 202 = 用户尚未完成授权
    if (res.status === 404 || res.status === 202) {
      return { status: 'pending', message: '等待用户完成 QoderWork 设备授权…' }
    }
    if (!res.ok) {
      return { status: 'error', message: `轮询异常 HTTP ${res.status}: ${(await res.text()).substring(0, 200)}` }
    }

    const data = (await res.json().catch(() => null)) as {
      token?: string
      device_token?: string
      refresh_token?: string
      user_id?: string
      expires_in?: number
      expires_at?: string
    } | null
    const token = data?.token || data?.device_token
    if (!token) {
      // 对齐 keirouter QoderPollToken：200 但 token 为空视为异常，不再 pending
      return { status: 'error', message: 'Qoder poll returned 200 but no token（授权服务异常，请重新发起登录）' }
    }

    // 昵称回填（best-effort）：设备授权的 200 响应只有 token/refresh_token/user_id，**没有名字**，
    // 不补这一步新账号入库时 nickname 就是空的，面板只能显示 36 位 uid。
    // /api/v1/userinfo 是唯一来源，失败返回 null（不阻断登录）——见 qoder/billing.ts fetchQoderUserInfo。
    const userInfo = await fetchQoderUserInfo(token, realm)

    // uid 优先用轮询响应的 user_id（与池内既有账号一致，避免同一个号被重新编号）；
    // 它缺失时才退到 userinfo 的权威 id，**最后**才用 token 切片——切片不是账号身份，
    // 会随 token 刷新变化，拿它当 uid 会让同一账号重新登录后裂成两条（见 qoder/identity.ts）。
    const uid = data.user_id || userInfo?.uid || undefined

    await writeOauthToken(env, providerId, {
      access_token: token,
      refresh_token: data.refresh_token,
      expires_at: qoderExpiryUnix(data),
      updated_at: Date.now(),
      user_id: uid,
      // 上游没给名字时留 undefined（**不要**退回 uid：那会让面板把 UUID 当昵称显示）
      nickname: userInfo?.name || undefined,
      realm,
    })
    // Qoder 多账号池：每次成功登录把一个账号 upsert 进池（按 user_id 去重），
    // 池内多个账号按剩余积分自动挑选、错误冷却轮换。多登一个 = 多个账号。
    await qoderPoolUpsert(env, providerId, {
      access_token: token,
      refresh_token: data.refresh_token,
      expires_at: qoderExpiryUnix(data),
      updated_at: Date.now(),
      user_id: uid,
      nickname: userInfo?.name || undefined,
      realm,
    })
    await env.KV.delete(deviceKey(providerId))
    return { status: 'success', message: 'OAuth 连接成功' }
  } catch (err) {
    return { status: 'error', message: `轮询异常: ${(err as Error).message || '未知错误'}` }
  }
}

/** Qoder 设备 token 刷新的公共请求（POST JSON: {refresh_token: drt-}），返回新 token 状态或 null。 */
export async function refreshQoderTokenPair(
  cfg: OAuthDeviceConfig,
  refreshToken: string,
  prev?: OAuthTokenState
): Promise<OAuthTokenState | null> {
  try {
    // 刷新端点按账号域选（prev.realm 固化；缺省 cn）
    const realm = prev?.realm === 'global' ? 'global' : 'cn'
    const refreshUrl = realm === 'global' ? (cfg.globalRefreshTokenUrl || '') : cfg.refreshTokenUrl
    if (!refreshUrl) return null
    const res = await fetch(refreshUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null

    const data = (await res.json().catch(() => null)) as {
      token?: string
      device_token?: string
      refresh_token?: string
      user_id?: string
      expires_in?: number
      expires_at?: string
    } | null
    const token = data?.token || data?.device_token
    if (!token || !data?.refresh_token) return null

    return {
      access_token: token,
      refresh_token: data.refresh_token,
      expires_at: qoderExpiryUnix(data),
      updated_at: Date.now(),
      // 刷新响应一般不带 user_id，保留原值
      user_id: data.user_id || prev?.user_id,
      nickname: prev?.nickname,
      realm,
    }
  } catch {
    return null
  }
}

/** Qoder 设备 token 刷新（单 token 路径；池账号由 qoder/pool.ts 按账号刷新）。 */
async function refreshOauthTokenQoder(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  const state = await readOauthToken(env, providerId)
  if (!state?.refresh_token) return false
  const fresh = await refreshQoderTokenPair(cfg, state.refresh_token, state)
  if (!fresh) return false
  await writeOauthToken(env, providerId, fresh)
  // 同步池内同 uid 账号（池为主用时保持一致）
  try { await qoderPoolSyncToken(env, providerId, fresh) } catch { /* ignore */ }
  return true
}

/** 把一次成功登录的 Qoder token upsert 进账号池（按 user_id 去重）。 */
async function qoderPoolUpsert(env: Env, providerId: string, token: OAuthTokenState): Promise<void> {
  const uid = token.user_id || token.access_token.slice(0, 16)
  if (!uid) return
  try {
    const key = KV_KEYS.QODER_POOL_PREFIX + providerId
    const raw = await env.KV.get(key)
    let pool: Array<Record<string, any>> = []
    try { pool = raw ? JSON.parse(raw) : [] } catch { pool = [] }
    if (!Array.isArray(pool)) pool = []
    const existing = pool.find((a) => a && a.uid === uid)
    const realm = token.realm === 'global' ? 'global' : 'cn'
    if (existing) {
      existing.token = token
      existing.enabled = true
      existing.updatedAt = Date.now()
      existing.realm = realm
      // 重新登录 / 补拉 userinfo 拿到真昵称时同步覆盖：老账号的 nickname 可能是空的，
      // 或被旧签到写成 uid（见 qoder/pool.ts isRealQoderNickname）。
      if (token.nickname && token.nickname !== uid) existing.nickname = token.nickname
    } else {
      pool.push({
        uid,
        nickname: token.nickname,
        token,
        enabled: true,
        state: { credits: 0, disabled: false, until: 0, errCount: 0 },
        updatedAt: Date.now(),
        realm,
      })
    }
    await env.KV.put(key, JSON.stringify(pool))
  } catch (e) {
    console.warn(`[qoder-pool] upsert failed: ${(e as Error).message}`)
  }
}

/** 把一份新 token 同步进 Qoder 池（按 uid 匹配更新凭证；池不存在该账号时不新增）。 */
async function qoderPoolSyncToken(env: Env, providerId: string, token: OAuthTokenState): Promise<void> {
  const uid = token.user_id || token.access_token.slice(0, 16)
  const key = KV_KEYS.QODER_POOL_PREFIX + providerId
  let pool: Array<Record<string, any>> = []
  try {
    const raw = await env.KV.get(key)
    pool = raw ? JSON.parse(raw) : []
    if (!Array.isArray(pool)) pool = []
  } catch { pool = [] }
  const existing = pool.find((a) => a && a.uid === uid)
  if (!existing) return
  existing.token = token
  existing.updatedAt = Date.now()
  existing.realm = token.realm === 'global' ? 'global' : 'cn'
  await env.KV.put(key, JSON.stringify(pool))
}

// ===== Gemini CLI 授权流程（Google OAuth，参考 cpa-plugin-gemini-cli/auth/oauth.go） =====
//
// 网关（Cloudflare Worker）无法监听本地端口，采用"手动粘贴回调 URL"模式：
//   1. startOauthGeminiFlow 生成 PKCE verifier/challenge(S256) + state，
//      构造 Google 授权链接（access_type=offline & prompt=consent）
//   2. 用户在浏览器打开链接授权，Google 重定向到 http://127.0.0.1:<port>/oauth2callback?code=...&state=...
//      （本地无监听服务，浏览器显示连接失败，但地址栏保留完整回调 URL）
//   3. 用户把回调 URL 粘贴回管理后台，submitOauthGeminiCallback 校验 state 后换 token
//   4. 换 token 成功后拉取账号邮箱 / CodeAssist 项目 ID（cloudcode-pa 请求需要 project），
//      一并存入 KV token 状态
//   5. 临近过期由 refreshOauthTokenGemini 自动刷新（POST oauth2.googleapis.com/token）

/**
 * 兜底项目 ID：CodeAssist 无法解析出项目时的公共兜底（对齐 Antigravity-Manager）。
 * Antigravity-Manager 在个人账号拿不到 cloudaicompanionProject 时，
 * 统一回退到该公共项目（token_manager / quota 共 8 处硬编码），项目对所有已登录 Google 账号开放。
 */
export const GEMINI_FALLBACK_PROJECT_ID = 'bamboo-precept-lgxtn'

export const GEMINI_OAUTH = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  userInfoUrl: 'https://www.googleapis.com/oauth2/v1/userinfo?alt=json',
  projectsUrl: 'https://cloudresourcemanager.googleapis.com/v1/projects',
  codeAssistBaseUrl: 'https://cloudcode-pa.googleapis.com',
  codeAssistVersion: 'v1internal',
  // codeassist 上游端点逐级回退（参考 Antigravity-Manager UpstreamClient）：
  // Sandbox 优先（对个人账号更宽容、规避 429）→ Daily → Prod 兜底
  codeAssistBaseUrls: [
    'https://daily-cloudcode-pa.sandbox.googleapis.com',
    'https://daily-cloudcode-pa.googleapis.com',
    'https://cloudcode-pa.googleapis.com',
  ],
  redirectUri: 'http://127.0.0.1:8089/oauth2callback',
  // 对齐 Antigravity-Manager oauth.rs：必须包含 cclog / experimentsandconfigs，
  // 这是访问 Gemini CodeAssist（cloudcode-pa）项目的关键 scope；缺失会导致
  // 对 fallback 项目的 serviceusage.serviceUsageConsumer 权限 403。
  scope: [
    'openid',
    'email',
    'profile',
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/experimentsandconfigs',
  ].join(' '),
}

/**
 * gemini-cli 公开发布的 installed-app OAuth Client（已在 Google Cloud 公开，无需自建）。
 * Antigravity-Manager / gemini-cli 均硬编码此凭据实现「登录谷歌账号即可完成认证」。
 */
const GEMINI_PUBLIC_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'
const GEMINI_PUBLIC_CLIENT_SECRET = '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'

/**
 * Gemini OAuth 客户端凭据：优先取提供商表单（KV），其次取环境变量，
 * 最后兜底使用 gemini-cli 公开凭据（无需用户填写即可直接登录谷歌账号）。
 */
function geminiClientCreds(env: Env, cfg: OAuthDeviceConfig): { clientId: string; clientSecret: string } {
  return {
    clientId: cfg.clientId || env.GEMINI_OAUTH_CLIENT_ID || GEMINI_PUBLIC_CLIENT_ID,
    clientSecret: cfg.clientSecret || env.GEMINI_OAUTH_CLIENT_SECRET || GEMINI_PUBLIC_CLIENT_SECRET,
  }
}

/** Gemini CLI 指纹请求头（上游校验存在性，缺失会 403 preconditions failed） */
export const GEMINI_API_CLIENT_HEADER = 'google-genai-sdk/1.41.0 gl-node/v22.19.0'
export function geminiUserAgent(model = ''): string {
  return `GeminiCLI/0.34.0/${model || 'unknown'} (win32; x64; terminal)`
}

function geminiRandomState(): string {
  const raw = crypto.getRandomValues(new Uint8Array(24))
  let bin = ''
  for (const b of raw) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function startOauthGeminiFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<DeviceFlowResult> {
  try {
    const { verifier, challenge } = await makeQoderPKCE()
    const state = geminiRandomState()
    const creds = geminiClientCreds(env, cfg)
    // scope 采用 Antigravity-Manager 的完整集合（含 cclog / experimentsandconfigs，
    // 它们是访问 CodeAssist 项目的关键权限）。不主动过滤，避免丢失服务权限。
    const scope = cfg.scope || GEMINI_OAUTH.scope
    const params = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: GEMINI_OAUTH.redirectUri,
      response_type: 'code',
      scope,
      state,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const authUrl = `${GEMINI_OAUTH.authUrl}?${params.toString()}`

    const device: DeviceFlowState = {
      device_code: state, // 复用字段存 state（与 browser 模式一致）
      user_code: '',
      verification_uri: authUrl, // 授权链接
      interval: cfg.pollInterval || 5,
      expires_at: Date.now() + 10 * 60 * 1000, // 10 分钟超时（参考插件 loginTimeout）
      flowType: 'gemini',
      verifier,
    }
    await env.KV.put(deviceKey(providerId), JSON.stringify(device), { expirationTtl: 900 })
    return { success: true, message: '授权链接已生成', device }
  } catch (err) {
    return { success: false, message: `发起授权异常: ${(err as Error).message || '未知错误'}` }
  }
}

async function pollOauthGeminiFlow(env: Env, providerId: string, cfg: OAuthDeviceConfig, device: DeviceFlowState): Promise<PollResult> {
  if (Date.now() > device.expires_at) {
    await env.KV.delete(deviceKey(providerId))
    return { status: 'failed', message: '授权已超时（10 分钟），请重新发起' }
  }
  // 回调提交成功后 token 已写入且 device 已删除；此处仅兜底判断
  const token = await readOauthToken(env, providerId)
  if (token) return { status: 'success', message: 'OAuth 连接成功' }
  return { status: 'pending', message: '请授权后把回调 URL 粘贴回后台' }
}

export interface GeminiCallbackResult {
  success: boolean
  message: string
  email?: string
  projectId?: string
}

/**
 * 提交 Gemini 授权回调：解析回调 URL 中的 code/state → 校验 state →
 * code 换 token（PKCE）→ 拉取邮箱与项目 ID → 写入 KV。
 */
export async function submitOauthGeminiCallback(
  env: Env,
  providerId: string,
  cfg: OAuthDeviceConfig,
  callbackUrl: string
): Promise<GeminiCallbackResult> {
  const device = await readJson<DeviceFlowState>(env, deviceKey(providerId))
  if (!device || device.flowType !== 'gemini') {
    return { success: false, message: '没有进行中的授权流程，请先点击「发起连接」' }
  }
  if (Date.now() > device.expires_at) {
    await env.KV.delete(deviceKey(providerId))
    return { success: false, message: '授权流程已超时（10 分钟），请重新发起' }
  }

  const parsed = parseGeminiCallbackUrl(callbackUrl)
  if (!parsed) {
    return { success: false, message: '无法从回调 URL 解析出 code，请核对粘贴内容（应包含 ?code=...）' }
  }
  if (parsed.error) {
    return { success: false, message: `授权被拒绝：${parsed.error}` }
  }
  // S7：state 校验不可跳过——发起授权时已把 state 写入 device.device_code，
  // 回调缺少 state 或与本次流程不一致一律拒绝（防账号劫持/跨流程复用）
  if (!parsed.state || parsed.state !== device.device_code) {
    return { success: false, message: 'OAuth state 校验失败，请确认粘贴的是本次发起的授权回调 URL' }
  }

  try {
    const creds = geminiClientCreds(env, cfg)
    const params = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code: parsed.code,
      grant_type: 'authorization_code',
      redirect_uri: GEMINI_OAUTH.redirectUri,
      code_verifier: device.verifier || '',
    })
    const res = await fetch(GEMINI_OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) {
      const text = await res.text()
      return { success: false, message: `换 token 失败 HTTP ${res.status}: ${text.substring(0, 300)}` }
    }
    const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number }
    if (!data.access_token) {
      return { success: false, message: '换取 token 的响应缺少 access_token' }
    }

    const tokenState: OAuthTokenState = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      updated_at: Date.now(),
    }

    // 以 userinfo 邮箱作为账号标识（可选，失败不阻塞）
    const email = await geminiFetchEmail(data.access_token)
    if (email) tokenState.email = email

    // CodeAssist 项目 ID：loadCodeAssist → onboardUser，失败回退到项目列表首个；
    // 仍取不到时使用 Antigravity 的公共兜底项目（对齐 Antigravity-Manager token_manager），
    // 该公共项目对所有已登录 Google 账号开放，个人账号即可直接使用模型。
    const projects = await geminiFetchProjectIDs(data.access_token)
    if (projects.length > 0) tokenState.projectIds = projects
    let projectId = await geminiResolveProjectId(data.access_token, projects)
    if (!projectId) projectId = GEMINI_FALLBACK_PROJECT_ID
    tokenState.projectId = projectId

    await writeOauthToken(env, providerId, tokenState)
    await env.KV.delete(deviceKey(providerId))
    return {
      success: true,
      message: 'OAuth 连接成功' + (email ? `（${email}）` : ''),
      email: email || undefined,
      projectId: projectId || undefined,
    }
  } catch (err) {
    return { success: false, message: `换 token 异常: ${(err as Error).message || '未知错误'}` }
  }
}

async function refreshOauthTokenGemini(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  const state = await readOauthToken(env, providerId)
  if (!state?.refresh_token) return false

  try {
    const creds = geminiClientCreds(env, cfg)
    const params = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: state.refresh_token,
      grant_type: 'refresh_token',
    })
    const res = await fetch(GEMINI_OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) return false
    const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number }
    if (!data.access_token) return false

    await writeOauthToken(env, providerId, {
      access_token: data.access_token,
      refresh_token: data.refresh_token || state.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      updated_at: Date.now(),
      // 刷新响应不带账号信息，保留原值
      email: state.email,
      projectId: state.projectId,
      projectIds: state.projectIds,
    })
    return true
  } catch {
    return false
  }
}

/** 解析用户粘贴的回调 URL，兼容 ?query 与 #fragment 两种携带形式。 */
interface GeminiCallbackPayload {
  code: string
  state: string
  error: string
}
function parseGeminiCallbackUrl(input: string): GeminiCallbackPayload | null {
  let trimmed = (input || '').trim()
  if (!trimmed) return null

  let candidate = trimmed
  if (!candidate.includes('://')) {
    if (candidate.startsWith('?')) {
      candidate = 'http://localhost' + candidate
    } else if (/[/?#:]/.test(candidate)) {
      candidate = 'http://' + candidate
    } else if (candidate.includes('=')) {
      candidate = 'http://localhost/?' + candidate
    } else {
      return null
    }
  }

  let url: URL
  try { url = new URL(candidate) } catch { return null }

  let code = url.searchParams.get('code') || ''
  let state = url.searchParams.get('state') || ''
  let error = url.searchParams.get('error') || ''
  const errDesc = url.searchParams.get('error_description') || ''
  if (!error && errDesc) error = errDesc

  if (url.hash) {
    const frag = new URLSearchParams(url.hash.replace(/^#/, ''))
    if (!code) code = frag.get('code') || ''
    if (!state) state = frag.get('state') || ''
    if (!error) error = frag.get('error') || frag.get('error_description') || ''
  }
  // 个别场景 code 带 #state 粘在一起
  if (code && !state && code.includes('#')) {
    const parts = code.split('#')
    code = parts[0]
    state = parts[1] || ''
  }
  if (!code && !error) return null
  return { code, state, error }
}

/** 拉取账号邮箱（userinfo）。失败返回 null。 */
async function geminiFetchEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch(GEMINI_OAUTH.userInfoUrl, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': geminiUserAgent(),
        'X-Goog-Api-Client': GEMINI_API_CLIENT_HEADER,
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    const data = (await res.json()) as { email?: string }
    return data.email || null
  } catch {
    return null
  }
}

/** 拉取账号可用项目 ID 列表（cloudresourcemanager）。失败返回空数组。 */
async function geminiFetchProjectIDs(accessToken: string): Promise<string[]> {
  try {
    const res = await fetch(GEMINI_OAUTH.projectsUrl, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': geminiUserAgent(),
        'X-Goog-Api-Client': GEMINI_API_CLIENT_HEADER,
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return []
    const data = (await res.json()) as { projects?: Array<{ projectId?: string }> }
    const ids = (data.projects || [])
      .map((p) => (p.projectId || '').trim())
      .filter((id) => id.length > 0)
    return [...new Set(ids)]
  } catch {
    return []
  }
}

/**
 * 解析 CodeAssist 项目 ID。
 * 参考 Antigravity-Manager 的 fetch_project_id：
 * 用 loadCodeAssist（ideType=ANTIGRAVITY）取 cloudaicompanionProject，
 * Sandbox 域名优先（对个人账号更宽容、规避 429），失败逐级回退 Daily/Prod。
 * 仍失败回退到项目列表第一个。全部失败返回 null（不阻塞登录）。
 */
async function geminiResolveProjectId(accessToken: string, fallbackProjects: string[]): Promise<string> {
  // 完全对齐 Antigravity project_resolver.rs fetch_project_id：
  // 只调 loadCodeAssist，body 仅 {"metadata":{"ideType":"ANTIGRAVITY"}}，
  // Sandbox 域名优先（对个人账号友好、规避 Prod 429），失败逐级回退 Daily/Prod。
  const bases = GEMINI_OAUTH.codeAssistBaseUrls
  const version = GEMINI_OAUTH.codeAssistVersion
  const body = { metadata: { ideType: 'ANTIGRAVITY' } }
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  }

  // 遍历所有回退端点，只尝试 loadCodeAssist
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/${version}:loadCodeAssist`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) {
        const text = await res.text()
        continue
      }
      const loadResp = (await res.json()) as { cloudaicompanionProject?: unknown }
      const projectId = geminiProjectFromValue(loadResp?.cloudaicompanionProject)
      if (projectId) return projectId
    } catch { /* 当前端点失败，切换到下一个 */ }
  }

  // 回退：项目列表首个
  if (fallbackProjects.length > 0) {
    const first = fallbackProjects.find((id) => id.trim() !== '')
    if (first) return first
  }
  return ''
}

function geminiProjectFromValue(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object' && 'id' in (value as Record<string, unknown>)) {
    const id = (value as Record<string, unknown>).id
    if (typeof id === 'string') return id.trim()
  }
  return ''
}

// ===== Token 刷新 =====

// R1：同一 provider 并发刷新去重。多个请求同时 401 → 同时 refresh 时，
// 会各自读到旧 state、并发打上游，上游 rotate refresh_token 后后写覆盖先写。
// 在 isolate 内存中合并同一 provider 的刷新任务，只打一次上游。
const refreshInflight = new Map<string, Promise<boolean>>()

/**
 * 使用 refresh_token 刷新 access_token。根据 flowType 分发。
 */
export function refreshOauthToken(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  const existing = refreshInflight.get(providerId)
  if (existing) return existing
  const task = doRefreshOauthToken(env, providerId, cfg).finally(() => {
    refreshInflight.delete(providerId)
  })
  refreshInflight.set(providerId, task)
  return task
}

async function doRefreshOauthToken(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  if (cfg.flowType === 'gemini') {
    return refreshOauthTokenGemini(env, providerId, cfg)
  }
  if (cfg.flowType === 'qoder') {
    return refreshOauthTokenQoder(env, providerId, cfg)
  }
  if (cfg.flowType === 'browser') {
    return refreshOauthTokenBrowser(env, providerId, cfg)
  }
  if (cfg.flowType === 'm365-pkce' || cfg.flowType === 'm365-ropc') {
    return refreshM365Token(env, providerId, cfg)
  }
  return refreshOauthTokenDevice(env, providerId, cfg)
}

/** 设备码模式的 token 刷新（POST JSON: {refresh_token, client_id}） */
async function refreshOauthTokenDevice(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  const state = await readOauthToken(env, providerId)
  if (!state?.refresh_token) return false

  try {
    const res = await fetch(cfg.refreshTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: state.refresh_token, client_id: cfg.clientId }),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return false

    const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number }
    if (!data.access_token) return false

    await writeOauthToken(env, providerId, {
      access_token: data.access_token,
      refresh_token: data.refresh_token || state.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
      updated_at: Date.now(),
    })
    return true
  } catch {
    return false
  }
}

/** 浏览器登录模式的 token 刷新（POST header X-Refresh-Token）。 */
async function refreshOauthTokenBrowser(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<boolean> {
  const state = await readOauthToken(env, providerId)
  if (!state?.refresh_token) return false
  const fresh = await refreshBrowserTokenState(env, providerId, cfg, state)
  if (!fresh) return false
  await writeOauthToken(env, providerId, fresh)
  return true
}

/**
 * 对指定的 browser token state 执行刷新，返回新 state（供单 token 与 WorkBuddy 多账号池共用）。
 * 失败返回 null（调用方决定禁用/冷却账号）。
 */
/**
 * refresh / 登录响应 `expiresIn` 的量级上限（10 年，移植 workbuddy2api `2cd466e`，
 * 对齐源 `refreshTokenExpiresInMax`）。
 *
 * 纯防御值：实测上游 refresh 响应恒带 `expiresIn=5184000`（60 天），且 JWT 的
 * `exp-iat` 与 `expiresIn` 严格自洽。超过 10 年的值只可能是上游脏数据，照写会把
 * `expires_at` 推到荒谬未来 → 临近过期判定永假 → token 永不刷新 → 静默过期 →
 * 401 路径把账号**永久禁用**（需重登）。
 */
export const OAUTH_EXPIRES_IN_MAX_MS = 10 * 365 * 24 * 60 * 60 * 1000

/**
 * 刷新失败的结构化原因（2026-12-04）。
 *
 * 为什么需要它：旧实现把「!res.ok / code!==0 / 无 accessToken / 异常」一律折成 null，
 * 上游给的 `{code,msg}`（12153 invalid_grant = RT 已被别处轮换、10101 产品线不匹配）
 * 被直接丢弃，面板只剩一行「http 401」，用户无法判断该重登、换号还是重试。
 */
export interface TokenRefreshFailure {
  /** 失败阶段：无 RT / 无端点 / 网络异常 / HTTP 非 2xx / 信封异常 */
  stage: 'no_refresh_token' | 'no_endpoint' | 'network' | 'http' | 'envelope'
  /** HTTP 状态码（网络层失败为 0） */
  status: number
  /** 上游业务码（无信封时为 null） */
  code: number | null
  /** 上游 msg 或异常信息（已截断到 200 字符） */
  message: string
}

/** 刷新失败文案截断（与 describeHttpFailure 同口径 200 字符）。 */
function clipRefreshMessage(s: string): string {
  const t = (s || '').replace(/\s+/g, ' ').trim()
  return t.length > 200 ? `${t.slice(0, 200)}…` : t
}

export async function refreshBrowserTokenState(
  env: Env,
  providerId: string,
  cfg: OAuthDeviceConfig,
  state: OAuthTokenState,
  out?: { failure?: TokenRefreshFailure }
): Promise<OAuthTokenState | null> {
  const fail = (f: TokenRefreshFailure): null => {
    if (out) out.failure = f
    console.warn(`[oauth-refresh] provider=${providerId} 刷新失败 stage=${f.stage} status=${f.status} code=${f.code ?? '-'}: ${f.message}`)
    return null
  }
  if (!state?.refresh_token) {
    return fail({ stage: 'no_refresh_token', status: 0, code: null, message: '无 refresh_token，无法刷新' })
  }
  try {
    // 按 token 的 JWT iss 判断域：Global 账号必须用 workbuddy.ai 刷新端点，否则 401
    const realm = detectTokenRealm(state.access_token) === 'global' ? 'global' : 'cn'
    const refreshUrl = browserRefreshUrl(cfg, realm)
    if (!refreshUrl) {
      return fail({ stage: 'no_endpoint', status: 0, code: null, message: `realm=${realm} 未配置刷新端点` })
    }
    const res = await fetch(refreshUrl, {
      method: 'POST',
      headers: {
        ...browserCommonHeaders(cfg, realm),
        'X-Refresh-Token': state.refresh_token,
      },
      body: '',
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) {
      // 上游失败体必须读出来：Keycloak 会回 {"code":12153,"msg":"invalid_grant: ..."}，
      // 旧实现直接 return null，调用方只看到「http 401」——分不清 RT 已被别处轮换、
      // 产品线不匹配还是网关抽风，只能一律叫用户重登。
      const text = await res.text().catch(() => '')
      let code: number | null = null
      let msg = text
      try {
        const parsed = JSON.parse(text) as CodeBuddyEnvelope
        if (parsed && typeof parsed === 'object') {
          code = typeof parsed.code === 'number' ? parsed.code : null
          msg = String(parsed.msg ?? text)
        }
      } catch { /* 非 JSON（网关 HTML 页）：原样留文本 */ }
      return fail({ stage: 'http', status: res.status, code, message: clipRefreshMessage(msg) })
    }

    const env_resp = (await res.json().catch(() => null)) as CodeBuddyEnvelope<CodeBuddyTokenData> | null
    if (!env_resp || env_resp.code !== 0 || !env_resp.data?.accessToken) {
      return fail({
        stage: 'envelope',
        status: res.status,
        code: env_resp && typeof env_resp.code === 'number' ? env_resp.code : null,
        message: clipRefreshMessage(String(env_resp?.msg ?? '响应缺少 accessToken')),
      })
    }

    const tok = env_resp.data
    const now = Date.now()
    // expiresIn 缺省（≤0）或超 10 年量级（脏值）都**保留旧 expires_at**——对齐源实现
    // `if tok.ExpiresIn > 0 && ...` 的写法（移植 2cd466e）。旧值缺失（0）时才回落 7200s，
    // 避免 expires_at=0 导致每次请求都刷新。
    const expiresInMs = (tok.expiresIn ?? 0) * 1000
    const expiresAt = expiresInMs > 0 && expiresInMs < OAUTH_EXPIRES_IN_MAX_MS
      ? now + expiresInMs
      : (state.expires_at || now + 7200 * 1000)
    return {
      access_token: tok.accessToken,
      refresh_token: tok.refreshToken || state.refresh_token,
      expires_at: expiresAt,
      updated_at: now,
      // R5：刷新后必须保留/更新 cookie jar——browser 模式上游 API 依赖 cookie 会话
      cookies: res.headers.get('Set-Cookie') || state.cookies,
    }
  } catch (e) {
    return fail({ stage: 'network', status: 0, code: null, message: clipRefreshMessage((e as Error)?.message || String(e)) })
  }
}

/**
 * 读取当前可用的 access_token。若缺失则返回 null；若即将过期则先刷新。
 */
export async function getOauthAccessToken(env: Env, providerId: string, cfg: OAuthDeviceConfig): Promise<string | null> {
  const state = await readOauthToken(env, providerId)
  if (!state?.access_token) return null

  const soon = state.expires_at - Date.now() < OAUTH_TOKEN_REFRESH_MARGIN_MS
  if (soon && state.refresh_token) {
    const ok = await refreshOauthToken(env, providerId, cfg)
    if (ok) {
      const fresh = await readOauthToken(env, providerId)
      return fresh?.access_token ?? null
    }
  }
  return Date.now() < state.expires_at ? state.access_token : null
}

/**
 * 供 Cron 定时任务调用：刷新所有已配置 OAuth 提供商中即将过期/已过期的 token。
 */
export async function refreshAllOauthTokens(env: Env, providers: ProviderLike[]): Promise<{ ok: number; fail: number }> {
  let ok = 0
  let fail = 0
  for (const p of providers) {
    if (p.authType !== 'oauth-device' || !p.oauth) continue
    const flow = p.oauth.flowType
    // M365：token 存于账号池（oauth:token:{id}:pool）。旧实现只读单 token key，
    // 从不刷新账号池，导致闲置账号 access_token 过期后 refresh_token 被上游撤销。
    // 这里遍历池内每个账号逐个刷新（写回池会重置 30 天 KV TTL，隐藏保活），
    // 刷新失败记录日志告警，便于发现需重新登录的账号。
    if (flow === 'm365-pkce' || flow === 'm365-ropc') {
      const r = await refreshAllM365PoolTokens(env, p)
      ok += r.ok
      fail += r.fail
      continue
    }
    // WorkBuddy（flowType=browser）：token 同样存于账号池（oauth:pool:{id}），
    // 而非单 token key（oauth:token:{id}）。旧实现只读单 token key → **池内账号永不刷新**。
    // 请求路径虽会对「被选中的账号」做临期刷新（proxy.ts 的 OAUTH_TOKEN_REFRESH_MARGIN_MS 兜底），
    // 但低权重/长期冷却/已禁用的账号可能数周不被选中，其 access_token 长期处于过期状态、
    // refresh_token 若上游有闲置失效策略则会丢失（届时只能重新登录）。
    // 这里按池遍历做预防性保活，并对 12153 计数与 realm 做对齐维护。
    if (flow === 'browser') {
      const r = await refreshAllBrowserPoolTokens(env, p)
      ok += r.ok
      fail += r.fail
      continue
    }
    // QoderWork（flowType=qoder）：token 存在**自己的池**（qoder:pool:{id}），
    // 既不是单 token key 也不是 oauth:pool。旧实现让 qoder 落到下面的单 token 路径
    // → **池内账号永不刷新**（与 M365 / WorkBuddy 修过的是同一处漏了第三个）。
    if (flow === 'qoder') {
      const r = await refreshAllQoderPoolTokens(env, p)
      ok += r.ok
      fail += r.fail
      continue
    }
    const state = await readOauthToken(env, p.id)
    if (!state?.refresh_token) continue
    if (state.expires_at - Date.now() > 5 * 60 * 1000) continue // 未临近过期，跳过
    const success = await refreshOauthToken(env, p.id, p.oauth)
    if (success) ok++
    else fail++
  }
  return { ok, fail }
}

/**
 * WorkBuddy（browser 流）账号池保活刷新（Cron 专用）。
 *
 * 与 M365 池刷新的差异：WorkBuddy 的 refresh 端点是**账号级**的（用 refresh_token 换新），
 * 没有 M365 的 oid/email 多账号标识问题，因此逐个账号独立刷新即可。
 *
 * 节流策略（对齐 M365 分支的「临期 + 闲置」双阈值，避免每 2 小时无条件全池打上游）：
 *  - 临期：access_token 将在 NEAR_EXPIRY_MS 内过期 → 刷新；
 *  - 闲置：updatedAt 距今超过 IDLE_MS → 刷新（保活，重置池 KV 存活时间）；
 *  - 禁用账号：**跳过**（需人工重登，刷新必然失败，白打上游并产生噪音日志）。
 *
 * 为什么不用 oauth-pool.ts 的 refreshOauthPoolAccount：oauth.ts 是 oauth-pool.ts 的
 * 上游依赖（oauth-pool 从本模块 import），反向 import 会形成循环依赖。这里用与
 * browserPoolUpsert 同款的裸 KV 读写（OAUTH_POOL_KV_PREFIX + providerId），保持无环。
 */
async function refreshAllBrowserPoolTokens(env: Env, p: ProviderLike): Promise<{ ok: number; fail: number }> {
  const cfg = p.oauth!
  let ok = 0
  let fail = 0
  let pool: Array<{ uid: string; token: OAuthTokenState; enabled?: boolean; state?: { disabled?: boolean }; updatedAt?: number }> = []
  try {
    const raw = await env.KV.get(OAUTH_POOL_KV_PREFIX + p.id)
    const parsed = raw ? JSON.parse(raw) : []
    pool = Array.isArray(parsed) ? parsed : []
  } catch {
    return { ok: 0, fail: 0 } // 池损坏/不可读：不阻断其他 provider 的刷新
  }
  if (pool.length === 0) return { ok: 0, fail: 0 }

  const now = Date.now()
  // 临期阈值：access_token 过期前 10 分钟刷新（与请求路径 OAUTH_TOKEN_REFRESH_MARGIN_MS 同口径）
  const NEAR_EXPIRY_MS = 10 * 60 * 1000
  // 闲置阈值：超过 20 天未被刷新则保活一次（对齐 M365 分支的 IDLE_MS）
  const IDLE_MS = 20 * 24 * 60 * 60 * 1000

  // ===== 两阶段提交：先刷新产出补丁，最后重新读池合并写回 =====
  // 为什么分两阶段（丢失更新修复）：旧实现在**持有池快照期间**逐个账号 await 上游刷新
  // （每账号最长 15s 超时），循环结束后把整个 pool 原样写回。KV 没有 CAS，而写池的不止
  // 这里——请求路径会写冷却/errCount/lastUsed/credits，oauth-pool.noteOauthError 也会写。
  // 刷新期间这些并发写入会被最后那次「整体覆盖」静默吞掉：丢了冷却 → 坏号立刻被再次
  // 选中；丢了禁用 → 风控号复活。改为：刷新阶段只产出「uid → 新 token」补丁、不持有
  // 快照；提交阶段**重新读一次池**，只按 uid 打补丁再写回，把覆盖窗口从「整个刷新循环」
  // （数十秒）压到「一次 KV get→put」（毫秒级）。残留：KV 无 CAS，最终 get→put 之间的
  // 并发写仍可能丢失（无法根除），但影响面从整池降到极小窗口内的单次写。
  const updates = new Map<string, { token: OAuthTokenState; clearSessionDead: boolean }>()
  for (const acc of pool) {
    if (!acc || !acc.token?.refresh_token) continue
    // 禁用账号需人工重登，刷新必然失败 → 跳过（不白打上游、不产生噪音）
    if (acc.enabled === false || acc.state?.disabled) continue
    const expiresAt = typeof acc.token.expires_at === 'number' ? acc.token.expires_at : 0
    const nearExpiry = expiresAt - now <= NEAR_EXPIRY_MS
    const idle = typeof acc.updatedAt === 'number' && now - acc.updatedAt >= IDLE_MS
    if (!nearExpiry && !idle) continue

    const fresh = await refreshBrowserTokenState(env, p.id, cfg, acc.token)
    if (fresh) {
      updates.set(acc.uid, {
        token: fresh,
        // 刷新成功证明 session 未死 → 待清零 12153 连续失败计数（对齐 workbuddy2api
        // ClearSessionDead）。注意仅清计数，不动 disabled（禁用号上面已跳过）。
        clearSessionDead: !!acc.state && typeof acc.state === 'object' && 'sessionDeadFails' in acc.state,
      })
      ok++
    } else {
      fail++
      console.error(`[oauth] WorkBuddy 池账号刷新失败，可能需要重新登录 provider=${p.id} uid=${(acc.uid || '').slice(0, 8)} ${new Date().toISOString()}`)
    }
  }
  // 无变更不写回（避免无谓 KV 写放大）
  if (updates.size === 0) return { ok, fail }

  // 提交阶段：重新读池（拿最新状态）→ 按 uid 打补丁 → 写回。
  // 读失败/池损坏/非数组时**放弃写回**：宁愿本次 Cron 刷新不落盘，也不能用一份空池或
  // 坏池覆盖掉真实账号（那才是真正的数据损失）。
  try {
    const raw = await env.KV.get(OAUTH_POOL_KV_PREFIX + p.id)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) throw new Error('oauth pool is not an array')
    for (const acc of parsed) {
      if (!acc || typeof acc !== 'object' || typeof acc.uid !== 'string') continue
      const patch = updates.get(acc.uid)
      if (!patch) continue
      acc.token = patch.token
      acc.updatedAt = now
      if (patch.clearSessionDead && acc.state && typeof acc.state === 'object') {
        const st = acc.state as Record<string, unknown>
        if (st['sessionDeadFails']) st['sessionDeadFails'] = 0
      }
    }
    await env.KV.put(OAUTH_POOL_KV_PREFIX + p.id, JSON.stringify(parsed))
  } catch { /* KV 读/写失败不阻断 Cron */ }
  return { ok, fail }
}

/**
 * CST（UTC+8）小时数 0–23。
 *
 * 为什么必须显式 +8：Workers 运行时本地时区**恒为 UTC**，`new Date().getHours()` 拿到的是
 * UTC 小时；「每日 22:00 保活」按 CST 定义，直接用 UTC 会整整错 8 小时。
 */
export function qoderCstHour(nowMs: number): number {
  return new Date(nowMs + 8 * 60 * 60 * 1000).getUTCHours()
}

/** 每日集中保活的小时（CST），对齐 hub `Scheduler.keepalive_hours = [22]`。 */
export const QODER_KEEPALIVE_HOUR_CST = 22

/**
 * 剩余寿命低于该值即提前刷新，对齐 hub `run_keepalive(threshold_seconds=4*3600)`。
 *
 * ⚠️ 单靠这个阈值**不足以保活**：Qoder 刷新响应的 `expires_in` 常缺省，而
 * `qoderExpiryUnix` 缺省给 **30 天**（见该函数）。纯阈值下闲置账号要约 29.8 天才被刷到一次，
 * 起不到「防上游闲置失效」的作用 —— 真正的主力是每日集中全量刷新（见 force 分支）。
 */
export const QODER_KEEPALIVE_THRESHOLD_MS = 4 * 60 * 60 * 1000

/** CST 日期戳 `YYYY-MM-DD`（每日一次的去重标记用）。 */
function cstDayStamp(nowMs: number): string {
  return new Date(nowMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * QoderWork 账号池保活刷新（Cron 专用）。
 *
 * ## 为什么需要它（本函数修的缺陷）
 *
 * `refreshAllOauthTokens` 原实现只覆盖 M365 与 WorkBuddy 两个池，`flowType === 'qoder'`
 * 落到**单 token** 路径。而 Qoder 的账号存在**自己的池**（`qoder:pool:{id}`），于是
 * **池内账号的 cron 永不刷新**。请求路径只对「被选中的账号」做临期刷新，低权重/长期冷却/
 * 已禁用的账号可能数周不被选中，其 `refresh_token` 若上游有闲置失效策略就会丢失，
 * 届时只能重新登录。M365 与 WorkBuddy 都已为同一问题修过，这是漏掉的第三个。
 *
 * ## 两条刷新路径（与 hub 同构）
 *
 *  1. **临期**：剩余寿命 ≤ `QODER_KEEPALIVE_THRESHOLD_MS`（4h）→ 提前刷新；
 *  2. **每日集中**：CST 22:00 那一轮**全量**刷新（hub `force=keepalive_due`）——
 *     这条才是长寿命 token 的保活主力，理由见 `QODER_KEEPALIVE_THRESHOLD_MS`。
 *
 * ## 三个必须处理的细节（都来自实际代码约束）
 *
 * ① **realm 在账号上，不在 token 上**：`refreshQoderTokenPair` 按 `prev.realm` 选刷新端点
 *    （cn → openapi.qoder.com.cn / global → openapi.qoder.sh），而 `acc.token.realm` 可能缺失。
 *    不显式补齐就会把国际版账号的 refresh_token 打到国内端点 → 必然失败。
 *
 * ② **两阶段提交**（同 `refreshAllBrowserPoolTokens` 的丢失更新修复）：池被请求路径
 *    频繁并发写（冷却 / 积分 / errCount / 模型级冷却）。若持有快照期间逐个 await 刷新、
 *    最后整体覆盖，这些并发写入会被静默吞掉（丢了冷却 → 坏号立刻被再选；丢了禁用 → 风控号复活）。
 *    故刷新阶段只产出「uid → 新 token」补丁，提交阶段**重新读池**再按 uid 打补丁。
 *
 * ③ **每日只跑一次**：两条 cron（每 2 小时 / 每小时）都会在 14:00 UTC（=22:00 CST）触发，
 *    不加去重标记会在同一分钟把全池打两遍（hub 用 `keepalive_hours` + `sleep 65` 达到同效）。
 *
 * ## 刻意不做 sleep
 *
 * hub 在账号间 `time.sleep(1.0)`。这里不做：目标的两个既有池刷新（browser / M365）都不睡，
 * 且 22:00 要刷全池，逐账号 1s 会让多账号场景明显变慢。上游刷新端点无频控记载。
 */
async function refreshAllQoderPoolTokens(
  env: Env,
  p: ProviderLike,
  opts?: { now?: number; force?: boolean }
): Promise<{ ok: number; fail: number }> {
  const cfg = p.oauth!
  const now = opts?.now ?? Date.now()
  let ok = 0
  let fail = 0

  /**
   * 池内账号的结构化视图。
   *
   * 为什么不 import `qoder/pool.ts` 的 `QoderPoolAccount`：`qoder/pool.ts` 从本模块
   * import `readOauthToken`，反向 import 会形成循环依赖。这里按浏览器分支同款做法
   * 只声明用到的字段（结构兼容，无需强制转换）。
   */
  interface QoderPoolAcc {
    uid: string
    token?: OAuthTokenState
    enabled?: boolean
    state?: { disabled?: boolean }
    realm?: 'cn' | 'global'
    updatedAt?: number
  }

  let pool: QoderPoolAcc[] = []
  try {
    const raw = await env.KV.get(KV_KEYS.QODER_POOL_PREFIX + p.id)
    const parsed = raw ? JSON.parse(raw) : []
    pool = Array.isArray(parsed) ? (parsed as QoderPoolAcc[]) : []
  } catch {
    return { ok: 0, fail: 0 } // 池损坏/不可读：不阻断其他 provider 的刷新
  }
  if (pool.length === 0) return { ok: 0, fail: 0 }

  const force = opts?.force ?? (qoderCstHour(now) === QODER_KEEPALIVE_HOUR_CST)
  const dayKey = KV_KEYS.QODER_KEEPALIVE_PREFIX + p.id
  const today = cstDayStamp(now)
  if (force) {
    // 当日已集中保活过 → 直接跳过（见函数头 ③）
    try {
      if ((await env.KV.get(dayKey)) === today) return { ok: 0, fail: 0 }
    } catch { /* KV 读失败不阻断：宁可多刷一次也不漏保活 */ }
  }

  const updates = new Map<string, OAuthTokenState>()
  for (const acc of pool) {
    if (!acc || typeof acc.uid !== 'string' || !acc.token?.refresh_token) continue
    // 禁用账号需人工重登，刷新必然失败 → 跳过（不白打上游、不产生噪音）
    if (acc.enabled === false || acc.state?.disabled) continue
    const remain = (typeof acc.token.expires_at === 'number' ? acc.token.expires_at : 0) - now
    if (!force && remain > QODER_KEEPALIVE_THRESHOLD_MS) continue

    // 见函数头 ①：realm **只认账号**，与 pool.ts `qoderAccountRealm` 完全同口径
    // （缺省 = cn）。刻意不回落到 `acc.token.realm`：realm 的 owner 是账号——推理走哪个
    // 网关由账号决定，刷新若另有一套判定就会与推理不一致（国际版账号的 refresh_token
    // 被打到国内端点 → 必然失败，表现为「怎么刷都刷不动」）。
    const realm: 'cn' | 'global' = acc.realm === 'global' ? 'global' : 'cn'
    const fresh = await refreshQoderTokenPair(cfg, acc.token.refresh_token, { ...acc.token, realm })
    if (fresh) {
      updates.set(acc.uid, fresh)
      ok++
    } else {
      fail++
      console.error(`[oauth] Qoder 池账号刷新失败，可能需要重新登录 provider=${p.id} uid=${acc.uid.slice(0, 8)} ${new Date().toISOString()}`)
    }
  }

  // 标记当日已集中保活（无论成败）：失败多为上游瞬时问题，下一小时的常规巡检仍会按
  // 4h 阈值兜住临期账号；此处不标记会让两条重叠 cron 在同一分钟重复打全池。
  if (force) {
    try { await env.KV.put(dayKey, today, { expirationTtl: 3 * 24 * 60 * 60 }) } catch { /* ignore */ }
  }

  if (updates.size === 0) return { ok, fail }

  // 提交阶段（见函数头 ②）：重新读池拿最新状态 → 按 uid 打补丁 → 写回。
  // 读失败/池损坏/非数组时**放弃写回**：宁肯本次不落盘，也不能用空池或坏池覆盖真实账号。
  try {
    const raw = await env.KV.get(KV_KEYS.QODER_POOL_PREFIX + p.id)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) throw new Error('qoder pool is not an array')
    for (const acc of parsed as QoderPoolAcc[]) {
      if (!acc || typeof acc.uid !== 'string') continue
      const patch = updates.get(acc.uid)
      if (!patch) continue
      acc.token = patch
      acc.updatedAt = now
      // 刷新响应一般不回 realm；保持账号既有域（缺失时用补丁里的）
      if (!acc.realm) acc.realm = patch.realm === 'global' ? 'global' : 'cn'
    }
    await env.KV.put(KV_KEYS.QODER_POOL_PREFIX + p.id, JSON.stringify(parsed))
  } catch { /* KV 读/写失败不阻断 Cron */ }
  return { ok, fail }
}

/**
 * 刷新某 M365 provider 账号池内的账号（Cron 专用，对上游请求更少）：
 * - 临期（expiresAt 临近或已过期，需换新 access_token）
 * - 主动保活（超过 12 小时未被刷新/使用，主动轮换 refresh_token，防止上游闲置超时）
 */
async function refreshAllM365PoolTokens(env: Env, p: ProviderLike): Promise<{ ok: number; fail: number }> {
  let ok = 0
  let fail = 0
  let infos
  try {
    infos = await getM365AccountInfos(env, p.id)
  } catch {
    return { ok: 0, fail: 0 }
  }
  const now = Date.now()
  // 临期阈值：access_token 过期前 10 分钟或已过期
  const NEAR_EXPIRY_MS = 10 * 60 * 1000
  // 主动保活阈值：账号超过 12 小时未被使用/刷新则主动换新一次，重置微软上游滑动窗口保活（防止教育/白嫖租户 24h 闲置吊销）
  const PROACTIVE_KEEP_ALIVE_MS = 12 * 60 * 60 * 1000
  for (const info of infos) {
    if (!info.connected || !info.hasRefreshToken) continue
    if (info.oid) {
      try {
        const health = await readHealth(env, info.oid)
        // 已确凿授权失效的账号跳过定点轮询，避免对上游无意义重试
        if (health.authFailed) continue
      } catch { /* ignore */ }
    }
    const nearExpiry = typeof info.expiresAt === 'number' && info.expiresAt - now <= NEAR_EXPIRY_MS
    const needKeepAlive = typeof info.lastUsedAt === 'number' && now - info.lastUsedAt >= PROACTIVE_KEEP_ALIVE_MS
    if (!nearExpiry && !needKeepAlive) continue

    // 历史账号可能缺少 oid，使用规范化 email 作为稳定后备标识，避免被 Cron 静默跳过。
    // oid/email 均缺失时刷新函数只允许单账号池回退，防止多账号池刷新错误账号。
    const success = await refreshM365Token(env, p.id, p.oauth!, info.oid, info.email)
    if (success) {
      ok++
    } else {
      fail++
      console.error(`[oauth] M365 账号刷新失败，可能需要重新登录 provider=${p.id} oid=${info.oid || '无'} email=${maskEmail(info.email)} ${new Date().toISOString()}`)
    }
  }
  return { ok, fail }
}

// ProviderLike 避免循环依赖：仅用 OAuth 相关字段
export interface ProviderLike {
  id: string
  authType?: 'api-key' | 'oauth-device'
  oauth?: OAuthDeviceConfig
}

// ===== M365 Copilot（flowType=m365-pkce / m365-ropc）=====
// 认证逻辑实现在 src/m365/oauth.ts；此处仅做网关统一出口分发。

export interface M365CallbackSubmitResult {
  success: boolean
  message: string
  email?: string
}

/** 提交 M365 PKCE 授权回调（把浏览器地址栏 URL 粘贴回后台） */
export async function submitOauthM365Callback(
  env: Env,
  providerId: string,
  cfg: OAuthDeviceConfig,
  callbackUrl: string
): Promise<M365CallbackSubmitResult> {
  return submitM365PKCECallback(env, providerId, cfg, callbackUrl)
}

/** M365 ROPC：账号密码直接登录换 token */
export async function submitOauthM365ROPC(
  env: Env,
  providerId: string,
  cfg: OAuthDeviceConfig,
  username: string,
  password: string
): Promise<M365CallbackSubmitResult> {
  return m365ROPC(env, providerId, cfg, username, password)
}
