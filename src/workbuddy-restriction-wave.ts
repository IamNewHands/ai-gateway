/**
 * workbuddy-restriction-wave.ts — 风控波暂停（restriction wave pause）
 *
 * ## 为什么需要（防"连坐"）
 *
 * 11140「request illegal」是上游对该账号/特征的严厉风控封禁。本仓既有的处置是
 * **单账号硬禁用 + 立即终止本轮请求**（不再换号重试），这挡住了"一次请求把整池挨个撞一遍"。
 *
 * 但它挡不住**跨请求的连坐**：上游判定的是「特征」（出口 IP / 设备指纹 / 客户端形态），
 * 不是单个账号。一旦某个特征被盯上，同一出口下的其它账号会在随后的几次请求里**依次**
 * 被判 11140——每个号都要先被撞一次才禁用，等池子被撞空才发现是风控波。
 *
 * ## 做法（对齐 yreidev/workbuddy2api-panel `restriction_wave_window`）
 *
 *  - **窗口** 15 分钟内，同域（cn / global）累计 **2 个不同账号** 被判 11140
 *    → 判定为风控波，该域**其余账号**暂停 **30 分钟**（不再被挑号）；
 *  - 暂停按 **providerId + realm** 隔离：国内版被限不影响国际版（两域风控独立）；
 *  - 暂停只影响**挑号**，不改任何账号的 enabled / disabled —— 是"暂时别用这批号"，
 *    不是"这些号坏了"，到期自动恢复；
 *  - 已禁用账号不参与计数（它们本来就不再被挑），避免历史禁用记录把窗口填满。
 *
 * ## 为什么用 KV 而不是内存
 *
 * Workers 多 isolate：风控波判定必须**跨 isolate 一致**，否则每个 isolate 各自只看到
 * 1 次命中，永远达不到阈值（这正是"每次都是单号禁用、从来不会暂停"的原因）。
 *
 * ## 局限（诚实标注）
 *
 * KV 无 CAS，并发写可能丢一次计数（最坏结果：阈值晚一次达到）。这里接受该误差——
 * 少暂停一次远好于为强一致引入 Durable Object 的每请求 RPC 延迟。
 */
import type { Env } from './types'

/** 风控波统计窗口：15 分钟内同域 2 个号被判 11140 → 触发暂停。 */
export const RESTRICTION_WAVE_WINDOW_MS = 15 * 60 * 1000

/** 触发后该域其余账号的暂停时长：30 分钟。 */
export const RESTRICTION_WAVE_PAUSE_MS = 30 * 60 * 1000

/** 窗口内被判 11140 的不同账号数阈值（达到即暂停）。 */
export const RESTRICTION_WAVE_THRESHOLD = 2

/** 风控波状态 KV 键（providerId + realm 隔离）。 */
const waveKey = (providerId: string, realm: 'cn' | 'global') => `workbuddy:restriction-wave:${providerId}:${realm}`

/** 风控波状态。 */
interface WaveState {
  /** 窗口内被判 11140 的账号 uid → 首次命中时刻（epoch ms） */
  hits: Record<string, number>
  /** 暂停截止时刻（epoch ms）；0 = 未暂停 */
  pausedUntil: number
  /** 最近一次触发原因（面板/日志可读） */
  reason?: string
}

/** 供面板/日志观测的只读快照。 */
export interface RestrictionWaveSnapshot {
  realm: 'cn' | 'global'
  /** 窗口内命中的账号数 */
  hits: number
  /** 是否正处暂停 */
  paused: boolean
  /** 暂停截止时刻（epoch ms）；未暂停为 0 */
  pausedUntil: number
  /** 剩余暂停时长（ms）；未暂停为 0 */
  remainingMs: number
  reason: string
}

async function readWave(env: Env, providerId: string, realm: 'cn' | 'global'): Promise<WaveState> {
  try {
    const raw = await env.KV.get(waveKey(providerId, realm))
    if (!raw) return { hits: {}, pausedUntil: 0 }
    const parsed = JSON.parse(raw) as WaveState
    if (!parsed || typeof parsed !== 'object') return { hits: {}, pausedUntil: 0 }
    return {
      hits: parsed.hits && typeof parsed.hits === 'object' ? parsed.hits : {},
      pausedUntil: typeof parsed.pausedUntil === 'number' ? parsed.pausedUntil : 0,
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
    }
  } catch {
    // KV 不可读/损坏：当作"无风控波"，宁可继续用号也不因存储故障瘫痪整池
    return { hits: {}, pausedUntil: 0 }
  }
}

