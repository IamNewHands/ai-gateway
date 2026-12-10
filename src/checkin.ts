/**
 * checkin.ts — WorkBuddy/CodeBuddy 每日签到（移植自 cpa-plugin/workbuddy）。
 *
 * 协议（来源 cpa-plugin/workbuddy/billing.go）：
 *   状态：POST https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status（fallback .../checkin-status）
 *   签到：POST https://www.codebuddy.cn/v2/billing/meter/daily-checkin
 *   认证：Authorization: Bearer <access_token>
 *   信封：{ code, msg, data }，code=0 成功
 *
 * 流程（对齐 checkin.go/checkinOneAccount）：
 *   Global 账号跳过 → 调状态 → today_checked_in 则跳过 → 否则调 daily-checkin
 *   → code=0 成功；业务错误 msg 含「已签/already/今日」视为已签到
 *
 * 仅 CN 账号（JWT iss 含 codebuddy.cn）可签到；Global（workbuddy.ai）无签到。
 * 多账号：遍历所有 oauth-device provider，各自签到。
 */
import { Context } from 'hono'
import type { Env, Provider, CheckinResult, ApiResponse, PackageInfo } from './types'
import { KV_KEYS, CHECKIN_RESULT_TTL_SEC, OAUTH_TOKEN_REFRESH_MARGIN_MS } from './config'
import { getProviders } from './storage'
import { getOauthAccessToken, detectTokenRealm, refreshQoderTokenPair, refreshOauthToken, readOauthToken, type TokenRefreshFailure } from './oauth'
import { writeLog } from './admin'
import { isQoderFlow } from './qoder/proxy'
import { fetchQoderCheckinStatus, performQoderCheckin, fetchQoderUserResource, fetchQoderPaymentType, fetchQoderUserInfo, buildQoderPacks, legacyQoderAddonExpireAt, normalizeQoderRealm, realmHasLegacyCheckin, qoderMachineHeadersState, proEligibility, proClaim, QODER_PRO_REWARD_CREDIT, type QoderRealm, type QoderProClaimResult } from './qoder/billing'
import { reconcileQoderAddonGrants, type QoderAddonGrant } from './qoder/grants'
import { getQoderDevice, hasQoderDevice } from './qoder/device'
import {
  readQoderPool,
  seedQoderPoolFromSingle,
  refreshQoderPoolAccountIfNeeded,
  reenableQoderIfCredits,
  setQoderPoolAccountNickname,
  setQoderCampaignCode,
  blockQoderCampaign,
  isRealQoderNickname,
  type QoderPoolAccount,
} from './qoder/pool'
import { isTraeProvider } from './trae/proxy'
import { runTraeCheckins, readTraeCheckinResults } from './trae/admin'
import { readAgentRouterAccounts, runAgentRouterCheckins } from './agentrouter'
import { listTraeStatus, packExpireAtMs } from './trae/pool'
import type { TraeCheckinResult } from './trae/types'
import {
  packageExpiryEntry,
  summarizeExpiringAt,
  isExpiringCredit,
  CREDIT_EXPIRY_WINDOW_MS,
  type CreditExpiryEntry,
  type ExpiringCreditSummary,
} from './credit-expiry'
import {
  isOAuthPoolProvider,
  readOauthPool,
  refreshOauthPoolAccount,
  reenableOauthIfCredits,
  seedOauthPoolFromSingle,
  setOauthPoolAccountNickname,
} from './oauth-pool'
import type { OAuthPoolAccount } from './oauth-pool'
import {
  billingCall,
  pickBool,
  pickNum,
  decodeWorkbuddyClaims,
  fetchWorkbuddyCredits,
  fetchWorkbuddyPaymentType,
  reportWorkbuddyChatActivity,
  fetchWorkbuddyStreak,
  runWorkbuddyCatTravel,
  runWorkbuddyGrowthRewards,
  runWorkbuddyNightCat,
  runWorkbuddyBlindBox,
  fetchWorkbuddyRewardState,
  type WorkbuddyRewardState,
  isAlreadyCheckin,
  billingMeterPaths,
  claimGlobalTrial,
  delayMs,
  completeGlobalRegionFlow,
  fetchIntlCountries,
  fetchCheckinActivityStatus,
  CHECKIN_ACTIVITY_WARN_MS,
  type RegionCountry,
  type AuthRejectedHandler,
  ACTIVITY_ACCOUNT_DELAY_MS,
} from './workbuddy-billing'
import { MAX_ADMIN_REQUEST_BYTES, readOptionalJSONLimited } from './request-body'

/**
 * 国际版注册地区默认兜底（取不到白名单时用，region 完善提交所需）。
 * 与源实现 global_region.py 的默认选择对齐（新加坡）。
 */
const FALLBACK_GLOBAL_REGION: RegionCountry = {
  EnName: 'Singapore',
  Name: 'Singapore',
  IOS2: 'SG',
  IOS3: 'SGP',
  Code: '65',
}

/**
 * 取国际版注册地区：优先 `/billing/area/get-country-code` 白名单第一条
 * （顺序 = web 展示顺序，HK 起），拉取失败回退默认地区。
 */
async function pickGlobalRegion(): Promise<RegionCountry> {
  try {
    const r = await fetchIntlCountries(true)
    if (r.ok && r.list.length > 0) return r.list[0]
  } catch { /* 回退默认 */ }
  return FALLBACK_GLOBAL_REGION
}

/**
 * global 账号注册激活自愈（移植 workbuddy2api activate_region / complete_flow）。
 *
 * 上游对「未完成注册激活」的试用账号，所有 chat/completions 请求都会返回
 * 429 code 14017（"trial version is not yet activated"），换号/重试/退避均无效。
 * 这里先补齐 register + 注册地区完善（幂等：已激活时仅一次 register 查询即返回），
 * 再配合调用方领取一次性 trial 加油包，打通试用通道。
 *
 * 失败只返回结果、不抛出，由调用方记录面板展示；不影响 global 签到语义。
 */
async function ensureGlobalActivation(token: string, uid: string): Promise<{ ok: boolean; message: string }> {
  const res = await completeGlobalRegionFlow(token, uid, await pickGlobalRegion())
  return { ok: res.ok, message: res.msg }
}

/**
 * 签到路径的**鉴权自救**句柄：持有当前 access_token，并在 billing 域吃网关 401 时刷新一次。
 *
 * 为什么需要它（2026-10-25 实测）：`www.codebuddy.cn` 前面是 APISIX，当账号的 Keycloak
 * 会话被吊销后，计费域所有端点（状态 / 签到 / 额度 / 套餐）都回纯 HTML 401。旧实现
 * 收到 401 直接当"签到失败"上抛，面板只剩 `http 401 … openresty`，既看不出原因也没有自愈
 * 动作；而转发路径（proxy.ts）早有「401 → 刷新 → 重试 → 换域」链路，于是同一个号聊天能
 * 靠换号撑住、签到却每天固定失败。
 *
 * 设计要点：
 *  - **一次账号一次刷新**：上游 refresh 是真实的凭据轮换请求，同一轮签到里状态探测（2 条候选
 *    路径）+ 签到 + 额度 + 套餐会各吃一次 401，逐次刷新会把 refresh_token 刷成风暴。
 *    故首个拒绝触发刷新，后续拒绝直接返回当前 token（`fresh === current` 让 billingCall
 *    放弃重试并抛出原始鉴权错误，语义仍是"刷新救不了"）。
 *  - **刷新成功即换 token**：返回值同时被 `token()` 读到，让同一轮里后续请求都复用新 token，
 *    而不是"签到用了新 token、额度还在用旧的"。
 */
interface AuthRecovery {
  /** 当前应使用的 access_token（刷新成功后自动切换） */
  token(): string
  /** 透传给 billingCall 的自救钩子 */
  onAuthRejected: AuthRejectedHandler
  /**
   * 最近一次自救刷新**失败**的结构化原因（未尝试或成功时为 null）。
   *
   * 为什么要有：刷新失败以前只折成 null，签到结果只剩「上游网关鉴权拒绝…需重新登录」，
   * 面板分不清「RT 已被别处轮换」（该重登）与「产品线不匹配」（该换号）或网络抖动（该重试）。
   */
  refreshFailure(): TokenRefreshFailure | null
}

/**
 * 构造 AuthRecovery。`refresh` 返回新 access_token，或 null（refresh_token 已失效）。
 * 刷新失败也标记为"已尝试"，避免同一轮里对上游重复打无效刷新。
 */
function createAuthRecovery(
  initialToken: string,
  refresh: () => Promise<string | null>,
  getFailure?: () => TokenRefreshFailure | null
): AuthRecovery {
  let current = initialToken
  let attempted = false
  return {
    token: () => current,
    refreshFailure: () => (attempted ? (getFailure?.() ?? null) : null),
    onAuthRejected: async () => {
      if (attempted) return current
      attempted = true
      let fresh: string | null = null
      try {
        fresh = await refresh()
      } catch {
        fresh = null
      }
      if (fresh) current = fresh
      return fresh
    },
  }
}

/**
 * 把刷新失败原因整形为面板可读的一行（供签到结果 message 拼接）。
 * 例：`http 401 code=12153: 400 Bad Request: invalid_grant: Invalid refresh token`
 */
export function describeRefreshFailure(f: TokenRefreshFailure): string {
  const head = f.stage === 'network'
    ? '网络异常'
    : f.stage === 'no_refresh_token'
      ? '无 refresh_token'
      : f.stage === 'no_endpoint'
        ? '未配置刷新端点'
        : `http ${f.status}`
  const codePart = f.code === null ? '' : ` code=${f.code}`
  return `${head}${codePart}: ${f.message}`
}

/** 查询签到状态。依次试两个端点（CPA fallback 模式）。 */
async function fetchCheckinStatus(
  token: string,
  realm: 'cn' | 'global',
  auth?: AuthRecovery
): Promise<{ active: boolean; todayCheckedIn: boolean; streakDays?: number; totalCredits?: number; dailyCredit?: number } | null> {
  // 状态端点候选序列：CN 用带 /v2 的两种拼写；global 另加无 /v2 前缀形态（源实现 R9：
  // 国际版无 /v2 前缀，路径族按 realm 切）。仅 404 会换下一条（billingCall 的 paths 语义）。
  const paths = realm === 'global'
    ? [
        '/billing/meter/checkin-activity-status', '/billing/meter/checkin-status',
        '/v2/billing/meter/checkin-activity-status', '/v2/billing/meter/checkin-status',
      ]
    : ['/v2/billing/meter/checkin-activity-status', '/v2/billing/meter/checkin-status']
  let lastErr: Error | null = null
  for (const path of paths) {
    try {
      // 每条候选都用"当前" token：首条若触发刷新，后续候选直接拿新 token（见 createAuthRecovery）
      const data = await billingCall(auth?.token() ?? token, path, realm, {
        paths: [path],
        onAuthRejected: auth?.onAuthRejected,
      })
      const m = (data || {}) as Record<string, any>
      return {
        active: pickBool(m, 'active', 'Active'),
        todayCheckedIn: pickBool(m, 'today_checked_in', 'todayCheckedIn'),
        streakDays: pickNum(m, 'streak_days', 'streakDays'),
        totalCredits: pickNum(m, 'total_credits', 'totalCredits'),
        dailyCredit: pickNum(m, 'daily_credit', 'dailyCredit'),
      }
    } catch (e) {
      lastErr = e as Error
    }
  }
  // 状态查询失败不致命（签到调用本身幂等），返回 null 让调用方决定
  console.warn(`[checkin] status fetch failed: ${lastErr?.message}`)
  return null
}

/** 执行签到。返回 { success, message, reward?, already? }。 */
export async function performCheckin(
  token: string,
  realm: 'cn' | 'global',
  env?: Env,
  opts?: { onAuthRejected?: AuthRejectedHandler }
): Promise<{ success: boolean; message: string; reward?: any; already?: boolean }> {
  try {
    // 路径按 realm 切（global 无 /v2 前缀优先，404 时 fallback），对齐 workbuddy2api checkinMeterPaths。
    // 当前 global 账号在上层已提前 return（不签到），此处保持按 realm 正确以便未来放开即生效。
    const paths = billingMeterPaths('daily-checkin', realm)
    const data = await billingCall(token, paths[0], realm, { paths, onAuthRejected: opts?.onAuthRejected })
    return { success: true, message: '签到成功', reward: data }
  } catch (e) {
    // 幂等判定走三段式（移植 workbuddy2api cmd/signin/main.go）：
    // 结构化业务错误（BillingError）认业务码 10001/14001（带边界）+ 全量文案；
    // 传输层/解析层裸错误只认中文文案，避免 "address already in use" 这类文本被误判为已签到。
    if (isAlreadyCheckin(e)) {
      return { success: true, message: '今日已签到', already: true }
    }
    return { success: false, message: (e as Error).message }
  }
}

