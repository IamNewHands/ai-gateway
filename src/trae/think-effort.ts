/**
 * think-effort.ts — SOLO/IDE 端点的**思考强度提示词注入**（移植自 Ttungx/trae-solo-local-api
 * `src/think-effort.js`，2026-07-23 那批 probe 结论）。
 *
 * ## 为什么需要这一层
 *
 * `reasoning_effort` 只在 **Remote** 端点生效（`custom_model` 是唯一能承载档位的字段）。
 * SOLO / IDE 走 `llm_utils_chat`，请求体里根本没有那个字段 —— 客户端选什么档位都被忽略。
 * 上游对档位唯一的表达渠道就只剩**提示词**，所以这一层按模型族在 system 顶部注入一段
 * 固定前缀，把「档位」翻译成模型训练时见过的措辞。
 *
 * ## 为什么按模型族分，而不是一句话打天下
 *
 * 源侧的 probe 结论是「措辞必须匹配模型族，否则无效甚至反向」：
 *  - **GLM-5.2**：短标签 `Reasoning Effort: High` / `Max` 有效；
 *    **Absolute-max 长串反而伤**（probe -94% ~ 变差），所以绝不能给它长串。
 *  - **DeepSeek-V4-Pro**：只有 Absolute-max **长串**才加深（短 `Max` 无效）。
 *  - **Kimi**：`<critical_constraints>` 那段能压住过度思考；加深用 Absolute 长串。
 *
 * 把这三条写进一张族表，未命中的模型**静默跳过**（请求照常成功）—— 宁可没有效果，
 * 也不要给一个不认识的模型塞一段可能反向的指令。
 *
 * ## 与 `src/thinking.ts` 的分工
 *
 * `thinking.ts` 是**提供商级通用**的思维路由注入（用户在面板勾模型）。这里只管
 * 「档位 → 措辞」这一件事，两者互不覆盖：本模块的块带自己的标记，重复调用会先剥旧块。
 */

/** 注入块的起止标记（用于幂等：重复调用/换模型重试时先剥掉旧块）。 */
export const THINK_EFFORT_MARK_START = '<<trae_think_effort>>\n'
export const THINK_EFFORT_MARK_END = '\n<</trae_think_effort>>\n\n'

const MARK_RE = /<<trae_think_effort>>[\s\S]*?<<\/trae_think_effort>>\n*/g

/** Absolute-max 长串（DeepSeek V4 encoding README 口径；GLM 禁用）。 */
const PREFIX_MAX_ABS =
  'Reasoning Effort: Absolute maximum with no shortcuts permitted. '
  + 'You MUST be very thorough in your thinking and comprehensively decompose the problem '
  + 'to resolve the root cause, rigorously stress-testing your logic against all potential paths, '
  + 'edge cases, and adversarial scenarios. Explicitly write out your entire deliberation process, '
  + 'documenting every intermediate step, considered alternative, and rejected hypothesis to ensure '
  + 'absolutely no assumption is left unchecked.\n\n'

/** 短标签（GLM 专用；对 GLM 用长串会变差）。 */
const PREFIX_MAX_SHORT = 'Reasoning Effort: Max\n\n'
const PREFIX_HIGH = 'Reasoning Effort: High\n\n'

/** Kimi 的低思考约束（压 overthink）。 */
const PREFIX_KIMI_LOW =
  '<critical_constraints>\n'
  + 'Reasoning Mode: Token-efficient and concise.\n'
  + 'Rush through reasoning, be as concise as possible. Full send; never draft.\n'
  + 'Do NOT use progressive refinement or iterative self-criticism loops.\n'
  + 'You are allowed a maximum of one draft before outputting the final response.\n'
  + 'BAN all moralizing, conjecture, and assumption about actions or motives. Stick to the facts.\n'
  + '</critical_constraints>\n\n'

/** 注入用的档位词表（与 reasoning-effort.ts 的三档一一对应）。 */
export type ThinkEffortLevel = 'light' | 'high' | 'extra_high'

interface ThinkEffortFamily {
  id: string
  match: (configName: string) => boolean
  /** 档位 → 注入前缀；没有该档位 = 不注入（不要用「最接近的」凑） */
  levels: Partial<Record<ThinkEffortLevel, string>>
}

const FAMILIES: ThinkEffortFamily[] = [
  {
    id: 'glm',
    // 只认 GLM-5.2 系：probe 只覆盖了它，扩到别的 GLM 版本是无证据的推广。
    match: (name) => /^glm-5\.2/i.test(name),
    levels: { high: PREFIX_HIGH, extra_high: PREFIX_MAX_SHORT },
  },
  {
    id: 'deepseek-v4-pro',
    // 短 `Max` 对 DeepSeek 无效，只有 Absolute 长串有效 —— 所以**只有** extra_high。
    match: (name) => /^deepseek-v4-pro$/i.test(name) || /^deepseek-v4-pro-official$/i.test(name),
    levels: { extra_high: PREFIX_MAX_ABS },
  },
  {
    id: 'kimi',
    match: (name) => /^kimi-k2\.7-code$/i.test(name),
    levels: { light: PREFIX_KIMI_LOW, extra_high: PREFIX_MAX_ABS },
  },
]

