/**
 * oauth-pool.ts — WorkBuddy/CodeBuddy OAuth 多账号池（移植 workbuddy-wild internal/pool 思路）。
 *
 * 现状：browser 登录流每个 provider 只存一份 token（oauth:token:<id>），一个账号失效即 502，
 * 无冷却/禁用概念。本模块为这类提供商加"账号池"：
 *   - 池内每个账号（按 JWT uid 去重）存一份 OAuthTokenState（含 cookies）；
 *   - 转发时按三因子加权随机挑号（移植 workbuddy2api pool.go），失败按错误分类冷却/禁用并轮转下一个账号；
 *   - 签到成功后 credits>0 的冷却账号自动解冻（对齐 workbuddy-wild ReenableIfCredits）。
 *
 * 挑选策略（对齐 workbuddy2api pool.go pick/weightOf）：
 *   第 0 段（2026-09-28 起）：若候选里存在「7 天内到期且仍有剩余」的权益包账号，
 *     只在其中挑，且到期越早越优先（同到期比积分降序）——积分带到期时间，高分号若
 *     排在低分号之后消耗，低分号的整包额度可能直接作废。窗口内没有待救积分时才走下面。
 *     例外：该模型在候选上实测**免费**（costTier 0，不消耗积分）时不套用本段。
 *   权重 = credits 比例 ×10 + 闲置补偿（每小时 +0.5 封顶 5.0）+ 成功率 ×3
 *   - 候选按权重降序取 Top5 短名单，再在 Top5 内按同权重加权随机（credits 只是因子之一，
 *     闲置补偿与成功率同样决定谁进短名单，打散热点避免永远打同一个账号）；
 *   - 防惊群：同一账号 100ms 内不重复被选中（除非 Top5 全部刚被用过 → LRU 兜底）；
 *   - 全冷却兜底（allowCoolingFallback）：无健康账号时从冷却账号中选最早到期者顶班
 *     （禁用与余额耗尽号永不参与，对齐 workbuddy2api pickEarliestExpiryLocked）。
 *
 * 运行态说明：lastUsed（防惊群 + 闲置补偿）与 successCount 存于模块级内存 Map（隔离重启归零、
 * 多隔离实例各自记账，best-effort），不写 KV —— 避免每请求一次 KV 写的超额消耗；
 * errTotal 随 noteOauthError 的既有 KV 写顺带持久化。credits / 冷却 / 禁用仍以 KV 为唯一权威。
 *
 * 池 KV key：oauth:pool:<providerId>（OAUTH_POOL_KV_PREFIX，与 oauth.ts 共用，避免循环依赖）。
 * 兼容迁移：池为空时若存在单 token（oauth:token:<id>），自动种子成池账号。
 * 冷却参数默认对齐 workbuddy-wild cooldown.*（12h / 60s / 5 次 / 10m），可被 provider.cooldown 覆盖。
 */
import type { Env, OAuthDeviceConfig, OAuthTokenState, PackageInfo, Provider } from './types'
import { CREDIT_EXPIRY_WINDOW_MS, soonestPackageExpiryAt } from './credit-expiry'
import { OAUTH_POOL_KV_PREFIX, decodeJwtUid, readOauthToken, refreshBrowserTokenState } from './oauth'
import type { TokenRefreshFailure } from './oauth'
import { nextDay4AMMs, parseJwtClaims } from './workbuddy-upstream'
import { formatRemaining } from './remaining'

/** 池内账号状态（冷却/禁用/积分） */
export interface OAuthPoolState {
  credits: number
  disabled: boolean
  reason?: string
  /** 冷却至 epoch ms；0 = 无冷却 */
  until: number
  errCount: number
  // ===== 三因子加权扩展字段（可选，兼容旧 KV 数据：缺省按 0 处理） =====
  /** 累计成功请求数（节流落盘，内存优先） */
  successCount?: number
  /** 累计错误请求数（随 noteOauthError 的 KV 写持久化，供成功率因子） */
  errTotal?: number
  /** 最近成功时间（epoch ms） */
  lastSuccess?: number
  /** 最近错误时间（epoch ms） */
  lastErr?: number

  // ===== 6004 模型级限流隔离（对齐 workbuddy2api issue #31 / modelCooldowns 独立冷却表） =====
  /**
   * 每个模型的独立冷却记录：model → { until, resetAt, reason }。
   *
   * 为什么必须是**表**而不是单槽（对齐 workbuddy2api entry.go:92-97 的设计理由）：
   * 6004 只写本表、不写 `until`（账号级），因此多个模型同时 6004 时各自独立计时，
   * 互不覆盖——A 触发后 B 再触发，A 的冷却截止不被 B 覆盖。单槽（旧 softRateModel 字段）
   * 做不到这点：B 触发会覆盖 A 的记录，导致 A 的请求错误地认为账号可用。
   */
  softRateModels?: Record<string, { until: number; resetAt: number; reason?: string }>
  /**
   * @deprecated 单槽遗留字段（v1 数据结构）。仅为读取旧 KV 数据保留，新代码一律用
   * softRateModels。读取时经 migrateLegacySoftRate 迁移进表，写入时不再维护。
   */
  softRateModel?: string
  /** @deprecated 单槽遗留字段（与 softRateModel 配对）。 */
  softRateResetAt?: number

  // ===== 12153 session dead 连续失败防抖（对齐 workbuddy2api sessionDeadThreshold = 3） =====
  sessionDeadFails?: number

  // ===== 权益包到期时间（「7 天内到期积分优先」挑号用，2026-09-28） =====
  /**
   * 最近一次签到/额度探测得到的权益包明细（含 ExpiredTime）。
   * 只在签到写路径更新（syncPoolCredits），请求热路径不写，避免放大 KV 写。
   * 空数组 = 探测成功但无包（与"从未探测"的字段缺省语义不同）。
   */
  packages?: PackageInfo[]
  /** packages 的探测时刻 epoch ms（面板/排查数据新鲜度） */
  packagesAt?: number
}

/** 池内账号（凭证 + 状态），存于 KV oauth:pool:<providerId> */
export interface OAuthPoolAccount {
  uid: string
  nickname?: string
  token: OAuthTokenState
  enabled: boolean
  state: OAuthPoolState
  updatedAt: number
}

export type OAuthPool = OAuthPoolAccount[]

/** 解析后的冷却参数 */
export interface OAuthCooldownConfig {
  planMs: number
  softMs: number
  errThreshold: number
  errMs: number
}

// 默认冷却（对齐 workbuddy-wild config cooldown.*）
const DEFAULT_PLAN_MS = 12 * 60 * 60 * 1000
const DEFAULT_SOFT_MS = 60 * 1000
const DEFAULT_ERR_THRESHOLD = 5
const DEFAULT_ERR_MS = 10 * 60 * 1000

/** 合并 provider.cooldown 与默认值。 */
export function resolveOauthCooldown(provider: Provider): OAuthCooldownConfig {
  const c = provider.cooldown
  return {
    planMs: c?.planMs && c.planMs > 0 ? c.planMs : DEFAULT_PLAN_MS,
    softMs: c?.softMs && c.softMs > 0 ? c.softMs : DEFAULT_SOFT_MS,
    errThreshold: c?.errThreshold && c.errThreshold > 0 ? c.errThreshold : DEFAULT_ERR_THRESHOLD,
    errMs: c?.errMs && c.errMs > 0 ? c.errMs : DEFAULT_ERR_MS,
  }
}

/** 是否为 WorkBuddy 多账号池提供商（browser 登录流）。 */
export function isOAuthPoolProvider(provider: { authType?: string; oauth?: { flowType?: string } }): boolean {
  return provider.authType === 'oauth-device' && provider.oauth?.flowType === 'browser'
}

const poolKey = (providerId: string) => OAUTH_POOL_KV_PREFIX + providerId

// ===== 内存 + KV 双缓存（同 trae 池模式，短 TTL） =====
const poolCache = new Map<string, { pool: OAuthPool; at: number }>()
const POOL_CACHE_TTL_MS = 1000

// ===== 挑选运行态（内存态，不写 KV；隔离重启归零，多隔离实例各自记账） =====

