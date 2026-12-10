/**
 * reasoning-effort.ts — OpenAI/Anthropic 思考强度 → TRAE 原生档位映射。
 * 移植自 Trae2api-cn `src/reasoning_effort.py`。
 *
 * ## 为什么只有 Remote 用得上
 *
 * TRAE 把档位存在 `custom_model` 对象里（`reasoning_effort_level` 或 `reasoning_effort`，
 * **二选一，绝不同时**）。源侧 `apply_reasoning_effort` 的唯一调用点在
 * `trae_remote_client.py:891` —— 也就是说 **SOLO / IDE 端点根本不带 `custom_model`**，
 * 客户端设的思考强度在那两条路上必然被忽略。
 *
 * 这就是「切到 Remote 能调思考强度」的全部技术依据：不是 Remote 更聪明，
 * 而是它多了一个能承载档位的字段。
 *
 * ## 档位与钳制
 *
 * 上游只有三档：`light` < `high` < `extra_high`。客户端可能送来 `low`/`medium`/`max`
 * 之类的别名，先归一化再**向下钳制**到该模型真正支持的档位（取 ≤ 请求档位的最高者，
 * 都超了就取最低支持档）。绝不向上越级——那会发一个上游没声明的值。
 */
import type { TraeReasoningEffortConfig } from './types'

/** 上游档位，由弱到强。索引即强度序，钳制算法依赖这个顺序。 */
export const TRAE_EFFORT_LEVELS = ['light', 'high', 'extra_high'] as const

export type TraeEffortLevel = (typeof TRAE_EFFORT_LEVELS)[number]

/**
 * 客户端别名 → 上游档位。
 *
 * 覆盖三种客户端口径：
 *  - OpenAI `reasoning_effort`：minimal/low/medium/high
 *  - Anthropic `thinking.effort` / `thinking.level`
 *  - 本网关自己的 `reasoningEffort`（见 src/types.ts Provider.reasoningEffort）
 *
 * ## 为什么 `high` 必须落到 `extra_high`（2026-10-14 修）
 *
 * DeepSeek Harness 的档位是**按模型声明**的，本地 profile 给 `trae/deepseek-v4.1-flash`
 * 声明的就是三档（`C:\Users\shiro\.dsh\profiles\desktop\cordis.patch.yml`）：
 *
 * ```yaml
 * reasoningEfforts:
 *   low: low
 *   medium: medium
 *   high: high
 * ```
 *
 * 也就是说线上只会出现 `low` / `medium` / `high` 三个字面值。而「default」那一档
 * **不下发字段**（DSH 用 `PROVIDER_DEFAULT_REASONING_VALUE` 表示「未指定」），
 * 所以它不该在别名表里占位 —— 否则「默认」会被静默解释成某个具体档位。
 *
 * 旧的映射把 `medium` 和 `high` 都折成 `high`，后果是：**用户能选三档，上游只收到两档，
 * 而且 `extra_high` 永远选不到** —— 思考强度的上限被我们自己的别名表砍掉了。
 * 现在三档对三档，一一对应，不塌陷：
 *
 * | 客户端 | 上游 |
 * |---|---|
 * | `low` / `minimal` / `none` | `light` |
 * | `medium` / `normal` | `high` |
 * | `high` / `xhigh` / `max` | `extra_high` |
 *
 * OpenAI 官方口径是 minimal/low/medium/high 四档，上游只有三档，所以 4→3 的塌陷
 * 必须发生在**最弱端**（`minimal` 与 `low` 合并），而不是最强端。
 */
