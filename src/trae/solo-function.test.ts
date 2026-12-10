/**
 * solo-function.test.ts — SOLO/IDE 函数作用域（#1）与 session_id（#3）。
 *
 * 两条不变量：
 *  1. **未配置 = 零变化**：`function` 仍是 `solo_work_lite`，且不带
 *     `X-Ide-Function` / `X-App-Function`（这是「不动既有部署」的硬保证）；
 *  2. **配了就一致**：请求体 `function` 与两个请求头同值（客户端是成对发的）。
 */
import { describe, expect, it } from 'vitest'
import {
  TRAE_DEFAULT_SOLO_FUNCTION,
  normalizeSoloFunction,
  resolveSoloFunction,
  soloFunctionNeedsHeader,
} from './constants'
import { prepareBody } from './payload'
import { soloHeaders } from './upstream'

const account = { uid: 'u1', accessToken: 'tok', machineId: 'm1', deviceId: 'd1' } as any

describe('normalizeSoloFunction：只认三个已验证作用域', () => {
  it('合法值原样返回（大小写/空格不敏感）', () => {
    expect(normalizeSoloFunction('solo_work_lite')).toBe('solo_work_lite')
    expect(normalizeSoloFunction('chat_v3')).toBe('chat_v3')
    expect(normalizeSoloFunction(' solo_agent ')).toBe('solo_agent')
  })

  it('非法/空值 → undefined（= 走默认作用域，不猜）', () => {
    expect(normalizeSoloFunction('work')).toBeUndefined()
    expect(normalizeSoloFunction('chat')).toBeUndefined()
    expect(normalizeSoloFunction('')).toBeUndefined()
    expect(normalizeSoloFunction(null)).toBeUndefined()
    expect(normalizeSoloFunction(123)).toBeUndefined()
  })

  it('resolveSoloFunction 未配置时回落默认值', () => {
    expect(resolveSoloFunction(undefined)).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
    expect(resolveSoloFunction('bogus')).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
  })

  it('默认作用域不需要补请求头（保持改动前的字节序列）', () => {
    expect(soloFunctionNeedsHeader('solo_work_lite')).toBe(false)
    expect(soloFunctionNeedsHeader('chat_v3')).toBe(true)
    expect(soloFunctionNeedsHeader('solo_agent')).toBe(true)
  })
})

describe('prepareBody：function 作用域', () => {
  const base = { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] }

  it('未传 soloFunction → 仍是 solo_work_lite（历史行为）', () => {
    const parsed = JSON.parse(prepareBody(JSON.stringify(base)))
    expect(parsed.function).toBe('solo_work_lite')
  })

  it('传了作用域 → 请求体 function 跟着变', () => {
    expect(JSON.parse(prepareBody(JSON.stringify(base), { soloFunction: 'chat_v3' })).function).toBe('chat_v3')
    expect(JSON.parse(prepareBody(JSON.stringify(base), { soloFunction: 'solo_agent' })).function).toBe('solo_agent')
  })
})

describe('prepareBody：session_id / request_id / model_name', () => {
  const base = { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] }

  it('调用方没给 session_id → 现生成一个，且 request_id 与它同值', () => {
    const parsed = JSON.parse(prepareBody(JSON.stringify(base)))
    expect(typeof parsed.session_id).toBe('string')
    expect(parsed.session_id.length).toBeGreaterThan(10)
    // 同值：上游既把 session 当前缀缓存锚点、又当账单键，两个不同值会把同一轮算成两条
    expect(parsed.request_id).toBe(parsed.session_id)
  })

  it('每次调用生成的 id 不同（绝不跨请求复用 → 不会把多轮账单合并）', () => {
    const a = JSON.parse(prepareBody(JSON.stringify(base))).session_id
    const b = JSON.parse(prepareBody(JSON.stringify(base))).session_id
    expect(a).not.toBe(b)
  })

  it('调用方显式给了 sessionId → 复用（同一会话共用缓存锚点）', () => {
    const parsed = JSON.parse(prepareBody(JSON.stringify(base), { sessionId: 'sess-1' }))
    expect(parsed.session_id).toBe('sess-1')
    expect(parsed.request_id).toBe('sess-1')
  })

  it('请求体里已有 session_id 时优先用它（不覆盖客户端的选择）', () => {
    const parsed = JSON.parse(prepareBody(JSON.stringify({ ...base, session_id: 'from-body' }), { sessionId: 'sess-1' }))
    expect(parsed.session_id).toBe('from-body')
    expect(parsed.request_id).toBe('from-body')
  })

  it('model_name 只在不同于 config_name 时写入（把公开名塞进去会 4023）', () => {
    expect('model_name' in JSON.parse(prepareBody(JSON.stringify(base), { modelName: 'glm-5.2' }))).toBe(false)
    expect(JSON.parse(prepareBody(JSON.stringify(base), { modelName: 'glm-5.2__dev' })).model_name).toBe('glm-5.2__dev')
  })
})

describe('soloHeaders：函数作用域头', () => {
  it('默认作用域不补 X-Ide-Function / X-App-Function', () => {
    const h = soloHeaders(account, true)
    expect(h['X-Ide-Function']).toBeUndefined()
    expect(h['X-App-Function']).toBeUndefined()
    // 不传 opts 与显式传默认值必须等价
    const h2 = soloHeaders(account, true, { soloFunction: 'solo_work_lite' })
    expect(h2['X-Ide-Function']).toBeUndefined()
  })

  it('非默认作用域 → 两个头同值（与请求体 function 一致）', () => {
    for (const fn of ['chat_v3', 'solo_agent']) {
      const h = soloHeaders(account, true, { soloFunction: fn })
      expect(h['X-Ide-Function']).toBe(fn)
      expect(h['X-App-Function']).toBe(fn)
    }
  })

  it('原有头不受影响（不回归）', () => {
    const h = soloHeaders(account, true, { soloFunction: 'chat_v3' })
    expect(h['X-App-Id']).toBeDefined()
    expect(h.Authorization).toBe('Cloud-IDE-JWT tok')
    expect(h.Accept).toBe('text/event-stream')
  })
})
