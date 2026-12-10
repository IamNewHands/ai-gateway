/**
 * solo-function.test.ts — SOLO/IDE 函数作用域（按 `dsh-connect-trae` 口径）。
 *
 * 三条不变量：
 *  1. **只收 chat 可调的 5 个 function**：`solo_agent` 必须被拒（它是 Remote-agent
 *     roster，用它发 chat 一律 4011，实测见 constants.ts 注释）；
 *  2. **未配置 = 零变化**：`function` 仍是 `solo_work_lite`；
 *  3. **模型级覆盖 > 提供商默认 > 内置默认**，匹配不到就回落，不猜。
 */
import { describe, expect, it } from 'vitest'
import {
  TRAE_CHAT_FUNCTIONS,
  TRAE_DEFAULT_SOLO_FUNCTION,
  normalizeSoloFunction,
  resolveSoloFunction,
  resolveSoloFunctionForModel,
  soloFunctionNeedsHeader,
} from './constants'
import { prepareBody } from './payload'

describe('TRAE_CHAT_FUNCTIONS：名单与顺序', () => {
  it('5 个 chat 可调 function，solo_work_remote 打头（= 优先级最高）', () => {
    expect([...TRAE_CHAT_FUNCTIONS]).toEqual([
      'solo_work_remote',
      'solo_work_lite',
      'solo_agent_remote',
      'chat_v3',
      'solo_coder',
    ])
  })

  it('**solo_agent 不在名单里**：它不是 chat 路由', () => {
    expect((TRAE_CHAT_FUNCTIONS as readonly string[]).includes('solo_agent')).toBe(false)
    expect(normalizeSoloFunction('solo_agent')).toBeUndefined()
  })
})

describe('normalizeSoloFunction：只认名单内的值', () => {
  it('5 个合法值原样返回（大小写/空格不敏感）', () => {
    for (const fn of TRAE_CHAT_FUNCTIONS) {
      expect(normalizeSoloFunction(fn)).toBe(fn)
      expect(normalizeSoloFunction(` ${fn.toUpperCase()} `)).toBe(fn)
    }
  })

  it('非法/空值 → undefined（= 走默认作用域，不猜）', () => {
    for (const bad of ['work', 'chat', 'solo_agent', 'builder_v3', '', null, 123]) {
      expect(normalizeSoloFunction(bad)).toBeUndefined()
    }
  })

  it('resolveSoloFunction 未配置时回落默认值', () => {
    expect(resolveSoloFunction(undefined)).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
    expect(resolveSoloFunction('bogus')).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
  })
})

describe('resolveSoloFunctionForModel：模型级覆盖', () => {
  it('命中模型 → 用覆盖值（精确 + 大小写不敏感）', () => {
    const map = { 'glm-5.3': 'solo_work_remote', 'Doubao-Seed-Code': 'solo_agent_remote' }
    expect(resolveSoloFunctionForModel('glm-5.3', map, 'solo_work_lite')).toBe('solo_work_remote')
    expect(resolveSoloFunctionForModel('GLM-5.3', map, 'solo_work_lite')).toBe('solo_work_remote')
    expect(resolveSoloFunctionForModel('doubao-seed-code', map, 'solo_work_lite')).toBe('solo_agent_remote')
  })

  it('未命中 → 回落提供商默认', () => {
    const map = { 'glm-5.3': 'solo_work_remote' }
    expect(resolveSoloFunctionForModel('kimi-k3', map, 'chat_v3')).toBe('chat_v3')
  })

  it('没有覆盖表 / 覆盖表为空 → 提供商默认；提供商默认也非法 → 内置默认', () => {
    expect(resolveSoloFunctionForModel('glm-5.2', undefined, 'solo_work_remote')).toBe('solo_work_remote')
    expect(resolveSoloFunctionForModel('glm-5.2', {}, undefined)).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
    expect(resolveSoloFunctionForModel('glm-5.2', undefined, 'bogus')).toBe(TRAE_DEFAULT_SOLO_FUNCTION)
  })

  it('覆盖表里存了非法 function → 当作未命中，回落（不把脏值发出去）', () => {
    const map = { 'glm-5.3': 'solo_agent' }
    expect(resolveSoloFunctionForModel('glm-5.3', map, 'solo_work_remote')).toBe('solo_work_remote')
  })

  it('空模型名不匹配任何键', () => {
    expect(resolveSoloFunctionForModel('', { '': 'chat_v3' }, 'solo_work_remote')).toBe('solo_work_remote')
  })
})

describe('prepareBody：function 作用域', () => {
  const base = { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] }

  it('未传 soloFunction → 仍是 solo_work_lite（历史行为）', () => {
    expect(JSON.parse(prepareBody(JSON.stringify(base))).function).toBe('solo_work_lite')
  })

  it('传了作用域 → 请求体 function 跟着变', () => {
    for (const fn of TRAE_CHAT_FUNCTIONS) {
      expect(JSON.parse(prepareBody(JSON.stringify(base), { soloFunction: fn })).function).toBe(fn)
    }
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

describe('请求头：对齐 dsh-connect-trae（不发 X-Ide-Function / X-App-Function）', () => {
  it('soloFunctionNeedsHeader 恒为 false（插件全文没有这两个头）', () => {
    for (const fn of TRAE_CHAT_FUNCTIONS) {
      expect(soloFunctionNeedsHeader(fn)).toBe(false)
    }
  })
})