const EFFORT_ALIASES: Record<string, TraeEffortLevel> = {
  // 最弱档。上游没有「关掉思考」，最低档就是它的等价物。
  none: 'light',
  minimal: 'light',
  min: 'light',
  low: 'light',
  light: 'light',
  // 中间档
  medium: 'high',
  mid: 'high',
  normal: 'high',
  // 最强档
  high: 'extra_high',
  xhigh: 'extra_high',
  'x-high': 'extra_high',
  extra_high: 'extra_high',
  'extra-high': 'extra_high',
  very_high: 'extra_high',
  max: 'extra_high',
  maximum: 'extra_high',
  // 公开 API 调用方（Codex / 部分 SDK）习惯用 `ultra` 表示最高档；上游把同一档叫
  // `extra_high`。不认它会让「明确要最强」的请求变成「没要求」（源侧别名表同款）。
  ultra: 'extra_high',
}

/**
 * 「客户端 high 不顶到最强档」时的别名表（`traeEffortHighAsMax === false`）。
 *
 * 与上面那张表**只差一个键**：`high` 落到中间档 `high`，而不是 `extra_high`。
 * 为什么值得做成开关而不是直接改默认值：
 *  - 上游只有三档，客户端（DSH / OpenAI SDK）常用 low/medium/high；
 *  - 默认表把三者一一映射（medium→high, high→extra_high），代价是**选 high 就等于选最强档**，
 *    实测表现就是「思考时间非常长」；
 *  - 但「一一映射」本身也有正当理由（三档不塌陷），所以两种口径都要能选，
 *    默认保持既有行为，由面板显式切到上游口径。
 *
 * 注意 `xhigh` / `max` / `ultra` 等**显式的**最强档别名**不受影响** —— 用户明确要最强档时
 * 必须还是最强档，这个开关只重新解释含义暧昧的 `high`。
 */
const EFFORT_ALIASES_HIGH_IS_MID: Record<string, TraeEffortLevel> = {
  ...EFFORT_ALIASES,
  high: 'high',
  // OpenAI 的 `medium` 与上游 `high` 同义，保持不动（否则 medium/high 会双双塌到 light）。
}

/**
 * `dsh-connect-trae` 口径的档位表（`WIRE_EFFORT_MAP`，index.js:511-517）。
 *
 * ```js
 * low: "light", medium: "medium", high: "high", xhigh: "extra_high", max: "max"
 * ```
 *
 * ## 与上面两张表的区别（这是「照插件调整」的核心）
 *
 * 插件把 DSH 的 `high` 发成上游 **`high`（中间档）**，而不是 `extra_high`（最强档）。
 * 这就是为什么同一个 `deepseek-v4.1-flash`：
 *  - 在插件里 —— 默认档 `high` → 上游 `high`，**不过度思考**，速度正常；
 *  - 在旧网关里 —— `high` → `extra_high`，**思考时间非常长**。
 *
 * 同一份模型、同一条上游通道，差的就是这一格映射。
 *
 * ## 两个刻意的取舍
 *
 * 1. **`medium` 透传成 `medium`**（插件原样）：上游实测的档位选项里出现过
 *    `["light","high"]` / `["high","extra_high"]` / 三档全有 / 缺省，**没有** `medium`。
 *    所以 `medium` 会被 `clampEffortLevel` 向下钳到该模型真正支持的档位，
 *    绝不会把一个上游没声明的值发出去。这与插件"只发模型声明过的档位"语义一致
 *    （插件更严格：直接删字段；这里靠钳制达成同一效果）。
 * 2. **`max` 也透传**：上游今天还没发布 `max`，但一旦发布，插件口径能直接用上，
 *    而旧表会把 `max` 折成 `extra_high`（用户选 Max 得到的是次强档）。
 *    同样由钳制兜底：上游没声明就降档。
 */
const EFFORT_ALIASES_PLUGIN: Record<string, TraeEffortLevel> = {
  // 最弱档：上游没有「关掉思考」，最低档就是等价物。
  none: 'light',
  minimal: 'light',
  min: 'light',
  low: 'light',
  light: 'light',
  // 中间档：**透传**，交给 clamp 按模型声明决定实际落点。
  medium: 'high',
  mid: 'high',
  normal: 'high',
  high: 'high',
  // 最强档
  xhigh: 'extra_high',
  'x-high': 'extra_high',
  extra_high: 'extra_high',
  'extra-high': 'extra_high',
  very_high: 'extra_high',
  max: 'extra_high',
  maximum: 'extra_high',
  ultra: 'extra_high',
}