/** 单账号运行态：最近被选中时刻 + 成功计数 + 成功率 EMA（内存优先，成功率因子用）。 */
interface PickRuntimeStats {
  lastUsed: number
  successCount: number
  /** 成功率 EMA（移植 workbuddy2api 180d807）：successEMA/(successEMA+errorEMA)。 */
  successEMA: number
  errorEMA: number
}

const pickRuntime = new Map<string, PickRuntimeStats>()
const runtimeKey = (providerId: string, uid: string) => `${providerId}:${uid}`

/** 成功率 EMA 的衰减系数（与成本账本 cost EMA α=0.3 保持一致）。 */
const SUCCESS_EMA_ALPHA = 0.3

/**
 * 取（或以 seed 初始化）账号运行态。
 * EMA 播种为「历史成功/累计」比例（successEMA=sc/total, errorEMA=et/total），
 * 令隔离重启后以观测到的最新 KV 快照为起点，行为与旧终身比例口径相互兼容。
 */
function touchRuntimeStats(providerId: string, uid: string, seedSuccessCount = 0, seedErrTotal = 0): PickRuntimeStats {
  const key = runtimeKey(providerId, uid)
  let rt = pickRuntime.get(key)
  if (!rt) {
    const total = seedSuccessCount + seedErrTotal
    rt = {
      lastUsed: 0,
      successCount: seedSuccessCount,
      successEMA: total > 0 ? seedSuccessCount / total : 0,
      errorEMA: total > 0 ? seedErrTotal / total : 0,
    }
    pickRuntime.set(key, rt)
  }
  return rt
}

/** 仅供测试：清空挑选运行态（lastUsed / 成功率统计内存缓存）。 */
export function __resetOauthPoolRuntimeForTests(): void {
  pickRuntime.clear()
  refreshFlights.clear()
}

/**
 * per-uid 刷新单飞表（2026-12-10）。
 *
 * ## 为什么必须有它（refresh_token 轮换被并发打断）
 *
 * WorkBuddy 的 refresh 是**真实的凭据轮换**：上游每换一次就把旧 refresh_token 作废。
 * 若同一账号被并发刷新两次（请求热路径 401 兜底 + Cron 保活 + 签到临期刷新可能同时命中），
 * 两次都用同一枚旧 RT 打上游：先到的拿到新 RT，后到的拿 `12153 invalid_grant`；
 * 更糟的是两次写回顺序不定，后写的可能把**已轮换的旧 RT** 覆盖回 KV，
 * 此后该账号刷新恒失败 → 只能重新登录。
 *
 * 两阶段提交（见 refreshOauthPoolAccount）只能保证「不覆盖别人的写入」，
 * 挡不住「同一个账号被刷新两次」——那要靠这里的单飞：同 uid 并发调用合并成一次上游请求，
 * 所有等待者共享同一个结果（含失败原因）。
 *
 * ⚠️ 局限（诚实标注）：本表是 isolate 内存态，只能合并**同一 isolate** 内的并发。
 * 跨 isolate（Cloudflare 会并行起多个实例）仍可能并发刷新同一账号。故 cron 侧另做了
 * 「偶数整点单条 cron 驱动」的收敛（见 index.ts 的 scheduled），把跨 isolate 的
 * 重复刷新窗口从「每小时两次」降到「每 2 小时一次」。
 */
const refreshFlights = new Map<string, Promise<PoolRefreshOutcome>>()

/** 一次池账号刷新的结果：成功给 account，失败给结构化原因（供每个等待者各自透出）。 */
interface PoolRefreshOutcome {
  account: OAuthPoolAccount | null
  failure?: TokenRefreshFailure
}

/** 防惊群窗口：同一账号在该窗口内不重复被选中（对齐 workbuddy2api minPickGap = 100ms）。 */
const MIN_PICK_GAP_MS = 100

/** 闲置补偿默认参数（对齐 workbuddy2api defaultIdle*）。 */
const IDLE_WEIGHT_PER_HOUR = 0.5
const IDLE_WEIGHT_MAX = 5.0

/**
 * 余额耗尽类冷却原因（硬冷却）：兜底顶班永不选这类账号——调了必 402，
 * 等签到恢复即可（对齐 workbuddy2api CoolHard 排除语义）。
 * 需覆盖 cooldownOauthAccountUntilTomorrow4AM / 既有 'plan 权益不足' 等 reason 文案。
 */
const HARD_COOL_REASON_RE = /余额|1005|plan|credit|402|insufficient|quota/i

/**
 * 三因子权重（对齐 workbuddy2api weightOf，成功率项移植 180d807 EMA）：
 *   weight = credits 比例 ×10 + 闲置补偿 + 成功率 ×3
 *   - credits 比例 = 该号 credits / 候选集内最大 credits（避免量纲爆炸）
 *   - 闲置补偿 = min(距 lastUsed 小时数 × 0.5, 5.0)；从未使用给满分
 *   - 成功率 = successEMA/(successEMA+errorEMA)（EMA 衰减口径，让近期行为主导——
 *     旧终身累计口径下历史错误是分母的永久部分，上游修复后权重永久回不来）；
 *     无请求记录给 1.5（中性偏信任）
 * credits 全 0 时仍按闲置 + 成功率加权（不退化均匀随机）。
 */
function accountWeight(providerId: string, acc: OAuthPoolAccount, maxCredits: number, now: number): number {
  const st = acc.state
  let w = 1.0

  // 1. credits 比例 ×10
  if (maxCredits > 0) {
    w += ((st?.credits ?? 0) / maxCredits) * 10
  }

  // 2. 闲置补偿（lastUsed 为运行态内存值；0 = 从未使用 → 满分）
  const rt = pickRuntime.get(runtimeKey(providerId, acc.uid))
  const lastUsed = rt?.lastUsed ?? 0
  if (lastUsed <= 0) {
    w += IDLE_WEIGHT_MAX
  } else {
    const idleW = Math.min(((now - lastUsed) / 3_600_000) * IDLE_WEIGHT_PER_HOUR, IDLE_WEIGHT_MAX)
    w += Math.max(0, idleW)
  }

  // 3. 成功率 ×3（EMA 口径：运行态优先，回退用 KV 快照比例播种）
  const rtEma = rt
  const sc = st?.successCount ?? 0
  const et = st?.errTotal ?? 0
  const kTotal = sc + et
  const successEMA = rtEma ? rtEma.successEMA : (kTotal > 0 ? sc / kTotal : 0)
  const errorEMA = rtEma ? rtEma.errorEMA : (kTotal > 0 ? et / kTotal : 0)
  const obs = successEMA + errorEMA
  if (obs > 0) {
    w += (successEMA / obs) * 3
  } else {
    w += 1.5
  }
  return w
}

/**
 * 账号「7 天内到期且仍有剩余」的最早到期时刻（epoch ms）；没有 → null。
 * 数据来自 state.packages（签到写路径落盘），未探测过 → null，回落三因子加权挑号。
 * 判定本体在 credit-expiry.ts（workbuddy / trae / qoder 三个池共用同一份口径）。
 */
export function soonestOauthExpiryAt(
  state: OAuthPoolState | undefined,
  now: number,
  windowMs: number = CREDIT_EXPIRY_WINDOW_MS
): number | null {
  return soonestPackageExpiryAt(state?.packages, now, windowMs)
}

export async function readOauthPool(env: Env, providerId: string): Promise<OAuthPool> {
  const hit = poolCache.get(providerId)
  if (hit && Date.now() - hit.at < POOL_CACHE_TTL_MS) return hit.pool
  let pool: OAuthPool = []
  try {
    const raw = await env.KV.get(poolKey(providerId))
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      pool = Array.isArray(parsed) ? (parsed as OAuthPool) : []
    }
  } catch { /* 损坏当空池 */ }
  poolCache.set(providerId, { pool, at: Date.now() })
  return pool
}

export async function writeOauthPool(env: Env, providerId: string, pool: OAuthPool): Promise<void> {
  poolCache.set(providerId, { pool, at: Date.now() })
  try {
    await env.KV.put(poolKey(providerId), JSON.stringify(pool))
  } catch { /* KV 写失败不阻断主流程 */ }
}

/**
 * 把单槽遗留字段（softRateModel / softRateResetAt）迁移进多模型表。
 *
 * 仅用于读取旧 KV 数据（v1 单槽结构）。迁移是**幂等**的：已有表时不再看遗留字段。
 * 迁移条件：遗留模型名非空且遗留重置时刻仍在未来（过期记录没有保留价值）。
 */
