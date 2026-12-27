/**
 * proxy.ts — TRAE SOLO 上游转发（移植自 traework2api/internal/server/handler.go）。
 *
 * 核心链路（对齐 Go handler.chatCompletions）：
 *   1. 模型映射：auto/空 → 默认 glm-5.2；剥 __suffix；下划线 → 横线归一化。
 *   2. 单请求最多轮转 3 个账号：pool 挑积分最高者 → token 临近过期先 ExchangeToken
 *      刷新 → llm_utils_chat 转发（prepareBody 已强制 stream:true）。
 *   3. 流式：SOLO SSE → OpenAI SSE 转换，流内业务错误（1005/5xx）冷却账号；
 *      非流式：聚合 SOLO SSE 为单条 chat.completion，聚合失败按错误分类冷却并继续轮转。
 *   4. 错误分类（SPEC §4.3）：1005 plan → 12h 冷却；429 → 60s；401 → 禁用；
 *      404 → 60s 短冷却（不累计 errCount）；其余 → 累计错误 3 次冷却 10m。
 */
import type { Env, Provider } from '../types'
import { withSSEKeepAlive } from '../opencode'
import { getPerfSettings } from '../perf'
import { TRAE_CONNECT_DEADLINES_MS, TRAE_DEFAULT_MODEL, TRAE_KEEPALIVE_MS, TRAE_RAW_MAX_HISTORY_CHARS, TRAE_RAW_MAX_MESSAGES, TRAE_RAW_MAX_TOOL_SCHEMA_CHARS, TRAE_REMOTE_AGENT_PROBE_MS, TRAE_REMOTE_FIRST_EVENT_TIMEOUT_MS, TRAE_STATIC_MODEL_IDS, TRAE_STREAM_IDLE_TIMEOUT_MS, TRAE_WORK_CONSTANTS, isWorkModel, normalizeTraeModelName, resolveSoloFunctionForModel } from './constants'
import { chatStream, chatWorkStream, exchangeToken, extractLastUserPrompt, isTraeAccessRejected, isTraeQuotaError, isTraeRateLimitError, isTraeRequestSideError, needsTraeRefresh, parseAuth, probeTraeCredits, type TraeConnectTiming } from './upstream'
import { isRemoteOnlyModel, RemoteQueryTooLargeError, TRAE_REMOTE_QUERY_MAX_CHARS, type HistoryBudget } from './payload'
import { aggregateSoloSse, aggregateWorkSse, soloStreamToOpenAIStream, workStreamToOpenAIStream } from './sse'
import { aggregateAgentV3Sse, agentV3StreamToOpenAIStream, agentV3Tools, chatAgentV3Stream } from './agent-v3'
import { aggregateWebSse, webStreamToOpenAIStream } from './web-sse'
import { createRemoteSession, effectiveRemoteConcurrency, preflightFirstModelEvent, streamRemoteEvents, stopRemoteSession, type RemoteSessionTrace } from './remote'
import { countImageBlocks, historyHasToolProtocol, prepareRemoteMessages } from './remote-messages'
import { extractImageParts } from './resource-upload'
import {
  TRAE_REMOTE_LEASE_TOUCH_MS,
  registerRemoteSession,
  touchRemoteSession,
  unregisterRemoteSession,
} from './session-registry'
import { applySoloReasoningEffort, rawRequestedEffort, reasoningDisabledByRequest, requestedEffortLevel, type EffortMappingOptions, type TraeEffortLevel } from './reasoning-effort'
import { applyThinkEffort } from './think-effort'
import type { TraeRemoteEvent } from './types'
import type { SOLOStreamError, TraeAccount } from './types'
import { writeLog } from '../admin'
import {
  acquireTraeSession,
  cooldownTraeAccount,
  cooldownTraeWorkAccount,
  disableTraeAccount,
  getTraeAccounts,
  noteTraeError,
  noteTraeSuccess,
  noteTraeWorkError,
  noteTraeWorkSuccess,
  pickTraeAccount,
  pickTraeWorkAccount,
  releaseTraeSession,
  resolveTraeCooldown,
  saveTraeAccount,
  setTraeCredits,
  setTraeWorkCredits,
} from './pool'
import type { TraeCooldownConfig } from './pool'

export const TRAE_PROVIDER_ID = 'trae'

/** 单请求最多换号次数（Go 默认 3）。 */
const MAX_ROTATE = 3

/**
 * token 预刷新阶段（`exchangeToken` → `doJson`）的连接层失败撞满几次即停止换号。
 *
 * 与转发阶段的区别：刷新打的是另一个端点、失败后账号已被 `tried` 排除，且刷新失败本就
 * 走客户端重试，没有必要再为它排阶梯。保持 1（2026-10-08 由 2 收到 1），语义不变。
 */
const MAX_TRANSPORT_ATTEMPTS = 1

/**
 * 转发阶段（`chatStream` / `chatWorkStream`）的建连死线阶梯：第 n 段（0 基）取
 * `TRAE_CONNECT_DEADLINES_MS[n]`，越界钳到最后一段（正常不会越界——重发条件里已判过）。
 *
 * 用「段」而不是「次数」：2026-10-08 把尝试次数 2→1 只是缩短死等，**没有引入任何成功率**
 * ——两段用的是同一个 30s 死线，坏连接两段都会撞满。改为阶梯后，每段一撞就立刻换新连接重发。
 *
 * 注意（2026-10-10 实测）：阶梯只降低死等、并多给一次「换连接」的机会，**并不能消除 503**
 * ——上线后 36/36 次 503 全是「两段皆死」。坏窗口的最终兜底仍是客户端 0.5s 重试。
 * 理由与实测见 `constants.ts` 的 `TRAE_CONNECT_DEADLINES_MS` 注释。
 */
function transportStageDeadlineMs(stage: number): number {
  const i = Math.min(Math.max(stage, 0), TRAE_CONNECT_DEADLINES_MS.length - 1)
  return TRAE_CONNECT_DEADLINES_MS[i]
}

/** 阶梯是否还有下一段（`usedStages` = 已用掉的段数）。 */
function hasNextTransportStage(usedStages: number): boolean {
  return usedStages < TRAE_CONNECT_DEADLINES_MS.length
}

/**
 * transport 失败是否该在原账号上换一条新连接重发。
 *
 * 两个条件缺一不可：
 *  - `connectTimeout === true`：这次失败是**网关自己的定时器**掐的（连接是「死」的）。
 *    上游/网络自己断的（`timeout=false`）不重发——那有可能是真错误，交给原有兜底链，
 *    否则会把「上游明确拒绝」变成「再撞一次」。
 *  - 阶梯还有下一段：第 2 段用的是 30s，保证改前能成功的请求改后仍能成功。
 *
 * 刻意**不换账号**：transport 与账号健康无关（`applyChatError` 对它不罚号），换号只是白耗
 * 健康号配额；唯一要变的变量就是「连接」本身。
 */
function shouldRetryOnFreshConnection(connectTimeout: boolean, usedStages: number): boolean {
  return connectTimeout && hasNextTransportStage(usedStages)
}

/** 是否是 TRAE SOLO 提供商（id 固定或用 trae 域）。 */
export function isTraeProvider(provider: Provider): boolean {
  return Boolean(provider.id === TRAE_PROVIDER_ID || (provider.baseUrl && provider.baseUrl.includes('trae')))
}

/**
 * 大小写不敏感查找已知模型名（对齐 Trae2api-cn `_UPSTREAM_MODEL_CASE`，83a782d）。
 *
 * 上游 config_name 带大小写（`DeepSeek-V4.1-Flash`），而 `/v1/models` 之外的手写调用方
 * 常回投小写（`deepseek-v4.1-flash`）；`normalizeTraeModelName` 只做 `_`→`-` 与首字母大写，
 * 会把 `DeepSeek` 变成 `Deepseek`，于是这类请求此前一律 400 unknown model。
 *
 * **命中唯一才返回**：若已知表里存在仅大小写不同的两个真实模型，返回 null 让调用方报错，
 * 不在两个模型之间猜。
 */
function caseInsensitiveModelLookup(known: ReadonlySet<string>, model: string): string | null {
  const lower = model.toLowerCase()
  let hit: string | null = null
  for (const id of known) {
    if (id.toLowerCase() !== lower) continue
    if (hit !== null && hit !== id) return null
    hit = id
  }
  return hit
}

/**
 * 模型映射（SPEC §4.5）：
 *   "glm-5.2"（config_name）    → 直接转发
 *   "glm-5.2__dev"（内部名）    → 去掉后缀映射回 config_name
 *   "deepseek-v4.1-flash"（小写）→ 大小写不敏感回映射到上游 config_name
 *   "auto" / ""                 → 默认模型
 *   其他未知（归一化后仍不匹配） → 抛错
 */
export function mapTraeModel(model: string, known: ReadonlySet<string>): string {
  const m = (model || '').trim()
  if (m === '' || m === 'auto') return TRAE_DEFAULT_MODEL
  if (m.toLowerCase() === 'work') return TRAE_WORK_CONSTANTS.DefaultWorkModel
  let base = m
  const i = m.indexOf('__')
  if (i >= 0) base = m.substring(0, i)
  if (known.has(base)) return base
  if (isWorkModel(base)) return base
  const ciBase = caseInsensitiveModelLookup(known, base)
  if (ciBase !== null) return ciBase
  // 宽松匹配：下划线 → 横线（deepseek_v4_pro → Deepseek-V4-Pro）
  const norm = normalizeTraeModelName(base)
  if (known.has(norm)) return norm
  if (isWorkModel(norm)) return norm
  const ciNorm = caseInsensitiveModelLookup(known, norm)
  if (ciNorm !== null) return ciNorm
  throw new Error(`unknown model ${model}`)
}

/**
 * 从请求体里取**客户端自带的**会话 id（没有就返回 undefined，由 `prepareBody` 现生成）。
 *
 * 为什么读这几个键：OpenAI SDK / Codex / DSH 都会带会话标识，只是键名不同
 *（`session_id` 最常见；`conversation_id` 是 Responses 口径；`user` 有时被客户端塞成
 * 稳定会话键）。上游用它做前缀缓存锚点与账单归集，我们只做「有就透传」，不做推断。
 *
 * **刻意不读 `metadata` / 任意嵌套字段**：猜错会把两个无关请求并成一条账单，
 * 那比「没有 session_id」更糟。
 */