/**
 * 档位映射选项。
 *
 * `highAsMax`（默认 `true`）= 客户端 `high` 顶到上游 `extra_high`（既有行为）。
 * 传 `false` 改为 `dsh-connect-trae` 口径：`high` → 上游 `high`（中间档）。
 */
export interface EffortMappingOptions {
  highAsMax?: boolean
}

/**
 * 归一化一个档位字符串；不认识 → ''（不猜）。
 *
 * `highAsMax` 三态：
 *  - `undefined` / `true` —— 旧口径（`high` → `extra_high`）；
 *  - `false` —— 插件口径（`high` → `high`）。
 */
export function normalizeEffortLevel(value: unknown, opts?: EffortMappingOptions): TraeEffortLevel | '' {
  const text = String(value ?? '').trim().toLowerCase().replace(/ /g, '_')
  const table = opts?.highAsMax === false ? EFFORT_ALIASES_PLUGIN : EFFORT_ALIASES
  return table[text] ?? ''
}

/**
 * Anthropic `thinking.budget_tokens` → 档位（源侧 `_budget_level`）。
 *
 * 阈值与源侧一致（<4096 light / <16384 high / 其余 extra_high）。刻意**不**把
 * `budget_tokens=0` 当 light：0 表示「没要求」，交给调用方的其它字段决定。
 */
export function effortLevelFromBudget(budget: unknown): TraeEffortLevel | '' {
  const tokens = Number(budget)
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens < 4096) return 'light'
  if (tokens < 16384) return 'high'
  return 'extra_high'
}

/**
 * 从请求体里读出客户端要的档位。
 *
 * 读取顺序（先具体后笼统）：`reasoning_effort` / `reasoningEffort` / `thinking_effort`
 * → `reasoning.effort` → `thinking.effort`|`thinking.level` → `thinking.budget_tokens`。
 */
export function requestedEffortLevel(body: unknown, opts?: EffortMappingOptions): TraeEffortLevel | '' {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ''
  const obj = body as Record<string, any>
  for (const key of ['reasoning_effort', 'reasoningEffort', 'thinking_effort']) {
    const level = normalizeEffortLevel(obj[key], opts)
    if (level) return level
  }
  const reasoning = obj['reasoning']
  if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
    const level = normalizeEffortLevel((reasoning as Record<string, any>)['effort'], opts)
    if (level) return level
  }
  const thinking = obj['thinking']
  if (thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    const t = thinking as Record<string, any>
    const level = normalizeEffortLevel(t['effort'] ?? t['level'], opts)
    if (level) return level
    const byBudget = effortLevelFromBudget(t['budget_tokens'] ?? t['budgetTokens'])
    if (byBudget) return byBudget
  }
  return ''
}

/**
 * 上游目录里**声明**的档位名 → `TraeEffortLevel`。
 *
 * 必须先按**原生**档位名解释，再退回客户端别名。原因：`high` 既是上游原生档位名、
 * 又是客户端别名，而两者含义不同 —— 原生 `high` 是中间档，客户端 `high` 是最强档。
 *
 * 若统一走客户端别名表，`options: ['light','high','extra_high']` 会被读成
 * `['light','extra_high']`，于是 `clampEffortLevel` 认为「该模型没有中间档」，
 * 把 `medium` 的请求钳到 `light` —— 既静默降了档，又让「模型支持哪些档位」这个
 * **安全边界**失真（反过来还可能把上游没声明的档位发出去）。
 */
function declaredEffortLevel(value: unknown, opts?: EffortMappingOptions): TraeEffortLevel | '' {
  const text = String(value ?? '').trim().toLowerCase().replace(/ /g, '_')
  if (text === 'light' || text === 'high' || text === 'extra_high') return text
  // 兜底：容忍目录里写客户端别名（如 `medium`）
  return normalizeEffortLevel(text, opts)
}