function migrateLegacySoftRate(st: OAuthPoolState): void {
  if (st.softRateModels && Object.keys(st.softRateModels).length > 0) return
  const legacyModel = st.softRateModel
  const legacyUntil = st.softRateResetAt
  if (!legacyModel || typeof legacyUntil !== 'number' || legacyUntil <= Date.now()) return
  st.softRateModels = {
    [legacyModel]: { until: legacyUntil, resetAt: legacyUntil, reason: 'legacy single-slot' },
  }
}

/**
 * 该账号对指定模型是否正处 6004 模型级冷却（惰性清理过期项）。
 * 空 reqModel / 无记录 → false（不因模型级维度限制账号）。
 */
export function isModelCooled(st: OAuthPoolState | undefined, now: number, reqModel?: string): boolean {
  if (!st || !reqModel) return false
  migrateLegacySoftRate(st)
  const rec = st.softRateModels?.[reqModel]
  if (!rec) return false
  if (!rec.until || rec.until <= now) {
    // 过期项惰性清理，防表无限膨胀（对齐 workbuddy2api pruneExpiredModelCooldowns）
    delete st.softRateModels![reqModel]
    return false
  }
  return true
}

/**
 * 该账号对指定模型的冷却截止时刻（epoch ms；无记录/已过期 → 0）。
 *
 * 与 isModelCooled 的区别：这里返回**时刻**而非布尔，供全冷却兜底按「谁先恢复」排序
 * （模型级冷却不写账号级 until，只看 until 会把模型冷却号当成「无冷却」而漏判）。
 */
export function modelCooldownUntil(st: OAuthPoolState | undefined, now: number, reqModel?: string): number {
  if (!st || !reqModel) return 0
  migrateLegacySoftRate(st)
  const rec = st.softRateModels?.[reqModel]
  if (!rec || !rec.until || rec.until <= now) {
    if (rec) delete st.softRateModels![reqModel]
    return 0
  }
  return rec.until
}

/** 该账号是否处于「6004 模型级冷却」形态（存在任一未过期条目）。 */
export function hasModelCooldown(st: OAuthPoolState | undefined, now: number): boolean {
  if (!st?.softRateModels) return false
  migrateLegacySoftRate(st)
  for (const m of Object.keys(st.softRateModels)) {
    if (st.softRateModels[m]?.until > now) return true
  }
  return false
}

/** 未过期的模型级冷却台账（供面板展示"哪些模型还在限额中"）。 */
export function listModelCooldowns(st: OAuthPoolState | undefined, now: number): Array<{ model: string; until: number; resetAt: number; reason: string }> {
  if (!st) return []
  migrateLegacySoftRate(st)
  if (!st.softRateModels) return []
  const out: Array<{ model: string; until: number; resetAt: number; reason: string }> = []
  for (const [model, rec] of Object.entries(st.softRateModels)) {
    if (rec && rec.until > now) {
      out.push({ model, until: rec.until, resetAt: rec.resetAt ?? rec.until, reason: rec.reason || '' })
    }
  }
  return out.sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
}

/**
 * 账号是否健康：启用、未禁用、不在（账号级）冷却期、且请求模型未被 6004 独立冷却。
 * 无状态（新账号）视为健康。
 *
 * 判定优先级（对齐 workbuddy2api entry.go:181-189 healthyForModel 的注释）：
 *  1. **全账号级先判**：disabled / 账号级 `until` —— 账号整体不可用时查模型级冷却没有意义；
 *  2. 仅全账号健康时，才查该模型是否正处 6004 独立冷却 → 受限则不可选；
 *  3. 否则可选。
 *
 * 关键语义：6004 **从不写账号级 `until`**（见 cooldownOauthAccountSoftForModel），
 * 因此不存在"账号级冷却因病 6004 而起、应豁免其他模型"的形态——模型级豁免只在
 * 本函数的第 2 步体现（其他模型不在 softRateModels 表内 → 放行）。
 */
export function isOauthAccountHealthy(acc: OAuthPoolAccount, now: number, reqModel?: string): boolean {
  if (!acc || acc.enabled === false) return false
  if (acc.state?.disabled) return false
  // 1. 账号级冷却先判（不因模型豁免而放行）
  if (acc.state?.until && acc.state.until > now) return false
  // 2. 账号级健康 → 再查该模型的 6004 独立冷却
  if (isModelCooled(acc.state, now, reqModel)) return false
  return true
}

// ===== 成本优先分层挑号（对齐 workbuddy2api pick.go costTier） =====
interface ModelCostRecord {
  costPer1k: number
  updatedAt: number
  samples: number
}
const modelCosts = new Map<string, ModelCostRecord>()
const costKey = (providerId: string, uid: string, model: string) => `${providerId}:${uid}:${model}`

export const COST_OBSERVATION_TTL_MS = 6 * 60 * 60 * 1000 // 6 小时观测有效期

/**
 * 成本分层**条件探索**的运行态（移植 workbuddy2api 81ff728 + 5deb3c6）。
 *
 * 默认 `0` = 完全关闭（行为与移植前逐字一致，对齐源 `pool.cost_explore_interval: "0"`）。
 * 打开后：tier 0 垄断层存在、tier 1 有成员、且距上次探索 ≥ 窗口时，本次 pick 生效层切
 * tier 1-only（搭车改道，零新增上游请求）。运行态不持久化（重启重新计时，学费只付一次）。
 */
let costExploreIntervalMs = 0
const costExploreLast = new Map<string, number>()
let costExploreEvents = 0
const exploreKey = (providerId: string, model: string) => `${providerId}\u001f${model}`

/** 设置探索窗口（毫秒）；`0` = 关闭（合法值，对齐源配置 "0"）。 */
export function setCostExploreInterval(ms: number): void {
  costExploreIntervalMs = Number.isFinite(ms) && ms > 0 ? ms : 0
}

/** 探索台账（只读透出，供 /status 与面板解释「为何这次没选最便宜的号」）。 */
export function costExploreStatus(): { intervalMs: number; eventsTotal: number; perModel: Array<{ providerId: string; model: string; lastAt: number }> } {
  const perModel: Array<{ providerId: string; model: string; lastAt: number }> = []
  for (const [k, lastAt] of costExploreLast) {
    const sep = k.indexOf('\u001f')
    if (sep < 0) continue
    perModel.push({ providerId: k.slice(0, sep), model: k.slice(sep + 1), lastAt })
  }
  perModel.sort((a, b) => (a.providerId === b.providerId ? (a.model < b.model ? -1 : 1) : a.providerId < b.providerId ? -1 : 1))
  return { intervalMs: costExploreIntervalMs, eventsTotal: costExploreEvents, perModel }
}

/** 测试用：重置探索运行态（不影响 interval 配置）。 */
export function __resetCostExploreForTests(): void {
  costExploreLast.clear()
  costExploreEvents = 0
}

/**
 * 记录实测模型扣费成本（EMA 平滑，alpha=0.3）。
 * 由每次成功响应的 usage.credit 折算而来；tokens<=0 不记录。
 */
export function recordOauthModelCost(
  providerId: string,
  uid: string,
  model: string,
  credit: number,
  tokens: number
): void {
  if (!providerId || !uid || !model || tokens <= 0) return
  const per1k = credit <= 0 ? 0 : (credit / tokens) * 1000
  const k = costKey(providerId, uid, model)
  const prev = modelCosts.get(k)
  const now = Date.now()
  const alpha = 0.3
  if (!prev) {
    modelCosts.set(k, { costPer1k: per1k, updatedAt: now, samples: 1 })
  } else {
    modelCosts.set(k, {
      costPer1k: prev.costPer1k * (1 - alpha) + per1k * alpha,
      updatedAt: now,
      samples: prev.samples + 1,
    })
  }
}

/**
 * 获取 (账号, 模型) 的成本分层：
 *   0 = 实测免费（限免期/夜间免费的号，最强偏好）
 *   1 = 无观测（含观测过期，给新号实测机会）
 *   2 = 已实测收费
 */