// JWT 解码 / 额度拉取已抽到 src/workbuddy-billing.ts（decodeWorkbuddyClaims / fetchWorkbuddyCredits / fetchWorkbuddyPaymentType）

/**
 * 拉取额度 + 套餐类型并填充到 base。额度拉取抛错时写日志（含 uid/eid 诊断）。
 * 在所有 return 前调用，确保"今日已签"也能拿到额度。
 *
 * `auth`：签到路径的鉴权自救句柄。额度接口同属计费域，会话失效时会一起 401——
 * 不传的话面板会同时出现「签到失败」和「额度 0」，看起来像两个独立故障。
 */
async function fillCredits(env: Env, base: CheckinResult, token: string, realm: 'cn' | 'global', uid: string, enterpriseId: string, deviceToken?: string, auth?: AuthRecovery) {
  try {
    const credits = await fetchWorkbuddyCredits(token, realm, uid, enterpriseId, deviceToken, {
      onAuthRejected: auth?.onAuthRejected,
    })
    base.totalRemain = credits.totalRemain
    base.totalUsed = credits.totalUsed
    base.totalSize = credits.totalSize
    base.packCount = credits.packCount
    if (credits.packages && credits.packages.length > 0) {
      base.packages = credits.packages
    }
  } catch (e) {
    try { await writeLog(env, 'warn', `[checkin] ${base.name} 额度拉取失败: ${(e as Error).message}`, `uid=${uid || '(空)'} eid=${enterpriseId || '(空)'}`) } catch { /* ignore */ }
  }
  try {
    const pt = await fetchWorkbuddyPaymentType(token, realm, uid, enterpriseId)
    if (pt) base.paymentType = pt
  } catch { /* ignore */ }
}

// ===== QoderWork 签到（flowType=qoder，dt- token） =====

/** 拉取 Qoder 额度 + 套餐填充到 base（失败只写日志，不影响签到结果）。
 *  返回额度接口的原始响应体（截断，供签到日志区分「真没额度」与「解析成 0」）与更新后的加购账本。
 *
 *  同时把额度装成带各自到期时间的包（buildQoderPacks）落进 base.packages：
 *  面板据此显示「到期时间 + 剩 N 天」，挑号据此优先消耗快过期的积分。
 *  **一个包 = 一笔**（套餐额度 + 账本里每笔签到/赠送），逐笔明细由 qoder/grants.ts 记账得来
 *  —— 上游只给聚合桶，我们必须自己攒（见该文件头：旧实现把整桶标成"最后一笔"的到期时间，
 *  会同时骗到面板和挑号）。`opts.claim` 是本次**新领**那一笔（含 claim 响应的到期时刻）；
 *  已签到路径没有新 grant，账本与明细原样保留。 */
async function fillQoderCredits(
  env: Env,
  base: CheckinResult,
  token: string,
  realm: QoderRealm,
  opts?: {
    claim?: { at?: number; size?: number; expireAt?: number }
    prevGrants?: readonly QoderAddonGrant[]
    prevPackages?: readonly PackageInfo[]
  }
): Promise<{ quotaRaw?: string; grants?: QoderAddonGrant[] }> {
  let quotaRaw: string | undefined
  // 缺省 = 「本次没拿到额度」→ 调用方不写账本（空数组会被写进去，等于把已观测到的明细擦掉）
  let grants: QoderAddonGrant[] | undefined
  try {
    const credits = await fetchQoderUserResource(token, realm)
    if (credits) {
      // 先记账再建包：packages 必须是账本的渲染结果，否则面板与挑号会各看一份数据
      grants = reconcileQoderAddonGrants({
        prevGrants: opts?.prevGrants,
        addon: credits.addonQuota,
        claim: opts?.claim,
        legacyExpireAt: legacyQoderAddonExpireAt(opts?.prevPackages),
      })
      const packs = buildQoderPacks(credits, grants)
      base.totalRemain = credits.totalRemain
      base.totalUsed = credits.totalUsed
      base.totalSize = credits.totalSize
      base.packCount = packs.length
      base.packages = packs
      quotaRaw = credits.raw
    } else {
      try { await writeLog(env, 'warn', `[checkin] ${base.name} 额度无数据（quota/usage 响应为空）`, '') } catch { /* ignore */ }
    }
  } catch (e) {
    try { await writeLog(env, 'warn', `[checkin] ${base.name} 额度拉取失败: ${(e as Error).message}`, '') } catch { /* ignore */ }
  }
  try {
    const pt = await fetchQoderPaymentType(token, realm)
    if (pt) base.paymentType = pt
  } catch { /* ignore */ }
  return { quotaRaw, grants }
}

/**
 * QoderWork 池内单账号签到：状态探测 → 已签跳过 → 否则签到 → 拉额度 → 回写池（积分/解冻/昵称）。
 *
 * `opts.includeCoupons`（缺省 false）：是否**同时领取券类活动**（兑换码/券）。
 *
 * `opts.couponsOnly`（缺省 false）：**只领券**，完全不参与每日签到判定。
 * 面板「领兑换码」按钮走这条 —— 它与「今天是否已签到 / 本轮是否刷新」都无关
 * （见 billing.performQoderCheckin 的同名字段说明与 2026-10-09 实测缺陷）。
 */
async function checkinQoderPoolAccount(
  env: Env,
  provider: Provider,
  account: QoderPoolAccount,
  opts?: { includeCoupons?: boolean; couponsOnly?: boolean }
): Promise<CheckinResult> {
  const couponsOnly = opts?.couponsOnly === true
  const now = Date.now()
  // 账号域：签到端点与 legacy 能力都按域区分（国际版 legacy 接口不存在）
  const realm = normalizeQoderRealm(account.realm)
  const base: CheckinResult = {
    providerId: provider.id,
    name: provider.name,
    uid: account.uid || undefined,
    realm,
    success: false,
    reason: 'fail',
    message: '',
    todayCheckedIn: false,
    updatedAt: now,
    // 不拿 uid 冒充昵称：旧写法 `account.nickname || account.uid` 会把 UUID 写进池里的
    // nickname 字段（见 qoder/pool.ts isRealQoderNickname），面板从此只会显示一长串 id。
    nickname: isRealQoderNickname(account.nickname, account.uid) ? account.nickname : undefined,
  }

  let token = account.token?.access_token || ''
  if (!token) {
    base.reason = 'skipped_no_token'
    base.message = '无 access token'
    return base
  }
  // 临近过期先刷新（写回池）
  if (account.token.refresh_token && account.token.expires_at - Date.now() < OAUTH_TOKEN_REFRESH_MARGIN_MS) {
    try {
      const refreshed = await refreshQoderPoolAccountIfNeeded(env, provider.id, account.uid, provider.oauth!, refreshQoderTokenPair)
      if (refreshed) token = refreshed.token.access_token
    } catch { /* 刷新失败继续用旧 token */ }
  }
  if (!token) {
    base.reason = 'skipped_no_token'
    base.message = 'token 刷新失败，无可用 access token'
    return base
  }

  // 昵称回填（best-effort，必须放在下面「今日已签」早退之前，否则已签账号永远补不上名字）。
  // Qoder 的授权/刷新响应都不带昵称，`/api/v1/userinfo` 是唯一来源（见 fetchQoderUserInfo）；
  // 已有真昵称就不再请求，避免每天每账号白跑一次上游。拿到名字后由 syncQoderPoolCredits 落池。
  if (!isRealQoderNickname(account.nickname, account.uid)) {
    const ui = await fetchQoderUserInfo(token, realm)
    if (ui?.name) base.nickname = ui.name
  }

  // 状态探测（legacy daily-check-in/status）。
  // 国际版该接口**不存在**（openapi.qoder.sh 返回 404，qoder2api-hub 实测），
  // 故先按域跳过，避免把「接口不存在」误报成签到失败。活动平台双区域通用，
  // 跳过状态探测不影响下面的 campaigns 领取。
  let status: Awaited<ReturnType<typeof fetchQoderCheckinStatus>> = null
  if (realmHasLegacyCheckin(realm)) {
    try {
      status = await fetchQoderCheckinStatus(token, realm, account.uid)
    } catch (e) {
      console.warn(`[checkin] ${provider.name} qoder status fetch failed: ${(e as Error).message}`)
    }
  }
  if (status) {
    base.todayCheckedIn = status.todayCheckedIn
    base.streakDays = status.streakDays
    base.totalCredits = status.totalCredits
    base.dailyCredit = status.dailyCredit
    // 只领券模式**不能**在这里早退：本模式与「今天是否已签到」无关
    // （2026-10-09 实测缺陷：旧实现让「领兑换码」复用签到流程，于是已签到的账号
    //  点它只会得到「今日已签到」，券类那段代码永远走不到）。
    if (status.todayCheckedIn && !couponsOnly) {
      base.success = true
      base.reason = 'already'
      base.message = '今日已签到'
      base.lastCheckinAt = Date.now()
      // 已签到也要落账本：额度可能已经从这笔里被消耗掉了，FIFO 结算必须写回，
      // 否则账本会一直显示"全额还在"，挑号依据就是错的（只是没有新增笔而已）。
      const { grants } = await fillQoderCredits(env, base, token, realm, {
        prevGrants: account.state?.addonGrants,
        prevPackages: account.state?.packages,
      })
      await syncQoderPoolCredits(env, provider.id, account, base, grants)
      return base
    }
  }

  // 执行签到（campaigns 流程；legacy daily-check-in/claim 已 DISABLED，不再使用）
  // 真机设备身份优先（管理后台「Qoder 设备身份」配置，存 KV）：官方 2026-09-26 起要求带
  // 设备标识才下发每日活动；未配置时回退 uid 派生值——派生值拿不到「每日领取 100 Credits」，
  // 日志里标出是哪一种。
  const device = await getQoderDevice(env)
  const res = await performQoderCheckin(token, realm, account.uid, undefined, device, {
    includeCoupons: opts?.includeCoupons === true,
    couponsOnly,
  })
  base.success = res.success
  base.message = res.message
  // 下一轮放量窗口：无论成败都带出（面板提示「10:00 后再试」时用户要知道是今天还是明天）
  if (typeof res.nextAvailableAt === 'number') base.nextAvailableAt = res.nextAvailableAt
  if (res.nextAvailableLabel) base.nextAvailableLabel = res.nextAvailableLabel
  // already = 今日已领取（replayed / 列表 CLAIMED），与「本次新领」区分开：
  // 面板按 reason 聚合「成功/已签」，混在一起会让当日实际领取数虚高。
  //
  // 只领券模式不参与签到口径：它的成功只表示「券的结果已拿到」，既不是「签到成功」也不是
  // 「今日已签」。沿用 ok/already 会让面板的签到 KPI 把一次领券算成当天签到过。
  base.reason = couponsOnly ? 'ok' : (res.success ? (res.already ? 'already' : 'ok') : 'fail')
  // 只领券不写 lastCheckinAt / todayCheckedIn：那两个字段的语义是「每日签到」，
  // 被领券操作污染后，面板会显示「今日已签」而用户当天其实没签到。
  if (!couponsOnly) {
    base.lastCheckinAt = Date.now()
    if (res.success) base.todayCheckedIn = true
  }
  if (!res.already && typeof res.rewardCredits === 'number' && res.rewardCredits > 0) {
    base.checkinCredit = res.rewardCredits
  }

  // ===== 兑换码落盘（**不可恢复资产**，必须在这里写） =====
  // 码只在 claim 响应里回一次，之后再查活动列表也拿不回来。旧实现连字段都没定义，
  // 服务端回了码也接不住、直接丢——连「丢过」都无从察觉。
  // 落进池状态（与 addonGrants 同级）而不是签到结果 KV：后者的 TTL 只有 2 天。
  if (res.couponCodes?.length) {
    for (const c of res.couponCodes) {
      try { await setQoderCampaignCode(env, provider.id, account.uid, c.campaignId, c.code) } catch { /* 落盘失败不影响签到结果 */ }
    }
    base.campaignCodes = res.couponCodes.map((c) => ({ campaign: c.campaign, code: c.code }))
  }
  // 同人去重（SAME_PERSON_ALREADY_CLAIMED）→ 记 6h 活动冷却，避免每轮重复 POST
  // 同一活动（hub `campaign_blocked_until`，qoder_accounts.py:1173）。
  if (res.couponBlocked?.length) {
    for (const cid of res.couponBlocked) {
      try { await blockQoderCampaign(env, provider.id, account.uid, cid) } catch { /* ignore */ }
    }
  }

  // 签到成功后额度已变化，拉最新额度（本次新领的到期时刻来自 claim 响应）。
  // `claim` 只在**本次新领**时给。判据用 `res.already`（它的定义就是「非本次新领」，
  // 见 billing.QoderCheckinOutcome），与下面 checkinCredit 的写法同源，不另立一套。
  // 说明：今天 replayed 分支本来就不带 rewardCredits，所以「金额 > 0」这道关已经能挡住重复记账；
  // 但账本是**持久状态**——一旦上游哪天在 replayed 里也回一个 amount，就会每天多记一笔幽灵条目，
  // 症状要到「挑号偏移」时才看得出来（那时已经错了几天），故这里显式按 already 拦一道。
  const claim = res.already ? undefined : { at: Date.now(), size: res.rewardCredits, expireAt: res.rewardExpiresAt }
  const { quotaRaw, grants } = await fillQoderCredits(env, base, token, realm, {
    claim,
    prevGrants: account.state?.addonGrants,
    prevPackages: account.state?.packages,
  })
  await syncQoderPoolCredits(env, provider.id, account, base, grants)

  // ===== 签到日志（落系统日志，供「提示成功但积分没增加」定位） =====
  // 关键是把**前后额度差**与**上游原始字段**一起留档：只有 message 时无法区分
  // 「服务端 replayed=true（本就已领，不会加分）」「claim 返回 CLAIMED 但
  // benefit.amount 缺失」「活动不可领」三种情况，只能靠猜。
  const creditsBefore = typeof account.state?.credits === 'number' ? account.state.credits : null
  const creditsAfter = typeof base.totalRemain === 'number' ? base.totalRemain : null
  const creditsDelta = creditsBefore !== null && creditsAfter !== null ? creditsAfter - creditsBefore : null
  if (res.success && !res.already && creditsDelta === 0) {
    // 真正可疑的状态：服务端说领到了，但额度没动。直接写进面板文案，不必翻日志。
    base.message = `${base.message}（注意：额度未变化 可用 ${creditsBefore} → ${creditsAfter}）`
  }
  try {
    await writeLog(
      env,
      res.success ? 'request' : 'warn',
      `[qoder-checkin] ${account.nickname || account.uid} → ${res.success ? (res.already ? 'already' : 'claimed') : 'fail'}` +
        (creditsDelta !== null ? ` 额度 ${creditsBefore} → ${creditsAfter}（Δ${creditsDelta >= 0 ? '+' : ''}${creditsDelta}）` : ''),
      JSON.stringify({
        providerId: provider.id,
        uid: account.uid,
        realm,
        outcome: { success: res.success, already: res.already, rewardCredits: res.rewardCredits, campaignKey: res.campaignKey },
        credits: { before: creditsBefore, after: creditsAfter, delta: creditsDelta },
        debug: res.debug,
        quotaRaw,
        // machineHeaders = 实际发出的机器头形态：native = 有真机 machineToken、发全套六头；
        // omitted = 无真机身份、一个 cosy-machine* 都不发（hub issue #10：全套派生值会被
        // 服务端判定为非官方客户端并过滤掉 CLAIMABLE 活动）。deviceConfigured 单独记，
        // 用来区分「面板没配」与「配了但没填 machineToken」（后者同样走 omitted）。
        machineHeaders: qoderMachineHeadersState(device),
        deviceConfigured: hasQoderDevice(device),
      }).substring(0, 4000)
    )
  } catch { /* 日志失败不影响签到结果 */ }
  return base
}