/**
 * 该模型支持哪些档位。
 *
 * `support_thinking` 不为真 → 返回空数组（= 该模型不接受档位，一个字都不要写进请求）。
 * 这是本模块的**安全边界**：上游没声明支持就绝不投递，避免给上游塞它不认识的字段。
 */
export function supportedEffortLevels(
  config: TraeReasoningEffortConfig | undefined | null,
  opts?: EffortMappingOptions
): TraeEffortLevel[] {
  if (!config || typeof config !== 'object') return []
  if (!config.support_thinking) return []
  const options = Array.isArray(config.options) ? config.options : []
  const normalized = new Set(options.map((o) => declaredEffortLevel(o, opts)).filter(Boolean))
  return TRAE_EFFORT_LEVELS.filter((level) => normalized.has(level))
}

/**
 * 客户端**原始**档位字面值（诊断用）。
 *
 * 为什么要单独暴露它：`requestedEffortLevel` 会把 `high` 归一成 `extra_high`，
 * 于是日志里只看得到归一化后的结果 —— **无法证明客户端到底发了什么词**。
 * 排查「我选了 high 怎么没变强」时，第一个要确认的就是「上游收到的原始值是什么」。
 * 优先级与 `requestedEffortLevel` 完全一致，保证两者指向同一个字段。
 */
export function rawRequestedEffort(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ''
  const obj = body as Record<string, any>
  for (const key of ['reasoning_effort', 'reasoningEffort', 'thinking_effort']) {
    const raw = String(obj[key] ?? '').trim()
    if (raw) return raw
  }
  const reasoning = obj['reasoning']
  if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
    const raw = String((reasoning as Record<string, any>)['effort'] ?? '').trim()
    if (raw) return raw
  }
  const thinking = obj['thinking']
  if (thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    const t = thinking as Record<string, any>
    const raw = String(t['effort'] ?? t['level'] ?? '').trim()
    if (raw) return raw
    const budget = Number(t['budget_tokens'] ?? t['budgetTokens'])
    if (Number.isFinite(budget) && budget > 0) return `budget_tokens=${budget}`
  }
  return ''
}

/**
 * 客户端是否**明确要求关掉思考**（OpenAI 语义的 `reasoning_effort: "none"`）。
 *
 * 为什么必须与 `requestedEffortLevel` 分开判：上游档位表里没有「关」，所以 `none`
 * 在上游侧被降级成最低档 `light`（见 EFFORT_ALIASES）。但「上游只能降到最低档」与
 * 「客户端要看思考过程」是**两件事** —— 不能因为归一化出了 `light` 就把
 * `reasoning_content` 下发给一个明确说了不要思考的客户端。
 */
export function reasoningDisabledByRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const obj = body as Record<string, any>
  const isNone = (value: unknown): boolean => String(value ?? '').trim().toLowerCase() === 'none'
  for (const key of ['reasoning_effort', 'reasoningEffort', 'thinking_effort']) {
    if (isNone(obj[key])) return true
  }
  const reasoning = obj['reasoning']
  if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
    if (isNone((reasoning as Record<string, any>)['effort'])) return true
  }
  const thinking = obj['thinking']
  if (thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    const t = thinking as Record<string, any>
    if (isNone(t['effort']) || isNone(t['level'])) return true
  }
  return false
}

/**
 * 向下钳制：取 ≤ 请求档位的最高支持档；都超了就取最低支持档。
 * 请求档位为空或模型不支持任何档位 → ''（不施加）。
 */
export function clampEffortLevel(requested: TraeEffortLevel | '', supported: TraeEffortLevel[]): TraeEffortLevel | '' {
  if (!requested || supported.length === 0) return ''
  const rank = TRAE_EFFORT_LEVELS.indexOf(requested)
  const eligible = supported.filter((level) => TRAE_EFFORT_LEVELS.indexOf(level) <= rank)
  return eligible.length > 0 ? eligible[eligible.length - 1] : supported[0]
}