export function getOauthModelCost(
  providerId: string,
  uid: string,
  model: string,
  now = Date.now()
): { tier: number; costPer1k: number } {
  const rec = modelCosts.get(costKey(providerId, uid, model))
  if (!rec || now - rec.updatedAt > COST_OBSERVATION_TTL_MS) {
    return { tier: 1, costPer1k: 0 }
  }
  if (rec.costPer1k <= 0) {
    return { tier: 0, costPer1k: 0 }
  }
  return { tier: 2, costPer1k: rec.costPer1k }
}

export function __resetOauthModelCostsForTests(): void {
  modelCosts.clear()
}

/**
 * 真正**删除**已过期的成本观测条目（移植 workbuddy2api `dcc4918` / `64064ce`，
 * 对齐源 `pruneExpiredModelCosts`）。
 *
 * 背景：`getOauthModelCost` 只做惰性 TTL 判定（过期即返回 tier 1），但内存条目本身
 * 从不删除——`modelCosts` 是 module 级 Map，per-isolate 只增不减：账号×模型组合
 * 越多、换号越频繁，泄漏越大（与 `modelCooldowns` 靠 prune 真删的口径不一致）。
 *
 * 调用时机：挑号写锁路径（`pickOauthAccount`）内，与模型冷却同处一次遍历。
 * 返回被删除的条目数（观测/测试用）。
 */
export function pruneExpiredModelCosts(now = Date.now()): number {
  let removed = 0
  for (const [k, rec] of modelCosts) {
    if (now - rec.updatedAt > COST_OBSERVATION_TTL_MS) {
      modelCosts.delete(k)
      removed++
    }
  }
  return removed
}

/**
 * 成本台账快照（移植 workbuddy2api `2493532`，对齐源 `Status.ModelCosts`）。
 *
 * 口径与运行态 `getOauthModelCost` 一致：**过期不展示**（TTL 过滤），按 uid+model
 * 排序保证输出稳定。tier 不单独落字段——由 `costPer1k <= 0` 推导（单一表征，
 * 避免双重事实源）。无观测返回空数组。
 *
 * 只读遍历，不参与选号，零选号风险。
 */
export function listOauthModelCosts(
  now = Date.now(),
  providerId?: string
): Array<{ uid: string; model: string; costPer1k: number; lastSeen: number; samples: number; tier: number }> {
  const out: Array<{ uid: string; model: string; costPer1k: number; lastSeen: number; samples: number; tier: number }> = []
  for (const [k, rec] of modelCosts) {
    if (now - rec.updatedAt > COST_OBSERVATION_TTL_MS) continue
    // key 形态：`${providerId}:${uid}:${model}`；providerId 可能含 ':'，故从两侧切
    const first = k.indexOf(':')
    if (first < 0) continue
    const pid = k.slice(0, first)
    if (providerId !== undefined && pid !== providerId) continue
    const rest = k.slice(first + 1)
    const second = rest.indexOf(':')
    if (second < 0) continue
    out.push({
      uid: rest.slice(0, second),
      model: rest.slice(second + 1),
      costPer1k: rec.costPer1k,
      lastSeen: rec.updatedAt,
      samples: rec.samples,
      tier: rec.costPer1k <= 0 ? 0 : 2,
    })
  }
  return out.sort((a, b) => (a.uid === b.uid ? (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) : a.uid < b.uid ? -1 : 1))
}

/** 兼容迁移：池为空时把单 token（oauth:token:<id>）种子成池账号；返回是否迁移。 */
export async function seedOauthPoolFromSingle(env: Env, providerId: string): Promise<boolean> {
  const pool = await readOauthPool(env, providerId)
  if (pool.length > 0) return false
  const single = await readOauthToken(env, providerId)
  if (!single?.access_token) return false
  const uid = decodeJwtUid(single.access_token)
  if (!uid) return false
  await writeOauthPool(env, providerId, [{
    uid,
    token: single,
    enabled: true,
    state: { credits: 0, disabled: false, until: 0, errCount: 0 },
    updatedAt: Date.now(),
  }])
  return true
}

/** upsert 一个账号（按 uid），返回新池。 */
export async function upsertOauthAccount(
  env: Env,
  providerId: string,
  token: OAuthTokenState,
  nickname?: string
): Promise<OAuthPool> {
  const uid = decodeJwtUid(token.access_token)
  if (!uid) return readOauthPool(env, providerId)
  const pool = await readOauthPool(env, providerId)
  const existing = pool.find((a) => a.uid === uid)
  if (existing) {
    existing.token = token
    existing.enabled = true
    if (nickname) existing.nickname = nickname
    existing.updatedAt = Date.now()
  } else {
    pool.push({
      uid,
      nickname,
      token,
      enabled: true,
      state: { credits: 0, disabled: false, until: 0, errCount: 0 },
      updatedAt: Date.now(),
    })
  }
  await writeOauthPool(env, providerId, pool)
  return pool
}

/** pickOauthAccount 可选项。 */
export interface PickOauthOptions {
  /** 注入随机源（返回 [0,1)），供测试确定性；缺省 Math.random。 */
  rng?: () => number
  /**
   * 全冷却兜底（对齐 workbuddy2api pickEarliestExpiryLocked）：无健康账号时，
   * 从冷却账号中选「最早到期」者顶班。禁用与余额耗尽（硬冷却）账号永不参与兜底；
   * 尊重 tried 集合（失败轮转时逐个换下一个最早到期的冷却号）。默认 false（返回 null）。
   */
  allowCoolingFallback?: boolean
  /** 客户端请求的模型 ID（供 6004 模型级冷却豁免与成本优先分层）。 */
  reqModel?: string
  /**
   * 在途占满过滤（对齐 workbuddy2api pick.go:63-65 `p.inFlightFull(e)`）：
   * 返回 true 表示该 uid 当前在途已满、应跳过。缺省 undefined = 不做该过滤（既有行为）。
   * 由调用方注入（在途计数在 workbuddy-inflight.ts，避免 oauth-pool 反向依赖）。
   * 第二参传入账号对象（供调用方按 token realm 取不同在途档，对齐 workbuddy2api 2680f4c）。
   */
  isInFlightFull?: (uid: string, account?: OAuthPoolAccount) => boolean
  /**
   * 风控波暂停过滤（2026-12-10）：返回 true 表示该账号所属域正处于风控波暂停、应跳过。
   *
   * 由调用方注入（风控波状态在 workbuddy-restriction-wave.ts，避免 oauth-pool 反向依赖）。
   * 语义是「这批号暂时别用」，**不是**「这些号坏了」——不写 enabled/disabled，
   * 暂停到期自动恢复。见 workbuddy-restriction-wave.ts 文件头。
   */
  isRestrictionPaused?: (uid: string, account?: OAuthPoolAccount) => boolean
}

/**
 * 挑号（三因子加权随机，对齐 workbuddy2api pool.go pick）：
 *   1. preferUid（面板手工指定）且 healthy 且未 tried → 直接采用（显式指定最优先）；
 *   2. healthy + 未 tried 候选按成本分层（0 免费 > 1 未观测 > 2 收费），仅在最优层取 Top5；
 *      Top5 防惊群过滤后加权随机，全部刚被用过时退回 LRU 兜底；
 *   3. 无健康候选且 allowCoolingFallback → 冷却账号中选最早到期者顶班。
 * 被选中的账号会记录运行态 lastUsed（防惊群 + 闲置补偿），不写 KV。
 */