/**
 * 签到后把额度/额度包明细/加购账本/昵称回写 Qoder 池：积分>0 的冷却账号自动解冻（对齐 WorkBuddy 池）。
 *
 * `totalRemain === 0`（额度真用尽）也要回写：那不是失败，`state.credits` 与额度包明细
 * （面板到期展示 + 「到期优先」挑号的数据源）都必须更新；解冻只在 remain > 0 时发生，
 * 由 reenableQoderIfCredits 内部把关。
 *
 * `grants` 缺省 = 本次没探到额度（拉取失败）→ 账本与明细原样保留，不被空值覆盖。
 */
async function syncQoderPoolCredits(
  env: Env,
  providerId: string,
  account: QoderPoolAccount,
  base: CheckinResult,
  grants?: QoderAddonGrant[]
): Promise<void> {
  try {
    if (typeof base.totalRemain === 'number') {
      await reenableQoderIfCredits(env, providerId, account.uid, base.totalRemain, base.packages, grants)
    }
    if (base.nickname && base.nickname !== account.nickname) {
      await setQoderPoolAccountNickname(env, providerId, account.uid, base.nickname)
    }
  } catch { /* 回写失败不影响签到结果 */ }
}

/**
 * QoderWork 多账号池签到：遍历池内所有账号各自签到，返回带 accounts 的汇总结果。
 */
async function checkinQoderPoolAccounts(
  env: Env,
  provider: Provider,
  opts?: { includeCoupons?: boolean; couponsOnly?: boolean }
): Promise<CheckinResult> {
  const includeCoupons = opts?.includeCoupons === true
  const couponsOnly = opts?.couponsOnly === true
  const now = Date.now()
  const base: CheckinResult = {
    providerId: provider.id,
    name: provider.name,
    realm: 'cn',
    success: false,
    reason: 'fail',
    message: '',
    todayCheckedIn: false,
    updatedAt: now,
  }
  // 兼容迁移：池空时把既有单 token 种子进池
  try { await seedQoderPoolFromSingle(env, provider.id) } catch { /* ignore */ }
  const pool = await readQoderPool(env, provider.id)
  if (pool.length === 0) {
    base.reason = 'skipped_no_token'
    base.message = '账号池为空（未登录任何账号）'
    return base
  }

  const accounts: CheckinResult[] = []
  let success = 0, already = 0, fail = 0, skipped = 0
  for (const acc of pool) {
    try {
      const r = await checkinQoderPoolAccount(env, provider, acc, { includeCoupons, couponsOnly })
      accounts.push(r)
      if (r.success) {
        if (r.reason === 'already') already++
        else if (r.reason === 'ok') success++
        else skipped++
      } else {
        fail++
      }
    } catch (e) {
      accounts.push({
        providerId: provider.id, name: provider.name, uid: acc.uid || undefined,
        realm: normalizeQoderRealm(acc.realm),
        success: false, reason: 'fail', message: (e as Error).message || String(e),
        todayCheckedIn: false, updatedAt: Date.now(),
        nickname: isRealQoderNickname(acc.nickname, acc.uid) ? acc.nickname : undefined,
      })
      fail++
    }
  }

  base.accounts = accounts
  // 只领券模式**不写签到结果 KV**：那份 KV 是面板「今日签到 KPI / 每账号签到徽章」的
  // 数据源（readCheckinResult）。用它承载一次领券操作，会把 KPI 从真实签到状态改成
  // 「券的结果」——用户当天没签到却看到绿色徽章，正是要避免的误导。
  // 券的结果由接口响应直接回给面板（含码），并已落进池状态 campaignCodes。
  if (couponsOnly) {
    const codes = accounts.flatMap((a) => a.campaignCodes || [])
    base.success = codes.length > 0 || accounts.some((a) => a.success)
    base.reason = base.success ? 'ok' : 'fail'
    base.message = codes.length > 0
      ? `共 ${accounts.length} 个账号：领到 ${codes.length} 个兑换码`
      : `共 ${accounts.length} 个账号：无可领取的券类福利`
    base.campaignCodes = codes.length > 0 ? codes : undefined
    return base
  }
  base.todayCheckedIn = accounts.some((a) => a.todayCheckedIn)
  base.success = success > 0 || already > 0
  base.reason = success > 0 ? 'ok' : (already > 0 ? 'already' : (fail > 0 ? 'fail' : 'skipped_no_token'))
  base.message = `共 ${accounts.length} 个账号：成功 ${success} / 已签 ${already} / 失败 ${fail} / 跳过 ${skipped}`
  // 汇总：额度取剩余最多的账号（挑号依据）
  let bestAcc: CheckinResult | null = null
  for (const a of accounts) {
    if (a.reason === 'ok' || a.reason === 'already') {
      if (!bestAcc || (a.totalRemain || 0) > (bestAcc.totalRemain || 0)) bestAcc = a
    }
  }
  if (bestAcc) {
    base.totalRemain = bestAcc.totalRemain
    base.totalUsed = bestAcc.totalUsed
    base.totalSize = bestAcc.totalSize
    base.packCount = bestAcc.packCount
    base.paymentType = bestAcc.paymentType
    base.nickname = bestAcc.nickname
    base.streakDays = bestAcc.streakDays
    base.totalCredits = bestAcc.totalCredits
  }
  await writeCheckinResult(env, provider.id, base)
  return base
}

// ===== KV 结果读写 =====

const resultKey = (providerId: string) => KV_KEYS.CHECKIN_RESULT_PREFIX + providerId

export async function readCheckinResult(env: Env, providerId: string): Promise<CheckinResult | null> {
  const raw = await env.KV.get(resultKey(providerId))
  // R9：损坏的 JSON 视为无结果，不能让 JSON.parse 抛错打断签到列表渲染
  if (!raw) return null
  try {
    return JSON.parse(raw) as CheckinResult
  } catch {
    return null
  }
}

async function writeCheckinResult(env: Env, providerId: string, result: CheckinResult): Promise<void> {
  try {
    await env.KV.put(resultKey(providerId), JSON.stringify(result), {
      expirationTtl: CHECKIN_RESULT_TTL_SEC,
    })
  } catch (e) {
    console.warn(`[checkin] write result failed: ${(e as Error).message}`)
  }
}

// ===== 单账号签到 =====

/**
 * 把刚拉到的额度写回池账号 state.credits（对齐 workbuddy-wild ReenableIfCredits）：
 * 所有拿到额度的路径（成功/已签/global）都调用，否则池面板"积分"会一直显示 0。
 *
 * 同时落盘本次探测的权益包明细（含到期时间）：这是「7 天内到期积分优先」挑号的数据源。
 * 走到这里即代表额度探测成功，故传 `[]` 也有语义（探测成功但无包）——会清掉旧明细，
 * 避免已消失的包继续把挑号钉在某个账号上。
 */
async function syncPoolCredits(env: Env, provider: Provider, account: OAuthPoolAccount, base: CheckinResult) {
  try {
    if (typeof base.totalRemain === 'number') {
      await reenableOauthIfCredits(env, provider.id, account.uid, base.totalRemain, base.packages ?? [])
    }
  } catch { /* ignore */ }
  // 回写昵称到池账号：池侧 nickname 常为空（登录时未解出 JWT），签到时从
  // token 解出后写回，保证账号池列表与签到结果可用 nickname 对齐
  try {
    if (base.nickname && base.nickname !== account.nickname) {
      await setOauthPoolAccountNickname(env, provider.id, account.uid, base.nickname)
    }
  } catch { /* ignore */ }
}

/**
 * WorkBuddy 池内单账号签到 + 额度刷新 + 解冻。
 * 账号 credentials 来自池（oauth:pool:<id>），token 临近过期先刷新（写回池）。
 *
 * opts.interactive：交互式端点（用户等待）→ 活跃上报不做条间间隔。
 */
