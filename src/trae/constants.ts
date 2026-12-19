/**
 * constants.ts — TRAE SOLO 上游技术常量（移植自 traework2api/internal/upstream/constants.go，实测值，禁止改动）。
 */
import { contextWindowListing, maxOutputTokensListing } from '../model-context-catalog'

export const TRAE_CONSTANTS = {
  AgentHost: 'https://trae-api-cn.mchost.guru',
  UgHost: 'https://api.trae.cn',
  OAuthHost: 'https://api.trae.com.cn',
  ConsoleHost: 'https://www.trae.cn',
  ClientID: 'en1oxy7wnw8j9n', // SOLO stable
  AppID: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  IdeVersion: '0.1.52',
  IdeVersionCode: '20260811',
  DeviceBrand: '83DG',
  OSVersion: 'Windows 11 Pro',
  Function: 'solo_work_lite',

  // 端点
  EpChat: '/api/agent/v3/llm_utils_chat',
  EpModels: '/api/ide/v1/get_detail_param',
  EpExchange: '/cloudide/api/v3/trae/oauth/ExchangeToken',
  EpUserInfo: '/cloudide/api/v3/trae/GetUserInfo',
  EpCheckinStatus: '/trae/api/v2/ug/checkin_credits/status',
  EpCheckinClaim: '/trae/api/v2/ug/checkin_credits/claim',
  EpEntUsage: '/trae/api/v2/pay/ide_user_ent_usage',
} as const

export const TRAE_UA = `Trae/${TRAE_CONSTANTS.IdeVersion}`

/**
 * 设备绑定续期（DeviceProof）配置：官方客户端在 /trae/api/v3/oauth/ExchangeToken 上
 * 携带 DeviceInfo + ECDSA P-256 签名的 DeviceProof，续出的 JWT 绑定到该设备。
 * 先按 SOLO 身份尝试，再按 IDE 身份尝试（实测 SOLO 身份被服务端接受）。
 */
export const TRAE_DEVICE_EXCHANGE = {
  Path: '/trae/api/v3/oauth/ExchangeToken',
  Host: 'https://api.trae.cn',
  DeviceBrand: 'ASUS TUF Gaming A15 FA507RM_FA507RM',
  DeviceCPU: 'AMD',
  OSInfo: 'Windows',
  OSVersion: '10.0.22631',
  Identities: [
    { ClientID: 'en1oxy7wnw8j9n', PlatformCode: 'SOLO_PC', ClientVersion: '0.1.64' },
    { ClientID: 'ono9krqynydwx5', PlatformCode: 'IDE_PC', ClientVersion: '3.3.99' },
  ],
} as const

/**
 * TRAE Work 专属通道常量（移植自 trae2api work_client.go）。
 */
export const TRAE_WORK_CONSTANTS = {
  WorkTargetHost: 'https://api5-normal.mchost.guru',
  WorkSoloHost: 'https://trae-api-cn.mchost.guru',
  WorkAppID: '931506',
  WorkAppIDChat: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  WorkIdeVersion: '0.1.63',
  WorkIdeVersionCode: '20260901',
  WorkAgentType: 'solo_work_lite',
  DefaultWorkModel: 'DeepSeek-V4-Flash-Official',

  // 端点
  EpCreateAgentTask: '/api/agent/v3/create_agent_task',
  EpWorkflowStart: '/api/agent/v3/workflow/start',
  EpQueryHistory: '/api/agent/v3/query_history_state',
  EpSyncHistory: '/api/agent/v3/sync_history_state',
} as const

export const TRAE_WORK_UA = `Trae/${TRAE_WORK_CONSTANTS.WorkIdeVersion}`

/**
 * TRAE **Remote** 传输常量（移植自 Trae2api-cn `src/trae_remote_client.py`）。
 *
 * 与 SOLO/Work 的关系：Remote 是**第三条上游传输**，不是开关。协议是两步：
 *   ① `POST {RemoteHost}/chat_sessions` → 拿 `chat_session_id` + `message_id`
 *   ② `GET  {RemoteHost}/chat_sessions/{id}/events?reply_to_message_id={msgId}` → 读事件流
 * 相比 SOLO（`llm_utils_chat` 单次 POST 直出 SSE），Remote 多一次建会话往返，换来的是
 * **`reasoning_effort` 真正生效**（SOLO/IDE 端点忽略该字段，见 `reasoning_effort.py` 的
 * 调用点只有 remote client）。
 *
 * 认证与 SOLO 完全兼容：两边都是 `Authorization: Cloud-IDE-JWT {accessToken}`
 *（`upstream.ts` 的 `soloHeaders` 已是同款），故账号池与登录流程零改动。
 */