/**
 * `dsh-connect-trae` 的 `WIRE_EFFORT_MAP` 原表（index.js:511-517），逐字对齐。
 *
 * ```js
 * low: "light", medium: "medium", high: "high", xhigh: "extra_high", max: "max"
 * ```
 *
 * ## 与上面几张表的关键区别：**它不是"归一化到三档"**
 *
 * 上面两张表把一切折进 `TRAE_EFFORT_LEVELS`（只有 `light`/`high`/`extra_high` 三个值），
 * 因为 `custom_model.reasoning_effort_config` 只声明这三档、且要用索引做钳制。
 *
 * 这张表是**SOLO 顶层字段**的翻译表，语义完全不同：
 *  - 上游 `llm_utils_chat` 的 `reasoning_effort` 是**字符串直传**，没有"声明列表"可查；
 *  - 所以不能钳制（钳制需要一份可信的档位清单，SOLO 目录不提供）；
 *  - 插件因此选择：认识的词翻译成上游拼写，**不认识的词直接删字段**，让上游用它自己的默认档。
 *
 * `max` 在这张表里映射成 `'max'` 而不是 `'extra_high'` —— 这是插件的原样行为，
 * 也与上游未来可能发布 `max` 的预期一致。若上游不认，它自己会忽略。
 */
const SOLO_WIRE_EFFORT_MAP: Record<string, string> = {
  low: 'light',
  medium: 'medium',
  high: 'high',
  xhigh: 'extra_high',
  max: 'max',
}

/**
 * 把客户端的档位词翻译成 **SOLO 顶层 `reasoning_effort`** 的上游拼写。
 *
 * 返回 `''` = **不要下发这个字段**（不是"下发空串"）。
 *
 * ## 为什么 SOLO 也需要翻译（此前漏了）
 *
 * 插件在 `prepareSoloBody` 里把 `reasoning_effort` 作为 `llm_utils_chat` 的**顶层字段**
 * 直传（index.js:6463），并在 `solo-bridge.ts` 里先经 `WIRE_EFFORT_MAP` 翻译。
 * 本仓库的 SOLO 路径此前**原样透传** DSH 的档位词：
 *
 * | DSH | 插件发 | 旧网关发 |
 * |---|---|---|
 * | `low` | `light` | `low` ❌ |
 * | `xhigh` | `extra_high` | `xhigh` ❌ |
 * | `high` | `high` | `high` ✓ |
 *
 * `low` / `xhigh` 不是上游词汇，上游会忽略它 —— 于是模型跑在自己的默认档上，
 * 用户以为自己在调强度，实际什么都没发生。这不会让模型"变笨"（默认档通常是 `high`），
 * 但会让 `low`（想更快）和 `xhigh`（想更强）**两个方向同时失效**。
 *
 * ## 为什么接受 `medium` / `max` 这两个上游未必支持的词
 *
 * 与插件同一取舍：它们是上游**自己的**词汇（`trae-chat-core.model.reasoning_effort.*`
 * 的 i18n 键里就有），只是当前未对所有模型发布。发出去最坏是被忽略（等于不发），
 * 而不发则一定会退回默认档。既然 SOLO 没有声明清单可查，**保留用户意图**比替上游猜更合适。
 *
 * ## 为什么"不认识就删"而不是"退到 high"
 *
 * 插件把这条写成了硬规则（issue #60）：旧实现 `effort === 'low' ? 'light' : ... : 'high'`
 * 会把**每一个**未识别的词都发成 `high` —— 那不是无害的默认值，而是一次**静默降级**：
 * 用户选 Max 得到的是 `high`，既没报错也没日志。删字段则让上游用它真实的默认档，
 * 至少那个值是模型自己的行为，而不是我们替它编的。
 */
