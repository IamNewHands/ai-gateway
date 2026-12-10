import { describe, it, expect, beforeEach } from 'vitest'
import {
  noteRestrictionWave,
  isRestrictionWavePaused,
  restrictionWaveSnapshot,
  clearRestrictionWave,
  __resetRestrictionWaveForTests,
  RESTRICTION_WAVE_WINDOW_MS,
  RESTRICTION_WAVE_PAUSE_MS,
  RESTRICTION_WAVE_THRESHOLD,
} from './workbuddy-restriction-wave'
import type { Env } from './types'

const PID = 'wb-wave-test'

function makeEnv() {
  const store = new Map<string, string>()
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => { store.set(k, v) },
    delete: async (k: string) => { store.delete(k) },
    list: async () => ({ keys: [], list_complete: true, cursor: '' }),
  }
  return { env: { KV: kv, GATEWAY_KV: kv } as unknown as Env, store }
}

beforeEach(async () => {
  const { env } = makeEnv()
  await __resetRestrictionWaveForTests(env, PID)
})

describe('风控波暂停：15 分钟内同域 2 个号被判 11140 → 暂停该域 30 分钟', () => {
  it('单个账号命中不触发暂停（阈值是"不同账号数"，不是命中次数）', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    const triggered = await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    expect(triggered).toBe(false)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now)).toBe(false)
  })

  it('同一账号连续命中 3 次仍不触发（重复命中只记一次）', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now + 1000)
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now + 2000)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now + 3000)).toBe(false)
    const snap = await restrictionWaveSnapshot(env, PID, 'cn', now + 3000)
    expect(snap.hits).toBe(1)
    expect(snap.paused).toBe(false)
  })

  it('两个不同账号在窗口内命中 → 触发暂停，且只在本次触发时返回 true', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    expect(await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)).toBe(false)
    expect(await noteRestrictionWave(env, PID, 'cn', 'uid-b', now + 1000)).toBe(true)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now + 2000)).toBe(true)
    // 已在暂停中，再来第三个号不应重复报"刚触发"
    expect(await noteRestrictionWave(env, PID, 'cn', 'uid-c', now + 3000)).toBe(false)
  })

  it('暂停时长 30 分钟，到期自动恢复（不写任何账号的 enabled/disabled）', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    await noteRestrictionWave(env, PID, 'cn', 'uid-b', now)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now + RESTRICTION_WAVE_PAUSE_MS - 1000)).toBe(true)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now + RESTRICTION_WAVE_PAUSE_MS + 1)).toBe(false)
  })

  it('两域独立：国内版被暂停不影响国际版', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    await noteRestrictionWave(env, PID, 'cn', 'uid-b', now)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now)).toBe(true)
    expect(await isRestrictionWavePaused(env, PID, 'global', now)).toBe(false)
  })

  it('窗口外的旧命中被清理，不参与计数（惰性 TTL）', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    // 第二个号在窗口过期之后才命中 → 第一个已过期，只有 1 个在窗口内
    const late = now + RESTRICTION_WAVE_WINDOW_MS + 1000
    expect(await noteRestrictionWave(env, PID, 'cn', 'uid-b', late)).toBe(false)
    const snap = await restrictionWaveSnapshot(env, PID, 'cn', late)
    expect(snap.hits).toBe(1)
    expect(snap.paused).toBe(false)
  })

  it('人工解除暂停后立即恢复挑号', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    await noteRestrictionWave(env, PID, 'cn', 'uid-b', now)
    expect(await isRestrictionWavePaused(env, PID, 'cn', now)).toBe(true)
    await clearRestrictionWave(env, PID, 'cn')
    expect(await isRestrictionWavePaused(env, PID, 'cn', now)).toBe(false)
  })

  it('快照透出剩余时长与可读原因（面板/日志用）', async () => {
    const { env } = makeEnv()
    const now = Date.now()
    await noteRestrictionWave(env, PID, 'cn', 'uid-a', now)
    await noteRestrictionWave(env, PID, 'cn', 'uid-b', now)
    const snap = await restrictionWaveSnapshot(env, PID, 'cn', now + 60_000)
    expect(snap.paused).toBe(true)
    expect(snap.remainingMs).toBe(RESTRICTION_WAVE_PAUSE_MS - 60_000)
    expect(snap.reason).toContain('11140')
    expect(snap.reason).toContain('cn')
  })

  it('KV 不可读/损坏 → 当作无风控波（不因存储故障瘫痪整池）', async () => {
    const env = { KV: { get: async () => { throw new Error('kv down') }, put: async () => {}, delete: async () => {} } } as unknown as Env
    expect(await isRestrictionWavePaused(env, PID, 'cn')).toBe(false)
    expect(await noteRestrictionWave(env, PID, 'cn', 'uid-a')).toBe(false)
  })

  it('阈值与时长常量与文档一致（15 分钟 / 2 个号 / 30 分钟）', () => {
    expect(RESTRICTION_WAVE_WINDOW_MS).toBe(15 * 60 * 1000)
    expect(RESTRICTION_WAVE_THRESHOLD).toBe(2)
    expect(RESTRICTION_WAVE_PAUSE_MS).toBe(30 * 60 * 1000)
  })
})
