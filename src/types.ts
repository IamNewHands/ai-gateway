export interface Model {
  id: string
  enabled: boolean
}

/**
 * 提供商的上游协议格式（`provider.apiType`）。
 *
 * 描述的是**网关与上游之间**说的是哪种方言，因此它同时决定两件事：
 *  1. 出站路径与请求/响应体格式（见 proxy.ts 的分派）；
 *  2. 后台面板上该提供商可用的客户端入口。
 *
 * - `openai`（缺省）：上游是 OpenAI **Chat Completions** 兼容端点，出站
 *   `${baseUrl}/chat/completions`。Responses 客户端请求会先被
 *   `responsesToOpenAI` 折成 chat 格式再出站——这是历史行为，所有 OpenAI
 *   兼容上游都靠它工作。
 * - `anthropic`：上游是 Anthropic Messages 原生端点，出站 `${baseUrl}/v1/messages`。
 * - `openai-responses`：上游是 OpenAI **Responses** 原生端点，出站
 *   `${baseUrl}/responses`，请求体与响应体**逐字透传**（不折回 chat）。
 *   用于只实现 Responses、明确拒绝 `/chat/completions` 的上游
 *   （如 agentrouter 的 gpt-6.1-sol：`模型不支持 /v1/chat/completions 接口`）。
 *
 * 为什么是 provider 级而不是 model 级：同一提供商的所有模型共用一个
 * baseUrl 与认证方式，协议方言属于端点属性。同一个 baseUrl 下既有 chat-only
 * 又有 responses-only 模型时，正确做法是建两个 provider（各自一份 key），
 * 而不是让协议在模型间漂移。
 */
export type ProviderApiType = 'openai' | 'anthropic' | 'openai-responses'

/**
 * 账号池冷却参数（trae 与 workbuddy 账号池共用，provider.cooldown 可覆盖默认值）。
 * 对齐 workbuddy-wild 的 cooldown.* 配置：余额不足（plan）/ 429（soft）/ 连续错误。
 * 单位均为毫秒；errThreshold 为连续错误触发冷却的阈值（次）。
 */
export interface CooldownConfig {
  /** plan 权益不足长冷却（ms） */
  planMs?: number
  /** 429 短冷却（ms） */
  softMs?: number
  /** 连续错误触发冷却的阈值（次） */
  errThreshold?: number
  /** 连续错误冷却（ms） */
  errMs?: number
}

export interface ApiKeyEntry {
  key: string
  enabled: boolean
  /**
   * 账号名（仅多账号型提供商有意义：cline / trae / m365 等）。
   * Cline 侧由 /auth/refresh 返回的 userInfo.email 自动关联；关联不到时可手工填写，
   * 只用于面板显示，**不参与任何鉴权**。随 refreshToken 轮换一起迁移（见 cline/proxy.ts）。
   */
  label?: string
}

/**
 * Cline 上游渠道钉住（移植 `munmunjaklin458-afk/cline-pass-switcher` 的 injectPrefs）。
 *
 * 背景（2026-10-02 真机实测，free 账号）：Cline 网关后面有两个路由后端，钉住写法完全不同——
 *   - 规划器管道（Vercel AI Gateway，实测免费档走这条，与 cline-pass 相同）：
 *     只有 `providerOptions.gateway.{only,order,sort}` 会被透传；
 *   - 直连管道（OpenRouter）：只有顶层 `provider.{only,order,sort}` 生效。
 * 管道归属由 Cline 侧决定且会漂移，所以两种形态**同时注入**，各自取用、互不干扰。
 * 实测负例：顶层 `provider.only` 在规划器管道上被 Cline **静默丢弃**（照常出流、不报错，
 * 也不出现在 routing 元数据里）——因此不能靠"没报错"判断生效，只能用假渠道探测验证。
 */
export interface ClinePinConfig {
  /**
   * 要钉住/偏好的上游渠道，按顺序（如 `['baseten']` 或 `['alibaba','baseten']`）。
   * - `strict`：**只用这些**（`only` = 整个列表，网关在它们之间选；网关侧回退被清空，
   *   这些渠道全挂即硬失败）；
   * - `preferred`：它们按此顺序最优先，其余作为网关侧回退顺序（保留兜底）。
   * 留空 = 不钉渠道，保持网关自动选（原有行为）。
   *
   * 多选语义的来由：源项目用「逐个尝试」的故障转移链实现多选，而本仓按
   * `ac8bd49 退役全部模型级自动替换` 的决定**不移植该链**，所以多选只能落到
   * `only`/`order` 多值上（网关自己在这几个里挑）。单元素时与旧行为逐字相同。
   */
  upstreams?: string[]
  /**
   * 永不使用的渠道（**否决权**，优先级高于 `upstreams`：两处同时出现时以本字段为准）。
   *
   * 为什么需要它（而不是只用 `only` 白名单）：豁免语义。16 个渠道里常年「限流/不可钉」的那几个
   * 不需要逐个批准剩下的，只要点名否决坏的；白名单在渠道清单变化后必须重新勾选，否决列表不用。
   *
   * 与 `upstreams` 一样，网关**两侧都不支持** exclude/ignore 字段（源项目实测被静默忽略，
   * 见 `_port-analysis/src/cps/server.js:465`），所以本字段由 `injectClineUpstreamPrefs`
   * 结合渠道清单换算成显式 `only` 白名单下发——清单缺失时排除**不会**假装生效（见归因日志
   * 的 `exclude-unresolved` 标记）。
   */
  exclude?: string[]
  /** `strict`（缺省）= 只钉第一个；`preferred` = 钉住但保留回退顺序。 */
  pinMode?: 'strict' | 'preferred'
  /** 渠道排序偏好。Vercel 原生支持这三个值；OpenRouter 侧映射为 price/latency/throughput。 */
  sort?: 'cost' | 'ttft' | 'tps'
}