export function soloWireEffort(value: unknown): string {
  const text = String(value ?? '').trim().toLowerCase().replace(/ /g, '_')
  if (!text) return ''
  const direct = SOLO_WIRE_EFFORT_MAP[text]
  if (direct) return direct
  // 上游原生拼写（客户端直接说 `light` / `extra_high`）原样放行。
  if (text === 'light' || text === 'extra_high') return text
  // 其余别名（minimal / none / ultra / very_high …）折进最近的已知档，
  // 但**只在能确定语义时**：none/minimal 明确表示"最弱"，ultra/very_high 明确表示"最强"。
  const viaClientTable = normalizeEffortLevel(text, { highAsMax: false })
  if (viaClientTable) return SOLO_WIRE_EFFORT_MAP[viaClientTable] ?? viaClientTable
  return ''
}

/**
 * 把档位写进 SOLO 请求体的**顶层** `reasoning_effort`（返回新对象，不改入参）。
 *
 * 与 `applyReasoningEffort`（写 `custom_model`，仅 Remote）是一对平行实现：
 * 两条传输承载档位的**位置不同**，不能互相替代。
 *
 * - 无档位请求 → 删掉入参里已有的 `reasoning_effort`（不让它裸奔到上游）；
 * - 档位词不认识 → 同样删掉（见 `soloWireEffort` 的注释）。
 *
 * 返回 `[新 body, 实际下发值]`；未下发时值为 `''`。
 */
export function applySoloReasoningEffort(
  body: Record<string, unknown> | null | undefined,
  opts?: EffortMappingOptions
): [Record<string, unknown>, string] {
  if (!body || typeof body !== 'object') return [{}, '']
  /**
   * ⚠️ 必须优先用**原始词**，不能用 `requestedEffortLevel` 的结果。
   *
   * 后者是给 Remote 的 `custom_model` 用的三档归一化表：它会把 `high` 折成
   * `extra_high`、`low` 折成 `light`。拿归一化结果再喂 `soloWireEffort`，
   * 就等于让 SOLO 也吃 Remote 的三档口径 —— `high` 会被当成 `extra_high` 发出去，
   * 正是我们要修的那个「过度思考」。SOLO 的上游词汇是**五档**，不是三档。
   *
   * `budget_tokens` 是唯一需要归一化的入口（它没有对应的词，只有数字），
   * 所以只在原始词是预算形态时才回退到 `requestedEffortLevel`。
   */
  const raw = rawRequestedEffort(body)
  const source = raw.startsWith('budget_tokens=') ? requestedEffortLevel(body, opts) : raw
  const wire = soloWireEffort(source)
  const updated: Record<string, unknown> = { ...body }
  if (!wire) {
    delete updated['reasoning_effort']
    return [updated, '']
  }
  updated['reasoning_effort'] = wire
  return [updated, wire]
}

/**
 * 把档位写进 `custom_model`（返回新对象，不改入参）。
 *
 * **键名互斥**是硬约束：模型对象里已经有 `reasoning_effort_level` 就写它、删掉
 * `reasoning_effort`，反之亦然。两个同时出现时上游行为未定义（源侧同样只保留一个）。
 *
 * 返回 `[新 custom_model, 实际生效的档位]`；未施加时档位为 `''`。
 */
export function applyReasoningEffort(
  customModel: Record<string, any> | null | undefined,
  body: unknown,
  opts?: EffortMappingOptions
): [Record<string, any> | null | undefined, TraeEffortLevel | ''] {
  if (!customModel || typeof customModel !== 'object') return [customModel, '']
  const config = customModel['reasoning_effort_config'] as TraeReasoningEffortConfig | undefined
  const level = clampEffortLevel(requestedEffortLevel(body, opts), supportedEffortLevels(config, opts))
  if (!level) return [{ ...customModel }, '']
  const updated: Record<string, any> = { ...customModel }
  if ('reasoning_effort_level' in updated) {
    updated['reasoning_effort_level'] = level
    delete updated['reasoning_effort']
  } else {
    updated['reasoning_effort'] = level
    delete updated['reasoning_effort_level']
  }
  return [updated, level]
}