async function checkinOauthPoolAccount(
  env: Env,
  provider: Provider,
  account: OAuthPoolAccount,
  opts?: { interactive?: boolean }
): Promise<CheckinResult> {
  const now = Date.now()
  const base: CheckinResult = {
    providerId: provider.id,
    name: provider.name,
    uid: account.uid || undefined,
    realm: 'unknown',
    success: false,
    reason: 'fail',
    message: '',
    todayCheckedIn: false,
    updatedAt: now,
    nickname: account.nickname || undefined,
  }

  let token = account.token?.access_token || ''
  if (!token) {
    base.reason = 'skipped_no_token'
    base.message = '无 access token'
    return base
  }
  // 临近过期先刷新（写回池）
  if (account.token.refresh_token && account.token.expires_at - Date.now() < OAUTH_TOKEN_REFRESH_MARGIN_MS) {
    try {
      const refreshed = await refreshOauthPoolAccount(env, provider.id, account.uid, provider.oauth!)
      if (refreshed) token = refreshed.token.access_token
    } catch { /* 刷新失败继续用旧 token */ }
  }
  if (!token) {
    base.reason = 'skipped_no_token'
    base.message = 'token 刷新失败，无可用 access token'
    return base
  }

  // 计费域 401 自救：临期判定只看 expires_at，**看不到"会话已被上游吊销"**——
  // 那种情况下 token 明明还有几十天寿命（2026-10-25 实测 exp 剩 22.9 天），
  // 但 APISIX 在鉴权阶段就 401。故这里额外挂一个"按需刷新"句柄：只在真吃到
  // 网关 401 时才打一次 refresh（含写回池），并把新 token 用于同轮后续请求。
  let refreshFailure: TokenRefreshFailure | null = null
  const auth = createAuthRecovery(token, async () => {
    try {
      const refreshed = await refreshOauthPoolAccount(env, provider.id, account.uid, provider.oauth!, {
        onFailure: (f) => { refreshFailure = f },
      })
      return refreshed?.token.access_token || null
    } catch {
      return null
    }
  }, () => refreshFailure)
  token = auth.token()

  const claims = decodeWorkbuddyClaims(token)
  const uid = account.uid || claims.uid
  const enterpriseId = claims.enterpriseId
  // JWT 是昵称的**唯一权威来源**，必须无条件覆盖池内存储值：
  // 池里的旧值可能是历史版本按 Latin-1 写坏的乱码（å¦¹ / å¿«å¿«ä¹ä¹）。
  // 若沿用「仅在为空时补」的写法，base.nickname 会一直等于乱码旧值，
  // 下面 syncPoolCredits 的回写判定（base.nickname !== account.nickname）恒为 false，
  // 乱码将永久留在 KV 里——这正是「部署了修复但面板仍乱码」的原因。
  if (claims.nickname) {
    base.nickname = claims.nickname
  }

  const realm = detectTokenRealm(token)
  if (realm === 'global') {
    base.realm = 'global'
    base.reason = 'skipped_global'
    base.message = '国际版账号无签到功能'
    base.success = true
    const devTokenGlobalEarly = account.token?.device_token || provider.oauth?.deviceToken
    await fillCredits(env, base, token, 'global', uid, enterpriseId, devTokenGlobalEarly, auth)

    // 国际版**活跃上报**放开（移植 workbuddy2api a190252 / PR #45 实测）：
    // global 账号无签到/任务中心体系（D4 门控，下面 checkin/travel 仍跳过），
    // 但 `/v2/report` 在 workbuddy.ai 上可用（code=0），**同样点亮连登**。
    // billingCall 已按 realm 切 base（workbuddy.ai/v2/report）与 Origin/UA，无需额外改动。
    // 失败只记入结果，不改变 base.success（签到语义上 global 仍算"跳过"）。
    const devTokenGlobal = account.token?.device_token || provider.oauth?.deviceToken
    try {
      const act = await reportWorkbuddyChatActivity(token, 'global', uid, { enterpriseId, deviceToken: devTokenGlobal, count: 5, gapMs: opts?.interactive ? 0 : undefined })
      base.activityReport = { success: act.success, message: act.message }
    } catch (e) {
      base.activityReport = { success: false, message: (e as Error).message }
    }
    try {
      const streak = await fetchWorkbuddyStreak(token, 'global', { uid, enterpriseId, deviceToken: devTokenGlobal })
      if (typeof streak === 'number') base.streakDays = streak
    } catch { /* ignore */ }

    // 国际版**连登奖励兑换 + 补签 + 抽奖**（2026-10-11 实测解除 global 门控）：
    // 旧实现以"global 新号 streak 返回 500"为由整链跳过，实测推翻——workbuddy.ai 的
    // growth 域与 CN 同构且可用（streak/heatmap/lottery 均 200，redeem 返回 code:0 并
    // 真实入账 energy/cards/chances）。跳过等于每月白丢 7d/14d/28d 三档。
    // 安全性：runWorkbuddyGrowthRewards 每步失败静默，streak 不可用时自行返回 acted:false，
    // 与旧门控净效果一致（见该函数文档）。state 复用上面那次 streak 读取，不打两遍。
    try {
      base.growthReward = await runWorkbuddyGrowthRewards(token, 'global', uid, {
        enterpriseId,
        deviceToken: devTokenGlobal,
        env,
        providerId: provider.id,
      })
    } catch (e) {
      base.growthReward = { acted: false, message: (e as Error).message }
    }

    // 国际版盲盒（同 runWorkbuddyBlindBox，实测 workbuddy.ai 的 buddy/quota 同样 200）：
    // 与 redeem 同序（先领 energy 再花）。失败静默，不改 base.success。
    try {
      base.blindBox = await runWorkbuddyBlindBox(token, 'global', { uid, enterpriseId, deviceToken: devTokenGlobal })
    } catch (e) {
      base.blindBox = { acted: false, opened: 0, items: [], message: (e as Error).message }
    }

    // 国际版注册激活自愈（移植 workbuddy2api activate_region / complete_flow）：
    // 补齐 register + 地区，解决上游 chat 429 code 14017「trial not activated」。
    // 失败只记录，不改 base.success（global 签到语义仍算"跳过"）。uid 缺失则跳过。
    if (uid) {
      try {
        base.globalActivation = await ensureGlobalActivation(token, uid)
      } catch (e) {
        base.globalActivation = { ok: false, message: (e as Error).message }
      }
    }
    // 国际版一次性 trial 加油包（移植 workbuddy2api trial.go）：global 无签到/任务中心，
    // trial 是其唯一天然积分增益动作。幂等（14051 = 已领过，视为正常）。
    // 失败不影响 base.success（签到语义上 global 仍算"跳过"），只记录结果供面板展示。
    try {
      const tr = await claimGlobalTrial(token)
      base.trialClaim = { success: tr.ok, already: tr.already, message: tr.msg }
    } catch (e) {
      base.trialClaim = { success: false, already: false, message: (e as Error).message }
    }

    // 注意：**不**做猫猫旅行（runWorkbuddyCatTravel）——global 无猫猫旅行体系
    //（对齐 workbuddy2api travel.go:56-58 的 D4 门控）。

    await syncPoolCredits(env, provider, account, base)
    return base
  }
  if (realm !== 'cn') {
    base.realm = 'unknown'
    base.reason = 'fail'
    base.message = '无法判断账号领域（非 WorkBuddy token）'
    return base
  }
  base.realm = 'cn'

  // 状态探测（带鉴权自救：状态端点与签到同域，会话失效时一起 401）
  const status = await fetchCheckinStatus(token, 'cn', auth)
  // 状态探测可能已刷新 token → 后续请求统一用"当前" token，避免签到用新、额度用旧
  token = auth.token()
  // 签到活动（season）到期预警（2026-12-10）：签到按季发放，每季有 end_time
  //（官方 season 10 = 2026-12-31 23:59:59）。到期后签到会开始返回业务错误，
  // 而面板只会显示「签到失败」——看不出是活动结束还是账号故障。这里透出到期时刻，
  // 剩余不足 7 天时记一条 warn 日志，便于在收入断档前重新评估。
  try {
    const act = await fetchCheckinActivityStatus(token, 'cn', {
      uid, enterpriseId, deviceToken: account.token?.device_token || provider.oauth?.deviceToken,
      onAuthRejected: auth.onAuthRejected,
    })
    if (act && act.endAt > 0) {
      const endingSoon = act.remainingMs <= CHECKIN_ACTIVITY_WARN_MS
      base.activityEnd = { endAt: act.endAt, remainingMs: act.remainingMs, endingSoon, state: act.state }
      if (endingSoon) {
        const days = Math.max(0, Math.floor(act.remainingMs / 86400000))
        try {
          await writeLog(env, 'warn', `[checkin] 签到活动即将到期（剩 ${days} 天）`,
            `provider=${provider.id} end=${new Date(act.endAt).toISOString()} state=${act.state}`)
        } catch { /* ignore */ }
      }
    }
  } catch { /* 预警失败不影响签到 */ }
  if (status) {
    base.todayCheckedIn = status.todayCheckedIn
    base.streakDays = status.streakDays
    base.totalCredits = status.totalCredits
    base.dailyCredit = status.dailyCredit
    if (status.todayCheckedIn) {
      base.success = true
      base.reason = 'already'
      base.message = '今日已签到'
      base.lastCheckinAt = now
    }
  }

  // 未签到则执行签到
  if (!base.todayCheckedIn) {
    const res = await performCheckin(token, 'cn', env, { onAuthRejected: auth.onAuthRejected })
    base.success = res.success
    // 失败时把刷新失败的上游原因并进文案：只写「需重新登录」时用户无从判断是 RT 被
    // 别处轮换（该重登）、产品线不匹配（该换号）还是网络抖动（该重试）。
    const rf = res.success ? null : auth.refreshFailure()
    base.message = rf ? `${res.message}；刷新失败：${describeRefreshFailure(rf)}` : res.message
    base.reason = res.success ? (res.already ? 'already' : 'ok') : 'fail'
    base.lastCheckinAt = now
    if (res.success) base.todayCheckedIn = true
    token = auth.token()
  }

  // 生态增值与自动化任务（P2）：活跃上报（点亮连登/领猫门槛） + 回读 streak + 猫猫旅行
  const devToken = account.token?.device_token || provider.oauth?.deviceToken
  let activityReportedOk = false
  try {
    // gapMs：交互式端点跳过条间间隔（5×1.5s 会让手动操作卡 6s+）
    const act = await reportWorkbuddyChatActivity(token, 'cn', uid, { enterpriseId, deviceToken: devToken, count: 5, gapMs: opts?.interactive ? 0 : undefined })
    base.activityReport = { success: act.success, message: act.message }
    activityReportedOk = act.success
  } catch (e) {
    base.activityReport = { success: false, message: (e as Error).message }
  }

  // 连登奖励 + 兑换状态**一次读完**（移植 workbuddy2api 91418c5 GrowthRewardState）：
  // 上游设计该端点为"一次 GET 同时给出 streak.days 与 redemption_status（各档状态），免二次请求"。
  // 故这里读一次，既回填面板展示的连登天数，又供下面的连登奖励兑换复用（避免同端点打两遍）。
  let rewardState: WorkbuddyRewardState | null = null
  try {
    rewardState = await fetchWorkbuddyRewardState(token, 'cn', { uid, enterpriseId, deviceToken: devToken })
    if (rewardState) base.streakDays = rewardState.days
  } catch { /* ignore */ }

  try {
    // 传 env/providerId 启用领养当日防抖（对齐 workbuddy2api adoptTriedToday）：
    // 门槛未达时同日不再重试领养，避免对上游重试轰炸。
    // forceAdopt：本流程刚完成 5 条活跃上报 → 对话量可能刚好补满（"门槛刚达成"的新状态，
    // 不算对上游重试轰炸）→ 豁免当日防抖，就地闭环（对齐源实现 travelAdoptForce）。
    const travel = await runWorkbuddyCatTravel(token, 'cn', uid, {
      enterpriseId,
      deviceToken: devToken,
      env,
      providerId: provider.id,
      forceAdopt: activityReportedOk,
    })
    base.catTravel = travel
  } catch (e) {
    base.catTravel = { state: 'error', message: (e as Error).message }
  }

  // 夜猫子 black_cat（2026-10-11 接线）：官方规则「每天 1 次 × 累计 3 天」，
  // 且**只在 CST 23:00–08:00 窗口内计数**。函数内部自行判窗口，非窗口期直接返回
  // skipped 且**不发任何上游请求**，故这里无条件调用是安全的。
  // 为什么之前一直没生效：runWorkbuddyNightCat 早已实现并有测试，但**零调用方**，
  // 且 cron 的 10:05/22:05 都不在窗口内——接线后仍需一个窗口内的 cron（见 wrangler.toml）。
  try {
    base.nightCat = await runWorkbuddyNightCat(token, 'cn', uid, { enterpriseId, deviceToken: devToken })
  } catch (e) {
    base.nightCat = { state: 'error', message: (e as Error).message }
  }

  // 连登奖励兑换 + 连登抽奖（移植 workbuddy2api 91418c5）：在活跃上报 + streak 自检之后执行，
  // 与源实现 scheduler.runActivity 的末段同序（活跃上报点亮连登 → 才有可领档位）。
  // 幂等闸用 KV 日键（`redeemTriedToday`），多 isolate 一致；正常态（已领/未达标/无次数）静默，
  // 失败只记录不改 base.success（与 catTravel 的失败口径一致）。
  // state=rewardState：复用上面那次读取，不再打一遍 /activity/growth/streak。
  try {
    base.growthReward = await runWorkbuddyGrowthRewards(token, 'cn', uid, {
      enterpriseId,
      deviceToken: devToken,
      env,
      providerId: provider.id,
      state: rewardState,
    })
  } catch (e) {
    base.growthReward = { acted: false, message: (e as Error).message }
  }

  // 盲盒（移植 WorkBuddy-Daily t_blindbox）：能量（energy）的**唯一消耗出口**，
  // 攒着不用就是沉没成本。放在连登兑换之后——redeem 会发 energy，先领再花。
  // 正常态静默：能量不足时 runWorkbuddyBlindBox 直接返回 acted:false 且不发写请求。
  try {
    base.blindBox = await runWorkbuddyBlindBox(token, 'cn', { uid, enterpriseId, deviceToken: devToken })
  } catch (e) {
    base.blindBox = { acted: false, opened: 0, items: [], message: (e as Error).message }
  }

  // 额度信息 + 解冻（签到就是为了解冻冷却账号，对齐 workbuddy-wild ReenableIfCredits）
  await fillCredits(env, base, token, 'cn', uid, enterpriseId, devToken, auth)
  await syncPoolCredits(env, provider, account, base)
  return base
}

