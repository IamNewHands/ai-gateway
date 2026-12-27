/**
 * agent-v3.ts — TRAE 官方 create_agent_task（agent v3）协议。
 *
 * 2026-12-23 起上游收紧第三方直连 SOLO `llm_utils_chat`（403 + code 4011 access_rejected [U002]），
 * 但官方客户端走的 `POST /api/agent/v3/create_agent_task` 仍可用（同账号同 IP 立即 200 SSE 出字）。
 * 本模块实现该通道：
 *   1. AES-256-GCM 加密请求体：key = BASE_KEY（前 8 字节 XOR 随机 salt），AAD = 秒级时间戳，
 *      body = base64(nonce[12] || ciphertext || tag)；salt 走 `X-Request-Pin`，时间戳走 `X-Requested-At`。
 *   2. 请求体构造：把 OpenAI messages 拍平成单条 prompt（含工具调用/工具结果），tools 挂到
 *      MCP 服务器 `client` 下（模型经 run_mcp 调用）。
 *   3. SSE 事件（thought/output/tool_call/token_usage/done/error）→ OpenAI SSE / chat.completion。
 *
 * 协议来源：iJetLi/dsh-providers-hub#292 实测、magpie-community/plugins `packages/trae/agentv3.mjs`、
 * ProjectEio/trae2api `convert.go` / `template.json`。BASE_KEY 是客户端内置常量，上游轮换后需重抓。
 */
import { TRAE_CHAT_CONNECT_TIMEOUT_MS, TRAE_CONSTANTS } from './constants'
import { classifyTraeError, type TraeConnectTiming } from './upstream'
import { encodeSse, normalizeSoloUsage } from './sse'
import type { SOLOStreamError, TraeAccount, TraeErrKind } from './types'

export const AGENT_V3_PATH = '/api/agent/v3/create_agent_task'
export const AGENT_V3_VERSION = '3.4.38'
export const AGENT_V3_VERSION_CODE = '20261124'
/** 客户端内置 AES 基钥（32 字节 hex）。上游轮换后需用 frida 重抓。 */
export const AGENT_V3_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
/** Trae CN 2026-12-26 起对 available_tool_list 增加数量校验：0/9 项返回 403/4011，10/16 项才放行。 */
export const AGENT_V3_AVAILABLE_TOOL_SLOTS = 16

/** 真实工具名以 `client_<name>` 挂进 available_tool_list，并用唯一占位槽补足到 16 项。 */
export function availableToolListForUpstream(available: readonly string[]): string[] {
  const names = [...new Set(available.map((name) => name.trim()).filter((name) => name !== ''))]
  const length = Math.max(AGENT_V3_AVAILABLE_TOOL_SLOTS, names.length)
  return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`)
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n)
  crypto.getRandomValues(b)
  return b
}

export interface SealedAgentV3Body {
  body: string
  pin: string
  at: string
}

/** 加密请求体：base64(nonce[12] || AES-256-GCM(key, nonce, plaintext, aad=ascii(at)))。 */
export async function sealAgentV3Body(
  plaintext: string,
  opts?: { salt?: Uint8Array; nonce?: Uint8Array; at?: number }
): Promise<SealedAgentV3Body> {
  const salt = opts?.salt ?? randomBytes(8)
  const nonce = opts?.nonce ?? randomBytes(12)
  const at = opts?.at ?? Math.floor(Date.now() / 1000)
  const keyBytes = hexToBytes(AGENT_V3_BASE_KEY_HEX)
  for (let i = 0; i < 8; i++) keyBytes[i] ^= salt[i]
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt'])
  const aad = new TextEncoder().encode(String(at))
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    key,
    new TextEncoder().encode(plaintext)
  ))
  const out = new Uint8Array(12 + ct.length)
  out.set(nonce, 0)
  out.set(ct, 12)
  return { body: bytesToBase64(out), pin: bytesToHex(salt), at: String(at) }
}

/** create_agent_task 请求头（对齐官方客户端 TraeClient/TTNet 头集）。 */
export function agentV3Headers(account: TraeAccount, sealed?: SealedAgentV3Body): Record<string, string> {
  const trace = bytesToHex(randomBytes(16))
  const span = bytesToHex(randomBytes(8))
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: sealed ? 'text/event-stream' : 'application/json',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${account.accessToken}`,
    'X-Cloudide-Token': account.accessToken,
    'X-Ide-Token': account.accessToken,
    'X-App-Id': TRAE_CONSTANTS.AppID,
    'App-Version': AGENT_V3_VERSION,
    'X-App-Version': AGENT_V3_VERSION,
    'X-Ide-Version': AGENT_V3_VERSION,
    'X-Ide-Version-Code': AGENT_V3_VERSION_CODE,
    'X-App-Version-Code': AGENT_V3_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': encodeURIComponent('All Series'),
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': `req_${crypto.randomUUID()}`,
    'X-Trae-Request-Id': crypto.randomUUID(),
  }
  if (account.uid) h['X-Uid'] = account.uid
  if (account.deviceId) h['X-Device-Id'] = account.deviceId
  if (account.machineId) h['X-Machine-Id'] = account.machineId
  if (sealed) {
    h['X-Request-Pin'] = sealed.pin
    h['X-Requested-At'] = sealed.at
    h['X-Requested-At-Ms'] = String(Date.now())
  }
  return h
}

