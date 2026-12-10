import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  readOauthPool,
  writeOauthPool,
  refreshOauthPoolAccount,
  __resetOauthPoolRuntimeForTests,
} from './oauth-pool'
import { refreshBrowserTokenState } from './oauth'
import { checkinOneAccount, describeRefreshFailure } from './checkin'
import { clearCache } from './storage'
import type { Env, OAuthTokenState, Provider } from './types'

const PID = 'wb-refresh-writeback-test'

function makeJwt(iss: string, uid: string): string {
  const b64url = (o: unknown) => {
    const b64 = btoa(JSON.stringify(o))
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  return `${b64url({ alg: 'HS256' })}.${b64url({ iss, uid })}.sig`
}

const CN_JWT = makeJwt('https://www.codebuddy.cn', 'cn-user-wb')

function makeToken(accessToken: string, refreshToken = 'rt-1'): OAuthTokenState {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Date.now() + 2 * 60 * 60 * 1000,
    updated_at: Date.now(),
  } as OAuthTokenState
}

function makeProvider(): Provider {
  return {
    id: PID,
    name: 'WB Refresh Wire',
    authType: 'oauth-device',
    baseUrl: 'https://copilot.tencent.com/v2',
    apiKeys: [],
    models: [],
    enabled: true,
    oauth: {
      flowType: 'browser',
      deviceCodeUrl: 'https://copilot.tencent.com/v2/plugin/auth/state',
      deviceTokenUrl: 'https://copilot.tencent.com/v2/plugin/auth/token',
      refreshTokenUrl: 'https://copilot.tencent.com/v2/plugin/auth/token/refresh',
      tokenHeader: 'Authorization',
      tokenHeaderPrefix: 'Bearer ',
      maxInFlight: 3,
    },
  } as unknown as Provider
}

function makeEnv(providers: Provider[]) {
  const store = new Map<string, string>()
  store.set('providers', JSON.stringify(providers))
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => { store.set(k, v) },
    delete: async (k: string) => { store.delete(k) },
    list: async () => ({ keys: [], list_complete: true, cursor: '' }),
  }
  return { env: { KV: kv, GATEWAY_KV: kv, RATE_LIMIT_KV: kv, SESSION_KV: kv } as unknown as Env, store }
}

function okRefresh(accessToken: string, refreshToken: string, expiresIn = 3600) {
  return new Response(JSON.stringify({
    code: 0, msg: 'ok', data: { accessToken, refreshToken, expiresIn },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

const APISIX_401 = '<html><head><title>401 Authorization Required</title></head><body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center></body></html>'

const originalFetch = globalThis.fetch

beforeEach(() => {
  clearCache()
  __resetOauthPoolRuntimeForTests()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  clearCache()
  __resetOauthPoolRuntimeForTests()
})

describe('refreshOauthPoolAccount — 写回按 uid 合并（丢失更新修复）', () => {
  it('刷新期间别处写入的其他账号 token 不被整池覆盖吞掉', async () => {
    const provider = makeProvider()
    const { env, store } = makeEnv([provider])
    const accountA = {
      uid: 'uid-a',
      nickname: 'A',
      token: makeToken(CN_JWT, 'rt-a'),
      enabled: true,
      state: { credits: 10, disabled: false, until: 0, errCount: 0 },
      updatedAt: Date.now(),
    }
    const accountB = {
      uid: 'uid-b',
      nickname: 'B',
      token: makeToken(CN_JWT, 'rt-b'),
      enabled: true,
      state: { credits: 20, disabled: false, until: 0, errCount: 0 },
      updatedAt: Date.now(),
    }
    await writeOauthPool(env, PID, [accountA, accountB])

    // 刷新 A 期间，模拟「Cron 保活 / 请求热路径」并发把 B 的新 token 写进 KV
    const B_NEW_AT = makeJwt('https://www.codebuddy.cn', 'uid-b') + '-rotated'
    globalThis.fetch = vi.fn(async () => {
      const pool = JSON.parse(store.get('oauth:pool:' + PID) || '[]')
      const b = pool.find((x: any) => x.uid === 'uid-b')
      b.token = { ...b.token, access_token: B_NEW_AT, refresh_token: 'rt-b-rotated', updated_at: Date.now() }
      store.set('oauth:pool:' + PID, JSON.stringify(pool))
      return okRefresh(CN_JWT + '-a2', 'rt-a-rotated')
    }) as any

    const refreshed = await refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!)
    expect(refreshed?.token.refresh_token).toBe('rt-a-rotated')

    // 关键断言：A 的新 token 落盘，且 B 的并发新 token 仍在（旧实现会退回 rt-b）
    const pool = JSON.parse(store.get('oauth:pool:' + PID) || '[]')
    expect(pool.find((x: any) => x.uid === 'uid-a').token.refresh_token).toBe('rt-a-rotated')
    expect(pool.find((x: any) => x.uid === 'uid-b').token.refresh_token).toBe('rt-b-rotated')
    expect(pool.find((x: any) => x.uid === 'uid-b').token.access_token).toBe(B_NEW_AT)
  })

  it('刷新失败 → onFailure 收到上游 code/msg，且不写池', async () => {
    const provider = makeProvider()
    const { env, store } = makeEnv([provider])
    await writeOauthPool(env, PID, [{
      uid: 'uid-a', nickname: 'A', token: makeToken(CN_JWT, 'rt-dead'),
      enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now(),
    }])
    const before = store.get('oauth:pool:' + PID)

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 12153, msg: '400 Bad Request: invalid_grant: Invalid refresh token',
    }), { status: 401, headers: { 'Content-Type': 'application/json' } })) as any

    const failures: any[] = []
    const out = await refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!, { onFailure: (f) => failures.push(f) })
    expect(out).toBeNull()
    expect(failures).toHaveLength(1)
    expect(failures[0].stage).toBe('http')
    expect(failures[0].status).toBe(401)
    expect(failures[0].code).toBe(12153)
    expect(failures[0].message).toContain('invalid_grant')
    expect(store.get('oauth:pool:' + PID)).toBe(before)
  })
})