export interface Provider {
  id: string
  name: string
  baseUrl: string
  apiType?: ProviderApiType
  /** 认证方式：api-key（普通 API Key） | oauth-device（OAuth 设备码登录） */
  authType?: 'api-key' | 'oauth-device'
  /**
   * 系统提示词体系（移植 workbuddy2api internal/prompt）：
   *  - 'passthrough'（缺省）：透传客户端原始 system；遇内容拦截误报时自动换
   *    WORKBUDDY_DEGRADED_PROMPT 中性提示词同请求重试一次（见 proxy 内容墙处理）。
   *  - 'custom'：出站时用 promptText 整体替换 system/developer，从源头消除指纹误报。
   *  - 'append'（移植 ff64ecd）：在开头连续 system/developer 块**之后**插入一条网关
   *    system，既有消息（含客户端项目规范）逐字不动——两者并用。
   *  未设置按 'passthrough' 处理。
   */
  promptMode?: 'passthrough' | 'custom' | 'append'
  /** custom/append 模式下注入的自有系统提示词文本（两模式均生效）。 */
  promptText?: string
  /**
   * 出站 User-Agent 覆写（通用 api-key 转发路径生效）。
   *
   * 用于按**客户端指纹**鉴权的上游：UA 不在其白名单时，上游会在校验密钥之前
   * 直接拒绝（如 agentrouter 的 `unauthorized_client_error`），此时换 key 无效、
   * 只能改 UA。客户端侧常无法改（DSH 的 `attributionHeaders()` 会强制写回自己的
   * UA），因此由网关统一覆写。
   *
   * 值必须是单行可打印 ASCII；设置后覆盖透传来的客户端 UA（含 `user-agent`
   * 前缀透传）。不配 = 保持既有行为（透传客户端 UA）。
   */
  upstreamUserAgent?: string
  /**
   * 出站请求头覆写表（通用 api-key 转发路径 + 后台探测路径生效）。
   *
   * 与 {@link upstreamUserAgent} 同一动机，但覆盖整组头：按客户端指纹鉴权/风控的
   * 上游除了看 UA，还看 `anthropic-version`、`x-app`、`x-stainless-*` 这类客户端
   * 特征头。这里按**名字大小写无关**地覆盖同名头（先删后写），未列出的头保持原样
   * （含客户端透传值）。
   *
   * 禁止列表见 `upstream-user-agent.ts` 的 `FORBIDDEN_UPSTREAM_HEADERS`
   * （host / content-length / 逐跳头 / 鉴权头等，改它们只会把请求弄坏或泄露凭据）。
   * `user-agent` 可以放这里，也可以继续用 {@link upstreamUserAgent}；两者都配时以本表为准。
   */
  upstreamHeaders?: Record<string, string>
  /** OAuth 设备码认证配置（authType === 'oauth-device' 时生效） */
  oauth?: OAuthDeviceConfig
  apiKeys: ApiKeyEntry[]
  models: Model[]
  enabled: boolean
  /**
   * 工具桥开关（当前用于 CNB 提供商）。开启后支持工具调用：
   * 优先走原生工具路径（tools 加 cnb_ 前缀、丢弃 tool_choice，上游原生返回 delta.tool_calls），
   * 若上游返回 403 "Agent calls not allowed" 则自动降级到 XYML 提示词注入
   * （见 src/cnb/xyml.ts），模型文本流经 ToolSieve 流式解析回 tool_calls。
   */
  toolBridge?: boolean
  /**
   * CNB 凭证池配置（仅 cnb 提供商生效，见 src/cnb/proxy.ts）。
   * CNB 免登录凭证是匿名单会话（csrfkey + csrftoken 配对），单会话并发受限；
   * 池 = 多个独立会话 round-robin 轮转，提升并发与稳定性，过期/失败自动淘汰补证。
   * 不配则用默认值：min=2 / max=8 / ttl=30 分钟。
   */
  cnbPool?: { min?: number; max?: number; ttlMinutes?: number }
  /**
   * 账号池冷却参数（trae 与 workbuddy 账号池共用）。不配则用各池默认值。
   */
  cooldown?: CooldownConfig
  /**
   * 提供商级默认 reasoning 档位（仅 opencode 提供商消费，见 src/opencode.ts
   * applyOpenCodeReasoningEffort）。合法值 none/minimal/low/medium/high/xhigh/max；
   * 客户端已显式声明 reasoning_effort / reasoning.effort 时一律不覆盖；none = 显式关思考。
   */
  reasoningEffort?: string
  /**
   * DeepSeek App 提供商级「默认关闭深度思考」（仅 deepseek-app 消费）。
   *
   * 上游 `thinking_enabled` 缺省是**开**，思考期间静默期长、首字节慢。轻量任务
   * （翻译、改写、分类）勾上这个开关即可整条 provider 默认走快路径，无需每个客户端
   * 各自发 `thinking:{type:"disabled"}`。
   *
   * 优先级：**客户端显式声明 > 本开关 > 内置默认（开）**。客户端发
   * `thinking:{type:"enabled"}` 或非 none 的 `reasoning_effort` 时本开关不生效——
   * 否则用户无法在需要时单独开思考。
   */
  deepseekThinkingOff?: boolean
  /** 按模型覆盖 reasoningEffort（key = 模型 ID）。仅 opencode 提供商消费。 */
  reasoningEffortByModel?: Record<string, string>
  /**
   * Cline 上游渠道钉住：键 = 模型 ID（点名发往上游的那个 ID），值 = 钉住配置。
   * 不配 = 完全不注入，保持网关自动选渠道（默认行为，零影响）。仅 cline 提供商消费。
   */
  clinePinByModel?: Record<string, ClinePinConfig>
  createdAt: string
  updatedAt: string
  /**
   * 提供商类型扩展（可选项）：
   * - 'vision-bridge'：图片转写桥。自身不直连上游，将含图请求的图片先交给视觉模型链
   *   （visionBridge.vision）转写为文本，再连同原文本一起转发给主文本模型（visionBridge.primary）。
   *   对不支持图片输入的模型开放图片能力。
   */
  type?: 'vision-bridge' | 'kuku'
  /** Kuku GenFlow Pro thinking mode. Defaults to 3. */
  kukuThinkMode?: number
  /** type === 'vision-bridge' 时的桥配置 */
  visionBridge?: VisionBridgeConfig
  /**
   * 允许未配置模型透传（P6 后台开关，从 aihub 移植）。
   * 开启后，请求该提供商的任意 modelId 都直接转发（跳过"模型未配置"校验），
   * 适合模型频繁新增上架、不想每次后台手动加模型的提供商（如 OpenRouter）。
   * 关闭（默认）则保持原有预配置校验。
   */
  allowUnlistedModels?: boolean
  /**
   * TRAE 首选账号 UID（面板下拉框手工指定，仅 trae 提供商生效）。
   * 填写后转发时优先使用该账号（按 uid 精确匹配），
   * 被冷却/禁用/失败时才回退到池内其他账号。留空 = 维持按剩余积分自动挑选。
   */
  preferTraeUid?: string
  /**
   * TRAE 账号级并发上限（特性A）。
   * 单选/可并发调度：>1 时同一账号允许多个请求并发，占用会话数达到上限后该账号
   * 暂不参与挑选；0/未配置 = 关闭并发控制（保持原有每次独占一个账号的挑选语义）。
   * 与 conversations/active 计数联动，空闲会话可被下一请求回收。
   */
  traeConcurrency?: number
  /**
   * 空闲会话回收阈值（特性A，毫秒）。账号有活跃并发会话但最近活跃超过该阈值时，
   * 视为空闲并允许回收给下一请求。0/未配置 = 不回收。
   */
  traeSessionIdleMs?: number
  /**
   * TRAE 强制 remote 模式模型列表（特性C，逗号分隔，忽略大小写；`*` 表示全部）。
   * 命中模型走省输入积分预算改写路径（raw/remote 模式：历史裁剪 + 工具 schema 压缩）；
   * 未命中模型保持现有 SOLO 热路径完全不变。
   * 注意：仅当 traeEnableRemoteBudget 开启时才生效；该字段留空 + 开关开启 = 所有模型都裁剪。
   */
  traeRemoteOnlyModels?: string
  /**
   * TRAE 省钱预算开关（特性C）。开启后，命中 traeRemoteOnlyModels 的模型（留空 = 全部）才走
   * 历史/工具 schema 预算裁剪路径；关闭（默认）= 完全保持现有 SOLO 热路径，零影响。
   * 界面左下方的「省钱预算」开关即此字段。
   */
  traeEnableRemoteBudget?: boolean
  /**
   * remote 模式历史最多保留条数（特性主，覆盖常量 TRAE_RAW_MAX_MESSAGES）。
   * 仅命中 traeRemoteOnlyModels 的模型生效。0/未配置 = 用默认常量。
   */
  traeMaxMessages?: number
  /**
   * remote 模式历史总字符数上限（覆盖常量 TRAE_RAW_MAX_HISTORY_CHARS）。
   * 0 = 不按字符裁剪，仅按条数裁剪。仅命中 remote 模型的模型生效。
   */
  traeMaxHistoryChars?: number
  /**
   * remote 模式单个工具 schema 压缩后字符上限（覆盖常量 TRAE_RAW_MAX_TOOL_SCHEMA_CHARS）。
   * 仅命中 remote 模型的模型生效。
   */
  traeMaxToolSchemaChars?: number
  /**
   * TRAE **上游端点**（传输选择）。默认 `'solo'` = 现有 `llm_utils_chat` 路径，行为零变化。
   *
   * `'remote'` = 走 `POST /api/remote/v1/chat_sessions` → `GET …/events` 两步协议。
   * 换它的**唯一实质理由**是思考强度：`reasoning_effort` 只在 Remote 上生效
   *（SOLO/IDE 端点不带 `custom_model`，客户端设的档位必然被忽略）。
   *
   * 非破坏性：默认值不改，未显式选择的提供商走的仍是原路径。
   * 注意 Remote 不是普遍更好——源侧记录过部分模型在 Remote/Work 上会撞上游 4028/502。
   */
  traeUpstreamEndpoint?: 'solo' | 'remote'
  /**
   * TRAE **SOLO/IDE 函数作用域**（请求体 `function`）。
   *
   * 为什么这是「降智」的首要嫌疑：TRAE 的模型目录与上游配置**按 function 隔离**。反代此前把
   * `function` 写死成 `solo_work_lite`（TraeWork Lite 兼容适配器），而 Trae 客户端主聊天走
   * `solo_work_remote`。同一模型名在不同作用域里可能绑到不同的上游后端，表现就是
   * 「同一个模型，反代比客户端笨、思考还更长」。
   *
   * 可选值对齐 `dsh-connect-trae` 的 `TRAE_CHANNEL_PRIORITY`：
   * `solo_work_remote` / `solo_work_lite` / `solo_agent_remote` / `chat_v3` / `solo_coder`。
   * **不含 `solo_agent`** —— 它是 Remote-agent roster，用它发 chat 一律 4011。
   *
   * **未配置 = 零变化**：`function` 仍是 `solo_work_lite`。
   */
  traeSoloFunction?: TraeChatFunction
  /**
   * **按模型**覆盖函数作用域（`模型名 → function`）。
   *
   * 为什么需要：作用域的模型目录互不包含（`glm-5.3` 只在 `solo_work_remote`、
   * `Doubao-Seed-Code` 只在 `solo_agent_remote`、`kimi-k2.8-preview` 只在 `chat_v3`）。
   * 提供商级只能选一个，选完必然有一批模型 4001 —— `dsh-connect-trae` 给每个模型单独记
   * `wireFunction`，这里落成同一张表。匹配不到时回落到 `traeSoloFunction`。
   */
  traeModelFunctions?: Record<string, TraeChatFunction>
  /**
   * 客户端 `high` 档是否顶到上游最强档 `extra_high`（默认 `true` = 现有行为）。
   *
   * 置 `false` 改为 `dsh-connect-trae` 口径：`high` → 上游 `high`（中间档）。
   * 这是「同一个 deepseek-v4.1-flash，插件里不过度思考、旧网关里思考超长」的直接原因。
   */
  traeEffortHighAsMax?: boolean
  /**
   * SOLO/IDE 端点的**思考强度提示词注入**（默认 `false`）。
   *
   * `reasoning_effort` 只在 Remote 生效；SOLO/IDE 没有承载档位的字段，只能靠提示词表达。
   * 开启后按模型族注入固定前缀（GLM 短标签 / DeepSeek-V4-Pro Absolute 长串 / Kimi 低思考约束），
   * 未命中的模型静默跳过。见 `src/trae/think-effort.ts`。
   *
   * ⚠️ `dsh-connect-trae` **没有**这个能力（它只发原生字段）。这是本仓库的实验项，
   * 默认关闭；与插件对齐时不要打开。
   */
  traeThinkEffortPrompt?: boolean
  /**
   * Remote 的 executor 档位：`'agent'`（`solo_agent_remote`，1M 上下文，默认）
   * 或 `'work'`（`solo_work_remote`，200K 兜底）。
   *
   * 仅 `traeUpstreamEndpoint === 'remote'` 时生效。两个档位的模型目录**不通用**
   *（Agent 带 1M 配置、Work 是 200K），所以选错档位会出现「模型列表里没有这个模型」。
   */
  traeRemoteAgentType?: 'agent' | 'work'
  /**
   * Remote 思考强度**默认档位**：`light` / `high` / `extra_high`。
   *
   * 仅当客户端请求里没带 `reasoning_effort`（或带了无法识别的值）时兜底；
   * 客户端显式指定的档位优先。留空 = 不施加，完全听客户端的。
   * 实际下发前会按模型声明的 `reasoning_effort_config` **向下钳制**。
   */
  traeRemoteReasoningEffort?: string
  /**
   * Remote 是否请求 max mode（1M 上下文档）。
   *
   * 三重前提：Agent 档位 + 此处开启 + **上游账号确实标记该模型支持 max**。
   * 第三条是硬门槛——凭空造 1M 上限会让上游在会话中途拒绝。
   */
  traeRemoteMaxMode?: boolean
  /**
   * WorkBuddy / Qoder 多账号池首选账号 UID（面板下拉框手工指定，两个池共用同一字段）。
   * 填写后转发时优先使用该账号（按 uid 精确匹配），
   * 被冷却/禁用/失败时才回退到池内其他账号。留空 = 自动挑选。
   *
   * 自动挑选是两段式：池内存在「7 天内到期且仍有剩余」的积分时只在其中挑（到期越早越优先），
   * 否则按剩余积分最多者挑选——两个池共用 credit-expiry.ts 的同一份判定，本字段不改该规则，
   * 只在被指定时压过它。
   * Qoder 侧客户端还可用 X-Qoder-Account 请求头按次指定，那个比本字段优先（更具体）。
   */
  preferOauthUid?: string
  /**
   * 思维模式引导注入（provider 级勾选哪些模型启用）。
   * 值为需注入的模型 ID 数组（如 ['deepseek-v4-flash']）。命中的模型在转发前会被注入
   * 一段固定的思维引导 system 提示词（见 src/thinking.ts），未勾选的模型原样转发。
   * 留空/不配 = 全部模型不注入，零影响。
   */
  thinkingInject?: string[]
  /**
   * 缓存前缀注入（provider 级勾选哪些模型启用）。
   * 值为需注入的模型 ID 数组。命中的模型在转发前会被注入一段固定的缓存前缀
   * system 提示词（见 src/cache-prefix.ts），利用上游前缀缓存降低 token 成本。
   * 未勾选的模型原样转发。留空/不配 = 全部模型不注入，零影响。
   */
  cachePrefixInject?: string[]
  /**
   * Gemini 推理中转基地址（可选，仅 oauth.flowType === 'gemini' 提供商生效）。
   * Google 对部分地区的 Gemini 推理端点（cloudcode-pa.googleapis.com）按地理位置拒绝
   * （HTTP 400 User location is not supported）。配置后，网关把对该 Gemini 的
   * generateContent / streamGenerateContent / countTokens 推理请求转发到这个中转地址，
   * 以规避地区限制。不配 = 使用内置默认直连地址，行为不变。
   */
  geminiBaseUrl?: string
  /**
   * M365 会话级多账号分摊开关（仅 M365 提供商生效）。
   * 开启后跨请求轮询不同健康账号分摊负载。
   */
  accountSpread?: boolean
}

