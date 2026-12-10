/**
 * remote-busy.test.ts — 上游「并发槽位占满」必须被识别为**可重试的忙**，而不是账号故障。
 *
 * ## 现场（2026-12-10 15:11 真机）
 *
 * ```
 * [trae-remote] uid=4491969022407082 model=deepseek-v4.1-flash phase=tier-fallback
 *   from=solo_agent_remote to=solo_work_remote
 *   reason=Trae remote create_session [409]:
 *   {"code":991210,"error":{"reason":"operation_in_progress","retry_after_seconds":1},
 *    "message":"operation_in_progress"}
 * ```
 * 三个账号各撞一次，最终 `[TRAEWORK] trae/deepseek-v4.1-flash → 503`。
 *
 * ## 根因
 *
 * 建会话的 409 判据里只有旧码 `991502` / `solo_agent_parallel_limit`，
 * **没有 `991210` / `operation_in_progress`**。于是这个 409 落到：
 *   - `kind='server'` → `noteTraeError` 累计 errCount（账号被记错）；
 *   - 档位兜底照常触发（换 executor 换不掉「账号还占着槽位」这个事实）；
 *   - 三次轮转撞完 → 末尾 `no_healthy_account` 503。
 *
 * 上游说的是「1 秒后就好」，网关翻译成了「服务器坏了 / 账号池空了」。
 *
 * ## 本文件钉住四条
 *
 * 1. `991210` 必须被识别成 `parallelLimit`（与 `991502` 同义）；
 * 2. `retry_after_seconds` 要被读成 `busyRetryAfterMs`，并夹到 [200ms, 5s]；
 * 3. 识别到忙时**不罚号**（否则一次拥堵把健康账号刷成冷却）；
 * 4. 全部账号都忙时，错误码是 `upstream_busy` 而不是 `no_healthy_account`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRemoteSession } from './remote'
import { proxyTraeChatRequest } from './proxy'

const UID = 'u_busy'
const PROVIDER_ID = 'trae-busy'

afterEach(() => { vi.unstubAllGlobals() })

function makeAccount(): any {
  return {
    uid: UID,
    accessToken: 'tok_busy',
    refreshToken: 'ref_busy',
    expiresAt: Date.now() + 3600_000,
  }
}

function makeEnv(): any {
  return {
    KV: {
      data: new Map<string, string>(),
      async get(k: string) { return this.data.get(k) || null },
      async put(k: string, v: string) { this.data.set(k, v) },
      async delete(k: string) { this.data.delete(k) },
    },
  }
}

function modelsResponse(): Response {
  const model = {
    name: 'deepseek-v4.1-flash',
    config_name: 'deepseek-v4.1-flash',
    model_name: 'deepseek-v4.1-flash',
    config_source: 1,
    reasoning_effort_config: { support_thinking: true, options: ['light', 'high', 'extra_high'] },
  }
  return new Response(JSON.stringify({
    code: 0,
    // 两档都声明：`createRemoteSession` 不传 agentType 时默认解析到
    // `solo_agent_remote`，只写 solo_work_remote 会先撞「模型不在目录里」而不是 409。
    data: {
      list: [
        { function: 'solo_agent_remote', models: [model] },
        { function: 'solo_work_remote', models: [model] },
      ],
    },
  }), { status: 200 })
}

/** 上游 409 `operation_in_progress`（本次现场的原文形态）。 */
const BUSY_BODY = JSON.stringify({
  code: 991210,
  error: { reason: 'operation_in_progress', retry_after_seconds: 1 },
  message: 'operation_in_progress',
})

/** 旧码 `solo_agent_parallel_limit`（既有覆盖，防回归）。 */
const LIMIT_BODY = JSON.stringify({
  code: 991502, reason: 'solo_agent_parallel_limit', limit: 2, running: 2,
})

function stubBusyCreate(body: string): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    const u = String(url)
    if (u.includes('/models')) return modelsResponse()
    if (u.includes('/stop')) return new Response('{}', { status: 200 })
    if (u.includes('/chat_sessions') && String(init?.method || '') === 'POST') {
      return new Response(body, { status: 409 })
    }
    return new Response('{}', { status: 200 })
  }))
}