export const TRAE_REMOTE_CONSTANTS = {
  /** Remote 基址。注意路径必须含 `/api/remote/v1`，缺了会 404（见 normalizeTraeRemoteBase） */
  RemoteHost: 'https://trae-api-cn.mchost.guru/api/remote/v1',
  /** 裸 host（`normalizeTraeRemoteBase` 据此判断要不要补路径） */
  RemoteHostRoot: 'https://trae-api-cn.mchost.guru',
  RemoteOrigin: 'https://solo.trae.cn',

  /** 端点 */
  EpRemoteSessions: '/chat_sessions',
  EpRemoteModels: '/models',

  /**
   * Remote 模型目录的 functions 过滤器。
   * `show_custom_model=true` 必须带上：账号自建的 custom 模型只在这个口径下返回，
   * 漏了它会让「手工选模型」拿不到 custom_model，上游随即静默回退到默认模型。
   */
  RemoteModelFunctions: 'solo_agent_remote,solo_work_remote,solo_design_remote',

  /**
   * Remote 的浏览器 UA。源侧照抄 Chrome 149（web 前端就是浏览器发的），
   * 与 SOLO 的 `Trae/0.1.52` 客户端 UA **不是同一个**——两边头不能混用。
   */
  RemoteUA:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',

  /** max mode（1M 上下文档）默认值，源侧 `_max_mode_*` 用 */
  MaxContextTokens: 1_000_000,
  MaxPromptTokens: 936_000,
  MaxOutputTokens: 64_000,
  MaxModeType: 1,
} as const

/**
 * Remote 建会话（`POST /chat_sessions`）的非流式建连上限。
 *
 * 比 SOLO 的 10s 阶梯宽松：这一步是普通 JSON 往返（不是 SSE 长流），源侧给 60s。
 * 不给阶梯——建会话失败要换的是**账号/模式**，不是「同一条连接再撞一次」，
 * 而 `TRAE_CONNECT_DEADLINES_MS` 的阶梯语义只对 SOLO/Work 的长流建连成立。
 */
export const TRAE_REMOTE_CONNECT_TIMEOUT_MS = 60_000

/** Remote 事件流：首事件死线（源侧 `TRAE_REMOTE_FIRST_EVENT_TIMEOUT_SECONDS`，默认 120s）。 */
export const TRAE_REMOTE_FIRST_EVENT_TIMEOUT_MS = 120_000

/**
 * **Agent 档位的探测窗口**：仅当后面还跟着 Work 兜底时使用。
 *
 * 为什么单独给一个更短的窗口：Agent 档位在真机上会「会话建好了、executor 不启动」——
 * 只发心跳、永不出模型事件。若为它死等完整 120s，再乘以账号轮转（实测 `attempts=3`），
 * 一次请求要拖到 **6 分钟以上**，用户完全无法使用，也做不了任何对照实验。
 *
 * Agent 档位本质是「优先尝试」（源侧 `TRAE_REMOTE_AGENT_FIRST` 的语义就是先试 Agent、
 * 不行再用 Work），所以它有资格被更快放弃：**只在有兜底时缩短**；没有兜底
 *（用户显式只选一档）时仍用完整 120s，不误杀真正慢启动的合法会话。
 */
export const TRAE_REMOTE_AGENT_PROBE_MS = 25_000

/** Remote 事件流：读完整个流的总上限（源侧 `TRAE_WEB_STREAM_TIMEOUT`，默认 300s）。 */
export const TRAE_REMOTE_STREAM_TIMEOUT_MS = 300_000

/**
 * Remote 模式下需要把请求改路由到 Work 层的模型判据。
 *
 * 源侧 `TRAE_REMOTE_CALLER_TOOLS_USE_WORK=1`：**带 tools 的 Remote 请求路由到 Work**
 * ——Agent 会话自带远端 workspace，可能消耗内部工具（如 browser_use_subagent），
 * 而调用方的 tools 语义属于 API 侧，两边混用会让上游把内部工具调用当成调用方的。
 */