function requestedTraeSessionId(body: Record<string, unknown>): string | undefined {
  for (const key of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
    const v = body[key]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return undefined
}

/**
 * 管理后台"测试连接"（handleTestModel 的 TRAE 分支）。
 * 不能像普通 OpenAI 提供商那样 POST baseUrl/chat/completions——TRAE 上游是 SOLO 私有协议，
 * 且账号凭证存于 provider.apiKeys（每个 key 是一个账号 JSON），Bearer 直发必然失败。
 * 这里走真实账号池发最小请求验证：挑健康账号 → llm_utils_chat / Work 通道 → 读到首个字节即视为连接成功。
 */
/**
 * 面板「测试模型」的官方通道兜底：SOLO llm_utils_chat 返回通道级 access_rejected 时，
 * 改用 create_agent_task 发一次最小请求并确认有产出。403 与账号无关，换官方通道即可出字。
 */
async function testTraeModelViaAgentV3(account: TraeAccount, configName: string): Promise<{ success: boolean; message: string; statusCode?: number }> {
  try {
    const resp = await chatAgentV3Stream(account, {
      model: configName,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }, configName)
    if (!resp.body) return { success: false, message: '官方通道返回空响应体' }
    const text = await resp.text()
    const agg = aggregateAgentV3Sse(text, configName, { allowedNames: new Set<string>() })
    if (agg.err) {
      return { success: false, statusCode: 200, message: `官方通道返回错误: ${agg.err.msg.substring(0, 200)}` }
    }
    const msg = (agg.resp as any)?.choices?.[0]?.message
    const hasOutput = !!(msg?.content || msg?.reasoning_content || (msg?.tool_calls && msg.tool_calls.length > 0))
    if (!hasOutput) return { success: false, message: '官方通道无输出' }
    return { success: true, message: '连接成功（官方 create_agent_task 通道）', statusCode: resp.status }
  } catch (e) {
    const err = e as Error & { kind?: string; status?: number }
    return {
      success: false,
      message: `官方通道连接失败: ${(err.message || '未知错误').substring(0, 200)}`,
      statusCode: err.status,
    }
  }
}

export async function testTraeModel(
  env: Env,
  provider: Provider,
  modelId: string
): Promise<{ success: boolean; message: string; statusCode?: number }> {
  const known = new Set<string>()
  for (const m of provider.models || []) known.add(m.id)
  for (const id of TRAE_STATIC_MODEL_IDS) known.add(id)
  let configName: string
  try {
    configName = mapTraeModel(modelId, known)
  } catch {
    return { success: false, message: `未知模型 ${modelId}` }
  }
  const accounts = getTraeAccounts(provider)
  if (accounts.length === 0) {
    return { success: false, message: '未配置 TRAE 账号，请先「登录账号」后再测试' }
  }

  // Work 专有通道模型测试
  if (isWorkModel(configName)) {
    const workAccount = await pickTraeWorkAccount(env, provider.id, accounts, new Set(), provider.preferTraeUid)
    if (!workAccount) {
      return { success: false, message: '没有可用 Work 账号（全部冷却/禁用）' }
    }
    try {
      const resp = await chatWorkStream(workAccount, configName, 'hi')
      if (!resp.body) return { success: false, message: '上游 Work 返回空响应体' }
      const reader = resp.body.getReader()
      const { value } = await reader.read()
      await reader.cancel().catch(() => {})
      if (!value || value.length === 0) {
        return { success: false, message: '上游 Work 无输出' }
      }
      return { success: true, message: 'Work 连接成功', statusCode: resp.status }
    } catch (e) {
      const err = e as Error & { kind?: string; status?: number }
      return {
        success: false,
        message: `Work 连接失败: ${(err.message || '未知错误').substring(0, 200)}`,
        statusCode: err.status,
      }
    }
  }

  const account = await pickTraeAccount(env, provider.id, accounts, new Set(), provider.preferTraeUid)
  if (!account) {
    return { success: false, message: '没有可用账号（全部冷却/禁用），请刷新状态或签到解冻' }
  }
  try {
    const resp = await chatStream(account, {
      model: configName,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      stream: true,
    })
    if (!resp.body) return { success: false, message: '上游返回空响应体' }
    // 首字节非空只代表"握手通了"，不代表模型可用：SOLO 流内 error（1005 plan 不足
    // / 4008 配额耗尽等）也是非空字节，若只读首字节会误判为"连接成功"。
    // 这里解析首块：命中 `event: error` 则如实报失败并带真实错误码。
    const reader = resp.body.getReader()
    const { value } = await reader.read()
    await reader.cancel().catch(() => {})
    if (!value || value.length === 0) {
      return { success: false, message: '上游无输出（可能被限流或 plan 权益不足）' }
    }
    const firstText = new TextDecoder().decode(value)
    const errHit = /event:\s*error\s*\r?\ndata:\s*([^\n]*)/i.exec(firstText)
    if (errHit) {
      return {
        success: false,
        statusCode: resp.status,
        message: `连接成功但模型不可用（上游 error）: ${(errHit[1] || '无详情').trim()}`,
      }
    }
    return { success: true, message: '连接成功', statusCode: resp.status }
  } catch (e) {
    const err = e as Error & { kind?: string; status?: number }
    if (err.kind === 'access_rejected') return testTraeModelViaAgentV3(account, configName)
    return {
      success: false,
      message: `连接失败: ${(err.message || '未知错误').substring(0, 200)}`,
      statusCode: err.status,
    }
  }
}

/**
 * 管理后台"测试账号凭证"（handleTestKey 的 TRAE 分支）。
 * 针对单个粘贴进去的账号 JSON 做连通性验证：parseAuth 解析 → 用该账号发最小
 * llm_utils_chat 请求 → 读到首字节即成功。不触碰账号池，避免测试副作用冷却真实账号。
 */
export async function testTraeCredential(
  jsonText: string
): Promise<{ success: boolean; message: string; statusCode?: number }> {
  let account
  try {
    account = parseAuth(jsonText)
  } catch (e) {
    return { success: false, message: `凭证解析失败: ${(e as Error).message || '未知错误'}` }
  }
  try {
    const resp = await chatStream(account, {
      model: TRAE_DEFAULT_MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      stream: true,
    })
    if (!resp.body) return { success: false, message: '上游返回空响应体' }
    // 同上：只读首字节会漏掉流内 error，这边也校验首块 error 事件
    const reader = resp.body.getReader()
    const { value } = await reader.read()
    await reader.cancel().catch(() => {})
    if (!value || value.length === 0) {
      return { success: false, message: '上游无输出（可能被限流或 plan 权益不足）' }
    }
    const firstText = new TextDecoder().decode(value)
    const errHit = /event:\s*error\s*\r?\ndata:\s*([^\n]*)/i.exec(firstText)
    if (errHit) {
      return {
        success: false,
        statusCode: resp.status,
        message: `连接成功但模型不可用（上游 error）: ${(errHit[1] || '无详情').trim()}`,
      }
    }
    return { success: true, message: '连接成功', statusCode: resp.status }
  } catch (e) {
    const err = e as Error & { kind?: string; status?: number }
    if (err.kind === 'access_rejected') return testTraeModelViaAgentV3(account, TRAE_DEFAULT_MODEL)
    return {
      success: false,
      message: `连接失败: ${(err.message || '未知错误').substring(0, 200)}`,
      statusCode: err.status,
    }
  }
}

/** OpenAI 兼容错误响应。 */
function openaiError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({
    error: { message, type: 'api_error', code },
  }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/**
 * 请求侧参数错的 OpenAI 兼容 4xx 终态。
 *
 * 与 openaiError 分开的理由有两条，都不能省：
 *  1. `type` 必须是 invalid_request_error —— 客户端据此区分「我发的 body 有问题」与
 *     「网关/上游故障」，前者重试无用；
 *  2. 状态码必须原样回 4xx —— 不能退化成 503「账号池无可用账号」。把请求侧问题伪装成
 *     账号问题正是本层要修的误导（用户看到 503 会去查账号池，而账号池是健康的）。
 *
 * 上游原文截断 + 剥离控制字符后透传（对齐本仓脱敏口径；错误原因要可诊断）。
 */
function traeClientParamsError(detail: string, httpStatus = 400): Response {
  const status = httpStatus >= 400 && httpStatus < 500 ? httpStatus : 400
  const text = String(detail || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().substring(0, 300)
  return new Response(JSON.stringify({
    error: {
      message: '请求参数被上游拒绝（同一 body 换任何账号都会撞同一校验，已停止轮转）'
        + (text ? '：' + text : ''),
      type: 'invalid_request_error',
      code: 'client_params',
    },
  }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/**
 * 连接层失败（网关↔TRAE 上游）落 KV 日志。
 *
 * 2026-10-07 定责（DSH 会话 `session-5890068d`）：这类 503 原先**一条日志都不落**，
 * 面板「系统日志」完全看不到，只能靠翻 DSH 会话记录反推「每次 62s ≈ 2×30s 建连超时」。
 * 与 cline 的 `[cline-attempt]` 同一纪律：定性字段必须落 KV，否则线上排查只能靠猜。
 *
 * 固定字段：`connect=<ms>`（连接阶段实际耗时）、`timeout=<true|false>`（是否被网关
 * 自己的 30s 定时器掐断）。据此可判：30s 常量是否在误杀「其实 31-60s 才出响应头」
 * 的合法请求（对照成功路径 `[trae-stream] ... connect=` 的分布），还是上游确实整段不通。
 */
function logTraeTransport(env: Env, msg: string): Promise<void> {
  console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
  // 有意 await（与 cline `[cline-attempt]` 同口径）：响应返回时日志已落盘，
  // 避免 isolate 收尾时丢掉这条唯一的定性线索。失败路径本来就是 30s 级，KV 往返可忽略。
  return writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
}

/**
 * 救援可见性：第 1..N 段建连失败后终于成功时落一条 **awaited** 日志（`rescued=true`）。
 *
 * 为什么必须单独一条：成功侧 `[trae-stream] ... connect=` 是 `writeLog(...).catch()` 的
 * fire-and-forget，isolate 收尾时可能丢；而「救援」恰好是调阶梯**段数**唯一需要的样本——
 * 每多一段到底救回多少、救回时那段的 connect 有多大。只在与失败配对时才落（首段成功不落），
 * 量很小（坏窗口约每 20 分钟几条，好窗口为 0）。
 *
 * 判读：`failedStages` 分布 + `attempt=N/M` 给出各段的边际价值（第 3 段几乎救不回东西就该砍）；
 * `connect=` 若长期贴着该段死线，说明死线临界、加时长才有意义。与失败行同 warn 级同前缀，
 * 面板筛一次 `[trae-transport]` 就能同时看到「撞死几段」与「第几段救回来」。
 */
function logTraeRescue(
  env: Env,
  providerId: string,
  phase: 'solo' | 'work',
  uid: string,
  model: string,
  failedStages: number,
  timing: TraeConnectTiming,
  elapsedMs: number,
): Promise<void> {
  return logTraeTransport(env, `[trae-transport] provider=${providerId} uid=${uid} model=${model}`
    + ` phase=${phase} rescued=true failedStages=${failedStages}`
    + ` attempt=${failedStages + 1}/${TRAE_CONNECT_DEADLINES_MS.length}`
    + ` stage=${transportStageDeadlineMs(failedStages)}ms`
    + ` connect=${timing.connectMs ?? -1}ms elapsed=${elapsedMs}ms`)
}

/**
 * HTTP 错误分类 → 冷却状态机（Go chatCompletions status >= 400 分支）。 */
async function applyChatError(env: Env, providerId: string, uid: string, kind: string, cd: TraeCooldownConfig): Promise<void> {
  switch (kind) {
    case 'plan_limit':
      await cooldownTraeAccount(env, providerId, uid, cd.planMs, 'plan 权益不足')
      break
    case 'soft_rate':
      await cooldownTraeAccount(env, providerId, uid, cd.softMs, '429 rate limit')
      break
    case 'session_dead':
      await disableTraeAccount(env, providerId, uid, 'session dead')
      break
    case 'not_found':
      // 404 短冷却不累计 errCount（防雪崩）
      await cooldownTraeAccount(env, providerId, uid, cd.softMs, 'upstream 404')
      break
    case 'transport':
      // 网络/连接中断（建连超时、客户端掐断等）与账号健康无关：
      // 不冷却、不累计 errCount，避免一次网络抖动把整个账号池刷成 no_healthy_account。
      break
    case 'client_params':
      // 请求侧参数错（4027 invalid_parameter_error 等）：**不罚号**。
      // 同一 body 换任何账号都会撞同一个参数校验，罚号只会把健康的池刷成不可用
      // （这正是「界面全绿却报无可用账号」的成因之一）。终态出口由调用方负责。
      break
    case 'access_rejected':
      // 通道级访问拒绝（403 + 4011 access_rejected [U002]）：同 body 换任何账号都会被拒，
      // 与账号健康/额度/限流无关 → 不罚号。终态出口与 Work 兜底由调用方负责。
      break
    default:
      await noteTraeError(env, providerId, uid, cd.errThreshold, cd.errMs)
  }
}

/**
 * 流内业务错误 → 冷却状态机（Go handleStreamError：1005 plan / 4008 配额 → 长冷却；其余累计错误）。
 *
 * 1005 与 4008 必须**同一档**：两者都是账号级额度耗尽，换号有效、同号重放无效。
 * 此前只判 1005，4008 落到 noteTraeError 累计错误计数 → 额度已耗尽的账号不会被立即冷却，
 * 会在 MAX_ROTATE 轮转里继续被选中，白烧轮转位与客户端重试预算（同文件 HTTP 路径 495 行
 * 与聚合路径 881 行都已判 4008，只有这条流式路径漏了）。
 *
 * @returns true = 请求侧错误：**不罚号**，调用方须走 4xx 终态且不轮转。
 */
async function applyStreamError(env: Env, providerId: string, uid: string, se: SOLOStreamError, cd: TraeCooldownConfig): Promise<boolean> {
  if (isTraeRequestSideError(se.code, se.msg)) return true
  // 流内 access_rejected（业务码 4011 但 message 是通道级访问拒绝）不是限流、也不罚号。
  // 不返回 true：它不是请求侧参数错（调用方会把 true 映射成 400 invalid_request_error）。
  if (isTraeAccessRejected(se.msg)) return false
  if (se.code === 1005) {
    await cooldownTraeAccount(env, providerId, uid, cd.planMs, 'plan 权益不足')
  } else if (isTraeQuotaError(se.code, se.msg)) {
    await cooldownTraeAccount(env, providerId, uid, cd.planMs, `额度耗尽（${se.code === 4008 ? '4008' : 'quota'}）`)
  } else if (isTraeRateLimitError(se.code, se.msg)) {
    // 账号×通道限流（4011 / 3004 等，实测 SOLO 以 HTTP 200 + 流内 error 下发）：
    // 与 429 同档短冷却，而不是落进通用错误累计（此前 4011 永远等不到冷却，见 upstream.ts 注释）。
    const label = se.code === 4011 || se.code === 3004 || se.code === 429 ? String(se.code) : 'rate limit'
    await cooldownTraeAccount(env, providerId, uid, cd.softMs, `限流（${label}）`)
  } else {
    await noteTraeError(env, providerId, uid, cd.errThreshold, cd.errMs)
  }
  return false
}

/**
 * 使用账号池多账号动态轮转调度执行 Work 通道请求（消费 work_credits）。
 * 调度与容灾策略（对齐 trae2api executeWorkRequest）：
 * 1. 优先按可用 workCredits 降序选取健康账号；
 * 2. 检查并按需预刷新 token；
 * 3. 发起 chatWorkStream 调用（原生 HTTP/2 直连）；
 * 4. 故障时（429 限流/401 会话失效/400 额度不足）进入 Work 专属冷却并自动轮转下一账号；
 * 5. 成功后触发异步探针更新账号真实 workCredits 与 ideCredits 余额；
 * 6. 返回流式或非流式 OpenAI 兼容 Response。
 */
export async function executeWorkRequest(
  env: Env,
  provider: Provider,
  body: Record<string, unknown>,
  configName: string,
  prompt: string,
  stream: boolean
): Promise<Response | null> {
  const accounts = getTraeAccounts(provider)
  if (accounts.length === 0) return null

  const cd = resolveTraeCooldown(provider)
  const tried = new Set<string>()
  let lastErr: Error | null = null
  // transport 计数：与账号无关的链路故障，换号无信息增益。同时充当**建连阶梯的段计数器**
  //（见 transportStageDeadlineMs / shouldRetryOnFreshConnection）。
  let transportAttempts = 0
  // 非流式聚合见过「上游没发 done」：Work 是最后一层兜底，此时不能回半句话，
  // 也不能用 no_healthy_account 把网络截断说成账号池不可用（曾把排查引到账号上）。
  let truncationSeen = false

  // 默认使用请求模型；若非 Work 模型则回退 DefaultWorkModel
  let workModel = configName
  if (!isWorkModel(workModel)) {
    workModel = TRAE_WORK_CONSTANTS.DefaultWorkModel
  }

  // 阶梯重发槽位：非 null 时本轮不走账号轮转，直接复用该账号、只换一条新连接重发。
  // 加长循环上界容纳阶梯段数（多出的轮次只有 transport 重发能用到，账号轮转仍受 `tried` 约束）。
  let retryAccount: TraeAccount | null = null

  for (let i = 0; i < MAX_ROTATE + TRAE_CONNECT_DEADLINES_MS.length; i++) {
    const account: TraeAccount | null = retryAccount ?? await pickTraeWorkAccount(env, provider.id, accounts, tried, provider.preferTraeUid)
    retryAccount = null
    if (!account) break
    tried.add(account.uid)

    // Token 预刷新
    try {
      if (needsTraeRefresh(account)) {
        const res = await exchangeToken(account)
        account.accessToken = res.accessToken
        account.refreshToken = res.refreshToken
        account.expiresAt = res.expiresAt
        if (res.devicePublicKey) account.devicePublicKey = res.devicePublicKey
        if (res.devicePrivateKey) account.devicePrivateKey = res.devicePrivateKey
        if (res.deviceId) account.deviceId = res.deviceId
        if (res.machineId) account.machineId = res.machineId
        await saveTraeAccount(env, provider.id, account).catch(() => {})
      }
    } catch (e) {
      lastErr = e as Error
      const kind = (e as any).kind
      if (kind === 'transport') {
        // 刷新阶段的连接层失败同样与账号无关（upstream.doJson 已打 transport 标记）：
        // 不冷却、不累计 workErrCount，只计数——撞满即跳出，避免把健康账号逐个刷进冷却。
        transportAttempts++
        if (transportAttempts >= MAX_TRANSPORT_ATTEMPTS) break
      } else if (kind === 'session_dead') {
        await disableTraeAccount(env, provider.id, account.uid, 'refresh session dead')
      } else {
        await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.errMs, 'refresh: ' + ((e as Error).message || '').substring(0, 120))
      }
      continue
    }

    let resp: Response
    const timing: TraeConnectTiming = {}
    const attemptStartedAt = Date.now()
    try {
      resp = await chatWorkStream(account, workModel, prompt, timing, transportStageDeadlineMs(transportAttempts))
    } catch (e) {
      lastErr = e as Error
      const status = (e as any).status || 0
      const kind = (e as any).kind || ''
      const msg = (e as any).msg || (e as Error).message || ''
      if (kind === 'transport') {
        // 连接层失败（建连超时/被掐断）与账号健康无关：**不冷却、不累计 workErrCount**
        //（与 SOLO 侧 `applyChatError` 的 transport 分支同纪律，见 CODING_NOTES
        //「连接层/收尾层失败不是账号故障，禁止罚号」）。
        transportAttempts++
        // Work 侧同口径落 KV：尾部的 503 文案可能带的是 Work 的错误消息，
        // 少了这条就分不清「SOLO 撞满阶梯」还是「Work 也撞了」。
        await logTraeTransport(env, `[trae-transport] provider=${provider.id} uid=${account.uid} model=${workModel}`
          + ` phase=work attempt=${transportAttempts}/${TRAE_CONNECT_DEADLINES_MS.length}`
          + ` stage=${transportStageDeadlineMs(transportAttempts - 1)}ms`
          + ` connect=${timing.connectMs ?? -1}ms timeout=${timing.connectTimeout === true}`
          + ` elapsed=${Date.now() - attemptStartedAt}ms err=${msg.slice(0, 160)}`)
        // 阶梯内还有下一段 → 立刻在原账号上换一条新连接重发（见 shouldRetryOnFreshConnection）。
        if (shouldRetryOnFreshConnection(timing.connectTimeout === true, transportAttempts)) {
          retryAccount = account
          continue
        }
        break
      } else if (status === 429 || kind === 'soft_rate') {
        await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.softMs, 'work 429 rate limit')
      } else if (kind === 'access_rejected') {
        // 通道级访问拒绝：不是凭据失效（此前 403 落到下一分支把健康号判成 work session dead）。
        // 与账号无关，换号无意义 → 不罚号，直接跳出轮转（由上层如实报通道被拒）。
        break
      } else if (status === 401 || status === 403) {
        await disableTraeAccount(env, provider.id, account.uid, 'work session dead')
      } else if (status === 400 && (msg.includes('credit') || msg.includes('1005') || msg.includes('4008'))) {
        await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.planMs, 'work_credits 余额不足')
      } else {
        await noteTraeWorkError(env, provider.id, account.uid, cd.errThreshold, cd.errMs)
      }
      continue
    }

    // 走到这里说明本段建连成功。若之前有段撞死，落一条 awaited 救援日志（见 logTraeRescue：
    // 成功侧 `[trae-stream] connect=` 是 fire-and-forget，不能作为调段数的依据）。
    if (transportAttempts > 0) {
      await logTraeRescue(env, provider.id, 'work', account.uid, workModel, transportAttempts, timing, Date.now() - attemptStartedAt)
    }

    // 异步探测更新该账号的真实双通道余额
    void (async () => {
      try {
        const snap = await probeTraeCredits(account)
        if (snap) {
          await setTraeWorkCredits(env, provider.id, account.uid, snap.workCredits)
          await setTraeCredits(env, provider.id, account.uid, snap.ideCredits)
          if (snap.workCredits <= 0) {
            await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.planMs, 'work_credits 余额不足')
          }
        }
      } catch { /* ignore */ }
    })()

    if (stream) {
      if (!resp.body) {
        return openaiError(502, 'upstream_empty', 'upstream work returned empty body')
      }
      const perf = await getPerfSettings(env)
      const keepAliveMs = perf.keepAliveMs > 0 ? perf.keepAliveMs : TRAE_KEEPALIVE_MS
      const idleTimeoutMs = perf.idleTimeoutMs || TRAE_STREAM_IDLE_TIMEOUT_MS
      const startedAt = Date.now()
      let lastWorkErr: SOLOStreamError | null = null
      const onErr = (se: SOLOStreamError) => {
        lastWorkErr = se
        if (isTraeAccessRejected(se.msg)) {
          // 通道级访问拒绝：不罚号、不计错误（同 SOLO applyStreamError）
        } else if (se.code === 1005 || se.code === 4008) {
          void cooldownTraeWorkAccount(env, provider.id, account.uid, cd.planMs, 'work_credits 余额不足')
        } else if (isTraeRateLimitError(se.code, se.msg)) {
          void cooldownTraeWorkAccount(env, provider.id, account.uid, cd.softMs, `work 限流（${se.code === 4011 || se.code === 3004 || se.code === 429 ? se.code : 'rate limit'}）`)
        } else {
          void noteTraeWorkError(env, provider.id, account.uid, cd.errThreshold, cd.errMs)
        }
      }
      const sseBody = withSSEKeepAlive(
        workStreamToOpenAIStream(resp.body, workModel, onErr, (info) => {
          // 推理退化（plan_item 思考文本重复）熔断：同样不冷却账号（模型行为非账号故障）
          const msg = `[trae-work-stream] provider=${provider.id} uid=${account.uid} model=${workModel}`
            + ` end=runaway kind=${info.kind} reasoning=${info.reasoningChars} content=${info.contentChars}`
          console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
        }, () => {
          // 只有真正产出才清零 workErrCount：建连成功但流内立刻 error 不算成功（见 SOLO 侧同款注释）。
          void noteTraeWorkSuccess(env, provider.id, account.uid).catch(() => { /* 记账失败不影响流 */ })
        }),
        keepAliveMs,
        idleTimeoutMs,
        (reason) => {
          const secs = Math.round((Date.now() - startedAt) / 1000)
          const errInfo = lastWorkErr ? ` errCode=${lastWorkErr.code} errMsg=${lastWorkErr.msg}` : ''
          const msg = `[trae-work-stream] provider=${provider.id} uid=${account.uid} model=${workModel} end=${reason} duration=${secs}s${errInfo}`
          console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'info', msg).catch(() => {})
        }
      )
      return new Response(sseBody, {
        status: resp.status,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        },
      })
    }

    // 非流式
    let workReadError = false
    const text = await resp.text().catch(() => { workReadError = true; return '' })
    const agg = aggregateWorkSse(text, workModel, { readError: workReadError })
    if (agg.err) {
      lastErr = new Error(`work stream error code=${agg.err.code} msg=${agg.err.msg}`)
      if (isTraeAccessRejected(agg.err.msg)) {
        // 通道级访问拒绝：不罚号，直接跳出（换号同样被拒）
        break
      } else if (agg.err.code === 1005 || agg.err.code === 4008) {
        await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.planMs, 'work_credits 余额不足')
      } else if (isTraeRateLimitError(agg.err.code, agg.err.msg)) {
        await cooldownTraeWorkAccount(env, provider.id, account.uid, cd.softMs, `work 限流（${agg.err.code === 4011 || agg.err.code === 3004 || agg.err.code === 429 ? agg.err.code : 'rate limit'}）`)
      } else {
        await noteTraeWorkError(env, provider.id, account.uid, cd.errThreshold, cd.errMs)
      }
      continue
    }

    // 上游没发 done 就断：不罚号（noteTraeWorkError 会把一次上游截断累计成 Work 通道冷却，
    // 账号本身没问题），换号重试；全部撞完由下方统一报 503 upstream_unreachable。
    if (agg.truncated) {
      const info = agg.truncated
      truncationSeen = true
      const msg = `[trae-work-agg] provider=${provider.id} uid=${account.uid} model=${workModel}`
        + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
        + ` usage=${info.sawUsage}`
      console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
      writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
      continue
    }

    await noteTraeWorkSuccess(env, provider.id, account.uid)
    const out = agg.resp!
    out['model'] = workModel
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  // Work 通道是最后一层兜底：上游没发 done 时既不能回半句话（旧行为：聚合出的
  // finish_reason='stop' + 200），也不能报 no_healthy_account 把网络截断说成账号问题。
  if (truncationSeen) {
    return openaiError(
      503,
      'upstream_unreachable',
      'TRAE Work 通道上游未发送 done/收尾事件（账号未被惩罚，非账号池问题）'
    )
  }

  return null
}