/**
 * TRAE `llm_utils_chat` 的 chat function 作用域。
 *
 * 与 `src/trae/constants.ts` 的 `TRAE_CHAT_FUNCTIONS` **必须保持一致**（那里有运行时校验
 * 与详细注释）。在 `types.ts` 里重复声明而不是 import，是为了避免 `types.ts` 反向依赖
 * `trae/constants.ts`（后者 import 了 model-context-catalog，链条太长）。
 *
 * **不含 `solo_agent`**：它是 Remote-agent roster，用它发 chat 一律 4011。
 */
export type TraeChatFunction =
  | 'solo_work_remote'
  | 'solo_work_lite'
  | 'solo_agent_remote'
  | 'chat_v3'
  | 'solo_coder'

/**
 * 视觉桥（Vision Bridge）配置。
 * - 独立桥模式（type === 'vision-bridge'）：primary 必填，客户端请求该桥的任何模型
 *   都会改写 model 后转发到 primary 引用。
 * - 提供商级共享识图模式（type 不填）：primary 留空，请求仍转发到本提供商当前模型，
 *   只把含图请求自动转写为文本——一个提供商配一次识图模型，其下所有模型自动受益。
 */
export interface VisionBridgeConfig {
  /** 主文本模型引用（providerId/modelId）。留空 = 转发到本提供商当前的请求模型 */
  primary?: string
  /** 视觉模型链（providerId/modelId 数组），按顺序尝试，前一个失败自动回退下一个 */
  vision: string[]
  /** 视觉转写全部失败时的处理策略：error（直接报错，默认） | text_only（丢弃图片仅转发文本） */
  onVisionFailure?: 'error' | 'text_only'
  /** 发送给视觉模型的转写提示词（可选），默认：用中文详细描述图片内容 */
  visionPrompt?: string
}