/**
 * 找出该模型族的注入前缀。
 *
 * 返回 `''` 的三种情况都**不是错误**，只是「这一档对该模型没有已验证的措辞」：
 *  - 模型不在任何族里；
 *  - 该族没有声明这个档位（例如 GLM 的 `light`）；
 *  - 档位为空（客户端没要求）。
 */
export function thinkEffortPrefix(configName: string, level: ThinkEffortLevel | ''): string {
  if (!level) return ''
  const name = String(configName ?? '').trim()
  if (!name) return ''
  const family = FAMILIES.find((f) => f.match(name))
  if (!family) return ''
  return family.levels[level] ?? ''
}

/** 该模型是否在注入族表里（面板/日志用：区分「没注入」与「注入了但模型不认识」）。 */
export function isThinkEffortSupportedModel(configName: string): boolean {
  const name = String(configName ?? '').trim()
  if (!name) return false
  return FAMILIES.some((f) => f.match(name))
}

/** 去掉历史注入块（幂等：换模型/重试时先剥再插）。 */
export function stripThinkEffortMark(text: string): string {
  if (typeof text !== 'string' || !text) return text || ''
  return text.replace(MARK_RE, '')
}

export interface ThinkEffortApplyResult {
  messages: unknown[]
  /** 实际注入的档位；`''` = 未注入 */
  injected: ThinkEffortLevel | ''
  /** 未注入的原因（诊断用；注入了则为 `'ok'`） */
  reason: 'ok' | 'no_level' | 'unsupported_model' | 'unsupported_level' | 'no_messages'
}

/**
 * 把档位前缀注入到 system 消息顶部（没有 system 就新建一条）。
 *
 * **原地修改入参 messages 里的对象**（与 `thinking.ts` 的注入风格一致：调用点已经持有
 * 可变请求体）；但返回的 `messages` 数组是新数组，调用方可以安全替换。
 */
export function applyThinkEffort(
  messages: unknown,
  configName: string,
  level: ThinkEffortLevel | ''
): ThinkEffortApplyResult {
  const list = Array.isArray(messages) ? (messages as Record<string, any>[]) : []
  if (list.length === 0) return { messages: list, injected: '', reason: 'no_messages' }
  if (!level) {
    // 没要求档位：**仍然剥掉旧块**。否则同一会话里上一轮注入的 max 会在这一轮继续生效，
    // 让「用户把档位调低了」看起来完全没反应。
    stripAll(list)
    return { messages: list, injected: '', reason: 'no_level' }
  }
  if (!isThinkEffortSupportedModel(configName)) {
    stripAll(list)
    return { messages: list, injected: '', reason: 'unsupported_model' }
  }
  const prefix = thinkEffortPrefix(configName, level)
  if (!prefix) {
    stripAll(list)
    return { messages: list, injected: '', reason: 'unsupported_level' }
  }

  const block = THINK_EFFORT_MARK_START + prefix.replace(/\n+$/, '\n') + THINK_EFFORT_MARK_END
  stripAll(list)
  const sysIdx = list.findIndex((m) => m && m['role'] === 'system')
  if (sysIdx >= 0) {
    const sys = list[sysIdx]
    const content = sys['content']
    if (typeof content === 'string') {
      sys['content'] = block + content
    } else if (Array.isArray(content)) {
      // 结构化 content：前缀作为**第一个 text 块**插入（不拼进已有块，保持块边界）。
      content.unshift({ type: 'text', text: block.trimEnd() })
    } else {
      sys['content'] = block
    }
  } else {
    list.unshift({ role: 'system', content: block.trimEnd() })
  }
  return { messages: list, injected: level, reason: 'ok' }
}

/** 剥掉所有消息里的旧注入块（字符串 content 与结构化 text 块两种形态）。 */
function stripAll(list: Record<string, any>[]): void {
  for (const m of list) {
    if (!m || typeof m !== 'object') continue
    const content = m['content']
    if (typeof content === 'string' && content.includes('<<trae_think_effort>>')) {
      m['content'] = stripThinkEffortMark(content)
      continue
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as Record<string, any>)['text'] === 'string') {
          const p = part as Record<string, any>
          if (p['text'].includes('<<trae_think_effort>>')) p['text'] = stripThinkEffortMark(p['text'])
        }
      }
    }
  }
}