/** WorkBuddy 池全账号签到，返回带 accounts 的汇总 CheckinResult（存 KV 供面板展示）。 */
/**
 * WorkBuddy 池全账号签到。
 *
 * opts.interactive：调用方是否为**用户等待的交互式端点**（管理后台手动触发）。
 * true 时跳过账号间限速与条间间隔——否则一次手动操作会因
 * "N 账号 × (5 条 × 1.5s + 0.8s)" 而卡住数十秒（且接近 Workers 请求时限）。
 * cron 后台路径保持 false（无客户端等待，防风控优先，对齐源实现后台调度语义）。
 */
async function checkinOauthPoolAccounts(
  env: Env,
  provider: Provider,
  opts?: { interactive?: boolean }
): Promise<CheckinResult> {
  const now = Date.now()
  const interactive = opts?.interactive === true
  const base: CheckinResult = {
    providerId: provider.id,
    name: provider.name,
    realm: 'unknown',
    success: false,
    reason: 'fail',
    message: '',
    todayCheckedIn: false,
    updatedAt: now,
  }
  // 兼容迁移：池空时把既有单 token 种子进池
  try { await seedOauthPoolFromSingle(env, provider.id) } catch { /* ignore */ }
  const pool = await readOauthPool(env, provider.id)
  if (pool.length === 0) {
    base.reason = 'skipped_no_token'
    base.message = '账号池为空（未登录任何账号）'
    return base
  }

  const accounts: CheckinResult[] = []
  let success = 0, already = 0, fail = 0, skipped = 0
  let firstAccount = true
  for (const acc of pool) {
    // 账号间限速（对齐 workbuddy2api activityAccountDelay/travelAccountDelay = 800ms）：
    // 每账号签到内含 5 条活跃上报 + 旅行巡检（多个上游请求），
    // 池内账号连续无间隔处理会对上游形成突发压力。交互式端点跳过（用户等待）。
    if (!firstAccount && !interactive) await delayMs(ACTIVITY_ACCOUNT_DELAY_MS)
    firstAccount = false
    try {
      const r = await checkinOauthPoolAccount(env, provider, acc, { interactive })
      accounts.push(r)
      if (r.success) {
        if (r.reason === 'already') already++
        else if (r.reason === 'ok') success++
        else skipped++
      } else {
        fail++
      }
    } catch (e) {
      accounts.push({
        providerId: provider.id, name: provider.name, uid: acc.uid || undefined, realm: 'unknown',
        success: false, reason: 'fail', message: (e as Error).message || String(e),
        todayCheckedIn: false, updatedAt: Date.now(), nickname: acc.nickname || acc.uid,
      })
      fail++
    }
  }

  base.accounts = accounts
  base.todayCheckedIn = accounts.some((a) => a.todayCheckedIn)
  base.success = success > 0 || already > 0
  base.reason = success > 0 ? 'ok' : (already > 0 ? 'already' : (fail > 0 ? 'fail' : 'skipped_no_token'))
  base.message = `共 ${accounts.length} 个账号：成功 ${success} / 已签 ${already} / 失败 ${fail} / 跳过 ${skipped}`
  // 汇总额度：取任一成功账号
  const okOne = accounts.find((a) => a.reason === 'ok' || a.reason === 'already')
  if (okOne) {
    base.totalRemain = okOne.totalRemain
    base.totalUsed = okOne.totalUsed
    base.totalSize = okOne.totalSize
    base.packCount = okOne.packCount
    base.paymentType = okOne.paymentType
    base.nickname = okOne.nickname
    base.streakDays = okOne.streakDays
    base.totalCredits = okOne.totalCredits
  }
  await writeCheckinResult(env, provider.id, base)
  return base
}

/**
 * 单 provider 签到。
 * opts.interactive：交互式端点（管理后台手动触发，用户等待 HTTP 响应）→ 跳过防风控延时；
 * cron 后台路径保持缺省（false）。
 * opts.includeCoupons：Qoder 专用——同时领取券类活动（兑换码/券），缺省 false（见
 * checkinQoderPoolAccount 的说明）。
 * opts.couponsOnly：Qoder 专用——**只领券**，不参与每日签到判定（面板「领兑换码」按钮）。
 */
export async function checkinOneAccount(
  env: Env,
  provider: Provider,
  opts?: { interactive?: boolean; includeCoupons?: boolean; couponsOnly?: boolean }
): Promise<CheckinResult> {
  // WorkBuddy 多账号池：browser 登录流提供商遍历池内所有账号各自签到，返回带 accounts 的汇总结果
  if (isOAuthPoolProvider(provider)) {
    return checkinOauthPoolAccounts(env, provider, opts)
  }

  // QoderWork 多账号池：遍历池内所有账号各自签到，返回带 accounts 的汇总结果
  if (isQoderFlow(provider)) {
    return checkinQoderPoolAccounts(env, provider, opts)
  }

  const now = Date.now()
  const base: CheckinResult = {
    providerId: provider.id,
    name: provider.name,
    realm: 'unknown',
    success: false,
    reason: 'fail',
    message: '',
    todayCheckedIn: false,
    updatedAt: now,
  }

  // 取 access token（自动刷新）
  let token = provider.oauth
    ? await getOauthAccessToken(env, provider.id, provider.oauth)
    : null
  if (!token) {
    base.reason = 'skipped_no_token'
    base.message = '无可用 token（未登录或刷新失败）'
    return base
  }

  // 计费域 401 自救（单 token 路径）：与池路径同理——getOauthAccessToken 只在
  // 「expires_at 已过/临近」时刷新，看不到"会话被上游吊销但 token 未过期"的形态。
  // 这里用 oauth.refreshOauthToken 做按需刷新，并在成功后就地换成新 token。
  const auth = createAuthRecovery(token, async () => {
    if (!provider.oauth) return null
    try {
      const ok = await refreshOauthToken(env, provider.id, provider.oauth)
      if (!ok) return null
      const fresh = await readOauthToken(env, provider.id)
      return fresh?.access_token || null
    } catch {
      return null
    }
  })
  token = auth.token()

  // 从 JWT 解出 uid / enterpriseId / nickname（额度接口与面板展示用）
  const claims = decodeWorkbuddyClaims(token)
  const uid = claims.uid
  const enterpriseId = claims.enterpriseId
  if (claims.nickname) base.nickname = claims.nickname

  const realm = detectTokenRealm(token)
  if (realm === 'global') {
    base.realm = 'global'
    base.reason = 'skipped_global'
    base.message = '国际版账号无签到功能'
    base.success = true
    // 国际版也拉额度信息（对齐 CPA 面板展示）
    const devTokenGlobal = provider.oauth?.deviceToken
    await fillCredits(env, base, token, 'global', uid, enterpriseId, devTokenGlobal)
    // 国际版活跃上报放开（同池化路径，移植 workbuddy2api a190252 / PR #45）
    try {
      const act = await reportWorkbuddyChatActivity(token, 'global', uid, { enterpriseId, deviceToken: devTokenGlobal, count: 5, gapMs: opts?.interactive ? 0 : undefined })
      base.activityReport = { success: act.success, message: act.message }
    } catch (e) {
      base.activityReport = { success: false, message: (e as Error).message }
    }
    try {
      const streak = await fetchWorkbuddyStreak(token, 'global', { uid, enterpriseId, deviceToken: devTokenGlobal })
      if (typeof streak === 'number') base.streakDays = streak
    } catch { /* ignore */ }
    // 国际版连登奖励兑换 + 补签 + 抽奖（2026-10-11 实测解除 global 门控，理由见池化路径）
    try {
      base.growthReward = await runWorkbuddyGrowthRewards(token, 'global', uid, {
        enterpriseId,
        deviceToken: devTokenGlobal,
        env,
        providerId: provider.id,
      })
    } catch (e) {
      base.growthReward = { acted: false, message: (e as Error).message }
    }
    // 国际版盲盒（同上）
    try {
      base.blindBox = await runWorkbuddyBlindBox(token, 'global', { uid, enterpriseId, deviceToken: devTokenGlobal })
    } catch (e) {
      base.blindBox = { acted: false, opened: 0, items: [], message: (e as Error).message }
    }
    // 国际版注册激活自愈（同池化路径，移植 workbuddy2api activate_region / complete_flow）：
    // 补齐 register + 地区，解决上游 chat 429 code 14017「trial not activated」。
    if (uid) {
      try {
        base.globalActivation = await ensureGlobalActivation(token, uid)
      } catch (e) {
        base.globalActivation = { ok: false, message: (e as Error).message }
      }
    }
    // 国际版一次性 trial 加油包（同池化路径，移植 workbuddy2api trial.go）
    try {
      const tr = await claimGlobalTrial(token)
      base.trialClaim = { success: tr.ok, already: tr.already, message: tr.msg }
    } catch (e) {
      base.trialClaim = { success: false, already: false, message: (e as Error).message }
    }
    // 不做猫猫旅行：global 无该体系（对齐 workbuddy2api travel.go:56-58 D4 门控）
    await writeCheckinResult(env, provider.id, base)
    return base
  }
  if (realm !== 'cn') {
    base.realm = 'unknown'
    base.reason = 'fail'
    base.message = '无法判断账号领域（非 WorkBuddy token）'
    return base
  }
  base.realm = 'cn'

  // 状态探测（带鉴权自救：同域端点，会话失效时一起 401）
  const status = await fetchCheckinStatus(token, 'cn', auth)
  token = auth.token()
  if (status) {
    base.todayCheckedIn = status.todayCheckedIn
    base.streakDays = status.streakDays
    base.totalCredits = status.totalCredits
    base.dailyCredit = status.dailyCredit
    if (status.todayCheckedIn) {
      base.success = true
      base.reason = 'already'
      base.message = '今日已签到'
      base.lastCheckinAt = now
    }
  }

  // 执行签到
  if (!base.todayCheckedIn) {
    const res = await performCheckin(token, 'cn', env, { onAuthRejected: auth.onAuthRejected })
    base.success = res.success
    base.message = res.message
    base.reason = res.success ? (res.already ? 'already' : 'ok') : 'fail'
    base.lastCheckinAt = now
    if (res.success) base.todayCheckedIn = true
    if (res.success && !res.already && res.reward && typeof (res.reward as any).credit === 'number') {
      base.checkinCredit = (res.reward as any).credit
    }
    token = auth.token()
  }

  // 生态增值与自动化任务（P2）：活跃上报 + streak 回读 + 猫猫旅行
  const devToken = provider.oauth?.deviceToken
  let activityReportedOk = false
  try {
    const act = await reportWorkbuddyChatActivity(token, 'cn', uid, { enterpriseId, deviceToken: devToken, count: 5, gapMs: opts?.interactive ? 0 : undefined })
    base.activityReport = { success: act.success, message: act.message }
    activityReportedOk = act.success
  } catch (e) {
    base.activityReport = { success: false, message: (e as Error).message }
  }

  // 连登奖励 + 兑换状态**一次读完**（移植 workbuddy2api 91418c5 GrowthRewardState）：
  // 上游设计该端点为"一次 GET 同时给出 streak.days 与 redemption_status（各档状态），免二次请求"。
  // 故这里读一次，既回填面板展示的连登天数，又供下面的连登奖励兑换复用（避免同端点打两遍）。
  let rewardState: WorkbuddyRewardState | null = null
  try {
    rewardState = await fetchWorkbuddyRewardState(token, 'cn', { uid, enterpriseId, deviceToken: devToken })
    if (rewardState) base.streakDays = rewardState.days
  } catch { /* ignore */ }

  try {
    // 同池化路径：启用领养当日防抖 + 上报成功后豁免（对话量刚补满，就地闭环）
    const travel = await runWorkbuddyCatTravel(token, 'cn', uid, {
      enterpriseId,
      deviceToken: devToken,
      env,
      providerId: provider.id,
      forceAdopt: activityReportedOk,
    })
    base.catTravel = travel
  } catch (e) {
    base.catTravel = { state: 'error', message: (e as Error).message }
  }

  // 连登奖励兑换 + 连登抽奖（移植 workbuddy2api 91418c5，同池化路径）
  // state=rewardState：复用上面那次读取，不再打一遍 /activity/growth/streak。
  try {
    base.growthReward = await runWorkbuddyGrowthRewards(token, 'cn', uid, {
      enterpriseId,
      deviceToken: devToken,
      env,
      providerId: provider.id,
      state: rewardState,
    })
  } catch (e) {
    base.growthReward = { acted: false, message: (e as Error).message }
  }

  // 额度信息（可用/已用/额度池/包数 + 套餐类型）
  await fillCredits(env, base, token, 'cn', uid, enterpriseId, provider.oauth?.deviceToken, auth)

  await writeCheckinResult(env, provider.id, base)
  return base
}