/** OAuth 认证配置（authType === 'oauth-device' 时生效） */
export interface OAuthDeviceConfig {
  /**
   * 登录流程类型：
   * - device：标准设备码（RFC 8628）— 申请 device_code，用户在浏览器输入 user_code
   * - browser：浏览器登录 — POST deviceCodeUrl 拿到登录链接（authUrl），用户打开网页登录后轮询拿 token
   * - qoder：QoderWork 设备授权（PKCE）— 本地构造 selectAccounts 授权链接，用户浏览器授权后轮询拿 dt-/drt- token
   * - gemini：Gemini CLI（Google OAuth）— 标准授权码 + PKCE(S256) + offline/consent，
   *   网关无法监听本地回调端口，用户授权后把回调 URL（含 code）粘贴回后台完成换 token
   * - m365-pkce：M365 Copilot（微软 Entra ID）— 标准授权码 + PKCE(S256)+offline，
   *   网关无法监听本地回调端口，用户授权后把回调 URL 粘贴回后台完成换 token（同 gemini）
   * - m365-ropc：M365 Copilot（资源所有者密码凭据）— 直接填写企业订阅账号/密码换 token
   */
  flowType?: 'device' | 'browser' | 'qoder' | 'gemini' | 'm365-pkce' | 'm365-ropc'
  /**
   * 设备码申请端点 / 浏览器登录发起端点：
   * - device 模式：POST, x-www-form-urlencoded, 需 client_id，返回 device_code/user_code
   * - browser 模式：POST, JSON body {}，返回 {code,msg,data:{state, authUrl}}
   */
  deviceCodeUrl: string
  /**
   * 轮询端点：
   * - device 模式：POST, x-www-form-urlencoded, 提交 device_code
   * - browser 模式：GET，追加 ?state=xxx 轮询，返回 {code,msg,data:{accessToken,refreshToken,expiresIn,domain}}
   */
  deviceTokenUrl: string
  /**
   * token 刷新端点：
   * - device 模式：POST, JSON: {refresh_token, client_id}
   * - browser 模式：POST, header X-Refresh-Token: <refresh_token>
   */
  refreshTokenUrl: string
  /** OAuth 应用 client_id（browser 模式可留空） */
  clientId: string
  /** OAuth 应用 client_secret（gemini 模式必填；其余模式可留空） */
  clientSecret?: string
  /** OAuth 回调地址（gemini/m365-pkce 模式可用；留空走官方默认） */
  redirectUri?: string
  /** 申请的 scope（可选） */
  scope?: string
  /** 轮询间隔（秒），默认 5 */
  pollInterval?: number
  /** access_token 注入到上游请求的哪个头，默认 x-api-key；browser 模式建议 Authorization */
  tokenHeader?: string
  /** token 注入时的值前缀，例如 "Bearer "（配合 Authorization 使用） */
  tokenHeaderPrefix?: string
  /** 转发时额外注入的固定请求头 */
  extraHeaders?: Record<string, string>
  /**
   * 模型列表发现端点（绝对 URL，GET）。
   * 留空则回退到 `${baseUrl}/models`（OpenAI 标准）。
   * WorkBuddy 等自定义 API 需填写，例如：
   * https://copilot.tencent.com/console/enterprises/personal/models
   */
  modelsUrl?: string
  /**
   * Global 域（海外账户，JWT iss 含 workbuddy.ai）的备选端点。
   * WorkBuddy 的 Global token 必须走 www.workbuddy.ai，否则
   * copilot.tencent.com 的 APISIX 会返回 401。留空则不区分域。
   */
  globalBaseUrl?: string
  globalModelsUrl?: string
  globalOrigin?: string
  /**
   * Global 域（海外账户，workbuddy.ai）的 OAuth 登录端点（browser 模式专用）。
   * 与 deviceCodeUrl/deviceTokenUrl/refreshTokenUrl 同协议，只是换到 www.workbuddy.ai 域。
   * 留空则对应操作只能走 CN 端点。
   */
  globalDeviceCodeUrl?: string
  globalDeviceTokenUrl?: string
  globalRefreshTokenUrl?: string
  /**
   * 发起浏览器登录时使用的域（browser 模式）。
   * 'cn'（默认）走 copilot.tencent.com 端点；'global' 走 www.workbuddy.ai 端点。
   * 仅影响登录流程；登录成功后 token 的 CN/Global 域仍按 JWT iss 自动路由。
   */
  loginRealm?: 'cn' | 'global'
  /**
   * WorkBuddy reasoning_effort 能力表（可选，移植 workbuddy2api supportedEfforts 降级）。
   * key = 模型 ID；value = 该模型支持的 reasoning_effort 档位（如 ["low","medium","high"]，
   * 合法档位：off/minimal/low/medium/high/xhigh/max）。
   * 声明后：客户端请求档位若模型不支持，自动降级为 ≤请求档位的最高支持档
   * （支持档全部更高时取最低档）；请求档位被支持则原样透传。
   * 未声明该模型的保持「删除 reasoning_effort」的既有行为（零回归）。
   * 上游 models 端点实测 404 无法动态发现，故由运营者按需配置。
   */
  effortPolicy?: Record<string, string[]>
  /**
   * WorkBuddy 设备风控 Token（X-Device-Token 头，对齐 workbuddy2api device_token）。
   * 可选。配置后请求上游注入 X-Device-Token，模拟桌面端 Turing Shield SDK 生成的设备指纹。
   */
  deviceToken?: string
  /**
   * 单账号最大在途请求数（对齐 workbuddy2api `pool.max_in_flight`，源默认 3）。
   * 未配置 = 默认 3；<= 0 视为不限（仍计数供观测）。
   * 用途：避免高并发把单个账号打爆（放大 429/5xx → 触发冷却）。
   * 注意 Workers 多 isolate 下为 isolate 内近似，详见 workbuddy-inflight.ts。
   */
  maxInFlight?: number
  /**
   * global 域（intl/workbuddy.ai）单账号在途上限（对齐 workbuddy2api `pool.max_in_flight_global`）。
   * 未配置/<=0 → 回落 maxInFlight（不分档，既有部署零回归）；>0 时 global 号按此档、
   * cn 号仍按 maxInFlight。用途：global 域 WAF 风控更紧，单独压低其单号并发。
   */
  maxInFlightGlobal?: number
}