export async function pickOauthAccount(
  env: Env,
  providerId: string,
  tried: Set<string>,
  preferUid?: string,
  opts?: PickOauthOptions
): Promise<OAuthPoolAccount | null> {
  const pool = await readOauthPool(env, providerId)
  const now = Date.now()
  const reqModel = opts?.reqModel

  let chosen: OAuthPoolAccount | null = null

  // 手工指定优先：精确匹配首选 uid，只在 healthy 且未 tried 时采用
  if (preferUid) {
    const preferred = pool.find((a) => a.uid === preferUid && !tried.has(a.uid) && isOauthAccountHealthy(a, now, reqModel))
    // 在途占满的号也不采用（对齐源实现：Acquire 失败会换号）
    if (preferred && !opts?.isInFlightFull?.(preferred.uid, preferred) && !opts?.isRestrictionPaused?.(preferred.uid, preferred)) {
      chosen = preferred
    }
  }

  if (!chosen) {
    let candidates = pool.filter((a) =>
      !tried.has(a.uid) &&
      isOauthAccountHealthy(a, now, reqModel) &&
      !opts?.isInFlightFull?.(a.uid, a) &&
      // 风控波暂停：该域被判定为风控波时，其余号一律不参与挑号（防连坐）
      !opts?.isRestrictionPaused?.(a.uid, a)
    )
    if (candidates.length > 0) {
      // 过期成本条目真删（移植 dcc4918：Map 只增不减会 per-isolate 泄漏；
      // 惰性 TTL 判定不回收条目本身）。放在挑号写路径，与模型冷却同口径。
      pruneExpiredModelCosts(now)
      // 成本分层：reqModel 非空时，按实测扣费分层只保留最优层
      let bestTier: number | null = null
      if (reqModel) {
        bestTier = 2
        for (const c of candidates) {
          const { tier } = getOauthModelCost(providerId, c.uid, reqModel, now)
          if (tier < bestTier) bestTier = tier
        }
        // 条件探索（移植 workbuddy2api 81ff728 + 5deb3c6，默认关闭）：
        // 成本分层是**硬过滤**——免费号（tier 0）一旦垄断，tier 1 的新号永远拿不到
        // 实测机会，学习被冻结（"为何总选这个号"的根因）。探索=**搭车改道**：把既有的
        // 真实用户请求改道给未知号，零新增上游请求（成功即毕业、失败走既有错误策略，
        // 无探测风暴）。窗口内只探索一次，防并发重复。
        if (bestTier === 0 && costExploreIntervalMs > 0) {
          const tier1 = candidates.filter((c) => getOauthModelCost(providerId, c.uid, reqModel, now).tier === 1)
          if (tier1.length > 0) {
            const ek = exploreKey(providerId, reqModel)
            const last = costExploreLast.get(ek) ?? 0
            if (now - last >= costExploreIntervalMs) {
              costExploreLast.set(ek, now)
              costExploreEvents++
              candidates = tier1
              bestTier = 1
            }
          }
        }
        const inTier = candidates.filter((c) => getOauthModelCost(providerId, c.uid, reqModel, now).tier === bestTier)
        if (bestTier === 2) {
          // 同层收费时：单价低的在前
          inTier.sort((a, b) => {
            const ca = getOauthModelCost(providerId, a.uid, reqModel, now).costPer1k
            const cb = getOauthModelCost(providerId, b.uid, reqModel, now).costPer1k
            return ca - cb
          })
        }
        candidates = inTier
      }
      // 到期优先（2026-09-28）：候选里有「7 天内到期且仍有剩余」的账号时，只在其中挑，
      // 到期越早越优先——积分带到期时间，高分号若一直占坑，低分号的整包额度会直接作废。
      // 例外：实测免费层（tier 0）不消耗积分，套用本段只会无谓地钉住某个号，故跳过。
      const expiring = bestTier === 0
        ? []
        : candidates.filter((c) => soonestOauthExpiryAt(c.state, now) !== null)
      chosen = expiring.length > 0
        ? pickSoonestExpiry(providerId, expiring, now)
        : pickWeightedTop5(providerId, candidates, now, opts?.rng)
    } else if (opts?.allowCoolingFallback) {
      chosen = pickEarliestCoolingFallback(pool, tried, now, opts?.isInFlightFull, reqModel)
    }
  }

  if (chosen) {
    touchRuntimeStats(providerId, chosen.uid).lastUsed = now
  }
  return chosen
}

/**
 * 到期优先挑号（2026-09-28）：只在「7 天内到期且有剩余」的候选里挑，到期最早者胜出；
 * 同到期按积分降序、再按 uid 升序（确定性，避免两次请求漂移）。
 *
 * 仍保留 100ms 防惊群：并发请求按到期顺序**依次发散**到下一个即将到期的号，
 * 而不是全部撞同一个号（上游账号级限流很紧）；都刚被用过时退回最早到期的那个。
 * 注意此处**不套三因子加权随机**——到期优先级必须压过"积分比例/闲置/成功率"权重，
 * 否则高分长期号会持续抢走即将作废额度的消耗机会（正是本次要修的行为）。
 */
function pickSoonestExpiry(
  providerId: string,
  candidates: OAuthPoolAccount[],
  now: number
): OAuthPoolAccount {
  const scored = candidates
    .map((a) => ({ a, exp: soonestOauthExpiryAt(a.state, now) ?? Number.MAX_SAFE_INTEGER }))
    .sort((x, y) => {
      if (x.exp !== y.exp) return x.exp - y.exp
      const cx = x.a.state?.credits ?? 0
      const cy = y.a.state?.credits ?? 0
      if (cx !== cy) return cy - cx
      return x.a.uid < y.a.uid ? -1 : 1
    })
  const fresh = scored.find((s) => now - (pickRuntime.get(runtimeKey(providerId, s.a.uid))?.lastUsed ?? 0) >= MIN_PICK_GAP_MS)
  return (fresh ?? scored[0]).a
}

/**
 * Top5 短名单 + 防惊群 + 加权随机（对齐 workbuddy2api pick/pickWeighted）。
 * 候选按三因子权重降序取前 5（credits 只是因子之一，闲置补偿与成功率同样决定谁进短名单）；
 * 跳过 100ms 内刚被选中的账号，迫使高并发请求发散而非全部撞同一高分账号；
 * Top5 全部刚被用时退回最近最少使用（LRU）账号。
 */
function pickWeightedTop5(
  providerId: string,
  candidates: OAuthPoolAccount[],
  now: number,
  rng?: () => number
): OAuthPoolAccount | null {
  let maxCredits = 0
  for (const a of candidates) {
    const c = a.state?.credits ?? 0
    if (c > maxCredits) maxCredits = c
  }
  // 权重预计算一次（O(n)），再按 (权重, uid) 降序排序，供 Top5 截断
  const scored = candidates
    .map((a) => ({ a, w: accountWeight(providerId, a, maxCredits, now) }))
    .sort((x, y) => (y.w !== x.w ? y.w - x.w : (x.a.uid < y.a.uid ? -1 : 1)))
  const top5 = scored.slice(0, 5)

  // 防惊群：跳过 100ms 内刚被选中的账号
  const eligible = top5.filter((s) => {
    const lastUsed = pickRuntime.get(runtimeKey(providerId, s.a.uid))?.lastUsed ?? 0
    return now - lastUsed >= MIN_PICK_GAP_MS
  })
  let shortlist: Array<{ a: OAuthPoolAccount; w: number }>
  if (eligible.length > 0) {
    shortlist = eligible
  } else {
    // Top5 全部刚被用过：LRU 兜底（最近最少使用者）
    let lru = top5[0]
    for (const s of top5) {
      const lu = pickRuntime.get(runtimeKey(providerId, s.a.uid))?.lastUsed ?? 0
      const lruLu = pickRuntime.get(runtimeKey(providerId, lru.a.uid))?.lastUsed ?? 0
      if (lu < lruLu) lru = s
    }
    shortlist = [lru]
  }

  // 加权随机抽签（短名单内按同一三因子权重）
  const rnd = rng ?? Math.random
  const total = shortlist.reduce((s, x) => s + x.w, 0)
  if (total <= 0) {
    const idx = Math.min(Math.max(Math.floor(rnd() * shortlist.length), 0), shortlist.length - 1)
    return shortlist[idx].a
  }
  let r = rnd() * total
  for (const s of shortlist) {
    r -= s.w
    if (r <= 0) return s.a
  }
  return shortlist[shortlist.length - 1].a
}

/**
 * 全冷却兜底：在冷却账号中选「until 最早到期」的一个（对齐 workbuddy2api pickEarliestExpiryLocked）。
 * 分级排除：禁用（enabled=false / state.disabled）永不参与；余额耗尽类硬冷却号（HARD_COOL_REASON_RE）
 * 不参与——调了必 402，等签到恢复；尊重 tried（轮转时换下一个最早到期者）；
 * 在途占满者同样跳过（源实现 pickEarliestExpiryLocked 也做 inFlightFull 过滤）。
 *
 * **模型级冷却号参与顶班**（2026-12-15）：只按账号级 `until` 判定时，唯一可用号若正处
 * 6004 模型冷却，兜底视其为「无冷却」直接跳过 → 整池报 503「no healthy account」，
 * 而面板仍显示绿色（面板的冷却徽章只读账号级 until）。让冷却号顶班后，请求会真的打到
 * 上游：能通就成功，仍被限流则按 model_rate 分支回 429 + 重置时刻——比一句误导性 503 有用。
 * 排序仍按「谁先恢复」：账号级与模型级取较早者。
 */