export const TRAE_REMOTE_CALLER_TOOLS_USE_WORK = true

/**
 * 上游**每账号**并发会话上限（实测 `991502 solo_agent_parallel_limit`，`limit:2`）。
 *
 * 为什么 Remote 要默认套用它，而 SOLO 不用：SOLO 是一条 POST 打完就结束，上游不按
 * 「运行中的会话」计并发；Remote 是「建会话 → 读事件流」，会话活着的整段时间都占一个槽位。
 * 槽位满了之后上游**不报错**，而是让新会话排队 —— executor 永不启动，客户端只见心跳
 *（2026-10-14 现场）。所以这条上限不是性能调优，而是**关掉那个静默失败模式**。
 *
 * 取 `min(面板配置, 2)`：面板配得比 2 大没有意义（上游照样排队），配得更小则尊重面板；
 * 面板没配（0 = 不限）时用 2。
 */
export const TRAE_REMOTE_PARALLEL_LIMIT = 2

/** 判断是否属于 Work 专属通道模型（包含 work 或以 -Official 结尾） */
export function isWorkModel(model: string): boolean {
  const m = (model || '').trim().toLowerCase()
  if (m === 'work') return true
  return m.includes('work') || m.includes('agent') || model.includes('Flash-Official') || model.toLowerCase().endsWith('-official')
}

// ===== SOLO/IDE 函数作用域（请求体 function） =====

/**
 * `llm_utils_chat` **真正接受 chat** 的 function 集合（按优先级排序）。
 *
 * ## 这份名单怎么来的
 *
 * 对齐 `dsh-connect-trae` 的 `TRAE_CHANNEL_PRIORITY.cn`（实测 2026-10-01/10-02）：
 * `solo_work_remote` → `solo_work_lite` → `solo_agent_remote` → `chat_v3` → `solo_coder`。
 *
 * ## 为什么**不**包含 `solo_agent`
 *
 * 这是最容易踩错的一条：`get_detail_param(function=solo_agent)` 会返回 43 条目录，
 * 看着像"最全"，但它**不是 chat 路由**。实测把 `gpt-5.4` / `gpt-5.6-sol` /
 * `gpt-6-astra` / `glm-5.2` / `kimi-k2.7-code` 用 `function: "solo_agent"` 发出去，
 * 全部返回 `event:error {"code":4011}`；同样的 body 换 `solo_work_remote` 立刻正常。
 *
 * 把 `solo_agent` 放进下拉框 = 给用户一个「选了就全挂」的选项。`solo_agent_remote`
 * 才是这个 roster 里 chat 可调的那一半（它独有 `minimax-m3` / `gemini-3.1-pro` 等）。
 *
 * ## 为什么这是「降智」问题的核心
 *
 * 模型目录与上游配置**按 function 隔离**：同一个 `config_name` 在不同 function 下可能
 * 绑到不同的上游后端。本仓库历史默认走 `solo_work_lite`（TraeWork Lite 兼容适配器），
 * 而 Trae 客户端主聊天走 `solo_work_remote`。走错作用域的表现正是
 * 「同一个模型，反代比客户端笨、思考还更长」。
 */
export const TRAE_CHAT_FUNCTIONS = [
  'solo_work_remote',
  'solo_work_lite',
  'solo_agent_remote',
  'chat_v3',
  'solo_coder',
] as const
export type TraeChatFunction = (typeof TRAE_CHAT_FUNCTIONS)[number]

/**
 * 默认作用域 = `solo_work_lite`（**改动前的硬编码值**）。
 *
 * 为什么保留这个"较差"的默认：改默认值会让所有既有部署的请求体同时变化，而作用域切换
 * 对不同账号的收益不一致（有的账号在 `solo_work_remote` 里没有该模型，会 4001）。
 * 正确做法是显式配置——面板下拉，或按模型覆盖（见 `traeModelFunctions`）。
 */
export const TRAE_DEFAULT_SOLO_FUNCTION: TraeChatFunction = 'solo_work_lite'