// ===== 全量签到 =====

// 签到仅支持 WorkBuddy（CN）和 QoderWork 账号。M365 Copilot / Gemini CLI 不含签到功能，
// 通过 flowType 排除（m365-pkce / m365-ropc / gemini）；TRAE SOLO 由 runTraeCheckins 单独处理。
const CHECKIN_EXCLUDED_FLOWS = ['m365-pkce', 'm365-ropc', 'gemini'] as const

/** 是否参与签到扫全量（WorkBuddy / QoderWork；排除 M365 / Gemini / TRAE）。 */
function participatesInCheckin(p: Provider): boolean {
  return p.authType === 'oauth-device' && !!p.oauth && !CHECKIN_EXCLUDED_FLOWS.includes(p.oauth.flowType as never) && !isTraeProvider(p)
}

/**
 * 结构上不参与签到的账号（skip 语义，**不是**「待签」）：
 * - skipped_global：国际版 WorkBuddy 无签到体系（`checkin.ts` realm==='global' 分支只做活跃上报）
 * - skipped_no_token：账号没有可用 access token，本轮不可能签成
 * 面板 KPI 若把它们计入分母，会长期显示「N 个待签」——用户已全部签到也无法清零。
 */
const CHECKIN_SKIPPED_REASONS = ['skipped_global', 'skipped_no_token'] as const

/** 是否为 skip（非「待签」）账号。KPI 分母与 runAllCheckins 的 skipped 口径共用此判定。 */
function isCheckinSkipped(r: Pick<CheckinResult, 'reason'>): boolean {
  return (CHECKIN_SKIPPED_REASONS as readonly string[]).includes(r.reason)
}

/**
 * 全量签到（遍历所有参与签到的 provider）。
 *
 * opts.interactive：交互式端点（用户等待）→ 跳过防风控延时。
 * 缺省 false（cron 后台路径，防风控优先）。
 */
export async function runAllCheckins(env: Env, silent = false, opts?: { interactive?: boolean }): Promise<{
  total: number
  success: number
  already: number
  fail: number
  skipped: number
  results: CheckinResult[]
}> {
  const providers = (await getProviders(env)) as Provider[]
  const oauthProviders = providers.filter(participatesInCheckin)

  const results: CheckinResult[] = []
  // 简单串行（账号数量通常很少，且避免并发刷新 token 冲突）
  for (const p of oauthProviders) {
    try {
      const r = await checkinOneAccount(env, p, { interactive: opts?.interactive })
      results.push(r)
      // 写日志（silent 模式跳过，用于面板后台静默刷新，避免日志噪音）
      if (!silent) {
        try {
          await writeLog(env, 'info', `[checkin] ${p.name} → ${r.reason}`, JSON.stringify(r))
        } catch { /* ignore */ }
      }
    } catch (e) {
      const r: CheckinResult = {
        providerId: p.id, name: p.name, realm: 'unknown',
        success: false, reason: 'fail', message: (e as Error).message,
        todayCheckedIn: false, updatedAt: Date.now(),
      }
      results.push(r)
    }
  }

  const success = results.filter((r) => r.reason === 'ok').length
  const already = results.filter((r) => r.reason === 'already').length
  const fail = results.filter((r) => r.reason === 'fail').length
  const skipped = results.filter((r) => isCheckinSkipped(r)).length

  return { total: results.length, success, already, fail, skipped, results }
}

// ===== Hono handlers（放此处避免与 admin.ts 循环依赖） =====

/** POST /admin/api/checkin 或 /api/manage/checkin：手动触发签到。body 可选 {id} 单个。 */
export async function handleCheckinTrigger(c: Context<{ Bindings: Env }>) {
  // 有界读取：body 可选（空 → 全量签到），容错语义与原 try/catch 一致；超限仍 413。
  const body = await readOptionalJSONLimited<{ id?: string; silent?: boolean }>(c.req.raw, MAX_ADMIN_REQUEST_BYTES)
  const id = body.id?.trim()

  if (id) {
    const providers = (await getProviders(c.env)) as Provider[]
    const p = providers.find((x) => x.id === id)
    if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
    if (p.oauth?.flowType === 'm365-pkce' || p.oauth?.flowType === 'm365-ropc')
      return c.json<ApiResponse>({ success: false, message: 'M365 账号不参与签到' }, 400)
    if (p.oauth?.flowType === 'gemini')
      return c.json<ApiResponse>({ success: false, message: 'Gemini 账号无签到功能' }, 400)
    // interactive: true —— 管理后台手动触发，用户等待 HTTP 响应，
    // 跳过防风控延时（否则多账号 × 6s+ 会让操作明显卡顿）
    const result = await checkinOneAccount(c.env, p, { interactive: true })
    if (!body.silent) {
      try { await writeLog(c.env, 'info', `[checkin] ${p.name} → ${result.reason}（手动）`, JSON.stringify(result)) } catch { /* ignore */ }
    }
    return c.json<ApiResponse<CheckinResult>>({ success: true, data: result })
  }

  // interactive: true —— 手动全量签到（用户等待）
  const summary = await runAllCheckins(c.env, !!body.silent, { interactive: true })
  // 统一调度入口：全量签到同时覆盖 TRAE SOLO，返回合并摘要
  let traeSummary: Awaited<ReturnType<typeof runTraeCheckins>> | null = null
  try {
    traeSummary = await runTraeCheckins(c.env, !!body.silent)
  } catch { /* trae 签到失败不影响 workbuddy 结果 */ }
  let agentrouter: Awaited<ReturnType<typeof runAgentRouterCheckins>> | null = null
  try {
    agentrouter = await runAgentRouterCheckins(c.env, { force: true })
  } catch { /* The independent site check-in must not erase other results. */ }
  return c.json<ApiResponse>({ success: true, data: { summary, trae: traeSummary, agentrouter } })
}

/** GET /admin/api/checkin/status：返回所有 provider 的签到结果（面板展示）。
 *  聚合两类：workbuddy（每 provider 一条 CheckinResult）+ trae（每 provider 一组账号结果）。 */
export async function handleCheckinStatus(c: Context<{ Bindings: Env }>) {
  const providers = (await getProviders(c.env)) as Provider[]

  // WorkBuddy / QoderWork：oauth-device 家族（排除 M365 / Gemini / TRAE）
  const oauthProviders = providers.filter(participatesInCheckin)

  const workbuddy: CheckinResult[] = []
  for (const p of oauthProviders) {
    const r = await readCheckinResult(c.env, p.id)
    if (r) {
      workbuddy.push(r)
    } else {
      // 无结果占位，让面板知道有此 WorkBuddy 账号但未签到
      workbuddy.push({
        providerId: p.id, name: p.name, realm: 'unknown',
        success: false, reason: 'skipped_no_token', message: '尚未签到',
        todayCheckedIn: false, updatedAt: 0,
      })
    }
  }

  // TRAE SOLO：多账号池，每个 provider 读独立 KV，返回账号级结果
  const trae = await Promise.all(
    providers.filter((p) => isTraeProvider(p)).map(async (p) => {
      const raw = await c.env.KV.get(`${KV_KEYS.TRAE_CHECKIN_PREFIX}${p.id}`)
      let results: TraeCheckinResult[] = []
      try { results = raw ? JSON.parse(raw) : [] } catch { results = [] }
      return { providerId: p.id, name: p.name, results }
    })
  )

  let agentrouter: Awaited<ReturnType<typeof readAgentRouterAccounts>> | null = null
  try { agentrouter = await readAgentRouterAccounts(c.env) } catch { /* Report unavailable, not a fabricated empty pool. */ }
  return c.json<ApiResponse>({ success: true, data: { workbuddy, trae, agentrouter } })
}

/**
 * 一个待汇总的积分池：窗口内到期的条目 + 这些条目的**数据时点**。
 *
 * 时点只记「真正计入的条目」所属账号的探测时刻，并取其中**最早**的一个：
 * 面板要说的是「这个数字有多旧」，用最新的一次会掩盖陈旧账号（一个 3 小时前探过、
 * 一个有 2 天前的待救包 → 标「3 小时前」等于骗人）。
 */
interface ExpiringBucket {
  entries: CreditExpiryEntry[]
  /** 计入条目里最旧的探测时刻 epoch ms；无 → null */
  at: number | null
}

/** 往桶里放一条：只有真正计入窗口的条目才参与「数据时点」（否则陈旧账号会污染标注）。 */
function pushExpiring(bucket: ExpiringBucket, entry: CreditExpiryEntry, probedAt: number | undefined, now: number) {
  if (!isExpiringCredit(entry, now)) return
  bucket.entries.push(entry)
  if (typeof probedAt !== 'number' || !Number.isFinite(probedAt) || probedAt <= 0) return
  if (bucket.at === null || probedAt < bucket.at) bucket.at = probedAt
}

/** 汇总一个桶：额度合计 + 最早到期 + 数据时点（没有计入条目时时点归 null）。 */
function summarizeBucket(bucket: ExpiringBucket, now: number): { summary: ExpiringCreditSummary; at: number | null } {
  const summary = summarizeExpiringAt(bucket.entries, now)
  return { summary, at: summary.amount > 0 ? bucket.at : null }
}

/** 账号池里一个账号的权益包快照（与挑号、面板徽章同一份数据）。 */
interface PoolPackageSnapshot {
  /** 权益包明细；字段缺省 = 该账号从未探测过 */
  packages?: PackageInfo[]
  /** 这份明细的探测时刻 epoch ms（未探测过 → 池账号的 updatedAt） */
  at?: number
  /** 账号所属域：池状态自带时用它（Qoder 池有 realm 字段），缺省回退签到快照的判定 */
  realm?: 'cn' | 'global'
}

/**
 * 读某 provider 账号池里每个账号的权益包快照（uid → packages + 探测时刻）。
 *
 * 为什么概览要单独读池：概览卡原先只吃 `checkin:result:<id>`，而那份 KV 是**整轮签到
 * 结束后一次性写入**、TTL 2 天。于是出现「面板账号行有 ⏳7 天内到期 徽章、顶部卡片却
 * 没有 WorkBuddy 这一行」——同一个数字两处口径不一致（徽章读池，卡片读快照）。
 * 池状态由签到/刷新账号池逐账号即时落盘，更耐久，也与 TRAE 行的数据源对齐。
 *
 * 非池化 provider / 池读失败 → 返回空表，调用方全部回退签到快照（行为与改动前一致）。
 */
async function readPoolPackages(env: Env, p: Provider): Promise<Map<string, PoolPackageSnapshot>> {
  const out = new Map<string, PoolPackageSnapshot>()
  try {
    if (isOAuthPoolProvider(p)) {
      for (const acc of await readOauthPool(env, p.id)) {
        if (!acc || !acc.uid) continue
        out.set(acc.uid, {
          packages: acc.state?.packages,
          at: acc.state?.packagesAt ?? acc.updatedAt,
        })
      }
    } else if (isQoderFlow(p)) {
      for (const acc of await readQoderPool(env, p.id)) {
        if (!acc || !acc.uid) continue
        out.set(acc.uid, {
          packages: acc.state?.packages,
          at: acc.state?.packagesAt ?? acc.updatedAt,
          // Qoder 池自带 realm（决定推理域与模型端点），比签到快照里的推断更权威
          realm: acc.realm,
        })
      }
    }
  } catch { /* 池读失败 → 全走签到快照 */ }
  return out
}