function pickEarliestCoolingFallback(
  pool: OAuthPool,
  tried: Set<string>,
  now: number,
  isInFlightFull?: (uid: string, account?: OAuthPoolAccount) => boolean,
  reqModel?: string
): OAuthPoolAccount | null {
  let best: OAuthPoolAccount | null = null
  let bestUntil = 0
  for (const a of pool) {
    if (!a || tried.has(a.uid)) continue
    if (a.enabled === false) continue
    if (isInFlightFull?.(a.uid, a)) continue
    const st = a.state
    if (!st || st.disabled) continue
    if (HARD_COOL_REASON_RE.test(st.reason || '')) continue
    const accountUntil = st.until || 0
    const modelUntil = modelCooldownUntil(st, now, reqModel)
    // 两类冷却各自计时：谁更早恢复谁先顶班（无冷却记录的维度记 0，不参与取小）
    const until = accountUntil > now && modelUntil > 0
      ? Math.min(accountUntil, modelUntil)
      : (accountUntil > now ? accountUntil : modelUntil)
    if (until <= now) continue
    if (!best || until < bestUntil) {
      best = a
      bestUntil = until
    }
  }
  return best
}

/**
 * 刷新池内某账号 token（写回池），返回刷新后的账号或 null。
 *
 * opts.onFailure：刷新失败时回调结构化原因（上游 code/msg），供签到面板透出
 * 「RT 已被别处轮换 / 产品线不匹配 / 网络」——旧实现只返回 null，面板只剩 http 401。
 *
 * ## 写回必须按 uid 合并（2026-12-04，丢失更新修复）
 *
 * 旧实现：读整池快照 → await 上游刷新（最长 15s）→ 把整份快照写回。KV 无 CAS，而写池的
 * 不止这里——Cron 保活、请求热路径的冷却/errCount/credits、签到回写都在写。刷新期间别人
 * 写进去的新 token 会被这次「整体覆盖」静默吞掉：被覆盖账号的 refresh_token 已被上游
 * Keycloak 轮换过（本地却退回旧值），此后刷新恒失败 → 只能重新登录。
 * 现改为两阶段：刷新阶段不持有快照，提交阶段**重新读池**，只按 uid 打 token/updatedAt 补丁。
 * 覆盖窗口从「整个刷新过程」压到「一次 KV get→put」（毫秒级）。
 * 同款修法见 oauth.ts refreshAllBrowserPoolTokens（两阶段提交注释）。
 *
 * ## 单飞（2026-12-10，轮换被并发打断修复）
 *
 * 两阶段提交只防「覆盖别人的写入」，防不住「同一账号被刷新两次」——两次都拿同一枚旧 RT
 * 打上游，先到的换到新 RT，后到的拿 12153 invalid_grant，且写回顺序不定可能把已轮换的
 * 旧 RT 写回去。故同 `providerId:uid` 的并发调用在这里合并成一次上游请求，
 * 等待者共享同一结果（失败原因各自透出，互不影响文案）。
 * 见模块顶部 refreshFlights 的局限说明（跨 isolate 仍需 cron 侧收敛）。
 */
export async function refreshOauthPoolAccount(
  env: Env,
  providerId: string,
  uid: string,
  cfg: OAuthDeviceConfig,
  opts?: { onFailure?: (f: TokenRefreshFailure) => void }
): Promise<OAuthPoolAccount | null> {
  const flightKey = runtimeKey(providerId, uid)
  const existing = refreshFlights.get(flightKey)
  if (existing) {
    // 搭同一班机：等它的结果，但把失败原因交给本次调用方自己的 onFailure
    const out = await existing
    if (out.failure) opts?.onFailure?.(out.failure)
    return out.account
  }
  const task = doRefreshOauthPoolAccount(env, providerId, uid, cfg).finally(() => {
    // 只删自己那班（防极端情况下被后来的航班覆盖后误删）
    if (refreshFlights.get(flightKey) === task) refreshFlights.delete(flightKey)
  })
  refreshFlights.set(flightKey, task)
  const out = await task
  if (out.failure) opts?.onFailure?.(out.failure)
  return out.account
}

/**
 * 单飞的实际执行体：读池 → 上游刷新 → 两阶段提交写回。
 * 失败时返回 `{ account: null, failure }`，由 refreshOauthPoolAccount 分发给每个等待者。
 */
async function doRefreshOauthPoolAccount(
  env: Env,
  providerId: string,
  uid: string,
  cfg: OAuthDeviceConfig
): Promise<PoolRefreshOutcome> {
  // 读池只为拿该账号的当前 token 去刷新；**不**把它当作写回依据
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc || !acc.token?.refresh_token) return { account: null }
  const out: { failure?: TokenRefreshFailure } = {}
  const fresh = await refreshBrowserTokenState(env, providerId, cfg, acc.token, out)
  if (!fresh) return { account: null, failure: out.failure }
  const now = Date.now()

  // 提交阶段：重读最新池，只给本账号打补丁。读失败/坏数据时**放弃写回**——
  // 宁可不落盘，也不能用空池覆盖真实账号（那才是真正的数据损失）。
  let merged: OAuthPoolAccount | null = null
  try {
    const raw = await env.KV.get(poolKey(providerId))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    if (!Array.isArray(parsed)) throw new Error('oauth pool is not an array')
    for (const a of parsed as OAuthPool) {
      if (!a || typeof a !== 'object' || a.uid !== uid) continue
      a.token = fresh
      a.updatedAt = now
      merged = a
      break
    }
    // 账号在刷新期间被删除/换号：不复活它，返回刷新结果供调用方本轮继续用
    if (!merged) return { account: { ...acc, token: fresh, updatedAt: now } }
    await writeOauthPool(env, providerId, parsed as OAuthPool)
  } catch {
    // 写回失败：内存里仍返回新 token，本轮请求可用；下一轮会再次刷新
    return { account: { ...acc, token: fresh, updatedAt: now } }
  }
  return { account: merged }
}

/** 冷却账号至 now+ms（清零 errCount 与模型级限流痕迹）。 */
export async function cooldownOauthAccount(
  env: Env,
  providerId: string,
  uid: string,
  ms: number,
  reason: string
): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  acc.state = {
    ...(acc.state || {}),
    until: Date.now() + ms,
    reason,
    errCount: 0,
    // 账号级冷却入口清空模型级冷却表：防上一次 6004 的模型豁免泄漏到本次**账号级**限流上
    // （否则换模型请求会错误绕过本次冷却，对齐 workbuddy2api cooldown.go:38-41）。
    softRateModels: undefined,
    softRateModel: undefined,
    softRateResetAt: undefined,
  }
  await writeOauthPool(env, providerId, pool)
}

/**
 * 429 6004 **模型级**软冷却（对齐 workbuddy2api pool/cooldown.go CooldownSoftForModel）。
 *
 * 核心语义：把该模型的冷却截止写进 `softRateModels[model]`（每模型独立计时），
 * **不写账号级 `until`**——否则账号整体被冷却，请求其他模型也会被拦，
 * 模型级豁免就形同虚设（这正是单槽实现 + 写 until 的组合缺陷）。
 *
 * 收窄规则（对齐源实现 cooldown.go:53-62,68-101）：
 *  - 有模型名且有重置时间（`untilMs` 非零）→ 写该模型的独立冷却表；
 *    重置时间已过（时钟偏移/文案过期）时取**极短冷却**（1ms，等价立即恢复），
 *    但仍记录在表里——与源实现一致，不因"时间已过"退化成账号级冷却；
 *  - 无模型名（reqModel 缺失，无法做模型豁免）→ 退回账号级软冷却并清空模型表。
 *
 * @param untilMs 该模型的冷却截止（epoch ms；调用方已按 soft_rate_max 封顶）
 */