/** 归一化 function 取值：非法/空 → `undefined`（= 用默认值）。 */
export function normalizeSoloFunction(value: unknown): TraeChatFunction | undefined {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (TRAE_CHAT_FUNCTIONS as readonly string[]).includes(text)
    ? (text as TraeChatFunction)
    : undefined
}

/** 解析本次请求实际下发的 function（未配置 → 默认值）。 */
export function resolveSoloFunction(value: unknown): TraeChatFunction {
  return normalizeSoloFunction(value) ?? TRAE_DEFAULT_SOLO_FUNCTION
}

/**
 * 按模型挑 function：**模型级覆盖 > 提供商默认 > 内置默认**。
 *
 * 为什么必须有模型级：三个作用域的目录互不包含（`glm-5.3` 只在 `solo_work_remote`、
 * `Doubao-Seed-Code` 只在 `solo_agent_remote`、`kimi-k2.8-preview` 只在 `chat_v3`）。
 * 提供商级只能选一个，选完必然有一批模型 4001 —— 这是 `dsh-connect-trae` 给每个模型
 * 单独记 `wireFunction` 的原因，这里照搬同一套语义。
 *
 * 匹配顺序与 `mapTraeModel` 一致：精确 → 大小写不敏感。**匹配不到就返回默认值**，
 * 不猜（猜错会把请求发到不服务该模型的 function，换来一个 4001）。
 */
export function resolveSoloFunctionForModel(
  model: string,
  byModel?: Record<string, string> | null,
  providerDefault?: unknown
): TraeChatFunction {
  const wanted = String(model ?? '').trim()
  if (byModel && wanted !== '') {
    const exact = normalizeSoloFunction(byModel[wanted])
    if (exact) return exact
    const lower = wanted.toLowerCase()
    for (const key of Object.keys(byModel)) {
      if (key.trim().toLowerCase() !== lower) continue
      const hit = normalizeSoloFunction(byModel[key])
      if (hit) return hit
    }
  }
  return resolveSoloFunction(providerDefault)
}

/**
 * 该 function 是否需要补 `X-Ide-Function` / `X-App-Function` 头。
 *
 * **恒为 false**：对齐 `dsh-connect-trae`——它的 `buildTraeHeaders` 全文没有任何
 * `x-ide-function` / `x-app-function`（grep 零命中），只带 `x-app-id` / `x-uid` /
 * `x-plugin-channel` / trace 系列。此前照 Trae2api-cn 加的那两个头是未验证的额外项，
 * 与本插件口径不符，故不再下发。
 *
 * 保留这个函数而不是删掉调用点：调用点已有分支，未来若要恢复实验头只改这里一处。
 */
export function soloFunctionNeedsHeader(_fn: TraeChatFunction): boolean {
  return false
}


/** 默认模型（实测可用） */
export const TRAE_DEFAULT_MODEL = 'glm-5.2'

/**
 * 流式响应心跳：距上次向客户端输出超过该值即注入 `: keep-alive\n\n` SSE 注释行。
 * TRAE 思考模型在推理阶段可能长时间不发数据，客户端（AI SDK / iOS 严格解析器）通常
 * 有 ~15s 的空闲超时，无数据即判定流结束 → 回答被截断（用户实测 15~20s 自动停止）。
 * 心跳注释行客户端会忽略但能重置 idle 计时器（同 opencode 的 OPENCODE_KEEPALIVE_MS）。
 */
export const TRAE_KEEPALIVE_MS = 8000

/** 流式 idle 兜底：上游超过该时长完全无数据视为挂起，主动结束流（防无限挂起）。 */
export const TRAE_STREAM_IDLE_TIMEOUT_MS = 180000

