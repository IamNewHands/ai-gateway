/**
 * think-effort.test.ts — SOLO/IDE 思考强度提示词注入（#5）。
 *
 * 钉住三件事：
 *  1. **族表措辞不能混用**：GLM 用短标签（长串会变差）、DeepSeek 只认 Absolute 长串、
 *     Kimi 有低思考约束 —— 混用是「注入了但更差」的来源；
 *  2. **未命中就跳过**：不认识的模型 / 未声明的档位一个字节都不写（请求照常成功）；
 *  3. **幂等**：重复注入先剥旧块，档位调低时旧的高档前缀不会残留。
 */
import { describe, expect, it } from 'vitest'
import {
  applyThinkEffort,
  isThinkEffortSupportedModel,
  stripThinkEffortMark,
  thinkEffortPrefix,
} from './think-effort'

const ABS_MARK = 'Absolute maximum with no shortcuts permitted'

describe('thinkEffortPrefix：按模型族给措辞', () => {
  it('GLM-5.2：high 用短标签、extra_high 用短 Max（绝不用 Absolute 长串）', () => {
    expect(thinkEffortPrefix('glm-5.2', 'high')).toBe('Reasoning Effort: High\n\n')
    expect(thinkEffortPrefix('glm-5.2', 'extra_high')).toBe('Reasoning Effort: Max\n\n')
    expect(thinkEffortPrefix('glm-5.2', 'extra_high')).not.toContain(ABS_MARK)
    // light 没声明 → 不注入（不要拿「最接近的」凑）
    expect(thinkEffortPrefix('glm-5.2', 'light')).toBe('')
  })

  it('DeepSeek-V4-Pro：只有 extra_high 有措辞，且必须是 Absolute 长串', () => {
    expect(thinkEffortPrefix('DeepSeek-V4-Pro', 'extra_high')).toContain(ABS_MARK)
    expect(thinkEffortPrefix('DeepSeek-V4-Pro', 'high')).toBe('')
    expect(thinkEffortPrefix('DeepSeek-V4-Pro', 'light')).toBe('')
  })

  it('Kimi-K2.7-Code：light 压 overthink、extra_high 用 Absolute', () => {
    expect(thinkEffortPrefix('kimi-k2.7-code', 'light')).toContain('critical_constraints')
    expect(thinkEffortPrefix('kimi-k2.7-code', 'extra_high')).toContain(ABS_MARK)
    expect(thinkEffortPrefix('kimi-k2.7-code', 'high')).toBe('')
  })

  it('未收录模型 / 空档位 → 空串（静默 no-op）', () => {
    expect(thinkEffortPrefix('glm-5.3', 'extra_high')).toBe('')
    expect(thinkEffortPrefix('unknown-model', 'high')).toBe('')
    expect(thinkEffortPrefix('glm-5.2', '')).toBe('')
    expect(thinkEffortPrefix('', 'high')).toBe('')
  })

  it('isThinkEffortSupportedModel 与族表一致（区分「没注入」与「模型不认识」）', () => {
    expect(isThinkEffortSupportedModel('glm-5.2')).toBe(true)
    expect(isThinkEffortSupportedModel('GLM-5.2')).toBe(true)
    expect(isThinkEffortSupportedModel('glm-5.3')).toBe(false)
    expect(isThinkEffortSupportedModel('')).toBe(false)
  })
})

describe('applyThinkEffort：注入到 system 顶部', () => {
  it('已有 system → 前缀插在它最前面，原内容一字不动', () => {
    const msgs = [{ role: 'system', content: 'you are helpful' }, { role: 'user', content: 'hi' }]
    const r = applyThinkEffort(msgs, 'glm-5.2', 'extra_high')
    expect(r.injected).toBe('extra_high')
    expect(r.reason).toBe('ok')
    expect(String(msgs[0].content)).toContain('Reasoning Effort: Max')
    expect(String(msgs[0].content)).toContain('you are helpful')
    // 前缀必须在最前（放后面等于没生效）
    expect(String(msgs[0].content).indexOf('<<trae_think_effort>>')).toBe(0)
  })

  it('没有 system → 新建一条 system 放在最前', () => {
    const msgs = [{ role: 'user', content: 'hi' }]
    applyThinkEffort(msgs, 'DeepSeek-V4-Pro', 'extra_high')
    expect(msgs.length).toBe(2)
    expect(msgs[0].role).toBe('system')
    expect(String(msgs[0].content)).toContain(ABS_MARK)
  })

  it('结构化 content → 前缀作为独立 text 块插入（不拼进已有块）', () => {
    const msgs = [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, { role: 'user', content: 'hi' }]
    applyThinkEffort(msgs, 'glm-5.2', 'high')
    const content = msgs[0].content as Array<Record<string, any>>
    expect(content.length).toBe(2)
    expect(String(content[0].text)).toContain('Reasoning Effort: High')
    expect(content[1].text).toBe('sys')
  })

  it('未支持的模型 → 不注入，并给出 reason（不静默变成「注入了」）', () => {
    const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]
    const r = applyThinkEffort(msgs, 'glm-5.3', 'extra_high')
    expect(r.injected).toBe('')
    expect(r.reason).toBe('unsupported_model')
    expect(msgs[0].content).toBe('sys')
  })

  it('未声明的档位 → 不注入（unsupported_level，而不是退回别的档）', () => {
    const r = applyThinkEffort([{ role: 'system', content: 'sys' }], 'glm-5.2', 'light')
    expect(r.injected).toBe('')
    expect(r.reason).toBe('unsupported_level')
  })

  it('没有 messages → no_messages（不 panic）', () => {
    expect(applyThinkEffort(undefined, 'glm-5.2', 'high').reason).toBe('no_messages')
    expect(applyThinkEffort([], 'glm-5.2', 'high').reason).toBe('no_messages')
  })
})

describe('applyThinkEffort：幂等与降档', () => {
  it('重复注入只留一个块', () => {
    const msgs = [{ role: 'system', content: 'sys' }]
    applyThinkEffort(msgs, 'glm-5.2', 'high')
    applyThinkEffort(msgs, 'glm-5.2', 'extra_high')
    const text = String(msgs[0].content)
    expect(text.split('<<trae_think_effort>>').length - 1).toBe(1)
    expect(text).toContain('Reasoning Effort: Max')
  })

  it('档位调成「不施加」→ 旧块被剥掉（否则上一轮的 max 会继续生效）', () => {
    const msgs = [{ role: 'system', content: 'sys' }]
    applyThinkEffort(msgs, 'glm-5.2', 'extra_high')
    const r = applyThinkEffort(msgs, 'glm-5.2', '')
    expect(r.injected).toBe('')
    expect(r.reason).toBe('no_level')
    expect(String(msgs[0].content)).toBe('sys')
  })

  it('换到不支持的模型 → 旧块同样被剥掉', () => {
    const msgs = [{ role: 'system', content: 'sys' }]
    applyThinkEffort(msgs, 'glm-5.2', 'extra_high')
    applyThinkEffort(msgs, 'glm-5.3', 'extra_high')
    expect(String(msgs[0].content)).toBe('sys')
  })

  it('stripThinkEffortMark 能清结构化块里的残留', () => {
    expect(stripThinkEffortMark('a<<trae_think_effort>>\nx\n<</trae_think_effort>>\n\nb')).toBe('ab')
  })
})
