import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  fetchCheckinActivityStatus,
  CHECKIN_ACTIVITY_WARN_MS,
} from './workbuddy-billing'
import { formatCstWallClock } from './credit-expiry'

const originalFetch = globalThis.fetch

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => { vi.restoreAllMocks() })
afterEach(() => { globalThis.fetch = originalFetch })

describe('fetchCheckinActivityStatus：签到活动（season）到期读取', () => {
  it('读 end_time（CST 墙钟）→ endAt/remainingMs 正确', async () => {
    const endAt = Date.now() + 21 * 24 * 60 * 60 * 1000
    globalThis.fetch = vi.fn(async () => jsonResp({
      code: 0, msg: 'ok', data: { end_time: formatCstWallClock(endAt), state: 'active' },
    })) as unknown as typeof fetch

    const r = await fetchCheckinActivityStatus('tok', 'cn')
    expect(r).not.toBeNull()
    expect(r!.state).toBe('active')
    // CST 墙钟串只有秒精度，允许 1s 误差
    expect(Math.abs(r!.endAt - endAt)).toBeLessThan(2000)
    expect(r!.remainingMs).toBeGreaterThan(20 * 24 * 60 * 60 * 1000)
  })

  it('兼容 endTime / activity_end_time 三种字段写法', async () => {
    const endAt = Date.now() + 5 * 24 * 60 * 60 * 1000
    for (const key of ['end_time', 'endTime', 'activity_end_time']) {
      globalThis.fetch = vi.fn(async () => jsonResp({
        code: 0, msg: 'ok', data: { [key]: formatCstWallClock(endAt) },
      })) as unknown as typeof fetch
      const r = await fetchCheckinActivityStatus('tok', 'cn')
      expect(r!.endAt, `字段 ${key} 未被识别`).toBeGreaterThan(0)
    }
  })

  it('已过期 → remainingMs 为 0（不返回负数）', async () => {
    const past = Date.now() - 24 * 60 * 60 * 1000
    globalThis.fetch = vi.fn(async () => jsonResp({
      code: 0, msg: 'ok', data: { end_time: formatCstWallClock(past) },
    })) as unknown as typeof fetch
    const r = await fetchCheckinActivityStatus('tok', 'cn')
    expect(r!.remainingMs).toBe(0)
  })

  it('上游未下发 end_time → endAt 为 0（语义 = 未知，不编造日期）', async () => {
    globalThis.fetch = vi.fn(async () => jsonResp({ code: 0, msg: 'ok', data: {} })) as unknown as typeof fetch
    const r = await fetchCheckinActivityStatus('tok', 'cn')
    expect(r!.endAt).toBe(0)
  })

  it('查询失败不抛错（预警信息不是签到前置条件）', async () => {
    globalThis.fetch = vi.fn(async () => new Response('boom', { status: 500 })) as unknown as typeof fetch
    await expect(fetchCheckinActivityStatus('tok', 'cn')).resolves.toBeNull()
  })

  it('网络异常同样返回 null 而非抛出', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('network down') }) as unknown as typeof fetch
    await expect(fetchCheckinActivityStatus('tok', 'cn')).resolves.toBeNull()
  })

  it('预警阈值 7 天', () => {
    expect(CHECKIN_ACTIVITY_WARN_MS).toBe(7 * 24 * 60 * 60 * 1000)
  })
})
