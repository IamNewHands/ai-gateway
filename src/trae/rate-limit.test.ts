import { describe, it, expect } from 'vitest'
import { classifyTraeError, isTraeRateLimitError } from './upstream'
import { readTraePool } from './pool'
import { proxyTraeChatRequest, testTraeModel, testTraeCredential } from './proxy'

/**
 * 回归用例：TRAE SOLO 4011 限流（2026-12-18）。
 *
 * 现场：同一账号（面板显示 2781 积分）反复出现
 *   [trae-stream] provider=trae uid=63126985554140 model=deepseek-v4.1-flash
 *   end=complete duration=0s connect=1362ms errCode=4011
 *   errMsg=We're sorry, your requests have exceeded the rate limit. Please wait and try again later.
 *
 * 两处缺口（本次修复）：
 *  1. 4011 / 3004 没被判为限流 → 落进 noteTraeError 通用累计，而不是 softMs 短冷却；
 *  2. 流式路径在「建连成功」就 noteTraeSuccess 清零 errCount，随后流内 error 才 +1 →
 *     errCount 永远在 0↔1 震荡，连续限流永远到不了冷却阈值。
 */

const UID = 'u_rate_limit'

function makeEnv(): any {
  return {
    KV: {
      data: new Map<string, string>(),
      async get(key: string) { return this.data.get(key) || null },
      async put(key: string, val: string) { this.data.set(key, val) },
      async delete(key: string) { this.data.delete(key) },
    },
  }
}

function makeProvider(id: string): any {
  return {
    id,
    name: 'TRAE rate limit',
    type: 'trae',
    apiKeys: [{
      key: JSON.stringify({
        uid: UID,
        token: 'tok_rate_limit',
        refreshToken: 'ref_rate_limit',
        expiresAt: Date.now() + 3600_000,
      }),
      enabled: true,
    }],
  }
}

/** 轮询等待账号池落盘（applyStreamError / noteTraeSuccess 是 fire-and-forget 的 void 调用）。 */
async function waitForPool(env: any, pid: string, pred: (st: any) => boolean): Promise<any> {
  let st: any = undefined
  for (let i = 0; i < 60; i++) {
    const pool = await readTraePool(env, pid)
    st = pool[UID]
    if (st && pred(st)) return st
    await new Promise((r) => setTimeout(r, 5))
  }
  return st
}

function soloSse(error: Record<string, unknown>): string {
  return `event: error\ndata: ${JSON.stringify(error)}\n\n`
}

const SUCCESS_SSE = 'event: output\ndata: {"response":"你好"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n'