/**
 * 建连（fetch → 响应头）死线阶梯：同一条请求内逐段给死线，**段间立刻换一条新连接重发**。
 * 仅覆盖建立连接与收到响应头的阶段；响应头到达后计时取消，body 流交给上层 SSE 心跳/idle 兜底。
 *
 * 为什么早期样本支持短段重发（2026-10-09 落地，当前边界见下方 2026-11-09 说明）：
 *  - 2026-10-08 的 30s→60s 单变量实验中，失败连接给到 60s 仍不回响应头
 *    （`connect=60000ms timeout=true elapsed=60675ms`），而 0.5s 后重开连接的请求几秒内就完成
 *    ⇒ 等满上限没有任何收益，唯一有信息量的动作是「换一条连接」。
 *  - 线上会话实测（session-1e29c762，2026-10-09）：坏窗口里客户端白等 32.1s / 33.6s 并各收到
 *    一次 503，而它 0.5s 后的重试全部成功——这些等待与报错是纯浪费。
 *  ⇒ 每段只给 10s：活连接实测 1.5–9.2s 就出响应头，而死连接在 30s/60s 都不回（5/5 撞满），
 *    10s 后突然回话的概率极低。撞了就立刻重发。
 *
 * 2026-10-10 每段 10s 的历史选值（由 [10s, 30s] 收紧）：
 *  落地时把最后一段留在 30s，理由是「只有 ≥ 原单段上限才能保证改前能成功的请求改后仍成功」，
 *  其前提是「10–30s 才出响应头的合法慢请求」存在。2026-10-10 的 9 个成功样本
 *  全部 ≤ 9187ms（中位 2283ms），尚未观测到 10–30s 活连接；样本少，不能据此证明不存在。
 *  同一坏窗口中 21:25:06 两段皆死报 503，21:25:12 新连接 connect=1820ms 成功，支持短段重发。
 *  旧口径的代价是每次失败死等 42s（10.5 + 31.7），
 *  而阶梯上线后的 36/36 次 503 全是「两段皆死」——这些失败样本在 30s 段也没有响应。
 *  收紧后：失败死等 ~21s（10.5 + 10.5），历史失败样本的判定结果不变。
 *
 * 为什么是 3 段而不是 2 段（2026-10-10 当晚再加一段）：
 *  坏窗口实测 q ≈ 0.5（session-070d26b6 在 22:02–22:25 约 25 个请求里有 12 次「第 1 段撞死」），
 *  即约一半新连接是死的。此时「多一段」比「每段更长」有效——死连接放到 60s 也不回（见上），
 *  唯一有信息量的动作是换连接。而且段数与客户端重试是**同一机制**：连接成功前需要打开的连接数
 *  期望值恒为 1/q，与段数无关 ⇒ 加段不增加上游负载，只是把一次客户端重试（0.5–10s 退避 +
 *  一次 HTTP 往返）搬进网关。它真正保护的是客户端那 5 次重试预算——预算耗尽才会让一个 turn
 *  失败（2026-10-10 session-3c542aab turn4/step5 就是这样：连续 5 次 503 后 Connection error）。
 *  代价只有最坏死等 21s → 32s，仍优于阶梯上线前的 42s。
 *
 * 触发条件：**只有网关自己的定时器掐断（`timing.connectTimeout === true`）才走阶梯**；
 * 上游自己断的（`timeout=false`）不重发——那不是死连接，语义保留给原有兜底链。
 *
 * 2026-10-13 由 3 段加到 5 段：
 *  用户在长会话（DSH agent，**带 tools**）里报「非常频繁」的 503，文案与本阶梯的撞满分支一致
 *  （`attempts=3` / `connect timeout 10000ms`）。带 tools 时**没有 Work 兜底**（见 proxy.ts
 *  的 `hasTools` 分支：Work 协议带不了调用方 tools，降级会静默丢语义），所以阶梯段数就是这条
 *  请求唯一的容灾层 ⇒ 段数直接折算成功率。按已测 q≈0.5：3 段失败率 12.5%，5 段 3%。
 *  代价：最坏死等 32s → 52s，且全部发生在响应头之前（客户端在这期间收不到任何字节）。
 *  ⚠ 这个代价只在「客户端愿意等 ≥52s」时成立。2026-10-10 的 32s 级 503 客户端都收到了响应体，
 *  说明它至少能等 32s；**若哪天变成客户端先超时**（症状是 DSH 报 timeout 而不是收到 503），
 *  该回到 3–4 段，而不是继续加段。
 * 2026-11-09 仅最后一段放宽到 15s（限时试验，不改变前四段/段数）：
 *  用户提供的 7 条救援成功样本中 connect=9246/9709ms，已贴近 10s 边界；其余样本
 *  仍可在 3.2–8.1s 返回。timeout=true 只能证明截止时未收到响应头，不能证明连接永不返回；
 *  旧的 60s 失败样本也不能排除当前存在 >10s 的合法慢响应。保留前四段 10s 快重发，
 *  仅给最后一段 15s：纯建连预算 50s→55s。只有出现最后一段 connect>10000ms 的救援，
 *  才能直接证明放宽有收益；无此收益或客户端先超时，应回退最后一段到 10s。
 */