/** KV 中保存的 OAuth token 状态 */
export interface OAuthTokenState {
  access_token: string
  refresh_token?: string
  /** 过期时间（epoch ms） */
  expires_at: number
  updated_at: number
  /** browser 模式：发起登录时上游返回的 Set-Cookie，后续请求需复用 */
  cookies?: string
  /** qoder 设备授权返回的用户 ID（轮询/刷新响应携带），用于 COSY 签名 uid */
  user_id?: string
  /** qoder 账号昵称（轮询/刷新后按需回填） */
  nickname?: string
  /** gemini 模式：已授权的 Google 账号邮箱（userinfo 拉取） */
  email?: string
  /** gemini 模式：CodeAssist 项目 ID，cloudcode-pa 请求包装（{"project": ...}）需要 */
  projectId?: string
  /** gemini 模式：该账号可用的项目 ID 列表（cloudresourcemanager 拉取） */
  projectIds?: string[]
  /** m365 模式：Entra ID 对象的 Object ID（ChatHub WS 需要） */
  oid?: string
  /** m365 模式：Entra ID 租户 ID（ChatHub WS 需要） */
  tid?: string
  /** qoder/browser 模式：token 所属域（cn 默认 / global），决定推理与轮询/刷新端点 */
  realm?: 'cn' | 'global'
  /** WorkBuddy 账号 uid */
  uid?: string
  /** WorkBuddy 租户/企业 ID */
  enterprise_id?: string
  /** WorkBuddy 域（copilot.tencent.com / workbuddy.cn / workbuddy.ai） */
  domain?: string
  /** WorkBuddy 设备风控 Token（X-Device-Token 头，对齐 workbuddy2api device_token） */
  device_token?: string
}

/** 进行中的设备码/浏览器/Qoder 登录流程状态 */
export interface DeviceFlowState {
  /** device 模式：device_code；browser 模式：state */
  device_code: string
  /** device 模式：用户码；browser 模式：空 */
  user_code: string
  /** device 模式：验证链接；browser 模式：登录页 authUrl */
  verification_uri: string
  interval: number
  expires_at: number
  /** 流程类型，用于轮询时分发 */
  flowType?: 'device' | 'browser' | 'qoder' | 'gemini' | 'm365-pkce' | 'm365-ropc'
  /**
   * browser 模式：发起登录时上游返回的 Set-Cookie。
   * cpa-plugin 强调 must reuse the same cookie jar，否则 token 无效导致 401。
   * 多个 cookie 用 "; " 分隔存储。
   */
  cookies?: string
  /** qoder/gemini 模式：PKCE code_verifier（换 token / 轮询时必须提交） */
  verifier?: string
  /** qoder 模式：设备授权 nonce（与授权链接配对） */
  nonce?: string
  /** qoder 模式：本次登录使用的机器标识（与授权链接配对，对齐 keirouter machine_id） */
  machine_id?: string
  /** qoder/browser 模式：本次登录使用的域（发起时按 cfg.loginRealm 固化，轮询/刷新时复用） */
  loginRealm?: 'cn' | 'global'
}

export interface ProxyKey {
  id: string
  key: string
  name: string
  enabled: boolean
  createdAt: string
  expiresAt?: string | null
  /** 允许的模型列表（含提供商前缀，如 "deepseek/deepseek-chat"）。空或不存在 = 全部允许 */
  allowedModels?: string[]
}

/**
 * MCP Server 配置（MCP 聚合网关用）。
 * 网关聚合多个 MCP Server 的工具列表并统一路由 tools/call。
 * 工具名命名空间：`${name(空格转下划线)}-${工具名}`。
 */