/** 让 SOLO 端点返回指定 SSE（HTTP 200），其余端点 404。 */
async function withSoloSse<T>(sse: () => string, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    if (String(input).includes('/api/agent/v3/llm_utils_chat')) {
      return new Response(sse(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response('nope', { status: 404 })
  }) as unknown as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

async function streamOnce(env: any, provider: any): Promise<Response> {
  const resp = await proxyTraeChatRequest(env, provider, {
    model: 'glm-5.2',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  })
  // 必须把流读干净：流内 error 是在读体过程中触发 applyStreamError 的
  await resp.text()
  return resp
}

describe('isTraeRateLimitError：账号×通道限流判据', () => {
  it('业务码 4011 / 3004 / 429 命中（数字与数字字符串）', () => {
    expect(isTraeRateLimitError(4011, '')).toBe(true)
    expect(isTraeRateLimitError('4011', '')).toBe(true)
    expect(isTraeRateLimitError(3004, '')).toBe(true)
    expect(isTraeRateLimitError('3004', '')).toBe(true)
    expect(isTraeRateLimitError(429, '')).toBe(true)
  })

  it('只有文案没有码时按上游原文命中（大小写不敏感）', () => {
    expect(isTraeRateLimitError(0, "We're sorry, your requests have exceeded the rate limit. Please wait and try again later.")).toBe(true)
    expect(isTraeRateLimitError(0, 'Rate limit exceeded')).toBe(true)
    expect(isTraeRateLimitError(0, 'too many requests')).toBe(true)
  })

  it('错误体里的业务码也命中（HTTP 错误路径把原始 body 放进 msg）', () => {
    expect(isTraeRateLimitError(0, '{"code":4011,"message":"busy"}')).toBe(true)
    expect(isTraeRateLimitError(0, '{"code":"3004","message":"busy"}')).toBe(true)
  })

  it('不误判：4008 额度耗尽 / 1005 / 请求侧参数错 / 空文案都不算限流', () => {
    expect(isTraeRateLimitError(4008, 'requests have exceeded the quota')).toBe(false)
    expect(isTraeRateLimitError(1005, 'plan limit')).toBe(false)
    expect(isTraeRateLimitError(4027, 'invalid_parameter_error')).toBe(false)
    expect(isTraeRateLimitError(0, 'model is busy')).toBe(false)
    expect(isTraeRateLimitError(0, '')).toBe(false)
  })
})

describe('classifyTraeError：HTTP 错误体里的限流业务码 → soft_rate', () => {
  it('{"code":4011} / {"code":3004} → soft_rate', () => {
    expect(classifyTraeError(400, '{"code":4011,"message":"We\'re sorry, your requests have exceeded the rate limit."}')).toBe('soft_rate')
    expect(classifyTraeError(400, '{"code":3004,"message":"capacity"}')).toBe('soft_rate')
    expect(classifyTraeError(429, '')).toBe('soft_rate')
  })

  it('既有分类不变：4008 → plan_limit、4027 → client_params、无关 4xx → client', () => {
    expect(classifyTraeError(400, '{"code":4008,"message":"exceeded the quota"}')).toBe('plan_limit')
    expect(classifyTraeError(400, '{"code":4027,"message":"invalid_parameter_error"}')).toBe('client_params')
    expect(classifyTraeError(400, '{"code":400,"message":"unknown_field"}')).toBe('client')
    // 收窄判据：HTTP 错误体的自由文本不据文案改判账号限流
    expect(classifyTraeError(400, 'rate limit on this model')).toBe('client')
  })
})

describe('SOLO 流内 4011 限流：走 softMs 短冷却，而不是通用错误累计', () => {
  it('4011 限流 → 账号进入短冷却、errCount 归零、原因标明 4011', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-rl-4011')
    await withSoloSse(
      () => soloSse({ code: 4011, message: "We're sorry, your requests have exceeded the rate limit. Please wait and try again later." }),
      async () => {
        const before = Date.now()
        const resp = await streamOnce(env, provider)
        expect(resp.status).toBe(200)
        const st = await waitForPool(env, provider.id, (s) => (s.until ?? 0) > before)
        expect(st).toBeDefined()
        expect(st.until).toBeGreaterThan(before)
        // 默认 softMs = 60s（不是 planMs 12h，也不是 errMs 10min）
        expect(st.until - before).toBeLessThanOrEqual(61_000)
        expect(st.reason).toContain('4011')
        expect(st.errCount ?? 0).toBe(0)
      },
    )
  })

  it('只有文案（code 0）的限流同样走短冷却', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-rl-msg')
    await withSoloSse(
      () => soloSse({ code: 0, message: "We're sorry, your requests have exceeded the rate limit. Please wait and try again later." }),
      async () => {
        const before = Date.now()
        await streamOnce(env, provider)
        const st = await waitForPool(env, provider.id, (s) => (s.until ?? 0) > before)
        expect(st.until).toBeGreaterThan(before)
        expect(String(st.reason)).toContain('限流')
        expect(st.errCount ?? 0).toBe(0)
      },
    )
  })
})

describe('错误计数时序：建连成功不再清零 errCount', () => {
  it('连续 3 次流内普通错误（5001）→ 累计到阈值并冷却（建连每次都成功）', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-rl-accumulate')
    await withSoloSse(
      () => soloSse({ code: 5001, message: 'internal hiccup' }),
      async () => {
        await streamOnce(env, provider)
        let st = await waitForPool(env, provider.id, (s) => s.errCount === 1)
        expect(st.errCount).toBe(1)

        await streamOnce(env, provider)
        st = await waitForPool(env, provider.id, (s) => s.errCount === 2)
        expect(st.errCount).toBe(2)

        const before = Date.now()
        await streamOnce(env, provider)
        st = await waitForPool(env, provider.id, (s) => (s.until ?? 0) > before)
        expect(st.until).toBeGreaterThan(before)
        expect(st.reason).toBe('consecutive errors')
        expect(st.errCount ?? 0).toBe(0)
      },
    )
  })

  it('真正产出后仍清零 errCount（成功路径不被误伤）', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-rl-success-reset')
    let mode: 'error' | 'ok' = 'error'
    await withSoloSse(() => (mode === 'error' ? soloSse({ code: 5001, message: 'internal hiccup' }) : SUCCESS_SSE), async () => {
      await streamOnce(env, provider)
      const afterError = await waitForPool(env, provider.id, (s) => s.errCount === 1)
      expect(afterError.errCount).toBe(1)

      mode = 'ok'
      const resp = await streamOnce(env, provider)
      expect(resp.status).toBe(200)
      const st = await waitForPool(env, provider.id, (s) => (s.errCount ?? 0) === 0)
      expect(st.errCount ?? 0).toBe(0)
    })
  })
})