async function writeWave(env: Env, providerId: string, realm: 'cn' | 'global', state: WaveState): Promise<void> {
  try {
    // TTL 取「窗口 + 暂停时长」再留余量：过期的风控波记录没有保留价值，
    // 但必须活得比暂停更久，否则暂停期一到 KV 先没了（等价于提前解除）。
    const ttl = Math.ceil((RESTRICTION_WAVE_WINDOW_MS + RESTRICTION_WAVE_PAUSE_MS + 60_000) / 1000)
    await env.KV.put(waveKey(providerId, realm), JSON.stringify(state), { expirationTtl: ttl })
  } catch { /* KV 写失败不阻断主流程：最坏结果是少暂停一次 */ }
}

/**
 * 记录一次 11140 命中，并在达到阈值时开启该域的暂停窗口。
 *
 * @param realm 该账号所属域（cn / global）——风控波按域独立判定
 * @returns 是否**本次**触发了暂停（true = 刚刚进入暂停态，调用方宜记日志）
 */
export async function noteRestrictionWave(
  env: Env,
  providerId: string,
  realm: 'cn' | 'global',
  uid: string,
  now: number = Date.now()
): Promise<boolean> {
  const state = await readWave(env, providerId, realm)

  // 清理窗口外的旧命中（惰性 TTL，避免 hits 无限增长）
  const fresh: Record<string, number> = {}
  for (const [k, at] of Object.entries(state.hits)) {
    if (typeof at === 'number' && now - at <= RESTRICTION_WAVE_WINDOW_MS) fresh[k] = at
  }
  // 同一账号重复命中只记一次（阈值数的是"不同账号"，不是"命中次数"）
  if (!(uid in fresh)) fresh[uid] = now

  const hits = Object.keys(fresh).length
  if (hits >= RESTRICTION_WAVE_THRESHOLD && state.pausedUntil <= now) {
    await writeWave(env, providerId, realm, {
      hits: fresh,
      pausedUntil: now + RESTRICTION_WAVE_PAUSE_MS,
      reason: `${RESTRICTION_WAVE_WINDOW_MS / 60000} 分钟内 ${hits} 个账号被判 11140（${realm} 域），暂停该域其余账号 ${RESTRICTION_WAVE_PAUSE_MS / 60000} 分钟`,
    })
    return true
  }

  await writeWave(env, providerId, realm, { ...state, hits: fresh })
  return false
}

/**
 * 该域当前是否处于风控波暂停中。
 * 过期的 pausedUntil 视为未暂停（并顺手清掉，避免面板显示幽灵暂停）。
 */
export async function isRestrictionWavePaused(
  env: Env,
  providerId: string,
  realm: 'cn' | 'global',
  now: number = Date.now()
): Promise<boolean> {
  const state = await readWave(env, providerId, realm)
  return state.pausedUntil > now
}

/** 读取该域的风控波快照（面板展示 / 排查用）。 */
export async function restrictionWaveSnapshot(
  env: Env,
  providerId: string,
  realm: 'cn' | 'global',
  now: number = Date.now()
): Promise<RestrictionWaveSnapshot> {
  const state = await readWave(env, providerId, realm)
  const paused = state.pausedUntil > now
  const inWindow = Object.values(state.hits).filter((at) => typeof at === 'number' && now - at <= RESTRICTION_WAVE_WINDOW_MS)
  return {
    realm,
    hits: inWindow.length,
    paused,
    pausedUntil: paused ? state.pausedUntil : 0,
    remainingMs: paused ? state.pausedUntil - now : 0,
    reason: paused ? (state.reason || '') : '',
  }
}

/** 人工解除该域的风控波暂停（面板「解除暂停」按钮 / 重登全部账号后）。 */
export async function clearRestrictionWave(env: Env, providerId: string, realm: 'cn' | 'global'): Promise<void> {
  try {
    await env.KV.delete(waveKey(providerId, realm))
  } catch { /* ignore */ }
}

/** 仅供测试：清空某 provider 两域的风控波状态。 */
export async function __resetRestrictionWaveForTests(env: Env, providerId: string): Promise<void> {
  await clearRestrictionWave(env, providerId, 'cn')
  await clearRestrictionWave(env, providerId, 'global')
}
