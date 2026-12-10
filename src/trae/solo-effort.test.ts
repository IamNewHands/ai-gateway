/**
 * solo-effort.test.ts — SOLO 顶层 `reasoning_effort` 必须翻译成上游拼写。
 *
 * ## 为什么需要这个文件
 *
 * 插件在 `prepareSoloBody`（index.js:6463）把档位作为 `llm_utils_chat` 的**顶层字段**直传，
 * 并在 `solo-bridge.ts` 里先经 `WIRE_EFFORT_MAP` 翻译。本仓库的 SOLO 路径此前**原样透传**
 * DSH 的档位词：
 *
 * | DSH | 插件发 | 旧网关发 |
 * |---|---|---|
 * | `low` | `light` | `low` ❌ |
 * | `medium` | `medium` | `medium` ✓ |
 * | `high` | `high` | `high` ✓ |
 * | `xhigh` | `extra_high` | `xhigh` ❌ |
 * | `max` | `max` | `max` ✓ |
 *
 * `low` / `xhigh` 不是上游词汇，会被忽略 —— 用户以为在调强度，实际什么都没发生。
 * 这不会让模型"变笨"（默认档通常是 `high`），但「想更快」和「想更强」两个方向同时失效。
 *
 * ## 钉住的四条
 *
 * 1. `low` → `light`、`xhigh` → `extra_high`（旧实现漏掉的两个）；
 * 2. 认不出的词**删字段**，绝不退到 `high`（插件 issue #60：那是静默降级）；
 * 3. 上游原生拼写（`light` / `extra_high`）原样放行；
 * 4. `highAsMax` 口径同样生效（面板关掉「high 顶到最强档」时 high 仍是 high）。
 */
import { describe, expect, it } from 'vitest'
import {
  applySoloReasoningEffort,
  rawRequestedEffort,
  soloWireEffort,
} from './reasoning-effort'

describe('soloWireEffort：DSH 档位词 → 上游 llm_utils_chat 拼写', () => {
  it('五个 DSH 档位全部对齐插件 WIRE_EFFORT_MAP', () => {
    expect(soloWireEffort('low')).toBe('light')
    expect(soloWireEffort('medium')).toBe('medium')
    expect(soloWireEffort('high')).toBe('high')
    expect(soloWireEffort('xhigh')).toBe('extra_high')
    expect(soloWireEffort('max')).toBe('max')
  })

  it('**回归点**：low / xhigh 此前被原样发出去（上游不认识 → 静默失效）', () => {
    // 这两个是旧实现的真实缺陷，必须钉住
    expect(soloWireEffort('low')).not.toBe('low')
    expect(soloWireEffort('xhigh')).not.toBe('xhigh')
  })

  it('上游原生拼写原样放行（客户端直接说 light / extra_high）', () => {
    expect(soloWireEffort('light')).toBe('light')
    expect(soloWireEffort('extra_high')).toBe('extra_high')
  })

  it('大小写 / 空格 / 连字符归一', () => {
    expect(soloWireEffort(' HIGH ')).toBe('high')
    expect(soloWireEffort('XHIGH')).toBe('extra_high')
    expect(soloWireEffort('extra high')).toBe('extra_high')
    expect(soloWireEffort('x-high')).toBe('extra_high')
  })

  it('语义明确的别名折到最近档（minimal/none → 最弱；ultra/very_high → 最强）', () => {
    expect(soloWireEffort('minimal')).toBe('light')
    expect(soloWireEffort('none')).toBe('light')
    expect(soloWireEffort('ultra')).toBe('extra_high')
    expect(soloWireEffort('very_high')).toBe('extra_high')
  })

  it('**认不出的词返回空串**（= 不下发），绝不退到 high', () => {
    for (const bogus of ['turbo', 'default', 'auto', '', null, undefined, 123]) {
      expect(soloWireEffort(bogus)).toBe('')
    }
  })
})

describe('applySoloReasoningEffort：写进 SOLO 请求体顶层', () => {
  const base = { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }

  it('high → 顶层 reasoning_effort=high', () => {
    const [body, wire] = applySoloReasoningEffort({ ...base, reasoning_effort: 'high' })
    expect(wire).toBe('high')
    expect(body['reasoning_effort']).toBe('high')
  })

  it('xhigh → extra_high（旧实现会发 xhigh）', () => {
    const [body, wire] = applySoloReasoningEffort({ ...base, reasoning_effort: 'xhigh' })
    expect(wire).toBe('extra_high')
    expect(body['reasoning_effort']).toBe('extra_high')
  })

  it('low → light（旧实现会发 low）', () => {
    const [body, wire] = applySoloReasoningEffort({ ...base, reasoning_effort: 'low' })
    expect(wire).toBe('light')
    expect(body['reasoning_effort']).toBe('light')
  })

  it('无档位请求 → 不写字段', () => {
    const [body, wire] = applySoloReasoningEffort({ ...base })
    expect(wire).toBe('')
    expect('reasoning_effort' in body).toBe(false)
  })

  it('认不出的档位词 → **删掉**字段，不让它裸奔到上游', () => {
    const [body, wire] = applySoloReasoningEffort({ ...base, reasoning_effort: 'turbo' })
    expect(wire).toBe('')
    expect('reasoning_effort' in body).toBe(false)
  })

  it('不改入参（返回新对象）', () => {
    const input = { ...base, reasoning_effort: 'low' }
    const [body] = applySoloReasoningEffort(input)
    expect(input['reasoning_effort']).toBe('low')
    expect(body['reasoning_effort']).toBe('light')
  })

  /**
   * 日志字段 `req=` 必须取**翻译前**的原始词。
   *
   * 2026-12-10 16:22 现场暴露过这个 bug：日志写成 `solo_wire=light req=light`，
   * 而客户端发的是 `low`。翻译后 body 里的值已经是 `light`，再读就只能读到 `light` ——
   * 恰好把「翻译真的发生过」这个唯一证据抹掉，看日志的人会以为客户端本来就发 `light`。
   */
  it('翻译前取原始词才能看到 req=low（日志证据不能自我抹除）', () => {
    const input = { ...base, reasoning_effort: 'low' }
    const rawBefore = rawRequestedEffort(input)
    const [body, wire] = applySoloReasoningEffort(input)
    // 翻译后 body 里的值变了 —— 所以必须提前取
    expect(rawRequestedEffort(body)).toBe('light')
    expect(rawBefore).toBe('low')
    expect(wire).toBe('light')
  })

  it('兼容 reasoning.effort / thinking.level 三种入口', () => {
    expect(applySoloReasoningEffort({ ...base, reasoning: { effort: 'xhigh' } })[1]).toBe('extra_high')
    expect(applySoloReasoningEffort({ ...base, thinking: { level: 'low' } })[1]).toBe('light')
    expect(applySoloReasoningEffort({ ...base, reasoningEffort: 'medium' })[1]).toBe('medium')
  })

  it('highAsMax 口径：关掉后 high 仍是 high（SOLO 不受三档钳制影响）', () => {
    const [, wire] = applySoloReasoningEffort({ ...base, reasoning_effort: 'high' }, { highAsMax: false })
    expect(wire).toBe('high')
    // 开着也一样 —— SOLO 的 high 从来就是中间档，这是与 Remote 三档表的关键区别
    const [, wire2] = applySoloReasoningEffort({ ...base, reasoning_effort: 'high' }, { highAsMax: true })
    expect(wire2).toBe('high')
  })
})