/** 一个签到产品族（WorkBuddy / QoderWork）的额度与签到进度快照。 */
interface CheckinFamilyQuota {
  /** 账号总数（含国际版 / 无 token 等 skip 账号）：额度卡据此判断该族有没有数据 */
  accounts: number
  /** 计入签到分母的账号数（skip 账号不计） */
  checkinAccounts: number
  /** 其中今日已签到数 */
  checkedIn: number
  /** 可用额度合计（逐账号 totalRemain 累加，含国际版账号） */
  remain: number
  /** 额度池合计（逐账号 totalSize 累加） */
  size: number
  /**
   * 7 天窗口内到期且仍有剩余的积分，**按域拆开**：国内版与国际版是两套账号、
   * 两个独立积分池，合并成一个数看不出该去哪个账号救火（与签到族拆分同理）。
   */
  expiringCn: ExpiringBucket
  /** 国际版（realm=global）账号窗口内到期的积分 */
  expiringGlobal: ExpiringBucket
}

/**
 * 聚合一个签到产品族的签到 KV。
 *
 * 逐 provider 读 `checkin:result:<id>`（TTL 2 天）：池提供商逐账号累加，单账号直接取。
 * skip 账号（国际版 / 无 token）不计入签到分子分母——它们结构上签不成，计入会让
 * 「今日签到」永不达标；但额度仍要累加（国际版账号照样消耗额度池），账号数也照算
 * （否则只有国际版账号的产品族会被额度卡误判成「无账号」）。
 *
 * 顺带把各账号 `packages`（上次签到/额度探测落盘的权益包明细）汇成「7 天内到期」汇总，
 * 供概览明细卡按渠道列出待作废积分——挑号用的是同一份 `isExpiringCredit` 口径。
 * 到期条目按账号 `realm` 分桶（国内 / 国际版），因为那是两个互不相干的积分池；
 * 数据时点取**这份明细的探测时刻**（池 `packagesAt`，回退签到结果 `updatedAt`）。
 */
async function aggregateCheckinFamily(env: Env, familyProviders: readonly Provider[], now: number): Promise<CheckinFamilyQuota> {
  const out: CheckinFamilyQuota = {
    accounts: 0, checkinAccounts: 0, checkedIn: 0, remain: 0, size: 0,
    expiringCn: { entries: [], at: null },
    expiringGlobal: { entries: [], at: null },
  }
  for (const p of familyProviders) {
    const r = await readCheckinResult(env, p.id)
    const accounts: CheckinResult[] = r
      ? (r.accounts && r.accounts.length > 0 ? r.accounts : [r])
      : []
    // 签到进度 / 额度合计仍以签到快照为口径（未签到的账号不进分母，语义不变）
    const realmByUid = new Map<string, CheckinResult['realm']>()
    for (const a of accounts) {
      out.accounts++
      if (!isCheckinSkipped(a)) {
        out.checkinAccounts++
        if (a.todayCheckedIn) out.checkedIn++
      }
      if (typeof a.totalRemain === 'number') out.remain += a.totalRemain
      if (typeof a.totalSize === 'number') out.size += a.totalSize
      if (a.uid) realmByUid.set(a.uid, a.realm)
    }
    // 到期明细优先读**账号池**（与挑号、面板账号行徽章同一份数据），签到快照只作回退：
    // 签到快照是整轮跑完后一次性写入、TTL 2 天，任一轮在写 KV 前失败（额度接口 401 /
    // Worker 时限）或快照过期，该账号在快照里就没有 packages → 顶部整行消失，
    // 而面板徽章照常（它读池）。池状态由 syncPoolCredits / refreshOauthPoolAccount
    // 逐账号即时落盘，不受那条 TTL 与整轮原子性影响。
    const inPool = new Set<string>()
    for (const [uid, snap] of await readPoolPackages(env, p)) {
      const pkgs = Array.isArray(snap.packages) ? snap.packages : []
      if (pkgs.length === 0) continue // 池里没探测过这个账号 → 交给签到快照
      // realm 为 unknown 的一律并入国内桶：只有显式 global 才说明是海外域账号
      const global = snap.realm === 'global' || realmByUid.get(uid) === 'global'
      const bucket = global ? out.expiringGlobal : out.expiringCn
      for (const pkg of pkgs) pushExpiring(bucket, packageExpiryEntry(pkg), snap.at, now)
      inPool.add(uid)
    }
    for (const a of accounts) {
      if (a.uid && inPool.has(a.uid)) continue // 同一账号只计一次，避免池 + 快照翻倍
      const bucket = a.realm === 'global' ? out.expiringGlobal : out.expiringCn
      for (const pkg of a.packages || []) pushExpiring(bucket, packageExpiryEntry(pkg), a.updatedAt, now)
    }
  }
  return out
}

/** 概览「7 天内到期积分」明细的一行（一个独立的积分池）。 */
export interface ExpiringChannel {
  /** 稳定标识：workbuddy / workbuddy-global / qoder / qoder-global / trae-solo / trae-work */
  key: string
  /** 展示名：WorkBuddy / WorkBuddy 国际版 / QoderWork / TRAE SOLO / TRAE Work */
  label: string
  /** 该渠道窗口内到期且仍有剩余的积分合计 */
  amount: number
  /** 该渠道最早到期时刻 epoch ms */
  soonestAt: number
  /** 计入的权益包条数 */
  packs: number
  /**
   * 该渠道额度明细的**数据时点**（epoch ms，取计入条目里最旧的一次探测）；未知 → null。
   * 面板据此标出「数据 N 小时前」——这个数字是快照值，不标就会被当成实时。
   */
  dataAt: number | null
}


/**
 * GET /admin/api/overview：概览驾驶舱聚合数据（P2）。
 * 聚合来源：WorkBuddy 族 / QoderWork 族签到 KV（各自独立额度与签到进度）
 * + TRAE SOLO 账号池与签到 KV。任一来源失败不阻塞其它来源。
 *
 * 额度按产品族分开返回：原先合并成一个数会让「WorkBuddy 可用额度」卡片把
 * QoderWork 账号的额度也算进去（标签与数字不符，且用户无法对账）。
 *
 * `expiring` 是「7 天内到期积分」明细（每个独立积分池一行：产品族 × 域，TRAE 按 SOLO/Work
 * 双通道拆），数据源与挑号优先级判定同源：WorkBuddy/QoderWork 取**账号池** `state.packages`
 * （CST 墙钟到期；池里没探测过该账号才回退签到快照 `checkin:result` 的同名字段，避免
 * 「签到快照过期 2 天后顶部整行消失、而账号行徽章照常」这种两处口径不一致），
 * TRAE 取账号池 `packs`（Unix 秒到期）。全部由「上次签到/积分探测」写入，因此是
 * **快照时点**的值而不是此刻实时值——每行附 `dataAt`（最旧一次探测的时刻），
 * 面板据此标出「数据 N 小时前」，否则快照值会被当成实时值读。
 */
export async function handleAdminOverview(c: Context<{ Bindings: Env }>) {
  const now = Date.now()
  const providers = (await getProviders(c.env)) as Provider[]

  const checkinProviders = providers.filter(participatesInCheckin)
  const workbuddy = await aggregateCheckinFamily(c.env, checkinProviders.filter((p) => !isQoderFlow(p)), now)
  const qoder = await aggregateCheckinFamily(c.env, checkinProviders.filter((p) => isQoderFlow(p)), now)
  let agentRouterAccounts = 0, agentRouterCheckedIn = 0
  let agentRouterRemain: number | null = null
  let agentRouterAvailable = true
  try {
    const accounts = await readAgentRouterAccounts(c.env, now)
    for (const account of accounts.filter((a) => a.enabled)) {
      agentRouterAccounts++
      if (account.checkedInToday) agentRouterCheckedIn++
      if (typeof account.result?.quota === 'number') agentRouterRemain = (agentRouterRemain ?? 0) + account.result.quota
    }
  } catch { agentRouterAvailable = false }

  // TRAE SOLO：账号级签到结果与面板「今日签到」列同源；额度取账号池双通道合计
  // （SOLO 通用 + Work 专属）。只看 Work 会在没有 Work 权益包的账号上恒显 0——
  // 账号池里 credits/workCredits 由积分探测写入，两者互不替代。
  // 到期明细同样按通道分开统计：两个通道各烧各的包，混在一起看不出是哪个通道要作废。
  let traeRemain = 0, traeSize = 0, traeAccounts = 0, traeSoloRemain = 0, traeWorkRemain = 0
  let traeCheckedIn = 0
  const traeSolo: ExpiringBucket = { entries: [], at: null }
  const traeWork: ExpiringBucket = { entries: [], at: null }
  for (const p of providers.filter((x) => isTraeProvider(x))) {
    const results = await readTraeCheckinResults(c.env, p.id)
    const doneUids = new Set(results.filter((r) => r.checkedIn).map((r) => r.uid))
    const accounts = await listTraeStatus(c.env, p)
    for (const a of accounts) {
      traeAccounts++
      if (doneUids.has(a.uid)) traeCheckedIn++
      const solo = typeof a.credits === 'number' ? a.credits : 0
      const work = typeof a.workCredits === 'number' ? a.workCredits : 0
      traeSoloRemain += solo
      traeWorkRemain += work
      traeRemain += solo + work
      for (const pack of a.packs || []) {
        traeSize += pack.limit
        const entry: CreditExpiryEntry = {
          expireAt: packExpireAtMs(pack),
          remain: typeof pack.rem === 'number' ? pack.rem : 0,
        }
        // TRAE 的数据时点是账号池里的 packsAt（权益包探测时刻），不是签到时刻
        pushExpiring(pack.isWork === true ? traeWork : traeSolo, entry, a.packsAt, now)
      }
    }
  }

  // 明细只列「确实有积分快作废」的池；空的池不占行（面板另有整体空态文案兜底）。
  const expiringChannels: ExpiringChannel[] = []
  const pushChannel = (key: string, label: string, b: ExpiringBucket) => {
    const { summary, at } = summarizeBucket(b, now)
    if (summary.amount > 0 && summary.soonestAt !== null) {
      expiringChannels.push({
        key, label,
        amount: summary.amount, soonestAt: summary.soonestAt, packs: summary.packs,
        dataAt: at,
      })
    }
  }
  pushChannel('workbuddy', 'WorkBuddy', workbuddy.expiringCn)
  pushChannel('workbuddy-global', 'WorkBuddy 国际版', workbuddy.expiringGlobal)
  pushChannel('qoder', 'QoderWork', qoder.expiringCn)
  pushChannel('qoder-global', 'QoderWork 国际版', qoder.expiringGlobal)
  pushChannel('trae-solo', 'TRAE SOLO', traeSolo)
  pushChannel('trae-work', 'TRAE Work', traeWork)
  // 到期越早越优先处理
  expiringChannels.sort((a, b) => a.soonestAt - b.soonestAt)

  return c.json<ApiResponse>({
    success: true,
    data: {
      // 今日签到进度跨产品族累计，额度各归各族；AgentRouter 使用 USD 而非积分
      checkin: {
        checkedIn: workbuddy.checkedIn + qoder.checkedIn + traeCheckedIn + agentRouterCheckedIn,
        totalAccounts: workbuddy.checkinAccounts + qoder.checkinAccounts + traeAccounts + agentRouterAccounts,
      },
      workbuddy: { remain: workbuddy.remain, size: workbuddy.size, accounts: workbuddy.accounts },
      qoder: { remain: qoder.remain, size: qoder.size, accounts: qoder.accounts },
      trae: {
        remain: traeRemain, size: traeSize, accounts: traeAccounts,
        soloRemain: traeSoloRemain, workRemain: traeWorkRemain,
      },
      agentrouter: {
        accounts: agentRouterAccounts, checkedIn: agentRouterCheckedIn,
        remain: agentRouterRemain, currency: 'USD', available: agentRouterAvailable,
      },
      // 7 天内到期积分明细：total/soonestAt 为跨渠道合计，channels 为逐渠道行
      expiring: {
        windowDays: CREDIT_EXPIRY_WINDOW_MS / 86400000,
        total: expiringChannels.reduce((sum, ch) => sum + ch.amount, 0),
        soonestAt: expiringChannels.length > 0 ? expiringChannels[0].soonestAt : null,
        channels: expiringChannels,
      },
    },
  })
}