/**
 * TRAE agent-v3 官方通道（`create_agent_task` + AES-256-GCM 加密体）。
 *
 * 2026-12-23 起上游对第三方直连 SOLO `llm_utils_chat` 返回 403 access_rejected [U002]，
 * 官方客户端走的 create_agent_task 仍正常出字（同账号同 IP 实测 200 SSE）。
 * 本函数是 SOLO 被拒时的第一层兜底：复用同一账号池与 SOLO 冷却字段，支持 tools
 * （工具挂到 MCP 服务器 `client`，模型经 run_mcp 调用，回包时解包成原工具名）。
 */
export async function executeAgentV3Request(
  env: Env,
  provider: Provider,
  body: Record<string, unknown>,
  configName: string,
  stream: boolean
): Promise<Response | null> {
  const accounts = getTraeAccounts(provider)
  if (accounts.length === 0) return null

  const cd = resolveTraeCooldown(provider)
  const allowedNames = new Set(agentV3Tools(body['tools']).names)
  const tried = new Set<string>()
  let transportAttempts = 0
  let retryAccount: TraeAccount | null = null

  for (let i = 0; i < MAX_ROTATE + TRAE_CONNECT_DEADLINES_MS.length; i++) {
    const account: TraeAccount | null = retryAccount ?? await pickTraeAccount(env, provider.id, accounts, tried, provider.preferTraeUid)
    retryAccount = null
    if (!account) break
    tried.add(account.uid)

    try {
      if (needsTraeRefresh(account)) {
        const res = await exchangeToken(account)
        account.accessToken = res.accessToken
        account.refreshToken = res.refreshToken
        account.expiresAt = res.expiresAt
        if (res.devicePublicKey) account.devicePublicKey = res.devicePublicKey
        if (res.devicePrivateKey) account.devicePrivateKey = res.devicePrivateKey
        if (res.deviceId) account.deviceId = res.deviceId
        if (res.machineId) account.machineId = res.machineId
        await saveTraeAccount(env, provider.id, account).catch(() => {})
      }
    } catch (e) {
      const kind = (e as any).kind
      if (kind === 'transport') {
        transportAttempts++
        if (transportAttempts >= MAX_TRANSPORT_ATTEMPTS) break
      } else if (kind === 'session_dead') {
        await disableTraeAccount(env, provider.id, account.uid, 'refresh session dead')
      } else {
        await cooldownTraeAccount(env, provider.id, account.uid, cd.errMs, 'refresh: ' + ((e as Error).message || '').substring(0, 120))
      }
      continue
    }

    let resp: Response
    const timing: TraeConnectTiming = {}
    try {
      resp = await chatAgentV3Stream(account, body as Record<string, any>, configName, timing, transportStageDeadlineMs(transportAttempts))
    } catch (e) {
      const kind = (e as any).kind || 'client'
      const msg = (e as any).msg || (e as Error).message || ''
      if (kind === 'transport') {
        transportAttempts++
        await logTraeTransport(env, `[trae-transport] provider=${provider.id} uid=${account.uid} model=${configName}`
          + ` phase=agent_v3 attempt=${transportAttempts}/${TRAE_CONNECT_DEADLINES_MS.length}`
          + ` stage=${transportStageDeadlineMs(transportAttempts - 1)}ms`
          + ` connect=${timing.connectMs ?? -1}ms timeout=${timing.connectTimeout === true}`
          + ` err=${msg.slice(0, 160)}`)
        if (shouldRetryOnFreshConnection(timing.connectTimeout === true, transportAttempts)) {
          retryAccount = account
          continue
        }
        break
      }
      // 通道级拒绝 / 请求侧参数错：同 body 换号也一样，不再轮转（也不罚号）
      if (kind === 'access_rejected' || kind === 'client_params') break
      await applyChatError(env, provider.id, account.uid, kind, cd)
      continue
    }

    if (stream) {
      if (!resp.body) return openaiError(502, 'upstream_empty', 'upstream agent_v3 returned empty body')
      const perf = await getPerfSettings(env)
      const keepAliveMs = perf.keepAliveMs > 0 ? perf.keepAliveMs : TRAE_KEEPALIVE_MS
      const idleTimeoutMs = perf.idleTimeoutMs || TRAE_STREAM_IDLE_TIMEOUT_MS
      const startedAt = Date.now()
      let lastV3Err: SOLOStreamError | null = null
      const onErr = (se: SOLOStreamError) => { lastV3Err = se; void applyStreamError(env, provider.id, account.uid, se, cd) }
      const sseBody = withSSEKeepAlive(
        agentV3StreamToOpenAIStream(resp.body, configName, onErr, (info) => {
          const msg = `[trae-agent-v3] provider=${provider.id} uid=${account.uid} model=${configName}`
            + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
            + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}`
          console.log(msg) // 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
        }, () => {
          void noteTraeSuccess(env, provider.id, account.uid).catch(() => { /* 记账失败不影响流 */ })
        }, allowedNames),
        keepAliveMs,
        idleTimeoutMs,
        (reason) => {
          const secs = Math.round((Date.now() - startedAt) / 1000)
          const errInfo = lastV3Err ? ` errCode=${lastV3Err.code} errMsg=${lastV3Err.msg}` : ''
          const msg = `[trae-agent-v3] provider=${provider.id} uid=${account.uid} model=${configName} end=${reason} duration=${secs}s connect=${timing.connectMs ?? -1}ms${errInfo}`
          console.log(msg) // 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
        }
      )
      return new Response(sseBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        },
      })
    }

    let readError = false
    const text = await resp.text().catch(() => { readError = true; return '' })
    const agg = aggregateAgentV3Sse(text, configName, { readError, allowedNames })
    // 零正文 + 零工具调用收尾 = 不完整响应：既包含 `task_completion=false` 的拒答，也包含只吐了
    // 一段 thought 就空收尾（v4.20.3 / issue #155），以及干脆没带 task_completion 的空收尾。
    // 这种结果没有可交付的答案，不能回 200 + stop 让客户端当成功（既不重试也无从归因）。
    // 直接回具名 502（可重试、不罚号），与流式路径的 upstream_no_content 错误帧同一口径；
    // 继续换号轮转只会白烧轮转位，最后落进「503 账号池无可用账号」把上游问题误报成池坏了。
    if (agg.truncated?.kind === 'no_content') {
      const info = agg.truncated
      const msg = '[trae-agent-v3-agg] provider=' + provider.id + ' uid=' + account.uid + ' model=' + configName
        + ' end=no_content content=' + info.contentChars + ' reasoning=' + info.reasoningChars
        + ' toolCalls=' + info.sawToolCalls + ' usage=' + info.sawUsage
      console.log(msg) // 纯诊断日志，不含密钥/敏感 token
      writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
      return openaiError(
        502,
        'upstream_no_content',
        'TRAE agent-v3 上游零正文/零工具调用收尾（不完整响应，可重试）：'
          + '不是账号限流/额度问题，按可重试的服务端失败处理。'
      )
    }
    if (agg.err) {
      await applyStreamError(env, provider.id, account.uid, agg.err, cd)
      continue
    }
    if (agg.truncated) {
      const info = agg.truncated
      const msg = `[trae-agent-v3-agg] provider=${provider.id} uid=${account.uid} model=${configName}`
        + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
        + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}`
      console.log(msg) // 纯诊断日志，不含密钥/敏感 token
      writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
      continue
    }
    await noteTraeSuccess(env, provider.id, account.uid)
    const out = agg.resp!
    out['model'] = configName
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  return null
}

/**
 * TRAE **Remote** 端点转发（`provider.traeUpstreamEndpoint === 'remote'` 时启用）。
 *
 * 与 SOLO 路径的关系：**并行的第二条传输**，不是对 SOLO 的改写。账号池、冷却、
 * 并发信号量、token 预刷新全部复用同一套（`pickTraeAccount` / `applyChatError` /
 * `acquireTraeSession`），只有「怎么打上游、怎么翻译回来」不同：
 *   SOLO：  1 次 POST → 响应体就是 SSE
 *   Remote：POST 建会话 → GET 读事件 → `webStreamToOpenAIStream` 翻译
 *
 * 换 Remote 的**唯一实质收益**是思考强度：`reasoning_effort` 会被写进 `custom_model`
 * 下发（SOLO/IDE 端点不带这个字段，客户端设的档位必然被忽略）。
 *
 * ## 与源侧的一处**有意偏离**
 *
 * 源侧 `TRAE_REMOTE_CALLER_TOOLS_USE_WORK=1`：带 tools 的 Remote 请求自动改走 Work 档位。
 * 这里**不自动改**，只按面板 `traeRemoteAgentType` 的显式选择走。理由：
 * 两个档位的模型目录**不通用**（Agent 带 1M 配置、Work 是 200K），自动切换会让
 * 「模型在 Work 目录里不存在」变成一个**硬失败**——每个带 tools 的请求都报
 * `model is not available`。默认走显式选择，失败模式温和得多（用户可在面板换档位）。
 */
/**
 * 请求生命周期钩子（结构上兼容 `ExecutionContext`）。
 *
 * 只需要 `waitUntil`：回收上游会话是**响应之后**才可能完成的工作，而 Workers 在响应
 * 结束后会回收 isolate，未登记的异步任务会被直接丢弃（回收静默失败 = 会话泄漏）。
 * 可选是为了单测与其他宿主：缺席时退回 fire-and-forget。
 */
export interface TraeRunCtx {
  waitUntil?: (promise: Promise<unknown>) => void
}

async function proxyTraeRemoteRequest(
  env: Env,
  provider: Provider,
  body: Record<string, unknown>,
  configName: string,
  stream: boolean,
  ctx?: TraeRunCtx
): Promise<Response> {
  const accounts = getTraeAccounts(provider)
  const cd = resolveTraeCooldown(provider)
  const tried = new Set<string>()
  let lastErr: Error | null = null
  /**
   * 已建立会话的收尾钩子。刻意放在 `try` **外面**：非流式路径的聚合/记账若抛错，
   * 会走外层 catch，而那时 `try` 内声明的局部变量不可见 —— 会话就会停在
   * 「已建、未停」状态并占住上游槽位。这里提前挂一个引用，异常出口也能回收。
   */
  let stopActiveSession: (() => void) | null = null
  const baseUrl = provider.baseUrl || null
  const agentType = provider.traeRemoteAgentType === 'work' ? 'solo_work_remote' : 'solo_agent_remote'
  // 并发上限必须**默认生效**：Remote 的会话在整条事件流期间都占住上游槽位，而槽位满了
  // 上游**不报错**、只让新会话排队（executor 永不启动，客户端只见心跳）。
  // 详见 TRAE_REMOTE_PARALLEL_LIMIT 的注释。
  const configuredConcurrency = typeof provider.traeConcurrency === 'number' ? provider.traeConcurrency : 0
  const concurrency = effectiveRemoteConcurrency(configuredConcurrency)
  const idleMs = typeof provider.traeSessionIdleMs === 'number' ? provider.traeSessionIdleMs : 0

  // 消息预处理（工具任务锚点 + 工具目录提示）在**建会话之前**做一次：档位兜底会建两次
  // 会话，复用同一份结果，避免两次请求的消息形态不一致。
  //
  // 为什么必须有「工具目录提示」：Remote 的 `query` **不携带 tools 字段**，上游因此
  // 完全不知道调用方声明了哪些工具，也就调不出来。源侧靠 `_messages_with_client_runtime`
  // 把工具目录序列化进 system 提示补上这一环。
  //
  // 两个 gate 刻意**分开**（源侧口径）：锚点看「有没有工具能力」（含扫历史），
  // 目录提示只看请求体的 tools。
  const remoteMessages = prepareRemoteMessages(body['messages'], {
    hasTools: (Array.isArray(body['tools']) && (body['tools'] as unknown[]).length > 0)
      || historyHasToolProtocol(body['messages']),
    tools: body['tools'],
  })

  // 图片：Remote 的 `query` 是纯文本，图片必须走独立的 `attachment` 块，而那个 `uri`
  //（`trae-res://…`）**要求字节已经躺在 Trae 的资源存储里** —— 所以要先上传
  //（`resource-upload.ts`）。这里只负责把 messages 里的图片字节抽出来交给
  // `createRemoteSession`；**传不传由它按 `custom_model.multimodal` 门禁决定**，
  // 因为模型目录只有它拉得到。
  //
  // 抽不出来的（`image_url.url` 是 http(s) 远端地址、Anthropic `source.type=url`、
  // base64 解码失败）**不进** `imageParts` —— 本层刻意不做「服务端替调用方去抓任意第三方
  // 图床」这件事（SSRF 面 + 不在本轮范围）。这类差额靠
  // `imageBlocks - imageParts.length` 在下面的 `dropped_images=` 日志里暴露，不静默。
  const imageBlocks = countImageBlocks(body['messages'])
  const imageParts = imageBlocks > 0 ? extractImageParts(body['messages']) : []

  // 收尾动作绑到请求生命周期上（见 TraeRunCtx 注释）：响应结束后未登记的异步任务
  // 会被 Workers 直接丢弃，回收静默失败就退化成会话泄漏。
  const defer = (p: Promise<unknown>): void => {
    if (ctx?.waitUntil) { try { ctx.waitUntil(p); return } catch { /* 退回 fire-and-forget */ } }
    void p
  }

  // 思考强度：请求侧优先，面板默认档兜底（仅当客户端没带、或带了不可识别的值时）。
  // `__trae_effort` 由 src/proxy.ts 在 sanitizeUpstreamBody 删除前抢救而来。
  const rescued = (body['__trae_effort'] && typeof body['__trae_effort'] === 'object' && !Array.isArray(body['__trae_effort']))
    ? body['__trae_effort'] as Record<string, unknown>
    : {}
  let requestBody: Record<string, unknown> = rescued
  const configuredEffort = typeof provider.traeRemoteReasoningEffort === 'string' ? provider.traeRemoteReasoningEffort.trim() : ''
  const effortOpts: EffortMappingOptions = { highAsMax: provider.traeEffortHighAsMax !== false }
  if (configuredEffort && !requestedEffortLevel(rescued, effortOpts)) {
    requestBody = { ...rescued, reasoning_effort: configuredEffort }
  }
  // 下发思考内容的前提：客户端要了档位，**且**没有明确说「不要思考」。
  // 后者必须单独判：`none` 会被归一化成最低档 `light`，光看归一化结果会把
  // 「不要思考」误读成「要一点点思考」，进而把 reasoning_content 发出去。
  const includeReasoning = requestedEffortLevel(requestBody, effortOpts) !== '' && !reasoningDisabledByRequest(requestBody)

  for (let i = 0; i < MAX_ROTATE; i++) {
    const account = await pickTraeAccount(env, provider.id, accounts, tried, provider.preferTraeUid, concurrency, idleMs)
    if (!account) break
    tried.add(account.uid)
    await acquireTraeSession(env, provider.id, account.uid, concurrency > 0).catch(() => {})

    // token 预刷新：与 SOLO 路径同一套判据与定责（transport 不罚号）。
    try {
      if (needsTraeRefresh(account)) {
        const res = await exchangeToken(account)
        account.accessToken = res.accessToken
        account.refreshToken = res.refreshToken
        account.expiresAt = res.expiresAt
        if (res.devicePublicKey) account.devicePublicKey = res.devicePublicKey
        if (res.devicePrivateKey) account.devicePrivateKey = res.devicePrivateKey
        if (res.deviceId) account.deviceId = res.deviceId
        if (res.machineId) account.machineId = res.machineId
        await saveTraeAccount(env, provider.id, account).catch(() => {})
      }
    } catch (e) {
      lastErr = e as Error
      const kind = (e as any).kind
      if (kind === 'transport') {
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        break
      }
      if (kind === 'session_dead') {
        await disableTraeAccount(env, provider.id, account.uid, 'refresh session dead')
      } else {
        await cooldownTraeAccount(env, provider.id, account.uid, cd.errMs, 'refresh: ' + ((e as Error).message || '').substring(0, 120))
      }
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
      continue
    }

    try {
      const perf = await getPerfSettings(env)
      const keepAliveMs = perf.keepAliveMs > 0 ? perf.keepAliveMs : TRAE_KEEPALIVE_MS
      // 读空闲死线：与 SSE 心跳用同一个「性能设置」口径（默认 180s）。
      const idleTimeoutMs = perf.idleTimeoutMs || TRAE_STREAM_IDLE_TIMEOUT_MS

      // ===== 第一步：选档位 → 建会话 → **预读**首个模型事件 =====
      //
      // 档位兜底链（源侧 `can_work_fallback` + `work_fallback_options` 的同款语义）：
      // 只在 **Agent 起步**时允许一次 Work 兜底，**同一账号、同一模型名**。
      //
      // 为什么必须有这条链（2026-10-14 实测）：Agent 档位会「会话建好了、executor 不启动」
      // —— 上游只发心跳（`event: heartbeat data: {"status":2,...}`），一个模型事件都不出，
      // 客户端只见连接活着、永远没内容。源侧正是在这种情况下回落到 Work 才拿到结果。
      //
      // 为什么必须**在返回 200 之前**预读：响应头一旦发出，就再也换不了档位了。
      //
      // **不违反「不许偷偷换模型」**：换的是 executor 档位，模型名一个字符都不变；
      // Work 目录里若没有该模型，`createRemoteSession` 会显式抛错（而不是静默换一个）。
      const tiers = agentType === 'solo_agent_remote' ? [agentType, 'solo_work_remote'] : [agentType]
      // Agent 档位只是「优先尝试」，后面有 Work 兜底 → 不必为它死等完整 120s。
      // 实测每个账号都只发心跳，3 个账号轮下来一次请求要 6 分钟以上，根本没法做对照实验。
      // 没有兜底时（用户显式只选一档）仍用完整窗口，不误杀真正慢启动的合法会话。
      const probeMs = tiers.length > 1
        ? Math.min(TRAE_REMOTE_FIRST_EVENT_TIMEOUT_MS, TRAE_REMOTE_AGENT_PROBE_MS)
        : TRAE_REMOTE_FIRST_EVENT_TIMEOUT_MS
      let session: Awaited<ReturnType<typeof createRemoteSession>> | null = null
      let events: AsyncGenerator<TraeRemoteEvent> | null = null
      let effortNote = ''
      let appliedEffort: TraeEffortLevel | '' = ''
      let maxNote = ''
      let usedTier = agentType
      let terminalResponse: Response | null = null
      let tierFallbackUsed = false
      /** 会话级忙的重试代数：每撞一次 `991210` +1，换出一个新 session_id（见 busySessionVariant）。 */
      let busyGeneration = 0

      for (const tier of tiers) {
        if (session) break
        // 建会话失败按错误类别定责——401 是账号级，429 软冷却，其余累计。
        const trace: RemoteSessionTrace = {}
        // 在 try 外声明：兜底/失败路径要能**回收**这个会话。漏回收会占住上游并发槽位
        //（实测上限 2），积满后新会话只排队、executor 不启动 —— 那正是本轮现场。
        let created: Awaited<ReturnType<typeof createRemoteSession>> | null = null
        try {
          created = await createRemoteSession(account, configName, remoteMessages, {
            baseUrl,
            agentType: tier,
            maxMode: provider.traeRemoteMaxMode === true,
            requestBody,
            trace,
            imageParts,
            // 面板「历史总字符数上限」在这里第一次真正作用于 Remote 通道
            //（此前 `__budget` 只在 SOLO 路径注入，remote 提供商的面板设置是静默失效的）。
            maxQueryChars: typeof provider.traeMaxHistoryChars === 'number' && provider.traeMaxHistoryChars > 0
              ? provider.traeMaxHistoryChars
              : TRAE_REMOTE_QUERY_MAX_CHARS,
            sessionVariant: tierFallbackUsed ? 'work-fallback' : '',
            busyGeneration,
            effortHighAsMax: provider.traeEffortHighAsMax !== false,
          })
          // 登记存活会话（见 session-registry 注释）：隔离进程若在「建会话」与「回收」
          // 之间直接死掉，就再没人知道这个 id —— 只能靠 KV 登记 + cron 的 reaper 兜底。
          void registerRemoteSession(env, provider.id, {
            uid: account.uid,
            sessionId: created.sessionId,
            messageId: created.messageId,
            agentType: tier,
            startedAt: Date.now(),
            lastSeenAt: Date.now(),
          })
          // 预读首个模型事件（心跳不算 —— 见 preflightFirstModelEvent 注释）。
          const probe = streamRemoteEvents(account, created.sessionId, created.messageId, {
            baseUrl,
            agentType: tier,
            idleTimeoutMs,
            // 与外层预读用**同一个**窗口：两处不一致会让内外死线乱响，
            // 报出来的 ms 也对不上（实测踩过：报 4760ms，其实是外层 120s 预算的剩余量）。
            firstEventTimeoutMs: probeMs,
            // 上游是否**回显**了我们下发的档位：`model_config` 是首个模型事件，它若带档位
            // 字段，就是「档位被采纳」的直接证据 —— 只看我们自己的日志只能证明「我们发了」。
            onFirstModelEvent: (name, data) => {
              if (name !== 'model_config') return
              const mcMsg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
                + ` phase=model-config data=${JSON.stringify(data).slice(0, 800)}`
              console.log(mcMsg) // CodeQL 误报（CODING_NOTES.md §493）： 上游模型配置回显，不含密钥
              writeLog(env, 'info', mcMsg).catch(() => { /* 日志失败不影响流 */ })
            },
            // 「上游到底发没发、发的什么形态」的直接证据，只在首个非空片段触发一次。
            // 没有它，「会话建起来了但一直没内容」只能靠猜（上游事件体只有模型输出，无凭据）。
            onRawHead: (head) => {
              const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
                + ` phase=raw-head head=${JSON.stringify(head.slice(0, 300))}`
              console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 诊断片段，不含密钥/敏感 token
              writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
            },
          })
          const pre = await preflightFirstModelEvent(probe, probeMs)
          session = created
          events = pre.rest
          usedTier = tier
          appliedEffort = trace.reasoningEffortApplied || ''
          effortNote = trace.reasoningEffortApplied ? ` effort=${trace.reasoningEffortApplied}` : ''
          maxNote = trace.maxModeApplied ? ' max_mode=on' : ''
          // 这条日志是「Remote 到底跑没跑、哪个档位、首事件到没到」的直接证据。
          const sessionMsg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
            + ` phase=session session=${created.sessionId} msg=${created.messageId}`
            + ` agent=${tier} first=${pre.head.event}${effortNote}${maxNote}`
            + ` req=${rawRequestedEffort(requestBody) || '(none)'}`
            // query 长度：源侧 Remote 对超长 query 有静默上限（约 480k），超了上游直接丢
            // 会话且不发 done —— 症状与「executor 不启动」一样，只有这个数字能区分两者。
            + ` query=${trace.queryChars ?? -1}`
            // 压缩读数：非 0 说明这一轮上游看到的历史被砍过（模型「忘了前文」的真因在这里，
            // 不是模型退化）。与 query 一起看，才能判断是不是贴到 480k 上限了。
            + ` dropped=${trace.queryDroppedMessages ?? 0} truncated=${trace.queryTruncatedMessages ?? 0}`
            // 变体阶梯的实验读数：成功时是哪一档赢的（失败时空串，原因在下面的 warn 日志里）。
            // 没有这个字段，命中信息只走 console.log，面板 durable 日志里看不到 ——
            // 而「是哪一档赢的」正是把阶梯收敛成只留那一档的唯一依据。
            + ` img_variant=${trace.imageVariantSummary || '-'}`
          console.log(sessionMsg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'info', sessionMsg).catch(() => { /* 日志失败不影响流 */ })

          // 「客户端带了图、上游没收到」的告警。**只在真的丢图时打**（这正是本条的改动：
          // 以前无论上传是否可用都打，现在只有降级才打），三种情形合并成一条：
          //   - 模型不声明多模态 / auto 策略拿不到模型目录 → 压根没上传（`imageSkipReason`）；
          //   - 上传被拒或网络失败（`imageUploadError`，已脱敏）；
          //   - 抽取阶段就丢了（远端 URL / 解码失败），由 imageBlocks 与 imageParts 的差额暴露。
          //
          // 为什么必须留这条：图丢了上游**不报错**，用户只会看到「模型答非所问」，完全无从
          // 知道图根本没到（2026-10-14 实测踩过）。`fix=` 保留「面板勾选识图模型」这条降级建议
          // —— 那是模型不识图时唯一能让图片信息进上游的路（VisionBridge 转写成文本）。
          const attachedImages = trace.imageAttachments ?? 0
          const droppedImages = Math.max(0, imageBlocks - attachedImages)
          if (droppedImages > 0) {
            const reason = trace.imageUploadError
              || trace.imageSkipReason
              || (imageBlocks > imageParts.length ? 'unsupported-image-source' : 'unknown')
            const imgMsg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` dropped_images=${droppedImages} requested=${imageBlocks} attached=${attachedImages}`
              + ` reason=${reason}`
              + ` fix=面板-识图模型配置-勾选任一识图模型(主文本模型留空)`
            console.log(imgMsg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
            writeLog(env, 'warn', imgMsg).catch(() => { /* 日志失败不影响流 */ })
          }
        } catch (e) {
          lastErr = e as Error
          // 输入超限是**确定性**终态：同一 body 换任何账号都会撞同一个上限，轮转只会白烧
          // 健康号并把真因伪装成「账号池无可用账号」（源侧 release-v1.0.6 同口径：直接 413，
          // 不再把同一请求重复提交到其他账号）。不罚号，也不进 Work 档位兜底。
          if (e instanceof RemoteQueryTooLargeError) {
            const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` end=context_length_exceeded query=${e.queryChars} limit=${e.limit}`
            console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含凭据/敏感 token
            writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
            terminalResponse = openaiError(
              413,
              'context_length_exceeded',
              `TRAE Remote 输入超出上限（压缩后 ${e.queryChars} > ${e.limit} 字符）：请缩短历史或改用 SOLO/IDE 端点`
            )
            break
          }
          // **失败即回收**：把上游会话停掉，别让它占着账号的并发槽位。
          // 这是本轮事故的核心：漏回收 → 槽位积满 → 之后每个新会话只排队、executor 不启动
          //（表现为「只发心跳、永远没有首个模型事件」），还会叠加上游 429。
          if (created) {
            const failedSessionId = created.sessionId
            const failedMessageId = created.messageId
            defer((async () => {
              try {
                await stopRemoteSession(account, failedSessionId, failedMessageId, { baseUrl, agentType: tier })
              } finally {
                // 无论停成功与否都摘登记：停不掉的记录留着只会让 reaper 每轮重试一次。
                await unregisterRemoteSession(env, provider.id, failedSessionId)
              }
            })())
          }
          // 并发槽位占满（`solo_agent_parallel_limit` 991502 / `operation_in_progress`
          // 991210）：账号资源被占满，换 executor 换不掉占用。
          const parallelLimit = (e as { parallelLimit?: boolean }).parallelLimit === true
          /**
           * 上游忙的补救，**按语义分两种**（见 `createRemoteSession` 的 409 注释）：
           *
           *  - `991210 operation_in_progress` = **这个会话**上一次的操作没结束。
           *    换号无用（每个账号都有自己的卡住会话）、等待无用（那个操作可能永远不结束）。
           *    唯一有效的动作是**换一个新的 session_id** —— 把重试代数 +1 重发。
           *    2026-12-10 16:00 现场：三个账号各等 1 秒后全部还是 409，正是因为
           *    确定性会话 ID 让每次重试都敲同一个卡住的会话。
           *
           *  - `991502 solo_agent_parallel_limit` = **账号**并发槽位满。
           *    换 ID 无用（槽位是被别的会话占着），只能换号。
           *
           * 两者都**不罚号**：账号既没坏也没限流。
           */
          const sessionBusy = (e as { sessionBusy?: boolean }).sessionBusy === true
          const busyAfterMs = (e as { busyRetryAfterMs?: number }).busyRetryAfterMs
          if (sessionBusy && busyGeneration < 3) {
            busyGeneration += 1
            const wait = typeof busyAfterMs === 'number' && busyAfterMs > 0 ? busyAfterMs : 0
            const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` phase=busy-new-session tier=${tier} gen=${busyGeneration} wait=${wait}ms`
              + ` reason=${((e as Error).message || String(e)).slice(0, 120)}`
            console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含凭据
            writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
            // 短暂的 retry_after 仍然遵守：它是上游给的节流信号，与换 ID 不冲突。
            if (wait > 0) await new Promise((r) => setTimeout(r, wait))
            continue
          }
          // 账号槽位满（991502）：换 ID 无用，换号。等待也不做 —— 槽位由别的请求占着。
          if (parallelLimit && !sessionBusy) {
            const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` phase=parallel-limit tier=${tier} rotate=account`
              + ` reason=${((e as Error).message || String(e)).slice(0, 120)}`
            console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含凭据
            writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
            break
          }
          // Agent 起步失败（**建会话**失败 或 **迟迟没有首个模型事件**）→ 换 Work 档位再试一次。
          if (tier === 'solo_agent_remote' && !tierFallbackUsed && !parallelLimit) {
            tierFallbackUsed = true
            const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` phase=tier-fallback from=solo_agent_remote to=solo_work_remote`
              + ` reason=${((e as Error).message || String(e)).slice(0, 160)}`
            console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
            writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
            continue
          }
          // 并发槽位占满（991502 / 991210）**不罚号**：账号没坏、也没限流，只是忙。
          // 此前它会带着 `kind='server'` 落到 `noteTraeError` 累计 errCount —— 三个账号
          // 各撞一次就把池刷成「连续错误」并触发 10 分钟冷却，于是「上游让我稍等」被网关
          // 翻译成「账号不可用」，最后报 503。这里必须绕开罚号，只换号。
          const kind = (e as any).kind || 'transport'
          if (!parallelLimit) {
            await applyChatError(env, provider.id, account.uid, kind, cd)
          }
          // 请求侧参数错是本请求的终态：换号也会撞同一校验，继续轮转只会白扔健康号。
          if (kind === 'client_params') {
            terminalResponse = traeClientParamsError((e as any).msg || (e as Error).message || '', (e as any).status || 400)
          }
          // 通道级访问拒绝：与账号无关，换号同样被拒 → 直接终态（不罚号、不轮转）。
          if (kind === 'access_rejected') {
            terminalResponse = openaiError(403, 'upstream_access_rejected',
              'TRAE Remote 通道被上游拒绝（access_rejected [U002]）：非账号限流/额度问题。原始响应：' + ((e as any).msg || (e as Error).message || ''))
          }
          break
        }
      }

      if (terminalResponse) {
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        return terminalResponse
      }
      if (!session || !events) {
        // 所有档位都没起来 → 换号（错误已在上面定责；transport 类不罚号）。
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        continue
      }
      // 取成 const：闭包里引用 `let` 变量会丢掉 TS 的 null 收窄。
      const activeSession = session
      const activeEvents = events
      // **会话生命周期 = 本次请求**，且**只回收一次**。三个时机互为补位：
      //  1. `onDone`：模型刚说完 —— 请求还在飞，子请求一定落地，槽位也释放得最早（首选）；
      //  2. `onClose`：客户端断连 / idle 兜底 / 读错误 —— 唯一能盖到这些路径的地方；
      //  3. 非流式成功路径：没有流，前两者都不存在。
      let stopInitiated = false
      // 租约续期（见 session-registry 注释）：会话活着就每 TRAE_REMOTE_LEASE_TOUCH_MS
      // 刷新一次 lastSeenAt；隔离进程一死续期就停，reaper 据此判僵尸。
      //
      // 用「自续期 timeout」而不是 setInterval：`stopOnce` 一置位就不再排下一次，
      // 不会留下一个在**后续请求**里继续乱跑的定时器（Workers 的 isolate 会被复用）。
      let leaseStopped = false
      let leaseTimer: ReturnType<typeof setTimeout> | null = null
      const scheduleLease = (): void => {
        if (leaseStopped) return
        leaseTimer = setTimeout(() => {
          leaseTimer = null
          if (leaseStopped) return
          void touchRemoteSession(env, provider.id, {
            uid: account.uid,
            sessionId: activeSession.sessionId,
            messageId: activeSession.messageId,
            agentType: usedTier,
            startedAt: Date.now(),
            lastSeenAt: Date.now(),
          })
          scheduleLease()
        }, TRAE_REMOTE_LEASE_TOUCH_MS)
      }
      const stopOnce = (): void => {
        if (stopInitiated) return
        stopInitiated = true
        leaseStopped = true
        if (leaseTimer !== null) { clearTimeout(leaseTimer); leaseTimer = null }
        const sid = activeSession.sessionId
        const mid = activeSession.messageId
        defer((async () => {
          try {
            await stopRemoteSession(account, sid, mid, { baseUrl, agentType: usedTier })
          } finally {
            await unregisterRemoteSession(env, provider.id, sid)
          }
        })())
      }
      scheduleLease()
      stopActiveSession = stopOnce

      // ===== 第二步：翻译已预读的流（activeEvents 已含首帧，不丢帧）=====
      if (stream) {
        const startedAt = Date.now()
        const sseBody = withSSEKeepAlive(
          webStreamToOpenAIStream(activeEvents, configName, {
            includeReasoning,
            // 模型说完立刻回收上游会话（见 WebStreamOptions.onDone 注释：这是唯一
            // 「请求还在飞」因而回收一定落地的时机）。
            onDone: stopOnce,
            // 收尾指标：`reasoning=<chars>` 是核对思考强度的**可比量**（见 WebStreamDoneInfo）。
            // 同一道题在 light / high / extra_high 下若没有量级差，说明档位没被上游采纳。
            onFinish: (info) => {
              const finMsg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
                + ` phase=finish content=${info.contentChars} reasoning=${info.reasoningChars}`
                + ` toolCalls=${info.sawToolCalls} finish=${info.finishReason}`
                + ` effort=${appliedEffort || '(none)'} req=${rawRequestedEffort(requestBody) || '(none)'}`
              console.log(finMsg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
              writeLog(env, 'info', finMsg).catch(() => { /* 日志失败不影响响应 */ })
              // 只有正常收尾（上游发过 done、无 error 事件）才清零错误计数：
              // 建连成功不代表成功，流内 error 不算成功。
              void noteTraeSuccess(env, provider.id, account.uid).catch(() => { /* 记账失败不影响流 */ })
            },
            allowedTools: body['tools'],
            toolChoice: body['tool_choice'],
            onErr: (se) => { void applyStreamError(env, provider.id, account.uid, se, cd) },
            onTruncated: (info) => {
              // 静默截断定责：Remote 在扁平 query 超限时会**不发 done 直接关连接**，
              // 这条日志把「上游自然收尾」与「被截断」分开（同 SOLO 侧口径）。
              const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
                + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
                + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}${effortNote}${maxNote}`
              console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
              writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
            },
            onRunaway: (info) => {
              // 退化是模型采样行为，不是账号故障 —— 与 SOLO 侧同纪律，**不罚号**。
              const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
                + ` end=runaway kind=${info.kind} reasoning=${info.reasoningChars} content=${info.contentChars}`
              console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
              writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
            },
          }),
          keepAliveMs,
          idleTimeoutMs,
          (reason) => {
            const secs = Math.round((Date.now() - startedAt) / 1000)
            const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
              + ` end=${reason} duration=${secs}s agent=${usedTier}${effortNote}${maxNote}`
            console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
            writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
            void releaseTraeSession(env, provider.id, account.uid).catch(() => {})
            // **会话生命周期 = 本次请求**：无论怎么收尾都主动停掉。
            // 为什么不能只在 idle/cancel 时停：上游并发槽位（实测 `limit:2`）是按「运行中的
            // 会话」计的，正常收尾后的会话仍可能占着槽位；积满 2 个就 `solo_agent_parallel_limit`，
            // 之后**新会话只会排队、executor 不启动**（本轮现场）。
            // 源侧同款：请求结束时 `close_remote_session()` → `stop_session`。
            // 若 `onDone` 已经回收过，这里是 no-op（`stopOnce` 去重）。
            stopOnce()
          }
        )
        return new Response(sseBody, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no',
            Connection: 'keep-alive',
          },
        })
      }

      // 非流式：聚合为单条 chat.completion。
      const agg = await aggregateWebSse(activeEvents, configName, {
        includeReasoning,
        allowedTools: body['tools'],
        toolChoice: body['tool_choice'],
        onDone: stopOnce,
      })
      if (agg.err) {
        lastErr = new Error(`remote stream error code=${agg.err.code} msg=${agg.err.msg}`)
        const requestSide = await applyStreamError(env, provider.id, account.uid, agg.err, cd)
        stopOnce()
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        if (requestSide) return traeClientParamsError(`remote error code=${agg.err.code} msg=${agg.err.msg}`)
        continue
      }
      if (agg.truncated) {
        const info = agg.truncated
        const msg = `[trae-remote] provider=${provider.id} uid=${account.uid} model=${configName}`
          + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
          + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}${effortNote}${maxNote}`
        console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
        writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
        // 与 SOLO 侧同构：不返回半句话、不罚号，交给循环/末尾按 transport 定责。
        const e = new Error(`TRAE Remote 非流式聚合未收到 done（kind=${info.kind} content=${info.contentChars}）`) as Error & { kind?: string }
        e.kind = 'transport'
        lastErr = e
        stopOnce()
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        continue
      }
      await noteTraeSuccess(env, provider.id, account.uid)
      // 非流式成功路径：没有流，就没有 `onDone` / `onClose` 可挂 —— 这里必须显式回收。
      // 曾经漏了这一处：每个非流式 Remote 请求都泄漏一个上游会话，积满 2 个之后
      // 新会话只排队、executor 不再启动（正是 2026-10-14 那个「只有心跳」的现场）。
      stopOnce()
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
      const out = agg.resp!
      out['model'] = configName
      return new Response(JSON.stringify(out), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    } catch (e) {
      // 事件流阶段失败（首事件超时 / 首事件前报错 / 读流中断）：按 transport 定责不罚号，
      // 由 applyChatError 的 transport 分支保证（见该函数注释）。
      lastErr = e as Error
      // 异常出口也要回收（钩子在 try 外声明，见其注释）：否则会话停在「已建、未停」，
      // 占住上游并发槽位。
      stopActiveSession?.()
      const kind = (e as any).kind || 'transport'
      await applyChatError(env, provider.id, account.uid, kind, cd)
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
      continue
    }
  }

  // 定责出口与 SOLO 侧同构：连接层失败报 upstream_unreachable（可重试、不冤枉账号），
  // 其余才是「账号池无可用账号」。
  if ((lastErr as any)?.kind === 'transport') {
    await logTraeTransport(env, `[trae-transport] provider=${provider.id} model=${configName}`
      + ` end=503 upstream_unreachable transport=remote attempts=${tried.size}`
      + ` err=${(lastErr?.message || '').slice(0, 160)}`)
    return openaiError(
      503,
      'upstream_unreachable',
      'TRAE Remote 上游连接超时/中断（账号未被惩罚，非账号池问题）：' + (lastErr?.message || '')
    )
  }
  /**
   * 全部账号都在忙（并发槽位占满）：这是**可重试**状态，不是账号池坏了。
   *
   * 报 `upstream_busy` 而不是 `no_healthy_account`：后者会让用户去查账号池（池是健康的），
   * 前者直接说明「上游并发满了，稍后重试」。状态码仍用 503 —— 客户端按可重试 5xx 处理，
   * 语义与现有重试策略一致。
   */
  if ((lastErr as { parallelLimit?: boolean })?.parallelLimit === true) {
    const msg = `[trae-remote] provider=${provider.id} model=${configName}`
      + ` end=503 upstream_busy attempts=${tried.size}`
      + ` err=${(lastErr?.message || '').slice(0, 160)}`
    console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含凭据
    writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
    return openaiError(
      503,
      'upstream_busy',
      'TRAE 上游并发会话已满（账号未被惩罚）：' + (lastErr?.message || '')
    )
  }
  return openaiError(
    503,
    'no_healthy_account',
    'all accounts unavailable (cooling/disabled)' + (lastErr ? ': ' + lastErr.message : '')
  )
}

/**
 * TRAE 对话转发入口（在 src/proxy.ts 分发中调用）。
 * 返回 OpenAI 兼容 Response（流式 SSE / 非流式 JSON / 错误 JSON）。
 */
export async function proxyTraeChatRequest(
  env: Env,
  provider: Provider,
  body: Record<string, unknown>,
  ctx?: TraeRunCtx
): Promise<Response> {
  const stream = body['stream'] === true
  const model = String(body['model'] || '')

  // 已知模型表 = 提供商已配置模型 ∪ 静态 SOLO 模型表
  const known = new Set<string>()
  for (const m of provider.models || []) known.add(m.id)
  for (const id of TRAE_STATIC_MODEL_IDS) known.add(id)

  let configName: string
  try {
    configName = mapTraeModel(model, known)
  } catch (e) {
    return openaiError(400, 'invalid_request', (e as Error).message)
  }
  body['model'] = configName // setModelInBody：替换为 config_name

  // 函数作用域（`solo_work_remote` / `solo_work_lite` / `solo_agent_remote` / `chat_v3` /
  // `solo_coder`）：**模型级覆盖 > 提供商默认 > 内置默认**。
  //
  // 为什么必须是模型级：各作用域的模型目录互不包含（`glm-5.3` 只在 `solo_work_remote`、
  // `Doubao-Seed-Code` 只在 `solo_agent_remote`、`kimi-k2.8-preview` 只在 `chat_v3`）。
  // 只按提供商选一个，必然有一批模型 4001。这是「降智」问题的核心：走错作用域会让同一个
  // 模型绑到不同的上游后端。见 constants.ts 的 TRAE_CHAT_FUNCTIONS。
  const soloFunction = resolveSoloFunctionForModel(
    configName,
    provider.traeModelFunctions,
    provider.traeSoloFunction
  )

  // 思考强度映射口径：默认 `high` 顶到上游最强档（既有行为）；`traeEffortHighAsMax === false`
  // 时改为对齐上游口径（`medium`/`high` → 中间档 `high`），把最强档留给 xhigh/max/ultra。
  const effortOpts: EffortMappingOptions = { highAsMax: provider.traeEffortHighAsMax !== false }

  // 档位来源：**请求体优先，抢救载体兜底**。
  //
  // 为什么需要兜底：Anthropic 入口会在 `rescueTraeReasoningEffort` 之后调
  // `sanitizeUpstreamBody`，而后者会删掉 `reasoning_effort`（那是给通用 OpenAI 兼容上游
  // 准备的清理，TRAE 分支不该吃这个副作用）。抢救时把档位原样复制进 `__trae_effort`，
  // 这里读它，保证「Claude Code 走 /v1/messages 设的档位」也能被 SOLO 注入看到。
  const rescuedEffort = (body['__trae_effort'] && typeof body['__trae_effort'] === 'object' && !Array.isArray(body['__trae_effort']))
    ? body['__trae_effort'] as Record<string, unknown>
    : null
  const effortLevel = requestedEffortLevel(body, effortOpts)
    || (rescuedEffort ? requestedEffortLevel(rescuedEffort, effortOpts) : '')
  /** SOLO 顶层档位已翻译成上游拼写的值（`''` = 不下发）。Remote 分支不使用它。 */
  let soloEffortApplied = ''

  // SOLO/IDE 没有承载档位的字段 → 用提示词注入表达（可选，默认关闭）。
  // 必须在 prepareBody 之前改 messages（它会把字符串 content 转成块数组）。
  if (provider.traeThinkEffortPrompt === true) {
    const applied = applyThinkEffort(body['messages'], configName, effortLevel)
    if (applied.injected) {
      const msg = `[trae-think-effort] provider=${provider.id} model=${configName}`
        + ` level=${applied.injected} fn=${soloFunction}`
      console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）：仅档位与模型名，无凭据
      writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响转发 */ })
    }
  }

  const prompt = extractLastUserPrompt(body['messages'] as any[])
  const hasTools = Array.isArray(body['tools']) && (body['tools'] as unknown[]).length > 0

  // 0. 上游端点选择：**默认 SOLO**（下方全部现有逻辑，行为零变化）。
  //    只有面板显式把「上游端点」选成 Remote 才走新传输 —— 这就是「保留原先的 SOLO、
  //    不影响使用」的落点：未配置该字段的提供商一个分支都不会进。
  if (provider.traeUpstreamEndpoint === 'remote') {
    return proxyTraeRemoteRequest(env, provider, body, configName, stream, ctx)
  }

  // SOLO/IDE 的档位承载位置是**请求体顶层 `reasoning_effort`**（不是 `custom_model`，
  // 那是 Remote 专用）。插件同款（`prepareSoloBody`，index.js:6463）：先经
  // `WIRE_EFFORT_MAP` 把 DSH 的档位词翻成上游拼写，认不出的词**删字段**而不是猜一个。
  //
  // 为什么必须在这一步做：`prepareBody` 会重写 `config_name` / `model` / 会话 id，
  // 但**不碰** `reasoning_effort`（探针实测会原样透传）—— 这里就是唯一能改它的地方。
  // 此前这条路径把 `low` / `xhigh` 原样发出去：两者都不是上游词汇，会被忽略，
  // 于是「想更快」和「想更强」两个方向同时静默失效。
  if (!soloEffortApplied) {
    // ⚠️ 原始词必须在**翻译前**取：`applySoloReasoningEffort` 返回的新 body 里
    // `reasoning_effort` 已经是上游拼写（`low` → `light`），翻译后再读只会读到 `light`，
    // 日志就变成 `solo_wire=light req=light` —— 看着像"客户端本来就发 light"，
    // 恰好把「翻译真的发生过」这个唯一证据抹掉。
    const rawEffortBefore = rawRequestedEffort(body)
    const [effortBody, soloEffort] = applySoloReasoningEffort(body, effortOpts)
    body = effortBody
    soloEffortApplied = soloEffort
    if (soloEffort) {
      const msg = `[trae-effort] provider=${provider.id} model=${configName}`
        + ` solo_wire=${soloEffort} req=${rawEffortBefore || '(none)'}`
      console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）：仅档位与模型名，无凭据
      writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响转发 */ })
    }
  }

  // 1. 若显式请求 Work 专属通道模型（且未携带外部自定义 tools），直接走 Work 通道
  if (isWorkModel(model) && !hasTools) {
    const workResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
    if (workResp) return workResp
  }

  // 特性C：模型级 remote 路由（省输入积分预算改写路径）。
  // 受 traeEnableRemoteBudget 开关控制（界面「省钱预算」开关）：开启且下方勾选了
  // 「命中省钱预算」的模型（traeRemoteOnlyModels 非空）才走历史裁剪 + 工具 schema 压缩；
  // 未勾选任何模型 = 不触发。关闭（默认）= 现有 SOLO 路径完全不变。
  const remoteEnabled = provider.traeEnableRemoteBudget === true
  const remoteCfg = (provider.traeRemoteOnlyModels || '').trim()
  if (remoteEnabled && remoteCfg !== '' && isRemoteOnlyModel(configName, remoteCfg)) {
    const budget: HistoryBudget = {
      maxMessages: typeof provider.traeMaxMessages === 'number' ? provider.traeMaxMessages : TRAE_RAW_MAX_MESSAGES,
      maxHistoryChars: typeof provider.traeMaxHistoryChars === 'number' ? provider.traeMaxHistoryChars : TRAE_RAW_MAX_HISTORY_CHARS,
      maxToolSchemaChars: typeof provider.traeMaxToolSchemaChars === 'number' ? provider.traeMaxToolSchemaChars : TRAE_RAW_MAX_TOOL_SCHEMA_CHARS,
    }
    body['__budget'] = budget
  }

  const accounts = getTraeAccounts(provider)
  const cd = resolveTraeCooldown(provider)
  const tried = new Set<string>()
  let lastErr: Error | null = null
  // transport 计数：与账号无关的链路故障，换号无信息增益。同时充当**建连阶梯的段计数器**
  //（见 transportStageDeadlineMs / shouldRetryOnFreshConnection）。
  let transportAttempts = 0
  // Work 兜底是否已在本循环内尝试过：跳出后函数末尾还会再兜底一次，每次兜底都是
  // 2×30s 的建连等待。已在循环内试过就不再重复（同一 body、同一时刻、同一条链路）。
  let workFallbackTried = false
  // agent-v3（create_agent_task）兜底是否已试过：SOLO 被通道级拒绝时先走官方通道。
  let agentV3FallbackTried = false
  // 特性A：账号级并发上限与空闲回收阈值（未配置则维持原独占挑选语义）
  const concurrency = typeof provider.traeConcurrency === 'number' ? provider.traeConcurrency : 0
  const idleMs = typeof provider.traeSessionIdleMs === 'number' ? provider.traeSessionIdleMs : 0

  // 阶梯重发槽位：非 null 时本轮不走账号轮转，直接复用该账号、只换一条新连接重发。
  // 加长循环上界容纳阶梯段数（多出的轮次只有 transport 重发能用到，账号轮转仍受 `tried` 约束）。
  let retryAccount: TraeAccount | null = null

  for (let i = 0; i < MAX_ROTATE + TRAE_CONNECT_DEADLINES_MS.length; i++) {
    const account: TraeAccount | null = retryAccount ?? await pickTraeAccount(env, provider.id, accounts, tried, provider.preferTraeUid, concurrency, idleMs)
    retryAccount = null
    if (!account) break
    tried.add(account.uid)
    // 占用会话：并发控制开启时 +1 计数；否则仅刷新活跃时刻（始终便于空闲感知）
    await acquireTraeSession(env, provider.id, account.uid, concurrency > 0).catch(() => {})

    // token 临近过期 → 先 ExchangeToken 刷新（持锁换新并落盘；失败按错误分类冷却换号）
    try {
      if (needsTraeRefresh(account)) {
        const res = await exchangeToken(account)
        account.accessToken = res.accessToken
        account.refreshToken = res.refreshToken
        account.expiresAt = res.expiresAt
        if (res.devicePublicKey) account.devicePublicKey = res.devicePublicKey
        if (res.devicePrivateKey) account.devicePrivateKey = res.devicePrivateKey
        if (res.deviceId) account.deviceId = res.deviceId
        if (res.machineId) account.machineId = res.machineId
        await saveTraeAccount(env, provider.id, account).catch(() => {})
      }
    } catch (e) {
      lastErr = e as Error
      const kind = (e as any).kind
      if (kind === 'transport') {
        // 刷新阶段的连接层失败与账号无关（upstream.doJson 已打 transport 标记）：不冷却。
        // 与转发阶段同一纪律——换号也没有信息增益，撞满即跳出（跳出后由函数末尾按 transport
        // 定责报 503 upstream_unreachable）。
        transportAttempts++
        if (transportAttempts >= MAX_TRANSPORT_ATTEMPTS) break
      } else if (kind === 'session_dead') {
        await disableTraeAccount(env, provider.id, account.uid, 'refresh session dead')
      } else {
        await cooldownTraeAccount(env, provider.id, account.uid, cd.errMs, 'refresh: ' + ((e as Error).message || '').substring(0, 120))
      }
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
      continue
    }

    let resp: Response
    // 本次尝试的连接阶段采样：成功路径进 [trae-stream] end= 日志，失败路径进 [trae-transport]。
    const timing: TraeConnectTiming = {}
    const attemptStartedAt = Date.now()
    try {
      resp = await chatStream(account, body, timing, transportStageDeadlineMs(transportAttempts), {
        soloFunction,
        // 会话/账单键：客户端（DSH/Codex）会带自己的会话 id，优先用它 —— 同一会话的多轮
        // 共用前缀缓存锚点；没带则 prepareBody 现生成一个（绝不跨请求复用）。
        sessionId: requestedTraeSessionId(body),
      })
    } catch (e) {
      lastErr = e as Error
      const kind = (e as any).kind || 'client'
      await applyChatError(env, provider.id, account.uid, kind, cd)
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})

      // 请求侧参数错是**本请求的终态**：同一 body 换任何账号都会撞同一校验，继续轮转
      // 只会白扔健康号配额，且最终被误报成 503「账号池无可用账号」（账号其实是好的）。
      if (kind === 'client_params') {
        return traeClientParamsError((e as any).msg || (e as Error).message || '', (e as any).status || 400)
      }

      // 通道级访问拒绝（403 + 4011 access_rejected [U002]）：上游收紧了 SOLO llm_utils_chat，
      // 与账号无关 → 不轮转账号（轮完同样 403，只会白烧预算并误报「账号池不可用」）。
      // 先试 Work 通道（create_agent_task，官方客户端走的通道）兜底，仍失败则如实报通道被拒。
      if (kind === 'access_rejected') {
        // 第一层兜底：官方 create_agent_task（agent v3，AES-256-GCM 加密体）。
        // 同账号同 IP 走官方通道仍能出字（2026-12-23 实测），且支持 tools（经 MCP run_mcp）。
        if (!agentV3FallbackTried) {
          agentV3FallbackTried = true
          const v3Resp = await executeAgentV3Request(env, provider, body, configName, stream)
          if (v3Resp) return v3Resp
        }
        // 第二层兜底：Work 通道（消费 work_credits，不支持 tools）。
        if (!hasTools && !workFallbackTried) {
          workFallbackTried = true
          const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
          if (fallbackResp) return fallbackResp
        }
        return openaiError(
          403,
          'upstream_access_rejected',
          'TRAE SOLO 通道被上游拒绝（HTTP 403, code 4011, access_rejected [U002]）：' +
            '上游已限制第三方客户端直连 llm_utils_chat，非账号限流/额度问题；' +
            '官方 create_agent_task 兜底也未成功。' +
            ' 原始响应：' + ((e as any).msg || (e as Error).message || '')
        )
      }

      // 核心容灾降级：若 SOLO 通道因额度耗尽（4008/1005 plan_limit）、限流（429 soft_rate）
      // 或连接层故障（transport：建连超时/被掐断）失败，且无自定义 tools，自动切换到 Work 通道！
      // transport 也纳入的理由：它不罚号、也不证明账号坏（见 applyChatError），继续轮流撞
      // 同一个建连超时只会把 30s×N 白耗完再回 503（实测 2026-09-27 连撞两个账号 62s）。
      // Work 走的是另一条 host/协议（chatWorkStream），是同因不同路的真兜底。
      if (kind === 'transport') {
        transportAttempts++
        // 每次连接层失败都落 KV：`connect` 与实际耗时对比 `timeout`/`stage` 标记，即可区分
        // 「我们掐的建连死线（哪一段）」与「上游/网络自己断的」；调死线前先看这条日志。
        await logTraeTransport(env, `[trae-transport] provider=${provider.id} uid=${account.uid} model=${configName}`
          + ` phase=solo attempt=${transportAttempts}/${TRAE_CONNECT_DEADLINES_MS.length}`
          + ` stage=${transportStageDeadlineMs(transportAttempts - 1)}ms`
          + ` connect=${timing.connectMs ?? -1}ms timeout=${timing.connectTimeout === true}`
          + ` elapsed=${Date.now() - attemptStartedAt}ms`
          + ` err=${((e as Error).message || String(e)).slice(0, 160)}`)
        // 阶梯内还有下一段 → 立刻在原账号上换一条新连接重发（见 shouldRetryOnFreshConnection）。
        // 这条路径优先于 Work 兜底：兜底会换成另一条协议/模型（丢 tools 语义），而重发只是
        // 换一条连接，能用同一条请求拿回结果就不该降级。
        if (shouldRetryOnFreshConnection(timing.connectTimeout === true, transportAttempts)) {
          retryAccount = account
          continue
        }
        // 阶梯耗尽：Work 兜底只试一次（Work 侧同样撞「网关↔上游建连」，试过就不再重复；
        // 跳出后函数末尾也会按 workFallbackTried 跳过），否则等待会被放大成 2×。
        if (!hasTools && !workFallbackTried) {
          workFallbackTried = true
          const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
          if (fallbackResp) return fallbackResp
        }
        break
      }
      if ((kind === 'plan_limit' || kind === 'soft_rate') && !hasTools) {
        const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
        if (fallbackResp) return fallbackResp
      }
      continue
    }

    // 走到这里说明本段建连成功。若之前有段撞死，落一条 awaited 救援日志（见 logTraeRescue：
    // 成功侧 `[trae-stream] connect=` 是 fire-and-forget，不能作为调段数的依据）。
    if (transportAttempts > 0) {
      await logTraeRescue(env, provider.id, 'solo', account.uid, configName, transportAttempts, timing, Date.now() - attemptStartedAt)
    }

    if (stream) {
      if (!resp.body) {
        await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        return openaiError(502, 'upstream_empty', 'upstream returned empty body')
      }
      // 流内业务错误（1005 plan/5xx 等）→ 冷却账号，错误信息注入 SSE
      // 记录最后一次 solo 错误，结束日志带上真实错误码（否则日志只见 end=complete，真因被掩盖）
      let lastSoloErr: SOLOStreamError | null = null
      // 请求侧错误（4027 等）由 applyStreamError 内部判定为「不罚号」：流已开、状态码改不了，
      // 客户端由 sse.ts 的标准 error 帧获知（帧里有 code/msg），这里只保证不误伤账号。
      const onErr = (se: SOLOStreamError) => { lastSoloErr = se; void applyStreamError(env, provider.id, account.uid, se, cd) }
      // 包 SSE 心跳 + idle 兜底：思考模型静默期客户端会因无事件 idle 超时判定流结束
      //（实测 ~15-20s 自动截断），`: keep-alive\n\n` 注释行重置客户端计时器；上游
      // 超过 idle 超时完全无数据则主动结束流防挂起。
      // 心跳/idle 阈值与 workbuddy 等 OAuth/通用路径一致，读「性能设置」（KV 可编辑，
      // src/perf.ts），未自定义时回退 TRAE 内置常量（8s 心跳 / 180s idle）。
      const perf = await getPerfSettings(env)
      const keepAliveMs = perf.keepAliveMs > 0 ? perf.keepAliveMs : TRAE_KEEPALIVE_MS
      const idleTimeoutMs = perf.idleTimeoutMs || TRAE_STREAM_IDLE_TIMEOUT_MS
      const startedAt = Date.now()
      const sseBody = withSSEKeepAlive(
        soloStreamToOpenAIStream(resp.body, configName, onErr, (info) => {
          // 静默截断定责标记：end=complete 既可能是上游自然收尾，也可能是「没发 done 就断」
          // 被 sse.ts 兜底成 stop。这条日志把两者分开——事后按 end=truncated 直接定位，
          // 不必再从客户端会话记录反推（2026-09-27 那次只能靠 DSH 会话文件才查出）。
          const msg = `[trae-stream] provider=${provider.id} uid=${account.uid} model=${configName}`
            + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
            + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}`
          console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
        }, (info) => {
          // 推理退化（思考死循环）熔断标记：与「上游截断」分开记，事后按 end=runaway 直接定位。
          // **刻意不冷却账号**：退化是模型采样行为，不是账号故障；罚号会把健康池刷成
          // no_healthy_account（本仓 applyChatError 的 transport/client_params 分支同纪律）。
          const msg = `[trae-stream] provider=${provider.id} uid=${account.uid} model=${configName}`
            + ` end=runaway kind=${info.kind} reasoning=${info.reasoningChars} content=${info.contentChars}`
            + ` toolCalls=${info.sawToolCalls}`
          console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响流 */ })
        }, (info) => {
          // 收尾审计（SoloDoneAudit）：把「上游发了 done、正文却停在半句」与「上游没发 done」
          // 分开。2026-09-27 的实证是前者——截断带着 finish=stop 到达客户端，`!sawDone` 那道
          // 防线抓不到，只能靠 done 次数与「done 之后还有多少正文」定性：
          //   postDoneContent=0 且 dones=1 → 上游自己就产出了这么多（模型早停/上游报 stop）；
          //   postDoneContent>0 或 dones>1 → 上游 done 之后仍在发正文，客户端按 [DONE] 丢弃。
          // 只记日志，不改任何下行帧、不罚号；dones=0 的流已由 end=truncated 那条 warn 覆盖。
          if (info.dones === 0) return
          const audit = `[trae-stream] provider=${provider.id} uid=${account.uid} model=${configName}`
            + ` end=done-audit dones=${info.dones} postDoneContent=${info.postDoneContentChars}`
            + ` postDoneReasoning=${info.postDoneReasoningChars} postDoneToolCalls=${info.postDoneToolCalls}`
            + ` content=${info.contentChars} reasoning=${info.reasoningChars} toolCalls=${info.sawToolCalls}`
          console.log(audit) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'info', audit).catch(() => { /* 日志失败不影响流 */ })
        }, () => {
          // 首个模型产出才算成功：建连后上游以 HTTP 200 + 流内 error（4011 限流等）拒绝时
          // 这里不会触发，errCount 得以真正累计（此前在建连成功处清零，连续错误永远到不了阈值）。
          void noteTraeSuccess(env, provider.id, account.uid).catch(() => { /* 记账失败不影响流 */ })
        }),
        keepAliveMs,
        idleTimeoutMs,
        (reason) => {
          // 流结束态诊断：区分 上游自然读完(complete) / 空闲超时(idle) / 客户端断开(cancel) / 读体异常(error)。
          // 用于排查"回答中途停住"——若 9 分多钟那次的结束态是 cancel，说明是客户端掐断；
          // idle 说明上游长时间无数据被 idle 兜底；complete 则是上游正常收尾。
          const secs = Math.round((Date.now() - startedAt) / 1000)
          const errInfo = lastSoloErr ? ` errCode=${lastSoloErr.code} errMsg=${lastSoloErr.msg}` : ''
          // connect= 是「建连+响应头」耗时：成功样本的分布是判断 30s 常量是否过紧的唯一依据
          // （若成功样本长期贴着 20-29s，说明临界；若普遍 <10s，则 30s 不是瓶颈）。
          const msg = `[trae-stream] provider=${provider.id} uid=${account.uid} model=${configName} end=${reason} duration=${secs}s connect=${timing.connectMs ?? -1}ms${errInfo}`
          console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
          writeLog(env, 'info', msg).catch(() => { /* 日志失败不影响流 */ })
          // 流真正结束后释放会话占用（只在 acquire 过时实际减计数；release 幂等）
          void releaseTraeSession(env, provider.id, account.uid).catch(() => {})
        }
      )
      return new Response(sseBody, {
        status: resp.status,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        },
      })
    }

    // 非流式：聚合 SOLO SSE 为单条 chat.completion
    // 读体抛错也要记下来：聚合层只能看见「没有 done」，区分不了「干净 EOF」与「读体异常」
    //（与流式路径的 readErrored 同义，决定 truncated.kind 是 no_done 还是 read_error）。
    let aggReadError = false
    const text = await resp.text().catch(() => { aggReadError = true; return '' })
    const agg = aggregateSoloSse(text, { readError: aggReadError })
    if (agg.err) {
      lastErr = new Error(`solo stream error code=${agg.err.code} msg=${agg.err.msg}`)
      const requestSide = await applyStreamError(env, provider.id, account.uid, agg.err, cd)
      await releaseTraeSession(env, provider.id, account.uid).catch(() => {})
      // 请求侧参数错 → 4xx 终态，不轮转（同 HTTP 路径；避免被误报成 503 账号池无可用账号）
      if (requestSide) {
        return traeClientParamsError(`solo error code=${agg.err.code} msg=${agg.err.msg}`)
      }
      // 聚合发现 1005 或 4008 额度不足，自动尝试 Work 通道
      if ((agg.err.code === 1005 || agg.err.code === 4008) && !hasTools) {
        const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
        if (fallbackResp) return fallbackResp
      }
      continue
    }
    await noteTraeSuccess(env, provider.id, account.uid)
    await releaseTraeSession(env, provider.id, account.uid).catch(() => {})

    // 上游没发 done 就断（非流式聚合截断）：与流式路径同构的处理——
    //   1. 不罚号：这条路径的聚合结果不会经过 applyStreamError，但若把截断塞进 err 通道，
    //      noteTraeError 会把一次网络抖动累计成账号冷却，最后又报「账号池无可用账号」；
    //   2. 不返回 agg.resp：那是半句话，客户端会当完整回答（2026-09-27 事故）；
    //   3. 先降级 Work 通道（另一条 host/协议），仍失败则由函数末尾按 transport 定责报
    //      503 upstream_unreachable（可重试，且不冤枉账号）。
    if (agg.truncated) {
      const info = agg.truncated
      const msg = `[trae-agg] provider=${provider.id} uid=${account.uid} model=${configName}`
        + ` end=truncated kind=${info.kind} content=${info.contentChars} reasoning=${info.reasoningChars}`
        + ` toolCalls=${info.sawToolCalls} usage=${info.sawUsage}`
      console.log(msg) // CodeQL 误报（CODING_NOTES.md §493）： 纯诊断日志，不含密钥/敏感 token
      writeLog(env, 'warn', msg).catch(() => { /* 日志失败不影响响应 */ })
      const e = new Error(
        `TRAE SOLO 非流式聚合未收到 done（kind=${info.kind} content=${info.contentChars}）`
      ) as Error & { kind?: string }
      e.kind = 'transport' // 复用末尾 503 定责：不罚号、不报「账号池无可用账号」
      lastErr = e
      if (!hasTools) {
        const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
        if (fallbackResp) return fallbackResp
      }
      continue
    }

    const out = agg.resp!
    out['model'] = configName
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  // 2. 所有 SOLO 账号均不可用（全部冷却/禁用/额度耗尽），最终尝试 Work 通道兜底。
  //    循环内已兜底过就不再重复：transport 撞满跳出时循环里刚试过 Work，而 Work 侧同样
  //    撞的是「网关↔上游建连」，再撞一遍只是又白等 2×30s（实测 62s 那次的放大来源）。
  if (!hasTools && !workFallbackTried) {
    const fallbackResp = await executeWorkRequest(env, provider, body, configName, prompt, stream)
    if (fallbackResp) return fallbackResp
  }

  // 连接层失败（建连超时/掐断）不会罚号（applyChatError 的 transport 分支），此时报
  // 「所有账号 cooling/disabled」是把排查方向引到账号上——实测 2026-09-27 用户据此去查
  // 账号池，真因却是网关↔上游的建连超时连续撞了两个账号（当时单段上限 30s，共白等 62s），
  // 且 520ms 后重试即成功（池子健康）。
  // 仍用 503（客户端按可重试 5xx 处理，不变），只把 code/文案改成真因。
  if ((lastErr as any)?.kind === 'transport') {
    // 聚合结论行：与每条尝试的 [trae-transport] 配对（同 cline `[cline-attempt]` 口径），
    // 面板搜一次即可看到「这次请求总共撞了几次、有没有试过 Work 兜底」。
    await logTraeTransport(env, `[trae-transport] provider=${provider.id} model=${configName}`
      + ` end=503 upstream_unreachable attempts=${transportAttempts} tools=${hasTools} workFallback=${workFallbackTried}`
      + ` err=${(lastErr?.message || '').slice(0, 160)}`)
    return openaiError(
      503,
      'upstream_unreachable',
      'TRAE SOLO 上游连接超时/中断（账号未被惩罚，非账号池问题）：' + (lastErr?.message || '')
    )
  }

  const msg = 'all accounts unavailable (cooling/disabled)' + (lastErr ? ': ' + lastErr.message : '')
  return openaiError(503, 'no_healthy_account', msg)
}