export const TRAE_CONNECT_DEADLINES_MS: readonly number[] = [10_000, 10_000, 10_000, 10_000, 15_000]

/**
 * 单段建连上限：**未传死线的调用点**（直接调 `chatStream` / `chatWorkStream` 的默认值，
 * 如管理后台「测试连接」）用。数值恒等于阶梯最后一段，使「不走阶梯」的调用点与主路径共用
 * 同一套建连判据（单一 owner，不留第二个超时口径）。
 *
 * 注意：proxy.ts / truncation.test.ts 里若干注释写的「30s / 62s」是 2026-09-27、10-07、10-08
 * 的历史实测口径，不是现值，勿据此推断当前超时。
 */
export const TRAE_CHAT_CONNECT_TIMEOUT_MS = TRAE_CONNECT_DEADLINES_MS[TRAE_CONNECT_DEADLINES_MS.length - 1]

// ===== raw/remote 省输入积分预算默认值（对齐 Trae2api-cn TRAE_RAW_* 常量） =====
/** 保留的非 system 历史消息条数上限 */
export const TRAE_RAW_MAX_MESSAGES = 20
/** 历史文本字符上限（0 = 不限） */
export const TRAE_RAW_MAX_HISTORY_CHARS = 0
/** 工具 schema 字符预算（超限压缩，0 = 不压缩） */
export const TRAE_RAW_MAX_TOOL_SCHEMA_CHARS = 10000

/** 静态 SOLO 模型表（32 个 config_name，来自逆向报告；动态拉取失败时回退） */
export const TRAE_STATIC_MODEL_IDS: string[] = [
  'Doubao-Seed-2.1-Pro',
  'seed-code-pro-0430',
  'Doubao-Seed-2.1-Turbo',
  'Doubao-Seed-2.0-Code',
  'DeepSeek-V4-Flash-Official',
  'browser_use_subagent',
  'glm-5.2',
  'glm-5-turbo',
  'glm-5',
  'DeepSeek-V4-Pro',
  'DeepSeek-V4-Flash',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'minimax-m3',
  'qwen-3.7-plus',
  'sagitta',
  'aquila',
  'custom_model_gemini',
  'custom_model_placeholder',
  'custom_model_1M_text',
  'custom_model_1M',
  'custom_model_kimi',
  'custom_model_claude',
  'custom_model_gpt-5',
  'custom_model_no-fc',
  'custom_model_deepseek_chat',
  'custom_model_deepseek_reasoner',
  'custom_model_deepseek_v4',
  'explore_sub_agent_v13',
  'explore_sub_agent_v2',
  'summary',
]

/**
 * OpenAI 模型列表条目（静态回退用，created 用固定值保持稳定）。
 * context_length 经共享知识表三级查找（远端值 → 知识表 → 1M 兜底）：静态表无远端值，
 * 故按模型名查表；未收录落 DEFAULT_CONTEXT_WINDOW（1M），不再透出假 131072
 * （上游 workbuddy2api 32a3c13 同口径）。max_output_tokens 未知即省略（不编造输出上限）。
 */
export const TRAE_STATIC_MODELS = TRAE_STATIC_MODEL_IDS.map((id) => {
  const entry: {
    id: string
    object: string
    created: number
    owned_by: string
    context_length: number
    max_output_tokens?: number
  } = {
    id,
    object: 'model',
    created: 1753600000,
    owned_by: 'trae-solo',
    context_length: contextWindowListing(id),
  }
  const maxOut = maxOutputTokensListing(id)
  if (maxOut !== null) entry.max_output_tokens = maxOut
  return entry
})

/** 模型名归一化：下划线 → 横线，首字母大写（deepseek_v4_pro → DeepSeek-V4-Pro） */
export function normalizeTraeModelName(s: string): string {
  const parts = s.split('_')
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '') continue
    parts[i] = parts[i][0].toUpperCase() + parts[i].slice(1).toLowerCase()
  }
  return parts.join('-')
}