describe('refreshBrowserTokenState — 失败原因透出', () => {
  it('HTTP 401 的 JSON 信封 → out.failure 带 status/code/msg', async () => {
    const { env } = makeEnv([makeProvider()])
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 12153, msg: '400 Bad Request: invalid_grant: Invalid refresh token',
    }), { status: 401, headers: { 'Content-Type': 'application/json' } })) as any

    const out: { failure?: any } = {}
    const fresh = await refreshBrowserTokenState(env, PID, makeProvider().oauth as never, makeToken(CN_JWT), out)
    expect(fresh).toBeNull()
    expect(out.failure).toMatchObject({ stage: 'http', status: 401, code: 12153 })
    expect(out.failure.message).toContain('invalid_grant')
  })

  it('网关 HTML 401（无信封）→ code 为 null，message 保留正文', async () => {
    const { env } = makeEnv([makeProvider()])
    globalThis.fetch = vi.fn(async () => new Response(APISIX_401, {
      status: 401, headers: { 'Content-Type': 'text/html' },
    })) as any

    const out: { failure?: any } = {}
    const fresh = await refreshBrowserTokenState(env, PID, makeProvider().oauth as never, makeToken(CN_JWT), out)
    expect(fresh).toBeNull()
    expect(out.failure.stage).toBe('http')
    expect(out.failure.status).toBe(401)
    expect(out.failure.code).toBeNull()
    expect(out.failure.message).toContain('401 Authorization Required')
  })

  it('网络异常 → stage=network，code 为 null', async () => {
    const { env } = makeEnv([makeProvider()])
    globalThis.fetch = vi.fn(async () => { throw new Error('The operation was aborted due to timeout') }) as any

    const out: { failure?: any } = {}
    const fresh = await refreshBrowserTokenState(env, PID, makeProvider().oauth as never, makeToken(CN_JWT), out)
    expect(fresh).toBeNull()
    expect(out.failure.stage).toBe('network')
    expect(out.failure.status).toBe(0)
    expect(out.failure.code).toBeNull()
  })
})

