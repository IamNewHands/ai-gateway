/**
 * types.ts — TRAE SOLO 账号 / 账号池 / SSE 事件类型（移植自 traework2api）。
 */

/** 上游错误分类（SPEC §4.3），pool 据此决定冷却时长 */
export type TraeErrKind =
  | 'none'        // 成功
  | 'plan_limit'  // 1005 + plan → 权益不足（硬冷却 12h）
  | 'soft_rate'   // 429 → 短冷却 60s
  | 'session_dead'// 401 + Cloud-IDE-JWT 失效 → 禁用
  | 'not_found'   // 404 → 短冷却 60s 不累计 errCount
  | 'server'      // 5xx
  | 'client'      // 其他 4xx
  | 'client_params' // 请求侧参数错（4027 invalid_parameter_error 等）：不罚号、不轮转，4xx 终态透传
  | 'access_rejected' // 上游通道级访问拒绝（HTTP 403 + {"code":4011,"message":"access_rejected [U002]"}）：与账号无关，不罚号
  | 'transport'   // 网络/连接中断（建连超时、客户端掐断等），与账号健康无关，不惩罚账号

/** 归一化后的账号凭证（持久化为 JSON 存在 provider.apiKeys 中，每个 key 一行一个账号） */
export interface TraeAccount {
  /** Cloud-IDE-JWT 头用 */
  accessToken: string
  /** 每次 ExchangeToken 轮换 */
  refreshToken: string
  /** Unix 秒（accessToken 过期时刻） */
  expiresAt: number
  /** ExchangeToken/GetUserInfo host */
  apiHost?: string
  /** "trae.cn"（CN）/ "trae.com"（Global）等 */
  domain?: string
  machineId?: string
  deviceId?: string
  /** 设备绑定续期用的 ECDSA P-256 公钥（SPKI PEM）；随 ExchangeToken 的 DeviceInfo 下发 */
  devicePublicKey?: string
  /** 设备绑定续期用的 ECDSA P-256 私钥（PKCS8 PEM）；用于签 DeviceProof，绝不下发 */
  devicePrivateKey?: string
  uid: string
  enterpriseId?: string
  nickname?: string
}

/** 账号池条目状态（存在 KV trae:pool:<providerId>，跨 isolate 共享冷却/禁用/积分） */
export interface TraeAccountState {
  credits: number
  /** TRAE Work 专属积分（work_credits） */
  workCredits?: number
  disabled: boolean
  reason?: string
  /** SOLO 冷却至 epoch ms；0 = 无冷却 */
  until: number
  errCount: number
  /** Work 专属通道冷却至 epoch ms；0 = 无冷却 */
  workUntil?: number
  /** Work 专属通道冷却原因 */
  workReason?: string
  /** Work 专属通道连续错误计数 */
  workErrCount?: number
  /** 账号级并发占用会话数（特性A 并发信号量） */
  activeSessions?: number
  /** 最近一次活跃会话时刻 epoch ms（特性A 空闲回收用） */
  lastActiveAt?: number
  /**
   * 最近一次探测到的权益包明细（含到期时间），面板「积分明细」折叠表用。
   * 只由登录 / 签到 / 手动刷新积分写入，不在请求热路径上更新。
   */
  packs?: TraeEntPackInfo[]
  /** packs 的探测时刻 epoch ms（面板展示数据新鲜度） */
  packsAt?: number
}

/** 账号池：uid → 状态 */
export type TraePool = Record<string, TraeAccountState>

/** 双通道积分实时快照（从 notify_usage 或 probe 提取） */
export interface TraeCreditsSnapshot {
  ideCredits: number
  workCredits: number
  host?: string
  status?: number
  info?: string
}

export interface TraeEntPackInfo {
  name: string
  limit: number
  used: number
  rem: number
  isWork: boolean
  packType?: number | string
  bizType?: string
  /** 权益包到期时刻（Unix 秒；0/缺省 = 长期有效）。上游 entitlement_base_info.end_time */
  expireAt?: number
  /** 权益包生效时刻（Unix 秒；0/缺省 = 未知）。上游 entitlement_base_info.start_time */
  startAt?: number
  /** 上游包状态（1 生效 / 0 未生效等）；缺省 = 未下发 */
  status?: number
  /** 上游 product_type（0 Free / 1 Pro / 4 Pro+ / 6 Ultra / 8 Lite 等） */
  productType?: number | string
  /** 上游 entitlement_id（面板折叠明细定位用） */
  entitlementId?: string
}

export interface TraeEntUsageDetails {
  ideCredits: number
  workCredits: number
  total: number
  packs: TraeEntPackInfo[]
}