/** 模型名归一：剥 `__suffix` 与 `-max`（带 -max 上游报 4001 config item is empty）。 */
export function agentV3ModelName(model: string): string {
  const base = String(model || '').split('__')[0]
  return base.replace(/-max$/i, '')
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const p = part as Record<string, any>
    if (typeof p['text'] === 'string') out += p['text']
    else if (p['type'] === 'image_url' || p['type'] === 'image') out += "[an image, which this model can't see]"
  }
  return out
}

/** 把 OpenAI messages 拍平成单条 prompt（magpie `flatten` 同款口径）。 */
export function flattenAgentV3Messages(messages: unknown): { prompt: string; system: string } {
  if (!Array.isArray(messages)) return { prompt: '', system: '' }
  const blocks: string[] = []
  const systemParts: string[] = []
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, any>
    const role = String(m['role'] || '')
    if (role === 'system' || role === 'developer') {
      const t = contentText(m['content'])
      if (t.trim() !== '') systemParts.push(t)
      continue
    }
    if (role === 'assistant') {
      const t = contentText(m['content'])
      let block = t ? `Assistant: ${t}` : 'Assistant:'
      const calls = Array.isArray(m['tool_calls']) ? m['tool_calls'] : []
      for (const rawCall of calls) {
        const c = (rawCall && typeof rawCall === 'object' ? rawCall : {}) as Record<string, any>
        const fn = (c['function'] && typeof c['function'] === 'object' ? c['function'] : {}) as Record<string, any>
        const name = String(fn['name'] || c['name'] || '')
        const id = String(c['id'] || '')
        const args = typeof fn['arguments'] === 'string' ? fn['arguments'] : JSON.stringify(fn['arguments'] ?? {})
        block += `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`
      }
      blocks.push(block)
      continue
    }
    if (role === 'tool' || role === 'function') {
      const t = contentText(m['content'])
      const id = String(m['tool_call_id'] || m['id'] || '')
      const name = String(m['name'] || '')
      blocks.push(`Tool result (call_id=${id}, name=${name}):\n${t}`)
      continue
    }
    blocks.push(`User: ${contentText(m['content'])}`)
  }
  return { prompt: blocks.join('\n\n'), system: systemParts.join('\n\n') }
}

/** OpenAI tools → agent-v3 的 MCP 工具表（服务器名固定 client）。 */
export function agentV3Tools(tools: unknown): {
  mcp_tool_list: any[]
  mcp_tool_name: Record<string, string[]>
  names: string[]
} {
  const list: any[] = []
  const names: string[] = []
  if (Array.isArray(tools)) {
    for (const raw of tools) {
      if (!raw || typeof raw !== 'object') continue
      const t = raw as Record<string, any>
      const fn = (t['function'] && typeof t['function'] === 'object' ? t['function'] : t) as Record<string, any>
      const name = typeof fn['name'] === 'string' ? fn['name'] : ''
      if (!name) continue
      names.push(name)
      list.push({
        name,
        full_label: `client_${name}`,
        description: typeof fn['description'] === 'string' ? fn['description'] : '',
        input_schema: JSON.stringify(fn['parameters'] ?? { type: 'object', properties: {} }),
      })
    }
  }
  return {
    mcp_tool_list: list.length > 0
      ? [{ server_name: 'client', defer_loading_server_name: 'client', description: '', tools: list }]
      : [],
    mcp_tool_name: list.length > 0 ? { client: names } : {},
    names,
  }
}