export interface McpServer {
  id: string
  name: string
  url: string
  /** 请求上游时附加的 HTTP 头（如鉴权头） */
  httpHeaders: Record<string, string>
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/**
 * 联合模型（uni-model）：一个逻辑模型名映射一组 `提供商ID/模型ID`，
 * 调用时按顺序逐个 failover，第一个成功即返回。模型 ID 形如 `unimodel/xxx`。
 */
export interface UniModel {
  id: string
  name: string
  /** 候选模型引用列表，格式 `providerId/modelId`，按顺序 failover */
  models: string[]
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface Session {
  username: string
  expiresAt: number
}

export interface ProxyRequestBody {
  model?: string
  /**
   * 消息数组。content 可能是字符串，也可能是包含 text/image_url 等类型块的数组
   * （Vision Bridge 等图片处理会改写 messages），故放宽为宽松记录类型。
   */
  messages?: Array<Record<string, unknown>>
  [key: string]: unknown
}

export interface TestModelRequest {
  modelId: string
}

export interface CreateProviderRequest {
  id: string
  name: string
  baseUrl: string
  apiType?: ProviderApiType
  authType?: 'api-key' | 'oauth-device'
  oauth?: OAuthDeviceConfig
  apiKeys?: Array<{ key: string; enabled: boolean }>
  models?: Array<{ id: string; enabled: boolean }> | string[]
  enabled?: boolean
  type?: 'vision-bridge' | 'kuku'
  kukuThinkMode?: number
  visionBridge?: VisionBridgeConfig
  toolBridge?: boolean
  cnbPool?: { min?: number; max?: number; ttlMinutes?: number }
  cooldown?: CooldownConfig
  allowUnlistedModels?: boolean
  /** OpenCode 提供商默认 reasoning 档位（见 Provider.reasoningEffort） */
  reasoningEffort?: string
  reasoningEffortByModel?: Record<string, string>
  /** Cline 上游渠道钉住（见 Provider.clinePinByModel） */
  clinePinByModel?: Record<string, ClinePinConfig>
  /** 出站 User-Agent 覆写（见 Provider.upstreamUserAgent） */
  upstreamUserAgent?: string | null
  /** 出站请求头覆写表（传 null 清除；见 Provider.upstreamHeaders） */
  upstreamHeaders?: Record<string, string> | null
  /** DeepSeek App 提供商级默认关闭深度思考（见 Provider.deepseekThinkingOff） */
  deepseekThinkingOff?: boolean
  thinkingInject?: string[]
  cachePrefixInject?: string[]
  geminiBaseUrl?: string
  /** TRAE 省钱预算开关（特性C）：开启后命中 remote 模型列表才走历史/工具 schema 裁剪 */
  traeEnableRemoteBudget?: boolean
  /** TRAE 命中的远程模型列表（逗号分隔，留空 + 开关开启 = 全部模型） */
  traeRemoteOnlyModels?: string
  traeMaxMessages?: number
  traeMaxHistoryChars?: number
  traeMaxToolSchemaChars?: number
  /** TRAE 上游端点：'solo'（默认）| 'remote'（见 Provider.traeUpstreamEndpoint） */
  traeUpstreamEndpoint?: 'solo' | 'remote'
  traeRemoteAgentType?: 'agent' | 'work'
  traeRemoteReasoningEffort?: string
  traeRemoteMaxMode?: boolean
  /** TRAE SOLO/IDE 函数作用域（见 Provider.traeSoloFunction；null/空 = 默认 solo_work_lite） */
  traeSoloFunction?: TraeChatFunction | null
  /** 按模型的 function 覆盖表（见 Provider.traeModelFunctions；null 清除） */
  traeModelFunctions?: Record<string, TraeChatFunction> | null
  /** 客户端 high 是否顶到最强档（见 Provider.traeEffortHighAsMax；传 null 恢复默认 true） */
  traeEffortHighAsMax?: boolean | null
  /** SOLO/IDE 思考强度提示词注入开关（见 Provider.traeThinkEffortPrompt） */
  traeThinkEffortPrompt?: boolean | null
  /** M365 会话级多账号分摊（Account Spread）：开启后跨请求轮询不同健康账号分摊负载 */
  accountSpread?: boolean
}

export interface UpdateProviderRequest {
  name?: string
  baseUrl?: string
  apiType?: ProviderApiType
  authType?: 'api-key' | 'oauth-device'
  oauth?: OAuthDeviceConfig
  apiKeys?: Array<{ key: string; enabled: boolean }>
  models?: Array<{ id: string; enabled: boolean }> | string[]
  enabled?: boolean
  /** 传 null 可清除已设置的 type（如从独立桥恢复为普通提供商） */
  type?: 'vision-bridge' | 'kuku' | null
  kukuThinkMode?: number | null
  visionBridge?: VisionBridgeConfig | null
  /** 传 null 可清除工具桥开关 */
  toolBridge?: boolean | null
  cnbPool?: { min?: number; max?: number; ttlMinutes?: number } | null
  /** 传 null 可恢复各池默认冷却参数 */
  cooldown?: CooldownConfig | null
  allowUnlistedModels?: boolean
  /** OpenCode 默认 reasoning 档位（传 null/'' 清除） */
  reasoningEffort?: string | null
  reasoningEffortByModel?: Record<string, string> | null
  /** Cline 上游渠道钉住（传 null 清除；见 Provider.clinePinByModel） */
  clinePinByModel?: Record<string, ClinePinConfig> | null
  /** DeepSeek App 默认关闭深度思考（传 false/null 关闭该默认） */
  deepseekThinkingOff?: boolean | null
  /** 传空数组可清空思维引导注入选择 */
  thinkingInject?: string[] | null
  /** 传空数组可清空缓存前缀注入选择 */
  cachePrefixInject?: string[] | null
  geminiBaseUrl?: string
  /** TRAE 省钱预算开关（传 null 关闭） */
  traeEnableRemoteBudget?: boolean | null
  traeRemoteOnlyModels?: string | null
  traeMaxMessages?: number | null
  traeMaxHistoryChars?: number | null
  traeMaxToolSchemaChars?: number | null
  /** TRAE 上游端点（传 'solo'/null 恢复默认 SOLO 路径） */
  traeUpstreamEndpoint?: 'solo' | 'remote' | null
  traeRemoteAgentType?: 'agent' | 'work' | null
  traeRemoteReasoningEffort?: string | null
  traeRemoteMaxMode?: boolean | null
  /** TRAE SOLO/IDE 函数作用域（传 null/'solo_work_lite' 恢复默认路径） */
  traeSoloFunction?: TraeChatFunction | null
  /** 按模型的 function 覆盖表（传 null 清除） */
  traeModelFunctions?: Record<string, TraeChatFunction> | null
  /** 客户端 high 是否顶到最强档（传 null 恢复默认 true） */
  traeEffortHighAsMax?: boolean | null
  /** SOLO/IDE 思考强度提示词注入开关（传 null 关闭） */
  traeThinkEffortPrompt?: boolean | null
  /** M365 会话级多账号分摊（Account Spread，传 false/null 关闭） */
  accountSpread?: boolean | null
  /** 系统提示词体系：'passthrough'（传 null 恢复默认）| 'custom' | 'append' */
  promptMode?: 'passthrough' | 'custom' | 'append' | null
  /** custom/append 模式下注入的自有系统提示词（传 ''/null 清空） */
  promptText?: string | null
  /** 出站 User-Agent 覆写（传 ''/null 清除；见 Provider.upstreamUserAgent） */
  upstreamUserAgent?: string | null
  /** 出站请求头覆写表（传 null 清除；见 Provider.upstreamHeaders） */
  upstreamHeaders?: Record<string, string> | null
}

/**
 * 对外管理 API 的 upsert 请求体。
 * - id 必填：存在则合并，不存在则创建。
 * - 不含 oauth：OAuth 走管理后台 UI，脚本不碰。
 * - apiKeys/models 既支持字符串（追加为 enabled:true），也支持完整对象。
 * - key 元素不带 enabled：脚本只负责增 key，启停交给 UI。
 * 合并语义：keys/models 只增不删，key 字符串去重。
 */
export interface UpsertProviderRequest {
  id: string
  name?: string
  baseUrl?: string
  apiType?: ProviderApiType
  authType?: 'api-key' | 'oauth-device'
  apiKeys?: Array<ApiKeyEntry | string>
  models?: Array<Model | string>
  enabled?: boolean
  type?: 'vision-bridge' | 'kuku'
  kukuThinkMode?: number
  toolBridge?: boolean
  cnbPool?: { min?: number; max?: number; ttlMinutes?: number }
  cooldown?: CooldownConfig
  allowUnlistedModels?: boolean
  reasoningEffort?: string
  reasoningEffortByModel?: Record<string, string>
  /** Cline 上游渠道钉住（见 Provider.clinePinByModel） */
  clinePinByModel?: Record<string, ClinePinConfig>
  /** DeepSeek App 默认关闭深度思考（见 Provider.deepseekThinkingOff） */
  deepseekThinkingOff?: boolean
  thinkingInject?: string[]
  cachePrefixInject?: string[]
  geminiBaseUrl?: string
  traeEnableRemoteBudget?: boolean
  traeRemoteOnlyModels?: string
  traeMaxMessages?: number
  traeMaxHistoryChars?: number
  traeMaxToolSchemaChars?: number
  /** TRAE 上游端点：'solo'（默认）| 'remote' */
  traeUpstreamEndpoint?: 'solo' | 'remote'
  traeRemoteAgentType?: 'agent' | 'work'
  traeRemoteReasoningEffort?: string
  traeRemoteMaxMode?: boolean
  /** TRAE SOLO/IDE 函数作用域（缺省 = solo_work_lite） */
  traeSoloFunction?: TraeChatFunction
  /** 按模型的 function 覆盖表（缺省 = 全部走 traeSoloFunction） */
  traeModelFunctions?: Record<string, TraeChatFunction>
  /** 客户端 high 是否顶到最强档（缺省 = true，既有行为） */
  traeEffortHighAsMax?: boolean
  /** SOLO/IDE 思考强度提示词注入开关（缺省 = false） */
  traeThinkEffortPrompt?: boolean
  /** M365 会话级多账号分摊（Account Spread） */
  accountSpread?: boolean
  /** 系统提示词体系：'passthrough'（缺省）| 'custom'（替换）| 'append'（追加并用） */
  promptMode?: 'passthrough' | 'custom' | 'append'
  promptText?: string
}

/**
 * WorkBuddy/CodeBuddy 每日签到结果。
 * 存于 KV（CHECKIN_RESULT_PREFIX + providerId），管理后台面板展示。
 */
export interface CheckinResult {
  providerId: string
  name: string
  /** 池账号 uid（多账号池逐账号签到结果才有，供面板按 uid 与账号池对齐） */
  uid?: string
  /** 账号领域：cn 可签到，global 跳过 */
  realm: 'cn' | 'global' | 'unknown'
  success: boolean
  /** ok | already | skipped_global | skipped_no_token | fail */
  reason: string
  message: string
  todayCheckedIn: boolean
  streakDays?: number
  totalCredits?: number
  dailyCredit?: number
  /** 本次签到获得积分（仅签到成功当天有值，already 当天无） */
  checkinCredit?: number
  /** 上次签到时间（epoch ms） */
  lastCheckinAt?: number
  updatedAt: number
  // ===== 额度信息（来自 get-user-resource，仅 CN 有效） =====
  /** 可用余额 */
  totalRemain?: number
  /** 已用 */
  totalUsed?: number
  /** 额度池（总容量） */
  totalSize?: number
  /** 包数量 */
  packCount?: number
  /** 套餐类型：free / paid 等 */
  paymentType?: string
  /** 账号昵称（JWT 解出，解不出则留空） */
  nickname?: string
  /** 权益包明细（每个包的名称 + 到期时间），来自 get-user-resource Accounts[] */
  packages?: PackageInfo[]
  /**
   * 本次领到的兑换码（券类活动）：面板据此展示与复制。
   *
   * 它是**不可恢复资产**（码只回一次），权威副本存在池状态 `QoderPoolState.campaignCodes`
   * 里；这里只是本次操作的回报，随签到结果 KV 的 TTL 一起过期，不作为唯一来源。
   */
  campaignCodes?: Array<{ campaign: string; code: string }>
  /**
   * 下一轮放量时刻（epoch **秒**）与可读文案，如 `10-05 10:00（UTC+8）`。
   *
   * 面板提示「10:00 后再试」时用户最需要知道的是**今天还是明天**的 10:00。
   * 每条「没领到」的结局都会带上（含未刷新 / 名额发完 / 无活动）。
   */
  nextAvailableAt?: number
  nextAvailableLabel?: string
  /**
   * Pro 升级包（一次性 +1800）领取结果：`ok` = 领取成功（`already` 时表示之前已领过，
   * 此时 **不计入** 本次积分）。
   */
  proClaim?: { ok: boolean; already?: boolean; message: string; rewardCredit?: number }
  /** 对话活跃上报结果（P2） */
  activityReport?: { success: boolean; message: string }
  /** 猫猫旅行状态与收益（P2） */
  catTravel?: { state: string; reward?: number; message: string; buddyName?: string }
  /**
   * 签到**活动**（season）状态：到期时刻 + 剩余时长 + 是否临近到期。
   *
   * 签到是按 season 发放的活动，每季有 `end_time`（官方 season 10 为 2026-12-31 23:59:59）。
   * 到期后签到会开始返回业务错误，而面板此前只会显示「签到失败」——
   * 看不出是活动结束还是账号故障。这里透出到期时刻，剩余不足 7 天时面板可提前告警。
   */
  activityEnd?: {
    /** 活动结束时刻（epoch ms）；0 = 上游未下发 */
    endAt: number
    /** 剩余时长（ms）；已结束为 0 */
    remainingMs: number
    /** 剩余不足 7 天（或已结束）→ 需要提醒用户关注活动续期 */
    endingSoon: boolean
    /** 上游原始状态串（active / ended / …） */
    state: string
  }
  /**
   * 连登奖励兑换 + 连登抽奖结果（P2，移植 workbuddy2api 91418c5）。
   * CN 与 global 都执行（2026-10-11 实测解除 global 门控：workbuddy.ai 的 growth 域
   * 与 CN 同构可用，redeem 返回 code:0 并真实入账）。
   */
  growthReward?: {
    acted: boolean
    tier?: string
    credit?: number
    chances?: number
    prize?: string
    prizeCredit?: number
    message: string
  }
  /**
   * 夜猫子 black_cat 任务结果（仅 CN；global 无该任务体系）。
   * 官方规则「每天 1 次 × 累计 3 天」，仅在 CST 23:00–08:00 窗口内计数；
   * 非窗口期 state='skipped' 且不发任何上游请求。
   */
  nightCat?: { state: string; message: string }
  /**
   * 盲盒结果（CN 与 global 都执行）：能量（energy）的唯一消耗出口。
   * 能量不足时 acted=false 且不发写请求（正常态，非失败）。
   */
  blindBox?: {
    acted: boolean
    opened: number
    items: Array<{ name: string; rarity: string }>
    message: string
  }
  /**
   * 国际版一次性 trial 加油包领取结果（仅 global 账号）。
   * global 无签到/任务中心，trial 是其唯一天然积分增益动作。
   */
  trialClaim?: { success: boolean; already: boolean; message: string }
  /**
   * 国际版注册激活自愈结果（仅 global 账号）：补齐 register + 注册地区完善。
   * 上游对「未完成注册激活」的试用账号，chat 请求会返回 429 code 14017
   * （trial not activated），换号/重试均无效，必须先激活（workbuddy2api
   * activate_region / complete_flow）。
   */
  globalActivation?: { ok: boolean; message: string }
  /**
   * WorkBuddy 多账号池：本 provider 下每个池账号的独立签到结果（池提供商才有）。
   * 面板可按账号逐条展示；汇总字段（success/credits 等）为池整体快照。
   */
  accounts?: CheckinResult[]
}

/** 单个权益包信息（来自 get-user-resource 的 Accounts[] 元素） */
export interface PackageInfo {
  /** 包名，如 "CodeBuddy个人体验版" */
  name: string
  /** 到期时间（原始字符串）。空串表示未设置过期时间（通常为长期/按周期滚动） */
  expireAt: string
  /** 本周期结束时间（月度额度周期），如 "2026-08-31 23:59:59" */
  cycleEndTime?: string
  /** 该包已用额度（优先本周期 CycleCapacityUsed，回退整包 CapacityUsed） */
  used?: number
  /** 该包总额度（优先本周期 CycleCapacitySize，回退整包 CapacitySize） */
  size?: number
  /** 额度单位，如 credits */
  unit?: string
}

export interface CreateProxyKeyRequest {
  name?: string
  /** 预设有效期（兼容旧版）：'30d' | '90d' | '180d' | '1y' | 'forever' */
  expiresIn?: string
  /** 自定义天数（优先级高于 expiresIn） */
  expiresInDays?: number
  /** 自定义小时数（优先级低于 expiresInDays） */
  expiresInHours?: number
}

export interface ApiResponse<T = unknown> {
  success: boolean
  data?: T
  message?: string
}

export interface Env {
  KV: KVNamespace
  ADMIN_USERNAME?: string
  ADMIN_PASSWORD?: string
  OPENCODE_MIRRORS_URL?: string
  /** 对外管理 API 的认证 Token；未配置时 /api/manage/* 返回 503 */
  MANAGEMENT_TOKEN?: string
  /**
   * Qoder 工具历史结构化直传开关（可选）：`on` 强制 / `off` 关闭 / `auto`（缺省）。
   *
   * auto 仅在请求确实带工具历史且 tool_call_id 齐备时启用结构化直传（把 `role:'tool'`
   * 与 `assistant.tool_calls` 原样发给上游，而不是只发 {role, content}）。上游对
   * 「tool 配不上前一条 tool_calls」是直接拒绝的，出问题时设 `off` 即可一键回退到
   * 旧的扁平形态，不必改代码或回滚部署。
   */
  QODER_STRUCTURED_TOOL_HISTORY?: string
  /**
   * Cloudflare Access 加固开关（可选，仅作用于 /admin/*）。
   * 设 'true' 才启用；否则一律放行（不影响客户端 /v1/*，也不影响任何其它路径）。
   * 启用后需要同时配置 CF_ACCESS_AUD（Access Application 的 Audience/AUD 标签）与
   * CF_ACCESS_TEAM_DOMAIN（团队域名，如 <team>.cloudflareaccess.com），
   * 管理后台会额外要求携带有效 Cf-Access-Jwt（头优先，回退 CF_Authorization Cookie）。
   */
  CF_ACCESS_ENABLED?: string
  CF_ACCESS_AUD?: string
  CF_ACCESS_TEAM_DOMAIN?: string
  /** Gemini OAuth 客户端凭据（官方公开凭据，避免硬编码进代码） */
  GEMINI_OAUTH_CLIENT_ID?: string
  GEMINI_OAUTH_CLIENT_SECRET?: string
  USAGE_ANALYTICS?: AnalyticsEngineDatasetBinding
  USAGE_ANALYTICS_DATASET?: string
  CF_ACCOUNT_ID?: string
  CF_API_TOKEN?: string
  /** M365 Session Durable Object 绑定（承载 ChatHub WS 对话与会话串行化） */
  M365_SESSION: DurableObjectNamespace
  /** M365 账号级并发闸门 Durable Object（每 provider 一个，跨会话共享并发计数） */
  M365_FLUX: DurableObjectNamespace
  /** M365 每账号最大并发对话数（默认 1 = 同账号全局串行；设 >1 可放开并发） */
  M365_ACCOUNT_DEFAULT_CONCURRENCY?: string
  /** M365 同账号两次调用之间的最小间隔（毫秒，默认 1000；设 0 关闭节流） */
  M365_ACCOUNT_MIN_INTERVAL_MS?: string
  /** M365 账号轮转开关（'true' 开启）：按会话指纹轮转全部健康账号（默认关闭 = 单活为主） */
  M365_ACCOUNT_SPREAD?: string
  /** M365 会话签名/绑定 TTL（小时，默认 2） */
  M365_SESSION_TTL_HOURS?: string
  /** M365 上下文内容复用 TTL（小时，默认 2） */
  M365_CONTEXT_TTL_HOURS?: string
  /**
   * M365 上下文预算所用的模型上下文窗口（token，默认 200000）。
   * 预算 B = 该值 - maxOutput - 512（同原版 B = ContextWindow - MaxOutput - 512）。
   */
  M365_CONTEXT_WINDOW_TOKENS?: string
  /** M365 单次对话最大工具轮数（默认 128，对齐原版 M365-Gateway；可用 M365_MAX_TOOL_ROUNDS 覆盖，上限 512） */
  M365_MAX_TOOL_ROUNDS?: string
  /**
   * M365 单个逻辑请求总截止时间（毫秒，默认 600000 = 10 分钟）。
   * 工具路由、主回答、纠正、证据恢复共享同一预算，不会因多段重试叠加成无限任务。
   */
  M365_LOGICAL_REQUEST_TIMEOUT_MS?: string
  /** WorkBuddy 单次流式推理最大 reasoning 字符上限（默认 65536，设 0 表示不限字数硬上限，仅依靠行重复率死循环熔断） */
  WORKBUDDY_MAX_REASONING_CHARS?: string
  /** M365 SSE 调试日志开关（'true' 开启）：记录 ChatHub 原始文本 / OpenAI delta / 最终聚合三层，排查换行与格式来源 */
  M365_DEBUG_SSE?: string
  /** M365 SSE 调试日志单条采样字符数（默认 2000），防止长文档/长回答写爆日志 */
  M365_DEBUG_SSE_SAMPLE?: string
}

export interface AnalyticsEngineDatasetBinding {
  writeDataPoint(point: {
    indexes?: string[]
    blobs?: string[]
    doubles?: number[]
  }): void
}

export interface AppVariables {
  username?: string
  proxyKey?: ProxyKey
  proxyKeyHash?: string
  /** Cloudflare Access 校验通过后写入的登录用户邮箱（仅配置 CF_ACCESS_AUD 时存在） */
  cvAccessEmail?: string
  /**
   * forwardProxy 实际解析出的上游身份，供 analytics 归属使用。
   *
   * 背景：analytics context 在 handleProxy 里、**调用 forwardProxy 之前**创建，
   * 那时 provider 尚未解析（getProvider 在 forwardProxy 内部），导致写入
   * Analytics Engine 的 providerId/providerName/providerType/upstreamModel 全是空串
   * —— 管理端「渠道 / 提供商」维度把所有流量归进一个空标签桶，按渠道找不到任何提供商
   * （表现为"统计里不含某提供商的用量"）。forwardProxy 解析出 provider 后写这里，
   * handleProxy 取回合并进 context。
   *
   * unimodel 递归转发时由最内层（真正命中的候选）写入，符合"归属实际调用方"语义。
   */
  analyticsUpstream?: {
    providerId: string
    providerName: string
    providerType: string
    upstreamModel: string
  }
  /**
   * /v1/messages 与 /v1/responses 入口解析出的请求元信息，供外层包装补记 analytics。
   *
   * 这两个入口此前完全不写用量（探针实测 writeDataPoint 调用数为 0），管理端统计里
   * 看不到走 Anthropic / Responses 协议的流量。元信息在 body 解析后才可知，故由内层
   * 处理器写入、外层包装读取。
   */
  analyticsRequest?: {
    route: string
    model: string
    streamMode: 'sync' | 'stream'
  }
}

export type AppEnv = {
  Bindings: Env
  Variables: AppVariables
}