export async function cooldownOauthAccountSoftForModel(
  env: Env,
  providerId: string,
  uid: string,
  model: string,
  untilMs: number,
  reason: string
): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  const now = Date.now()

  // 无模型名 → 无法做模型级豁免，退回账号级软冷却（清空模型表防豁免泄漏）
  if (!model) {
    acc.state = {
      ...st,
      until: now + Math.max(1, untilMs - now),
      reason,
      errCount: 0,
      softRateModels: undefined,
      softRateModel: undefined,
      softRateResetAt: undefined,
    }
    await writeOauthPool(env, providerId, pool)
    return
  }

  // 模型级：只写该模型的独立冷却，不动账号级 until（保留其他模型的可用性）。
  // 重置时间已过 → 1ms 极短冷却（对齐源实现 cooldown.go:78-81）。
  const effectiveUntil = untilMs > now ? untilMs : now + 1
  migrateLegacySoftRate(st)
  const table = { ...(st.softRateModels || {}) }
  table[model] = { until: effectiveUntil, resetAt: untilMs, reason }
  acc.state = {
    ...st,
    // 注意：**不设 until**（账号级保持健康），仅记录模型表
    reason,
    errCount: 0,
    softRateModels: table,
    // 清掉遗留单槽字段，避免与新表并存产生歧义
    softRateModel: undefined,
    softRateResetAt: undefined,
  }
  await writeOauthPool(env, providerId, pool)
}

/**
 * 清除指定模型的独立冷却（BlockModelClear，对齐 workbuddy2api）：
 * 该模型实测成功后立即解除避让，只清 `softRateModels[model]` 条目，不碰账号级冷却。
 * 幂等：无记录时 no-op。用于 11102「后端无此模型」避让之后，上游补上该模型时能即时恢复。
 */
export async function clearOauthAccountModelCooldown(
  env: Env,
  providerId: string,
  uid: string,
  model: string
): Promise<void> {
  if (!model) return
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  if (!st.softRateModels || !st.softRateModels[model]) return
  const table = { ...st.softRateModels }
  delete table[model]
  acc.state = {
    ...st,
    softRateModels: Object.keys(table).length > 0 ? table : undefined,
    softRateModel: undefined,
    softRateResetAt: undefined,
  }
  acc.updatedAt = Date.now()
  await writeOauthPool(env, providerId, pool)
}

/** 硬冷却（余额/权益耗尽）至下一个 CST 04:00（对齐 workbuddy2api CooldownUntilTomorrow4AM，等签到恢复）。 */
export async function cooldownOauthAccountUntilTomorrow4AM(
  env: Env,
  providerId: string,
  uid: string,
  reason: string
): Promise<void> {
  await cooldownOauthAccount(env, providerId, uid, Math.max(60_000, nextDay4AMMs() - Date.now()), reason)
}

/**
 * 记录一次 ErrSessionDead（12153）。
 * 对齐 workbuddy2api state.go NoteSessionDead：连续 3 次才真正永久禁用，
 * 前 1~2 次仅加计数并施加短冷却防惊群重试，避免临时网络闪断/抖动误杀健康账号。
 * 返回 boolean：是否已达到 3 次阈值并真正禁用了该账号。
 */
export async function noteOauthSessionDead(
  env: Env,
  providerId: string,
  uid: string,
  cd?: OAuthCooldownConfig
): Promise<boolean> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return false
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  const fails = (st.sessionDeadFails || 0) + 1
  if (fails >= 3) {
    acc.state = { ...st, disabled: true, reason: 'session dead (12153 3-strikes)', sessionDeadFails: 0 }
    acc.updatedAt = Date.now()
    await writeOauthPool(env, providerId, pool)
    return true
  }
  const softMs = cd?.softMs || 60_000
  acc.state = {
    ...st,
    sessionDeadFails: fails,
    until: Date.now() + softMs,
    reason: `session dead jitter (${fails}/3)`,
  }
  acc.updatedAt = Date.now()
  await writeOauthPool(env, providerId, pool)
  return false
}

/** 清除 12153 连续失败计数（Token 刷新成功 / 请求成功调用，对齐 workbuddy2api ClearSessionDead）。 */
export async function clearOauthSessionDead(env: Env, providerId: string, uid: string): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (acc && acc.state && acc.state.sessionDeadFails) {
    acc.state.sessionDeadFails = 0
    acc.updatedAt = Date.now()
    await writeOauthPool(env, providerId, pool)
  }
}

/** 永久禁用（需重新登录）。 */
export async function disableOauthAccount(env: Env, providerId: string, uid: string, reason: string): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  acc.state = { ...(acc.state || {}), disabled: true, reason }
  await writeOauthPool(env, providerId, pool)
}

/**
 * 记录一次错误；达到阈值自动冷却 errMs。
 * errTotal（累计错误，供三因子成功率因子）随本次既有 KV 写顺带持久化；
 * errCount 语义不变（连续错误计数，成功清零）。
 */
export async function noteOauthError(env: Env, providerId: string, uid: string, cd: OAuthCooldownConfig): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  const errCount = (st.errCount || 0) + 1
  const errTotal = (st.errTotal || 0) + 1
  // 成功率 EMA：错误事件抬高 errorEMA、衰减 successEMA（移植 workbuddy2api 180d807）。
  const rt = touchRuntimeStats(providerId, uid, st.successCount || 0, st.errTotal || 0)
  rt.errorEMA += (1 - rt.errorEMA) * SUCCESS_EMA_ALPHA
  rt.successEMA *= (1 - SUCCESS_EMA_ALPHA)
  if (errCount >= cd.errThreshold) {
    acc.state = { ...st, errCount: 0, errTotal, lastErr: Date.now(), until: Date.now() + cd.errMs, reason: 'consecutive errors' }
  } else {
    acc.state = { ...st, errCount, errTotal, lastErr: Date.now() }
  }
  await writeOauthPool(env, providerId, pool)
}

/**
 * 成功请求记账：成功计数入内存运行态（成功率因子用），并按节流规则落盘 KV——
 *  - 错误→成功转变（errCount>0，既有行为：清零连续错误计数）
 *  - 清零 sessionDeadFails（证明 session 未死）
 *  - 每 SUCCESS_FLUSH_EVERY 次成功摊销一次 KV 写（避免每请求一次写超 KV 配额）
 * 运行态在隔离重启后从 KV 快照种子（touchRuntimeStats 的 seed），误差有限可接受。
 */
const SUCCESS_FLUSH_EVERY = 20

export async function noteOauthSuccess(env: Env, providerId: string, uid: string): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  const rt = touchRuntimeStats(providerId, uid, st.successCount || 0, st.errTotal || 0)
  rt.successCount++
  // 成功率 EMA：成功事件抬高 successEMA、衰减 errorEMA（移植 180d807）。
  rt.successEMA += (1 - rt.successEMA) * SUCCESS_EMA_ALPHA
  rt.errorEMA *= (1 - SUCCESS_EMA_ALPHA)
  const hadErr = (st.errCount || 0) > 0 || (st.sessionDeadFails || 0) > 0
  if (hadErr || rt.successCount % SUCCESS_FLUSH_EVERY === 0) {
    acc.state = {
      ...st,
      errCount: 0,
      sessionDeadFails: 0,
      successCount: rt.successCount,
      lastSuccess: Date.now(),
    }
    await writeOauthPool(env, providerId, pool)
  }
}

/**
 * 签到/额度探测成功后的解冻（对齐 qoder writeQoderQuota 的 unfreeze 语义）。
 *
 * 为什么必须**连自动禁用一起清**（2026-10-18 修）：401/403 判死是不可靠推断——WAF 拦截、
 * 网关瞬时抖动、token 域错配都会给出 401/403，而原实现只有「非禁用」才解冻，于是误判一旦
 * 落进 state.disabled 就再无清除路径：签到明明成功、积分还在涨、同一 token 转发也能用，
 * 账号却永远不参与挑号（面板「已禁用」+ 积分正常，用户看到的正是这个自相矛盾的状态）。
 * 判据从「当前 not disabled」改为「上游真的回过额度」——探测成功 = 凭据有效的最强证据。
 *
 * 与**人工禁用**互不干扰：人工禁用写顶层 enabled=false（面板 isOff 同样认它），本函数不碰
 * enabled —— 被用户手动停掉的账号不会被一次签到偷偷放回来。
 *
 * packages（可选）：本次额度探测拿到的权益包明细（含到期时间）。
 * 传数组即视为**权威快照**并落盘（空数组 = 探测成功但无包，会清掉旧明细）；
 * 传 undefined 保持原明细不动（额度探测失败的路径不会走到这里）。
 * 这份明细是「7 天内到期积分优先」挑号的数据源，故与 credits 同一次 KV 写落盘。
 */