/** POST /admin/api/oauth/:id/activity：手动触发活跃上报。 */
export async function handleOAuthActivity(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')?.trim()
  const providers = (await getProviders(c.env)) as Provider[]
  const p = providers.find((x) => x.id === id)
  if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const pool = await readOauthPool(c.env, p.id)
  if (pool.length === 0) return c.json<ApiResponse>({ success: false, message: '账号池为空' }, 400)

  const results: any[] = []
  let ok = 0
  for (const acc of pool) {
    if (acc.state?.disabled) continue
    const token = acc.token?.access_token || ''
    if (!token) continue
    const claims = decodeWorkbuddyClaims(token)
    const uid = acc.uid || claims.uid
    const enterpriseId = acc.token?.enterprise_id || claims.enterpriseId
    const devToken = acc.token?.device_token || p.oauth?.deviceToken
    // 按 token realm 决定上报域（global → workbuddy.ai/v2/report）：
    // 国际版 /v2/report 可用并点亮连登（移植 workbuddy2api a190252 / PR #45）。
    const accRealm = detectTokenRealm(token) === 'global' ? 'global' : 'cn'
    // gapMs=0：这是**管理后台手动端点**，用户会等待 HTTP 响应；5 条 × 1.5s = 6s 会让
    // 操作明显卡顿（且接近 Workers 请求时限）。防风控间隔仅在 cron 后台路径保留
    //（那里没有客户端等待，且源实现本身就是后台调度）。
    const res = await reportWorkbuddyChatActivity(token, accRealm, uid, { enterpriseId, deviceToken: devToken, count: 5, gapMs: 0 })
    if (res.success) ok++
    results.push({ uid, nickname: acc.nickname, realm: accRealm, ...res })
  }
  return c.json<ApiResponse>({ success: true, message: `已完成活跃上报（成功 ${ok}/${pool.length}）`, data: results })
}

/** POST /admin/api/oauth/:id/travel：手动触发猫猫旅行巡检。 */
export async function handleOAuthTravel(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')?.trim()
  const providers = (await getProviders(c.env)) as Provider[]
  const p = providers.find((x) => x.id === id)
  if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  const pool = await readOauthPool(c.env, p.id)
  if (pool.length === 0) return c.json<ApiResponse>({ success: false, message: '账号池为空' }, 400)

  const results: any[] = []
  for (const acc of pool) {
    if (acc.state?.disabled) continue
    const token = acc.token?.access_token || ''
    if (!token) continue
    // global 账号无猫猫旅行体系（对齐 workbuddy2api travel.go:56-58 D4 门控），跳过不发请求
    if (detectTokenRealm(token) === 'global') continue
    const claims = decodeWorkbuddyClaims(token)
    const uid = acc.uid || claims.uid
    const enterpriseId = acc.token?.enterprise_id || claims.enterpriseId
    const devToken = acc.token?.device_token || p.oauth?.deviceToken
    // 传 env/providerId 启用领养当日防抖
    const res = await runWorkbuddyCatTravel(token, 'cn', uid, { enterpriseId, deviceToken: devToken, env: c.env, providerId: p.id })
    results.push({ uid, nickname: acc.nickname, ...res })
  }
  return c.json<ApiResponse>({ success: true, message: `已完成猫猫旅行巡检（共 ${results.length} 个账号）`, data: results })
}

/** POST /admin/api/oauth/:id/daily：一键日常任务（签到 + 活跃上报 + 猫猫旅行）。 */
export async function handleOAuthDaily(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')?.trim()
  const providers = (await getProviders(c.env)) as Provider[]
  const p = providers.find((x) => x.id === id)
  if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  // interactive: true —— 一键日常是用户等待的交互式操作
  const result = await checkinOneAccount(c.env, p, { interactive: true })
  return c.json<ApiResponse<CheckinResult>>({ success: true, message: '已完成一键日常任务', data: result })
}

// ===== Qoder Pro 升级包（一次性 +1800） =====

/**
 * 为单个 Qoder 池账号领取 Pro 升级包（hub `run_pro_claim`，qoder_tasks.py:713-735）。
 *
 * ## 为什么必须区分 `already` 与「本次新领」
 *
 * hub 的注释（qoder_tasks.py:745-752）明确记载这是**历史缺陷**：不区分会让批量汇总的
 * `credit_added` **每次虚增 +1800**。故 `already` 时 `rewardCredit` 记 0。
 *
 * 顺序与源一致：**先查资格再领**（`pro_eligibility` → 不可领则直接返回），
 * 避免对不可领的账号白发一次 POST。
 *
 * ## 三种「不可领取」必须分开报（2026-10-09 实测缺陷）
 *
 * 旧实现把「端点不存在」与「已领过」都塞进 `already: true` + 同一句
 * 「不可领取（已领或活动未开放）」，于是国际版账号点了得到
 * 「已领过 1」——**用户从没领到过**，且那个功能可能永远不开放。
 * 现在分成三态：`endpointMissing`（该区域无此功能）/ `already`（真的领过）/
 * `unavailable`（活动未开放）。
 */
async function claimQoderProForAccount(
  env: Env,
  provider: Provider,
  account: QoderPoolAccount
): Promise<{ uid: string; nickname: string; result: QoderProClaimResult; rewardCredit: number }> {
  const realm = normalizeQoderRealm(account.realm)
  const nickname = isRealQoderNickname(account.nickname, account.uid) ? String(account.nickname) : account.uid.slice(0, 8)
  const token = account.token?.access_token || ''
  if (!token) {
    return { uid: account.uid, nickname, rewardCredit: 0, result: { ok: false, message: '无 access token', error: 'no_token' } }
  }
  const elig = await proEligibility(token, realm, account.uid)
  if (!elig.ok) {
    return { uid: account.uid, nickname, rewardCredit: 0, result: { ok: false, outcome: 'failed', message: `Pro 升级包资格查询失败: ${elig.error || ''}`, error: elig.error } }
  }
  if (elig.endpointMissing) {
    // 该区域没有这个端点（国际版很可能如此）：不是「已领过」，也不是失败，
    // 而是**本区域不提供该福利**。如实说明，别让用户以为自己领过。
    const realmLabel = realm === 'global' ? '国际版' : '国内版'
    return {
      uid: account.uid, nickname, rewardCredit: 0,
      result: {
        ok: true, outcome: 'endpointMissing',
        message: `Pro 升级包在本账号所在区域不可用（${realmLabel}账号，上游 HTTP ${elig.httpStatus ?? '4xx'}：该区域无此端点）。这不是「已领过」。`,
      },
    }
  }
  if (!elig.eligible) {
    // 查询成功（200）但不可领：活动未开放 / 已领过。rewardCredit 必须为 0。
    // 注：真正的「已领过」只有 claim 返回 409/ALREADY 才能确认，资格接口这里无法区分，
    // 故措辞不写死成「已领过」。
    return { uid: account.uid, nickname, rewardCredit: 0, result: { ok: true, outcome: 'unavailable', message: 'Pro 升级包当前不可领取（活动未开放，或该账号已领过）' } }
  }
  const claimed = await proClaim(token, realm, account.uid)
  // 只有**本次新领**才计积分：already 分支若也算 1800，就是源记载的那个虚增缺陷
  const rewardCredit = claimed.ok && !claimed.already ? (claimed.rewardCredits || QODER_PRO_REWARD_CREDIT) : 0
  return { uid: account.uid, nickname, rewardCredit, result: claimed }
}

/**
 * POST /admin/api/oauth/:id/pro-claim：领取 Qoder Pro 升级包（一次性 +1800 积分）。
 *
 * 为什么单开一个入口而不是塞进「立即签到」：Pro 包是**一次性**动作（领过就永久不可领），
 * 混进每日签到会让汇总积分每次都虚增 +1800（源记载的历史缺陷）。单开入口 + 明确区分
 * `already`，用户点一次就知道结果，汇总也准。
 */
export async function handleOAuthProClaim(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')?.trim()
  const providers = (await getProviders(c.env)) as Provider[]
  const p = providers.find((x) => x.id === id)
  if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isQoderFlow(p)) return c.json<ApiResponse>({ success: false, message: '该提供商不是 QoderWork' }, 400)

  try { await seedQoderPoolFromSingle(c.env, p.id) } catch { /* ignore */ }
  const pool = await readQoderPool(c.env, p.id)
  if (pool.length === 0) {
    return c.json<ApiResponse>({ success: false, message: '账号池为空（未登录任何账号）' }, 400)
  }

  const results: Array<{ uid: string; nickname: string; ok: boolean; outcome: string; already: boolean; message: string; rewardCredit: number }> = []
  let totalCredit = 0
  for (const acc of pool) {
    try {
      const r = await claimQoderProForAccount(c.env, p, acc)
      totalCredit += r.rewardCredit
      results.push({
        uid: r.uid, nickname: r.nickname,
        ok: r.result.ok, outcome: r.result.outcome || (r.result.ok ? 'unavailable' : 'failed'),
        already: r.result.outcome === 'already',
        message: r.result.message, rewardCredit: r.rewardCredit,
      })
    } catch (e) {
      results.push({ uid: acc.uid, nickname: acc.uid.slice(0, 8), ok: false, outcome: 'failed', already: false, message: (e as Error).message || String(e), rewardCredit: 0 })
    }
  }
  const claimedCount = results.filter((r) => r.outcome === 'claimed').length
  const alreadyCount = results.filter((r) => r.outcome === 'already').length
  const failedCount = results.filter((r) => r.outcome === 'failed').length
  // 「不可领取」既不是新领也不是失败：它包含「该区域无此端点」「活动未开放」。
  // 旧实现把它们全塞进 already，于是国际版账号点一次就显示「已领过 1」——
  // 而那个账号从来没领到过（2026-10-09 实测）。这里单列，并把原因写进 message。
  const unavailableCount = results.filter((r) => r.outcome === 'endpointMissing' || r.outcome === 'unavailable').length
  const detail = results
    .filter((r) => r.outcome === 'endpointMissing' || r.outcome === 'unavailable')
    .map((r) => `${r.nickname}: ${r.message}`)
    .join('；')
  const summary = claimedCount > 0
    ? `共 ${results.length} 个账号：新领 ${claimedCount} / 已领过 ${alreadyCount} / 不可领 ${unavailableCount} / 失败 ${failedCount}，本次新增积分 +${totalCredit}`
    : `共 ${results.length} 个账号：无新领（已领过 ${alreadyCount} / 不可领 ${unavailableCount} / 失败 ${failedCount}）${detail ? `—— ${detail}` : ''}`
  try {
    await writeLog(c.env, 'info', `[qoder-pro-claim] ${p.name} → ${summary}`, JSON.stringify({ results }).substring(0, 4000))
  } catch { /* 日志失败不影响结果 */ }
  return c.json<ApiResponse>({ success: true, message: summary, data: { results, creditAdded: totalCredit } })
}

/**
 * POST /admin/api/oauth/:id/coupons：领取 Qoder 券类福利（兑换码 / 兑换券 / 优惠券）。
 *
 * 与「立即签到」分开的**唯一理由**：券类是**不可恢复资产**（码只回一次），
 * 必须由用户显式触发并当场看到码，而不是被每日自动签到替他领掉。
 *
 * 走 `couponsOnly: true`（**不是** `includeCoupons`）：后者会先跑每日签到判定，
 * 于是 10:00 前或今日已签到时，用户点「领兑换码」拿到的会是每日签到的报错/「已签到」，
 * 券类那段代码根本执行不到（2026-10-09 实测缺陷）。券类与每日签到互相独立，
 * 必须完全不经过签到的前置判定。
 */
export async function handleOAuthCouponClaim(c: Context<{ Bindings: Env }>) {
  const id = c.req.param('id')?.trim()
  const providers = (await getProviders(c.env)) as Provider[]
  const p = providers.find((x) => x.id === id)
  if (!p) return c.json<ApiResponse>({ success: false, message: '提供商不存在' }, 404)
  if (!isQoderFlow(p)) return c.json<ApiResponse>({ success: false, message: '该提供商不是 QoderWork' }, 400)
  // interactive: true（用户等待）+ couponsOnly: true（本次只领券，不碰每日签到）
  const result = await checkinOneAccount(c.env, p, { interactive: true, couponsOnly: true })
  try {
    await writeLog(c.env, 'info', `[qoder-coupons] ${p.name} → ${result.reason}`, JSON.stringify(result).substring(0, 4000))
  } catch { /* 日志失败不影响结果 */ }
  return c.json<ApiResponse<CheckinResult>>({ success: true, message: '已完成券类福利领取', data: result })
}