describe('access_rejected：通道级访问拒绝不是限流（2026-12-24）', () => {
  const BODY = '{"code":4011,"message":"access_rejected [U002]"}'

  it('classifyTraeError(403, access_rejected) → access_rejected；真限流文案仍 → soft_rate', () => {
    expect(classifyTraeError(403, BODY)).toBe('access_rejected')
    expect(classifyTraeError(403, '{"code":4011,"message":"We\'re sorry, your requests have exceeded the rate limit."}')).toBe('soft_rate')
  })

  it('isTraeRateLimitError：同码 4011 的 access_rejected 不算限流', () => {
    expect(isTraeRateLimitError(4011, 'access_rejected [U002]')).toBe(false)
    expect(isTraeRateLimitError(4011, "We're sorry, your requests have exceeded the rate limit.")).toBe(true)
  })

  it('流内 4011 access_rejected：不写 SOLO 冷却', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-ar-stream')
    await withSoloSse(
      () => soloSse({ code: 4011, message: 'access_rejected [U002]' }),
      async () => {
        await streamOnce(env, provider)
        await new Promise((r) => setTimeout(r, 30))
        const pool = await readTraePool(env, provider.id)
        expect(pool[UID]?.until ?? 0).toBe(0)
        expect(pool[UID]?.errCount ?? 0).toBe(0)
      },
    )
  })

  it('HTTP 403 access_rejected → 自动切 create_agent_task 官方通道出字，不罚号', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-ar-http')
    const original = globalThis.fetch
    let v3Calls = 0
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/api/agent/v3/llm_utils_chat')) {
        return new Response(BODY, { status: 403, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/agent/v3/create_agent_task')) {
        v3Calls++
        const sse = 'event: thought\ndata: {"thought":"兜底成功"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n'
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('nope', { status: 404 })
    }) as unknown as typeof fetch
    try {
      const resp = await proxyTraeChatRequest(env, provider, {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      })
      expect(v3Calls).toBe(1)
      expect(resp.status).toBe(200)
      const body = await resp.json() as any
      expect(body.choices[0].message.content).toBe('兜底成功')
      const pool = await readTraePool(env, provider.id)
      expect(pool[UID]?.until ?? 0).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })

  it('HTTP 403 access_rejected 且 create_agent_task 也被拒：回 403 upstream_access_rejected，不罚号', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-ar-http2')
    const original = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/api/agent/v3/llm_utils_chat') || url.includes('/api/agent/v3/create_agent_task')) {
        return new Response(BODY, { status: 403, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('nope', { status: 404 })
    }) as unknown as typeof fetch
    try {
      const resp = await proxyTraeChatRequest(env, provider, {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      })
      expect(resp.status).toBe(403)
      expect(await resp.text()).toContain('upstream_access_rejected')
      const pool = await readTraePool(env, provider.id)
      expect(pool[UID]?.until ?? 0).toBe(0)
    } finally {
      globalThis.fetch = original
    }
  })
})


describe('面板测试模型：access_rejected 同样走 create_agent_task 兜底', () => {
  const BODY = '{"code":4011,"message":"access_rejected [U002]"}'

  function mockFetch(ok: boolean): { restore: () => void; calls: () => number } {
    const original = globalThis.fetch
    let v3Calls = 0
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/api/agent/v3/llm_utils_chat')) {
        return new Response(BODY, { status: 403, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/agent/v3/create_agent_task')) {
        v3Calls++
        if (!ok) return new Response(BODY, { status: 403, headers: { 'Content-Type': 'application/json' } })
        const sse = 'event: thought\ndata: {"thought":"收到"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n'
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('nope', { status: 404 })
    }) as unknown as typeof fetch
    return { restore: () => { globalThis.fetch = original }, calls: () => v3Calls }
  }

  it('SOLO 403 → 官方通道出字 → success=true，不罚号', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-tm-ar')
    const m = mockFetch(true)
    try {
      const res = await testTraeModel(env, provider, 'glm-5.2')
      expect(m.calls()).toBe(1)
      expect(res.success).toBe(true)
      expect(res.message).toContain('create_agent_task')
      const pool = await readTraePool(env, provider.id)
      expect(pool[UID]?.until ?? 0).toBe(0)
    } finally {
      m.restore()
    }
  })

  it('SOLO 与官方通道都 403 → success=false，不罚号', async () => {
    const env = makeEnv()
    const provider = makeProvider('trae-tm-ar2')
    const m = mockFetch(false)
    try {
      const res = await testTraeModel(env, provider, 'glm-5.2')
      expect(m.calls()).toBe(1)
      expect(res.success).toBe(false)
      expect(res.message).toContain('官方通道连接失败')
      const pool = await readTraePool(env, provider.id)
      expect(pool[UID]?.until ?? 0).toBe(0)
    } finally {
      m.restore()
    }
  })

  it('测试账号凭证：SOLO 403 → 官方通道成功', async () => {
    const m = mockFetch(true)
    try {
      const res = await testTraeCredential(JSON.stringify({ uid: UID, token: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 3600_000 }))
      expect(m.calls()).toBe(1)
      expect(res.success).toBe(true)
      expect(res.message).toContain('create_agent_task')
    } finally {
      m.restore()
    }
  })
})