/** 对对外暴露的账号状态（脱敏，不含 token），供 /status 与面板展示 */
export interface TraeAccountStatus {
  uid: string
  nickname?: string
  credits: number
  workCredits?: number
  cooling: boolean
  until?: number
  reason?: string
  workCooling?: boolean
  workUntil?: number
  workReason?: string
  disabled: boolean
  /** 人工启停（provider.apiKeys 行的 enabled；false = 用户手动禁用，非上游判死） */
  enabled?: boolean
  errCount: number
  /** 权益包明细（含到期时间），来自最近一次探测；从未探测过则缺省 */
  packs?: TraeEntPackInfo[]
  /** packs 探测时刻 epoch ms */
  packsAt?: number
}

/** 单条 SOLO SSE 事件（归一化） */
export interface SOLOEvent {
  event: string // metadata | timing_cost | output | extra_info | token_usage | done | error
  response: string // output: content 增量
  reasoning: string // output: 思考链增量
  toolCalls: unknown // output: 工具调用（null 或对象/数组）
  usage: Record<string, any> | null // token_usage
  finishReason: string // done
  errorCode: number // error
  errorMessage: string // error
}

/** 上游 SSE 流内的业务错误（event:error），非流式聚合时返回，调用方可据此分类冷却并轮转 */
export interface SOLOStreamError {
  code: number
  msg: string
}

/** 动态模型信息（get_detail_param） */
export interface TraeModelInfo {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  /**
   * 该条目来自哪个 `function` 作用域（`solo_work_lite` / `chat_v3` / `solo_agent`）。
   *
   * 为什么必须带上：三个作用域的目录**不通用**，同一模型名可能在 A 里有、B 里没有。
   * 合并成一张表时若不记来源，面板就只剩一个名字，用户没法知道「这个模型该配哪个作用域」，
   * 也就没法解释「列表里有、调用 4001」。
   */
  endpoint?: string
  /** 该模型名在**所有**声明它的作用域里（多作用域时长度 > 1） */
  endpoints?: string[]
}

/**
 * Remote 模型的思考强度配置（源侧 `reasoning_effort_config`）。
 *
 * 只有 Remote 传输会下发这个字段：`support_thinking` 为真时 `options` 列出该模型支持的
 * 档位（`light` / `high` / `extra_high`），请求侧据此把客户端的
 * `reasoning_effort` 钳到合法值。SOLO/IDE 端点不带这个字段，故那边 effort 恒为「不生效」。
 */
export interface TraeReasoningEffortConfig {
  support_thinking?: boolean
  /** 上游声明的可选档位原文（如 ["light","high","extra_high"]，可能含未识别值） */
  options?: unknown[]
  [key: string]: unknown
}

/**
 * Remote 模型目录条目（`GET {RemoteHost}/models?functions=…`）。
 *
 * 与 SOLO 的 `TraeModelInfo` 不同：Remote 目录返回的是**完整 custom_model 对象**，
 * 建会话时必须原样回传，否则上游静默选用默认模型（源侧 `_bound_model_name` 专门防这个）。
 * 因此这里保留 `raw` 以便逐字回传，不试图把它规约成几个字段。
 */
export interface TraeRemoteModelConfig {
  /** config_name（建会话 `model_name` 用它） */
  name: string
  displayName?: string
  configSource?: number
  provider?: string
  multimodal?: boolean
  maxMode?: boolean
  reasoningEffortConfig?: TraeReasoningEffortConfig
  /** 上游下发的完整对象，建会话时作为 custom_model 原样回传 */
  raw: Record<string, any>
}

/**
 * 归一化后的 Remote 事件（`GET /chat_sessions/{id}/events`）。
 *
 * Remote 的事件名与 SOLO 不同：核心是 `plan_item`（累积快照，`thought` 是思考、
 * `content` 是正文）与 `message`；另有 `heartbeat` 心跳帧——**必须保留**，
 * 客户端靠它重置 idle 计时器，静默丢弃会被当成流结束。
 */
export interface TraeRemoteEvent {
  /** 归一化事件名：heartbeat | plan_item | message | token_usage | done | error | … */
  event: string
  /** 原始 payload */
  data: Record<string, any>
}

/** 登录流程中间状态（存在 KV trae:login:<providerId>） */
export interface TraeLoginState {
  machineId: string
  deviceId: string
  loginTraceId: string
  createdAt: number
  /** 登录开始时生成的设备密钥对，回调阶段用于设备绑定续期 */
  devicePublicKey?: string
  devicePrivateKey?: string
}

/** 签到结果（面板展示，存 KV trae:checkin:<providerId>） */
export interface TraeCheckinResult {
  uid: string
  nickname?: string
  success: boolean
  message: string
  checkedIn: boolean
  credits?: number
  workCredits?: number
  updatedAt: number
}