/** 工具调用约定（模型经 run_mcp 调 client 服务器上的工具）。 */
export function agentV3ToolNote(names: string[]): string {
  if (names.length === 0) return ''
  return `Available tools: ${names.join(', ')}.\nOnly these can be run in this conversation. `
    + `Call one through run_mcp, with server_name "client" and tool_name exactly as written here. `
    + `A call to any other name fails, even if an earlier turn made one.`
}

function pad2(n: number): string { return String(n).padStart(2, '0') }

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function cstNow(now: number): { date: string; currentTime: string } {
  // Asia/Shanghai = UTC+8
  const d = new Date(now + 8 * 3600 * 1000)
  const y = d.getUTCFullYear()
  const mo = pad2(d.getUTCMonth() + 1)
  const da = pad2(d.getUTCDate())
  const date = `${y}-${mo}-${da}`
  return { date, currentTime: `${y}${mo}${da} 00:00:00, ${WEEKDAYS[d.getUTCDay()]}` }
}

/** 构造 create_agent_task 请求体（solo_agent / side_chat，加密前明文）。 */
export function buildAgentV3Payload(
  body: Record<string, any>,
  account: TraeAccount,
  model: string,
  opts?: { conversationId?: string; now?: number }
): Record<string, any> {
  const flat = flattenAgentV3Messages(body['messages'])
  const tools = agentV3Tools(body['tools'])
  const note = agentV3ToolNote(tools.names)
  let prompt = flat.prompt
  if (note) prompt = prompt ? `${prompt}\n\n${note}` : note
  const system = flat.system || null
  const modelName = agentV3ModelName(model)
  const now = opts?.now ?? Date.now()
  const { date, currentTime } = cstNow(now)
  const variables = {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelName,
    date,
    current_time: currentTime,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: system,
    system_type: 'Windows',
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: 'Windows 11 Pro',
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: 'powershell7+',
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: String(account.deviceId || account.uid || ''),
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: prompt,
    input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
  const query = JSON.stringify([{ type: 'text', data: { content: prompt } }])
  return {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: opts?.conversationId || crypto.randomUUID(),
    session_id: bytesToHex(randomBytes(12)),
    user_id: account.uid || '',
    device_id: account.deviceId || '',
    ide_version: AGENT_V3_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: modelName,
    model_name: modelName,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: account.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: bytesToHex(randomBytes(12)),
      messages: [{ type: 'text', text_content: prompt }],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolListForUpstream(tools.names.map((name) => `client_${name}`)),
    mcp_tool_list: tools.mcp_tool_list,
    mcp_tool_name: tools.mcp_tool_name,
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
  }
}

/** 发 create_agent_task（加密体）。非 2xx 抛带 kind/status/msg 的错误（同 chatStream 口径）。 */
export async function chatAgentV3Stream(
  account: TraeAccount,
  bodyObj: Record<string, any>,
  model: string,
  timing?: TraeConnectTiming,
  connectTimeoutMs: number = TRAE_CHAT_CONNECT_TIMEOUT_MS
): Promise<Response> {
  const payload = buildAgentV3Payload(bodyObj, account, model)
  const sealed = await sealAgentV3Body(JSON.stringify(payload))
  const controller = new AbortController()
  const startedAt = Date.now()
  const connectTimer = setTimeout(() => {
    if (timing) timing.connectTimeout = true
    controller.abort(new Error(`connect timeout ${connectTimeoutMs}ms`))
  }, connectTimeoutMs)
  let response: Response
  try {
    response = await fetch(TRAE_CONSTANTS.AgentHost + AGENT_V3_PATH, {
      method: 'POST',
      headers: agentV3Headers(account, sealed),
      body: sealed.body,
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(connectTimer)
    if (timing) timing.connectMs = Date.now() - startedAt
    const err = new Error(`agent-v3 transport error: ${(e as Error).message || String(e)}`) as Error & { kind?: TraeErrKind }
    err.kind = 'transport'
    throw err
  }
  clearTimeout(connectTimer)
  if (timing) timing.connectMs = Date.now() - startedAt
  if (response.status >= 400) {
    const raw = await response.text().catch(() => '')
    const kind = classifyTraeError(response.status, raw)
    const err = new Error(`upstream agent_v3 ${kind} (http ${response.status}): ${raw.substring(0, 200)}`) as Error & { kind?: TraeErrKind; status?: number; msg?: string }
    err.kind = kind
    err.status = response.status
    err.msg = raw.substring(0, 200)
    throw err
  }
  return response
}

/** 逐帧去重：上游可能发累计快照也可能发增量，两种都接得住（同 SOLO 的 handleDelta）。 */
function makeDeltaSink(): (text: string) => string {
  let full = ''
  return (text: string) => {
    if (!text) return ''
    if (text.startsWith(full) && text.length > full.length) {
      const delta = text.slice(full.length)
      full = text
      return delta
    }
    if (full.includes(text)) return ''
    full += text
    return text
  }
}

interface AgentV3ToolAccum {
  id: string
  name: string
  frags: string[]
}

/** 工具参数分片合并（累计快照 / 按 key 增量 / 原样拼接三种形态都接得住）。 */
export function mergeAgentV3ToolArgs(frags: string[]): string {
  const acc = new Map<string, { s: string; raw: unknown; isStr: boolean }>()
  const order: string[] = []
  const isJson = (s: string): boolean => {
    if (!s) return false
    try { JSON.parse(s); return true } catch { return false }
  }
  for (const f of frags) {
    let obj: any
    try { obj = JSON.parse(f) } catch { continue }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    for (const k of Object.keys(obj)) {
      let a = acc.get(k)
      if (!a) { a = { s: '', raw: undefined, isStr: false }; acc.set(k, a); order.push(k) }
      const v = obj[k]
      if (typeof v === 'string') {
        a.isStr = true
        if (v === '') continue
        if (isJson(a.s) && isJson(v)) a.s = v
        else if (v.startsWith(a.s)) a.s = v
        else a.s += v
      } else {
        a.raw = v
      }
    }
  }
  if (order.length === 0) {
    for (let i = frags.length - 1; i >= 0; i--) {
      if (isJson(frags[i])) return frags[i]
    }
    const joined = frags.join('')
    return isJson(joined) ? joined : '{}'
  }
  const out: Record<string, unknown> = {}
  for (const k of order) {
    const a = acc.get(k)!
    out[k] = a.isStr ? a.s : a.raw
  }
  return JSON.stringify(out)
}

/**
 * 收尾原因归一化：上游 `finish_reason` / `stop_reason` → OpenAI `finish_reason`。
 *
 * 上游用 Anthropic 风格（`end_turn` / `tool_use` / `max_tokens`）。此前一律硬写
 * stop/tool_calls，会把「被 max_tokens 截断」谎报成正常收尾（同 sse.ts 2026-09-27
 * 那类静默截断）。认不出的取值退回 stop/tool_calls，保持旧行为。
 */
export function mapAgentV3FinishReason(reason: string, hasToolCalls = false): string {
  // 有工具调用时 OpenAI 语义固定为 tool_calls：上游常把收尾原因写成 stop，直接跟它走
  // 会让客户端把「等工具结果续轮」误判成「本轮已结束」，工具循环当场断掉。
  if (hasToolCalls) return 'tool_calls'
  const v = String(reason || '').trim().toLowerCase()
  if (v === 'end_turn') return 'stop'
  if (v === 'tool_use') return 'tool_calls'
  if (v === 'max_tokens') return 'length'
  if (v === 'stop' || v === 'length' || v === 'tool_calls' || v === 'content_filter' || v === 'network_error') return v
  return 'stop'
}

/**
 * 解包 run_mcp 包装：run_mcp{server_name,tool_name,args} → (原工具名, 参数字符串)。
 * 传入 allowedNames 时拒绝占位槽与任何未声明工具（返回空名，由调用方丢弃），
 * 避免模型把 `__trae_client_tool_slot_*` 当成可执行工具下发。
 */
export function unwrapAgentV3ToolCall(
  name: string,
  argsJson: string,
  allowedNames?: ReadonlySet<string>
): { name: string; arguments: string } {
  const isJson = (s: string): boolean => {
    if (!s) return false
    try { JSON.parse(s); return true } catch { return false }
  }
  let finalName = name.trim()
  let finalArgs = argsJson || '{}'
  // 占位槽只用于满足上游数量门槛，永远不是真实工具。
  if (finalName.startsWith('__trae_client_tool_slot_')) return { name: '', arguments: '{}' }
  if (finalName === 'run_mcp') {
    try {
      const parsed = JSON.parse(finalArgs)
      if (parsed && typeof parsed === 'object' && typeof parsed.tool_name === 'string' && parsed.tool_name) {
        finalName = parsed.tool_name.trim()
        let a = parsed.args
        if (typeof a === 'string') {
          try { a = JSON.parse(a) } catch { /* 保留字符串 */ }
        }
        finalArgs = typeof a === 'string' ? a : JSON.stringify(a ?? {})
      }
    } catch { /* 原样透传 */ }
  }
  if (!isJson(finalArgs)) finalArgs = '{}'
  if (allowedNames) {
    if (!allowedNames.has(finalName) && finalName.startsWith('client_') && allowedNames.has(finalName.slice(7))) {
      finalName = finalName.slice(7)
    }
    if (!allowedNames.has(finalName)) return { name: '', arguments: finalArgs }
  }
  return { name: finalName, arguments: finalArgs }
}

function resolveToolCalls(
  acc: Map<string, AgentV3ToolAccum>,
  allowedNames?: ReadonlySet<string>
): Array<{ id: string; name: string; arguments: string }> {
  const out: Array<{ id: string; name: string; arguments: string }> = []
  for (const tc of acc.values()) {
    const merged = mergeAgentV3ToolArgs(tc.frags)
    const unwrapped = unwrapAgentV3ToolCall(tc.name, merged, allowedNames)
    if (unwrapped.name === '') continue
    out.push({ id: tc.id, name: unwrapped.name, arguments: unwrapped.arguments })
  }
  return out
}

function parseEventPayload(dataContent: string): any | null {
  try {
    const obj = JSON.parse(dataContent)
    return obj && typeof obj === 'object' ? obj : null
  } catch {
    return null
  }
}

function payloadOf(evObj: any, currentEvent: string): { event: string; payload: any } {
  const event = String(evObj.event || (evObj.data && evObj.data.event) || currentEvent || '')
  const payload = evObj.payload || (evObj.data && evObj.data.payload) || evObj
  return { event, payload }
}

/** agent-v3 SSE → OpenAI chat.completion.chunk SSE。 */
export function agentV3StreamToOpenAIStream(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  onErr?: (se: SOLOStreamError) => void,
  onTruncated?: (info: { kind: string; contentChars: number; reasoningChars: number; sawToolCalls: boolean; sawUsage: boolean }) => void,
  onFirstOutput?: () => void,
  allowedNames?: ReadonlySet<string>
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      const id = `chatcmpl-${Date.now()}`
      let sentRole = false
      let sawDone = false
      let pendingUsage: Record<string, any> | null = null
      /** 上游 `turn_completion.task_completion`：false + 零产出 = 拒答（见 emitNoContent）。 */
      let taskCompletion: boolean | undefined
      /** 上游收尾事件里的 `finish_reason` / `stop_reason`（end_turn / max_tokens 等）。 */
      let upstreamFinish = ''
      let contentChars = 0
      let reasoningChars = 0
      let firstOutputNotified = false
      let currentEvent = ''
      let lineBuffer = ''
      const contentSink = makeDeltaSink()
      const reasoningSink = makeDeltaSink()
      const toolAcc = new Map<string, AgentV3ToolAccum>()

      const notifyFirstOutput = (): void => {
        if (firstOutputNotified) return
        firstOutputNotified = true
        if (onFirstOutput) {
          try { onFirstOutput() } catch { /* 回调异常不得影响流 */ }
        }
      }

      const writeChunk = (delta: Record<string, any>, finish: string): void => {
        if (Object.keys(delta).length > 0) notifyFirstOutput()
        if (!sentRole && Object.keys(delta).length > 0) {
          delta['role'] = 'assistant'
          sentRole = true
        }
        const chunk: Record<string, any> = {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta }],
        }
        if (finish !== '') chunk['choices'][0]['finish_reason'] = finish
        if (pendingUsage) {
          chunk['usage'] = pendingUsage
          pendingUsage = null
        }
        controller.enqueue(encodeSse(JSON.stringify(chunk)))
      }

      const writeDone = (): void => { controller.enqueue(encodeSse('[DONE]')) }

      /**
       * 零产出：没有正文，也没有可下发的工具调用。**只有推理（thought）不算产出**。
       *
       * v4.20.3 / issue #155：上游会先吐一段 thought、随后零正文收尾；把推理算作产出会
       * 让这种「不完整响应」伪装成正常 stop，客户端既不重试也无从归因。
       */
      const hasAnswer = (calls: number): boolean => contentChars > 0 || calls > 0

      /**
       * 零正文 + 零工具调用收尾 = 不完整响应，不是「空回复成功」。
       *
       * 此前这里无条件合成 finish_reason + [DONE]：客户端拿到空答案却以为成功，既不报错
       * 也不重试（2026-12-25 DSH 实测：长历史 + 工具结果累积后反复触发，同一条件下
       * dsh-connect-trae 报 "agent-v3 ended with task_completion=false and no content"）。
       *
       * 也**不能只认 task_completion=false**：上游会先发一段 thought 再空收尾（v4.20.3 /
       * issue #155），把推理算作答完同样会静默交出空答案。
       *
       * 发具名 error 帧：OpenAI 官方 SDK 见到 `data:{"error":...}` 即抛 APIError，
       * 客户端据此走可重试失败（502 服务端档，可换号/重试）；这里**不补 finish_reason**，
       * 避免宽松客户端读成正常收尾。刻意不走 onErr（流内业务错误通道）：这不是账号故障，
       * 不能触发罚号/冷却。
       */
      const emitNoContent = (): void => {
        if (onTruncated) {
          try {
            onTruncated({ kind: 'no_content', contentChars, reasoningChars, sawToolCalls: toolAcc.size > 0, sawUsage: pendingUsage !== null })
          } catch { /* 诊断回调不得影响流 */ }
        }
        const errFrame = {
          error: {
            message: taskCompletion === false
              ? 'Trae agent-v3 上游以 task_completion=false 收尾且零正文/零工具调用（不完整响应，可重试）'
              : 'Trae agent-v3 上游零正文/零工具调用收尾（不完整响应，可重试）',
            type: 'upstream_no_content',
            code: 'upstream_no_content',
            // 保留归因信息：客户端与日志据此区分「上游拒答」与「被截断」。
            ...(upstreamFinish ? { finish_reason: upstreamFinish } : {}),
            ...(typeof taskCompletion === 'boolean' ? { task_completion: taskCompletion } : {}),
          },
        }
        controller.enqueue(encodeSse(JSON.stringify(errFrame)))
        writeDone()
        sawDone = true
      }

      const emitTerminal = (): void => {
        const calls = resolveToolCalls(toolAcc, allowedNames)
        // 零正文、零工具调用 = 不完整响应（含 task_completion=false 的拒答）。不再单看
        // task_completion 字段：字段缺失的空收尾同样不能当成功（v4.20.3 / issue #155）。
        if (!hasAnswer(calls.length)) { emitNoContent(); return }
        for (let i = 0; i < calls.length; i++) {
          const tc = calls[i]
          writeChunk({
            tool_calls: [{
              index: i,
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            }],
          }, '')
        }
        writeChunk({}, mapAgentV3FinishReason(upstreamFinish, calls.length > 0))
        writeDone()
        sawDone = true
      }

      const emitError = (code: number, message: string): void => {
        const se: SOLOStreamError = { code, msg: message }
        if (onErr) {
          try { onErr(se) } catch { /* 回调异常不得影响流 */ }
        }
        const errFrame = { error: { message: `agent_v3 error code=${code} msg=${message}`, type: 'upstream_error', code: String(code) } }
        controller.enqueue(encodeSse(JSON.stringify(errFrame)))
        writeChunk({}, 'stop')
        writeDone()
        sawDone = true
      }

      const processLine = (line: string): void => {
        if (sawDone) return
        const trimmed = line.trim()
        if (!trimmed) return
        if (trimmed.startsWith('event:')) {
          currentEvent = trimmed.slice(6).trim()
          return
        }
        if (!trimmed.startsWith('data:')) return
        const dataContent = trimmed.slice(5).trim()
        if (dataContent === '[DONE]') { emitTerminal(); return }
        const evObj = parseEventPayload(dataContent)
        if (!evObj) return
        const { event, payload } = payloadOf(evObj, currentEvent)
        switch (event) {
          case 'thought': {
            const reasoning = payload.reasoning_content
            if (typeof reasoning === 'string' && reasoning) {
              const d = reasoningSink(reasoning)
              if (d) { reasoningChars += d.length; writeChunk({ reasoning_content: d }, '') }
            }
            const thought = payload.thought
            if (typeof thought === 'string' && thought) {
              const d = contentSink(thought)
              if (d) { contentChars += d.length; writeChunk({ content: d }, '') }
            }
            break
          }
          case 'output': {
            const reasoning = payload.reasoning_content
            if (typeof reasoning === 'string' && reasoning) {
              const d = reasoningSink(reasoning)
              if (d) { reasoningChars += d.length; writeChunk({ reasoning_content: d }, '') }
            }
            const response = payload.response
            if (typeof response === 'string' && response) {
              const d = contentSink(response)
              if (d) { contentChars += d.length; writeChunk({ content: d }, '') }
            }
            break
          }
          case 'tool_call': {
            const callId = String(payload.toolcall_id || payload.tool_call_id || '')
            if (!callId) break
            let tc = toolAcc.get(callId)
            if (!tc) { tc = { id: callId, name: '', frags: [] }; toolAcc.set(callId, tc) }
            if (typeof payload.tool_name === 'string' && payload.tool_name) tc.name = payload.tool_name
            if (typeof payload.arguments === 'string' && payload.arguments) tc.frags.push(payload.arguments)
            notifyFirstOutput()
            break
          }
          case 'token_usage': {
            const usage = normalizeSoloUsage(payload)
            if (usage) pendingUsage = usage
            break
          }
          case 'done':
          case 'turn_completion': {
            if (event === 'turn_completion' && typeof payload.task_completion === 'boolean') {
              taskCompletion = payload.task_completion
            }
            const reason = payload.finish_reason ?? payload.stop_reason
            if (typeof reason === 'string' && reason) upstreamFinish = reason
            emitTerminal()
            break
          }
          case 'error': {
            const errMsg = String(payload.message || evObj.message || 'upstream agent_v3 error')
            const errCode = Number(payload.code || evObj.code || 500) || 500
            emitError(errCode, errMsg)
            break
          }
        }
      }

      const decoder = new TextDecoderStream()
      const textReader = upstream.pipeThrough(decoder).getReader()
      try {
        while (true) {
          const { done, value } = await textReader.read()
          if (done) break
          if (!value) continue
          lineBuffer += value
          const lines = lineBuffer.split('\n')
          lineBuffer = lines.pop() || ''
          for (const line of lines) processLine(line.replace(/\r$/, ''))
          if (sawDone) {
            await textReader.cancel().catch(() => { /* 取消失败不影响已发出的收尾帧 */ })
            break
          }
        }
        if (lineBuffer.trim() && !sawDone) processLine(lineBuffer.replace(/\r$/, ''))
      } catch (e) {
        if (!sawDone) {
          const errFrame = { error: { message: (e as Error).message || 'stream read error', type: 'transport_error' } }
          controller.enqueue(encodeSse(JSON.stringify(errFrame)))
        }
      } finally {
        if (!sawDone) {
          if (onTruncated) {
            try {
              onTruncated({
                kind: 'no_done',
                contentChars,
                reasoningChars,
                sawToolCalls: toolAcc.size > 0,
                sawUsage: pendingUsage !== null,
              })
            } catch { /* 诊断回调不得影响流 */ }
          }
          writeChunk({}, 'stop')
          writeDone()
        }
        controller.close()
      }
    },
  })
}