export async function reenableOauthIfCredits(
  env: Env,
  providerId: string,
  uid: string,
  remain: number,
  packages?: PackageInfo[]
): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return
  const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
  acc.state = { ...st, credits: remain }
  if (Array.isArray(packages)) {
    acc.state = { ...acc.state, packages, packagesAt: Date.now() }
  }
  if (remain > 0) {
    // 连自动禁用一起清：探测成功即证明凭据有效（见上方注释），误判的 session dead 不该继续挡号。
    acc.state = { ...acc.state, disabled: false, until: 0, reason: '', errCount: 0, sessionDeadFails: 0 }
  }
  await writeOauthPool(env, providerId, pool)
}

/** 签到时回写昵称：池账号登录时可能未解出 JWT 昵称，签到后补齐供面板展示/对齐。 */
export async function setOauthPoolAccountNickname(env: Env, providerId: string, uid: string, nickname: string): Promise<void> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc || acc.nickname === nickname) return
  acc.nickname = nickname
  await writeOauthPool(env, providerId, pool)
}

/** 删除指定 uid 账号。 */
export async function removeOauthAccount(env: Env, providerId: string, uid: string): Promise<boolean> {
  const pool = await readOauthPool(env, providerId)
  const next = pool.filter((a) => a.uid !== uid)
  if (next.length === pool.length) return false
  await writeOauthPool(env, providerId, next)
  return true
}

/**
 * 人工启用/禁用池账号（面板「禁用/启用」按钮，WorkBuddy 与 Qoder 共用端点）。
 *
 * 为什么用顶层 `enabled`，而不是复用 `state.disabled`：
 *  - `enabled=false` 是**人工决定**：任何自动路径（签到解冻、noteOauthSuccess、登录 upsert、token
 *    刷新）都不写它，所以「我自己停掉的号」不会因为上游偶然一次成功被偷偷放回来；
 *  - `state.disabled` 是**自动判死**（401/403 误判、12153 三次），可被签到成功解冻。
 * 两者正交，挑号与全冷却兜底都按 `enabled === false` 排除（isOauthAccountHealthy /
 * pickEarliestCoolingFallback），因此禁用后立刻不再被选中，无需另加过滤条件。
 *
 * 「启用」时顺带清自动禁用与冷却（对齐 deepseek unpark / trae「解除停用」语义）：用户点启用
 * 就是在断言该号现在可用，只翻 enabled 而留着 disabled/reason 会让按钮看起来没生效
 * （面板 isOff = disabled || enabled===false，仍显示「已禁用」）。
 *
 * @returns 账号是否存在（不存在 → false，端点据此回 404）
 */
export async function setOauthAccountEnabled(env: Env, providerId: string, uid: string, enabled: boolean): Promise<boolean> {
  const pool = await readOauthPool(env, providerId)
  const acc = pool.find((a) => a.uid === uid)
  if (!acc) return false
  acc.enabled = enabled
  if (enabled) {
    const st = acc.state || { credits: 0, disabled: false, until: 0, errCount: 0 }
    acc.state = { ...st, disabled: false, until: 0, reason: '', errCount: 0, sessionDeadFails: 0 }
  }
  acc.updatedAt = Date.now()
  await writeOauthPool(env, providerId, pool)
  return true
}

/** 对外状态列表（脱敏，不含 token/cookie），供面板与 API 展示。 */
export async function listOauthPoolStatus(env: Env, providerId: string): Promise<Array<Record<string, unknown>>> {
  const pool = await readOauthPool(env, providerId)
  const now = Date.now()
  return pool.map((a) => ({
    uid: a.uid,
    // 昵称以 token 内 JWT 为**权威来源**：登录时不解昵称、或历史版本把 UTF-8 昵称
    // 按 Latin-1 写坏（å¦¹ / å¿«å¿«ä¹ä¹）时，面板仍显示正确值——不必重新登录或重新添加账号。
    // token 缺失/非 JWT 才回落池内存储值（签到时已回写的兜底路径）。
    nickname: parseJwtClaims(a.token?.access_token || '').nickname || a.nickname || '',
    enabled: a.enabled !== false,
    credits: a.state?.credits ?? 0,
    // 权益包明细 + 探测时刻：「7 天内到期优先」挑号的可见依据（面板/排查据此解释"为何选这个号"）
    packages: a.state?.packages,
    packagesAt: a.state?.packagesAt,
    cooling: !!(a.state?.until && a.state.until > now),
    until: a.state?.until ?? 0,
    // 剩余时长（服务端算，客户端只画）：面板据此写「冷却至 …（剩 8m）」，
    // 并据此决定「到点重取一次」的时刻——不让客户端自己算时间，避免两端口径分叉。
    remainingMs: a.state?.until && a.state.until > now ? a.state.until - now : 0,
    remainingText: a.state?.until && a.state.until > now ? formatRemaining(a.state.until - now) : '',
    reason: a.state?.reason || '',
    disabled: a.state?.disabled === true,
    errCount: a.state?.errCount || 0,
    expiresAt: a.token?.expires_at ?? 0,
    updatedAt: a.updatedAt,
    // 三因子加权观测字段（纯增量）：累计成功/错误 + 最近被选中时刻（运行态内存值，重启归零）
    successCount: pickRuntime.get(runtimeKey(providerId, a.uid))?.successCount ?? a.state?.successCount ?? 0,
    errTotal: a.state?.errTotal || 0,
    lastUsed: pickRuntime.get(runtimeKey(providerId, a.uid))?.lastUsed ?? 0,
    // 6004 模型级限流隔离观测字段（多模型表：透出全部未过期条目，供面板展示"哪些模型还在限额"）
    modelCooldowns: listModelCooldowns(a.state, now),
    // 成本台账（移植 2493532）：本账号在该 provider 下的实测扣费观测（TTL 内）。
    // 面板据此解释"为何总选这个号"——成本分层择优的可见依据。
    modelCosts: listOauthModelCosts(now, providerId).filter((r) => r.uid === a.uid),
    tokenMask: a.token?.access_token ? `${a.token.access_token.slice(0, 8)}••••${a.token.access_token.slice(-6)}` : '',
  }))
}

/**
 * 503 归因：一个号都没真正请求过时，逐账号说明它为何被挑号排除。
 *
 * 为什么必须有：面板的「无冷却」只读账号级 `until`，而挑号还会因**模型级 6004 冷却**、
 * 在途占满、硬冷却（余额）排除账号——三者在面板上都可能是绿色，线上却整池不可用。
 * 2026-12-15 现场：国际版两个号被 11140 禁用 + 唯一可用号正处模型冷却 → 503 只说
 * "no healthy account (cooling/disabled)"，排查全指向账号状态。把真实排除原因写进错误体，
 * 下次复现直接自证。
 */
export async function describeOauthPoolUnavailable(
  env: Env,
  providerId: string,
  opts?: { reqModel?: string; isInFlightFull?: (uid: string, account?: OAuthPoolAccount) => boolean },
): Promise<string> {
  const pool = await readOauthPool(env, providerId)
  if (pool.length === 0) return 'pool empty（池内没有任何账号）'
  const now = Date.now()
  const reasons: string[] = []
  for (const a of pool) {
    if (!a) continue
    const uid = a.uid || '?'
    if (a.enabled === false) { reasons.push(`${uid}: 已禁用`); continue }
    if (a.state?.disabled) { reasons.push(`${uid}: 自动判死(${a.state.reason || 'unknown'})`); continue }
    const accountUntil = a.state?.until || 0
    if (accountUntil > now) {
      reasons.push(`${uid}: 账号冷却 ${formatRemaining(accountUntil - now)}(${a.state?.reason || ''})`)
      continue
    }
    const modelUntil = modelCooldownUntil(a.state, now, opts?.reqModel)
    if (modelUntil > 0) {
      reasons.push(`${uid}: 模型冷却 ${formatRemaining(modelUntil - now)}(${opts?.reqModel})`)
      continue
    }
    if (opts?.isInFlightFull?.(uid, a)) { reasons.push(`${uid}: 在途占满`); continue }
    reasons.push(`${uid}: 挑号时未选中（异常，请报告）`)
  }
  return `pool=${pool.length} 可用=0 → ` + reasons.join('; ')
}