describe('refreshOauthPoolAccount — per-uid 单飞（轮换被并发打断修复）', () => {
  it('同一账号并发刷新两次 → 上游只被调用一次，两个调用方拿到同一结果', async () => {
    const provider = makeProvider()
    const { env } = makeEnv([provider])
    await writeOauthPool(env, PID, [{
      uid: 'uid-a', nickname: 'A', token: makeToken(CN_JWT, 'rt-a'),
      enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now(),
    }])

    let refreshCalls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    globalThis.fetch = vi.fn(async () => {
      refreshCalls++
      await gate // 卡住第一个刷新，保证第二个调用真的并发进来
      return okRefresh(CN_JWT + '-a2', 'rt-a-rotated')
    }) as any

    const first = refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!)
    const second = refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!)
    release()
    const [r1, r2] = await Promise.all([first, second])

    // 关键：refresh 是真实凭据轮换，并发第二次必得 invalid_grant，故只许打一次上游
    expect(refreshCalls).toBe(1)
    expect(r1?.token.refresh_token).toBe('rt-a-rotated')
    expect(r2?.token.refresh_token).toBe('rt-a-rotated')
  })

  it('单飞失败 → 每个等待者都收到失败原因（不是只有第一个）', async () => {
    const provider = makeProvider()
    const { env } = makeEnv([provider])
    await writeOauthPool(env, PID, [{
      uid: 'uid-a', nickname: 'A', token: makeToken(CN_JWT, 'rt-dead'),
      enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now(),
    }])

    let refreshCalls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    globalThis.fetch = vi.fn(async () => {
      refreshCalls++
      await gate
      return new Response(JSON.stringify({
        code: 12153, msg: '400 Bad Request: invalid_grant: Invalid refresh token',
      }), { status: 401, headers: { 'Content-Type': 'application/json' } })
    }) as any

    const f1: any[] = []
    const f2: any[] = []
    const first = refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!, { onFailure: (f) => f1.push(f) })
    const second = refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!, { onFailure: (f) => f2.push(f) })
    release()
    const [r1, r2] = await Promise.all([first, second])

    expect(refreshCalls).toBe(1)
    expect(r1).toBeNull()
    expect(r2).toBeNull()
    expect(f1).toHaveLength(1)
    expect(f2).toHaveLength(1)
    expect(f2[0].code).toBe(12153)
  })

  it('不同账号不互相合并（单飞只按 providerId:uid 收敛）', async () => {
    const provider = makeProvider()
    const { env } = makeEnv([provider])
    await writeOauthPool(env, PID, [
      { uid: 'uid-a', nickname: 'A', token: makeToken(CN_JWT, 'rt-a'), enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now() },
      { uid: 'uid-b', nickname: 'B', token: makeToken(CN_JWT, 'rt-b'), enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now() },
    ])

    let refreshCalls = 0
    globalThis.fetch = vi.fn(async () => {
      refreshCalls++
      return okRefresh(CN_JWT + '-' + refreshCalls, 'rt-new-' + refreshCalls)
    }) as any

    await Promise.all([
      refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!),
      refreshOauthPoolAccount(env, PID, 'uid-b', provider.oauth!),
    ])
    expect(refreshCalls).toBe(2)
  })

  it('单飞结束后表被清理，下一次调用重新打上游（不会永久复用旧结果）', async () => {
    const provider = makeProvider()
    const { env } = makeEnv([provider])
    await writeOauthPool(env, PID, [{
      uid: 'uid-a', nickname: 'A', token: makeToken(CN_JWT, 'rt-a'),
      enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now(),
    }])

    let refreshCalls = 0
    globalThis.fetch = vi.fn(async () => {
      refreshCalls++
      return okRefresh(CN_JWT + '-x' + refreshCalls, 'rt-x' + refreshCalls)
    }) as any

    await refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!)
    await refreshOauthPoolAccount(env, PID, 'uid-a', provider.oauth!)
    expect(refreshCalls).toBe(2)
  })
})

describe('describeRefreshFailure — 面板文案', () => {
  it('http + code 形态', () => {
    expect(describeRefreshFailure({ stage: 'http', status: 401, code: 12153, message: 'invalid_grant' }))
      .toBe('http 401 code=12153: invalid_grant')
  })
  it('网络形态', () => {
    expect(describeRefreshFailure({ stage: 'network', status: 0, code: null, message: 'timeout' }))
      .toBe('网络异常: timeout')
  })
  it('无 refresh_token 形态', () => {
    expect(describeRefreshFailure({ stage: 'no_refresh_token', status: 0, code: null, message: '无 refresh_token，无法刷新' }))
      .toBe('无 refresh_token: 无 refresh_token，无法刷新')
  })
})

describe('checkinOneAccount — 刷新失败原因并入签到文案', () => {
  it('签到 401 + 刷新报 12153 → message 同时含网关拒绝与刷新失败原因', async () => {
    const provider = makeProvider()
    const { env } = makeEnv([provider])
    await writeOauthPool(env, PID, [{
      uid: 'cn-user-wb', nickname: 'WB', token: makeToken(CN_JWT, 'rt-dead'),
      enabled: true, state: { credits: 0, disabled: false, until: 0, errCount: 0 }, updatedAt: Date.now(),
    }])

    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('/plugin/auth/token/refresh')) {
        return new Response(JSON.stringify({
          code: 12153, msg: '400 Bad Request: invalid_grant: Invalid refresh token',
        }), { status: 401, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(APISIX_401, { status: 401, headers: { 'Content-Type': 'text/html' } })
    }) as any

    const result = await checkinOneAccount(env, provider, { interactive: true })
    expect(result.success).toBe(false)
    const account = result.accounts?.[0]
    expect(account).toBeDefined()
    expect(account!.message).toContain('需重新登录')
    expect(account!.message).toContain('刷新失败')
    expect(account!.message).toContain('12153')
    expect(account!.message).toContain('invalid_grant')
  })
})