/** 把完整的 agent-v3 SSE 文本聚合成非流式 chat.completion。 */
export function aggregateAgentV3Sse(
  text: string,
  model: string,
  opts?: { readError?: boolean; allowedNames?: ReadonlySet<string> }
): {
  resp: Record<string, any> | null
  err: SOLOStreamError | null
  truncated: { kind: string; contentChars: number; reasoningChars: number; sawToolCalls: boolean; sawUsage: boolean } | null
} {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed)
      if (obj && Array.isArray(obj.choices)) return { resp: obj, err: null, truncated: null }
    } catch { /* continue */ }
  }
  const contentSink = makeDeltaSink()
  const reasoningSink = makeDeltaSink()
  let fullContent = ''
  let fullReasoning = ''
  let usage: Record<string, any> | null = null
  let upstreamErr: SOLOStreamError | null = null
  let sawDone = false
  /** 上游 `turn_completion.task_completion`：false + 零产出 = 拒答（同流式 emitNoContent）。 */
  let taskCompletion: boolean | undefined
  /** 上游收尾事件里的 `finish_reason` / `stop_reason`。 */
  let upstreamFinish = ''
  let currentEvent = ''
  const toolAcc = new Map<string, AgentV3ToolAccum>()
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (!line) continue
    if (line.startsWith('event:')) { currentEvent = line.slice(6).trim(); continue }
    if (!line.startsWith('data:')) continue
    const dataContent = line.slice(5).trim()
    if (dataContent === '[DONE]') { sawDone = true; break }
    const evObj = parseEventPayload(dataContent)
    if (!evObj) continue
    const { event, payload } = payloadOf(evObj, currentEvent)
    switch (event) {
      case 'thought': {
        if (typeof payload.reasoning_content === 'string') fullReasoning += reasoningSink(payload.reasoning_content)
        if (typeof payload.thought === 'string') fullContent += contentSink(payload.thought)
        break
      }
      case 'output': {
        if (typeof payload.reasoning_content === 'string') fullReasoning += reasoningSink(payload.reasoning_content)
        if (typeof payload.response === 'string') fullContent += contentSink(payload.response)
        break
      }
      case 'tool_call': {
        const callId = String(payload.toolcall_id || payload.tool_call_id || '')
        if (!callId) break
        let tc = toolAcc.get(callId)
        if (!tc) { tc = { id: callId, name: '', frags: [] }; toolAcc.set(callId, tc) }
        if (typeof payload.tool_name === 'string' && payload.tool_name) tc.name = payload.tool_name
        if (typeof payload.arguments === 'string' && payload.arguments) tc.frags.push(payload.arguments)
        break
      }
      case 'token_usage': {
        const u = normalizeSoloUsage(payload)
        if (u) usage = u
        break
      }
      case 'done':
      case 'turn_completion': {
        if (event === 'turn_completion' && typeof payload.task_completion === 'boolean') taskCompletion = payload.task_completion
        const reason = payload.finish_reason ?? payload.stop_reason
        if (typeof reason === 'string' && reason) upstreamFinish = reason
        sawDone = true
        break
      }
      case 'error': {
        upstreamErr = { code: Number(payload.code || evObj.code || 500) || 500, msg: String(payload.message || evObj.message || 'upstream agent_v3 error') }
        break
      }
    }
  }
  if (upstreamErr) return { resp: null, err: upstreamErr, truncated: null }
  const calls = resolveToolCalls(toolAcc, opts?.allowedNames)
  const message: Record<string, any> = { role: 'assistant', content: fullContent }
  if (fullReasoning) message['reasoning_content'] = fullReasoning
  if (calls.length > 0) {
    message['tool_calls'] = calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }))
  }
  /**
   * 零正文 + 零工具调用 = 不完整响应，不能落成 200 + finish_reason=stop：
   * 客户端会当成功，既不重试也无从归因（同流式 emitNoContent）。只有 reasoning 不算答案。
   */
  const noContent = fullContent === '' && calls.length === 0
  let finishReason = mapAgentV3FinishReason(upstreamFinish, calls.length > 0)
  if (!sawDone && calls.length === 0) finishReason = 'length'
  const resp: Record<string, any> = {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  }
  if (usage) resp['usage'] = usage
  const truncated = sawDone && !noContent ? null : {
    kind: noContent ? 'no_content' : opts?.readError ? 'read_error' : 'no_done',
    contentChars: fullContent.length,
    reasoningChars: fullReasoning.length,
    sawToolCalls: calls.length > 0,
    sawUsage: usage !== null,
  }
  return { resp, err: null, truncated }
}