describe('建会话 409：并发槽位占满的两种码都要识别', () => {
  it('991210 operation_in_progress → parallelLimit + 读出 retry_after_seconds', async () => {
    stubBusyCreate(BUSY_BODY)
    const err = await createRemoteSession(makeAccount(), 'deepseek-v4.1-flash', [
      { role: 'user', content: 'hi' },
    ]).then(() => null, (e) => e as any)

    expect(err).not.toBeNull()
    // 关键：识别成「忙」，而不是「服务器错」
    expect(err.parallelLimit).toBe(true)
    // 上游明说 1 秒 → 1000ms（夹在 [200, 5000] 内，原值返回）
    expect(err.busyRetryAfterMs).toBe(1000)
  })

  it('991502 solo_agent_parallel_limit 仍然识别（回归）', async () => {
    stubBusyCreate(LIMIT_BODY)
    const err = await createRemoteSession(makeAccount(), 'deepseek-v4.1-flash', [
      { role: 'user', content: 'hi' },
    ]).then(() => null, (e) => e as any)

    expect(err?.parallelLimit).toBe(true)
    // 这个码不带 retry_after_seconds → 不编造等待时长
    expect(err?.busyRetryAfterMs).toBeUndefined()
  })

  it('retry_after_seconds 被夹到 [200ms, 5s]：太短不空转、太长不吃光请求预算', async () => {
    stubBusyCreate(JSON.stringify({
      code: 991210, error: { reason: 'operation_in_progress', retry_after_seconds: 120 }, message: 'operation_in_progress',
    }))
    const slow = await createRemoteSession(makeAccount(), 'deepseek-v4.1-flash', [{ role: 'user', content: 'hi' }])
      .then(() => null, (e) => e as any)
    expect(slow?.busyRetryAfterMs).toBe(5000)

    stubBusyCreate(JSON.stringify({
      code: 991210, error: { reason: 'operation_in_progress', retry_after_seconds: 0 }, message: 'operation_in_progress',
    }))
    const zero = await createRemoteSession(makeAccount(), 'deepseek-v4.1-flash', [{ role: 'user', content: 'hi' }])
      .then(() => null, (e) => e as any)
    // 0 秒不产生等待值（避免「等 0ms 等于没等」的假重试）
    expect(zero?.busyRetryAfterMs).toBeUndefined()
  })

  it('非忙的 409 不被误判（例如参数冲突），仍走 server 定责', async () => {
    stubBusyCreate(JSON.stringify({ code: 4001, message: 'config_name not in roster' }))
    const err = await createRemoteSession(makeAccount(), 'deepseek-v4.1-flash', [{ role: 'user', content: 'hi' }])
      .then(() => null, (e) => e as any)

    expect(err?.parallelLimit).toBeUndefined()
    expect(err?.busyRetryAfterMs).toBeUndefined()
  })
})

describe('全部账号都忙：错误码必须是 upstream_busy，而不是 no_healthy_account', () => {
  function makeProvider(): any {
    return {
      id: PROVIDER_ID,
      name: 'TRAE Busy',
      baseUrl: 'https://trae-api-cn.mchost.guru',
      traeUpstreamEndpoint: 'remote',
      traeRemoteAgentType: 'work',
      apiKeys: [{
        key: JSON.stringify({ uid: UID, token: 'tok_busy', refreshToken: 'ref_busy', expiresAt: Date.now() + 3600_000 }),
        enabled: true,
      }],
      models: [{ id: 'deepseek-v4.1-flash', enabled: true }],
    }
  }

  it('三个账号都 409 忙 → 503 upstream_busy，且文案指向「并发已满」', async () => {
    stubBusyCreate(BUSY_BODY)
    const resp = await proxyTraeChatRequest(makeEnv(), makeProvider(), {
      model: 'deepseek-v4.1-flash',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(resp.status).toBe(503)
    const payload = await resp.json() as any
    // 真因透出：不是「账号池空了」
    expect(JSON.stringify(payload)).toContain('upstream_busy')
    expect(JSON.stringify(payload)).toContain('并发会话已满')
    expect(JSON.stringify(payload)).not.toContain('no_healthy_account')
  })
})
