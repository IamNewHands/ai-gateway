import { describe, it, expect } from 'vitest'
import {
  AGENT_V3_BASE_KEY_HEX,
  agentV3Headers,
  agentV3ModelName,
  agentV3StreamToOpenAIStream,
  agentV3Tools,
  aggregateAgentV3Sse,
  availableToolListForUpstream,
  buildAgentV3Payload,
  flattenAgentV3Messages,
  mapAgentV3FinishReason,
  mergeAgentV3ToolArgs,
  sealAgentV3Body,
  unwrapAgentV3ToolCall,
} from './agent-v3'

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

async function unseal(body: string, pin: string, at: string): Promise<string> {
  const raw = Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
  const nonce = raw.slice(0, 12)
  const ct = raw.slice(12)
  const keyBytes = hexToBytes(AGENT_V3_BASE_KEY_HEX)
  const salt = hexToBytes(pin)
  for (let i = 0; i < 8; i++) keyBytes[i] ^= salt[i]
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt'])
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(at), tagLength: 128 },
    key,
    ct
  )
  return new TextDecoder().decode(pt)
}

function sseStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const dec = new TextDecoder()
  let out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += dec.decode(value, { stream: true })
  }
  return out
}

function dataFrames(sse: string): any[] {
  const out: any[] = []
  for (const line of sse.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const data = t.slice(5).trim()
    if (data === '[DONE]') { out.push('[DONE]'); continue }
    try { out.push(JSON.parse(data)) } catch { /* ignore */ }
  }
  return out
}

const ACCOUNT: any = {
  uid: 'u_agent_v3',
  accessToken: 'tok',
  refreshToken: 'ref',
  expiresAt: Date.now() + 3600_000,
  deviceId: '123456789012345',
  machineId: 'a'.repeat(64),
}

describe('sealAgentV3Body：AES-256-GCM 加密体', () => {
  it('可用 BASE_KEY + salt(pin) + AAD(at) 还原明文', async () => {
    const salt = hexToBytes('0102030405060708')
    const nonce = new Uint8Array(12).map((_, i) => i)
    const plain = JSON.stringify({ hello: '世界' })
    const sealed = await sealAgentV3Body(plain, { salt, nonce, at: 1700000000 })
    expect(sealed.pin).toBe('0102030405060708')
    expect(sealed.at).toBe('1700000000')
    expect(await unseal(sealed.body, sealed.pin, sealed.at)).toBe(plain)
    // base64(nonce[12] || ct+tag)：长度 = 12 + 明文长度 + 16(tag)
    const raw = Uint8Array.from(atob(sealed.body), (c) => c.charCodeAt(0))
    expect(raw.length).toBe(12 + new TextEncoder().encode(plain).length + 16)
  })

  it('错 pin（salt）解不开', async () => {
    const sealed = await sealAgentV3Body('x', { at: 1700000000 })
    await expect(unseal(sealed.body, '0000000000000000', sealed.at)).rejects.toBeTruthy()
  })
})

describe('agentV3Headers：官方客户端头集', () => {
  it('包含加密头与设备头', async () => {
    const sealed = await sealAgentV3Body('{}')
    const h = agentV3Headers(ACCOUNT, sealed)
    expect(h['User-Agent']).toBe('TraeClient/TTNet')
    expect(h['Authorization']).toBe('Cloud-IDE-JWT tok')
    expect(h['X-Request-Pin']).toBe(sealed.pin)
    expect(h['X-Requested-At']).toBe(sealed.at)
    expect(h['X-Device-Id']).toBe('123456789012345')
    expect(h['X-Machine-Id']).toBe('a'.repeat(64))
    expect(h['X-Uid']).toBe('u_agent_v3')
    expect(h['X-App-Id']).toBe('6eefa01c-1036-4c7e-9ca5-d891f63bfcd8')
    expect(h['X-Ide-Version']).toBe('3.4.38')
    expect(h['X-Ide-Version-Code']).toBe('20261124')
    expect(h['X-Device-Brand']).toBe('All%20Series')
  })
})

describe('agentV3ModelName：剥后缀', () => {
  it('剥 __suffix 与 -max', () => {
    expect(agentV3ModelName('deepseek-v4.1-flash-1214')).toBe('deepseek-v4.1-flash-1214')
    expect(agentV3ModelName('deepseek-v4.1-flash-1214__solo')).toBe('deepseek-v4.1-flash-1214')
    expect(agentV3ModelName('kimi-k3.2-flash-max')).toBe('kimi-k3.2-flash')
  })
})

describe('flattenAgentV3Messages / buildAgentV3Payload', () => {
  it('system → custom_agent_prompt，user/assistant/tool 拍平成 prompt', () => {
    const flat = flattenAgentV3Messages([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '查天气' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '晴 25℃' },
    ])
    expect(flat.system).toBe('你是助手')
    expect(flat.prompt).toContain('User: 查天气')
    expect(flat.prompt).toContain('[Assistant called tool get_weather (call_id=call_1) with arguments: {"city":"北京"}]')
    expect(flat.prompt).toContain('Tool result (call_id=call_1, name=get_weather):\n晴 25℃')
  })

  it('tools 挂到 MCP 服务器 client，prompt 末尾附工具约定', () => {
    const body = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
    }
    const p = buildAgentV3Payload(body, ACCOUNT, 'deepseek-v4.1-flash-1214__solo')
    expect(p['agent_type']).toBe('solo_agent')
    expect(p['function']).toBe('solo_agent')
    expect(p['mode_type']).toBe(2)
    expect(p['is_solo_mode']).toBe(true)
    expect(p['config_name']).toBe('deepseek-v4.1-flash-1214')
    expect(p['model_name']).toBe('deepseek-v4.1-flash-1214')
    expect(p['device_id']).toBe('123456789012345')
    expect(p['mcp_tool_name']).toEqual({ client: ['get_weather'] })
    expect(p['mcp_tool_list'][0].server_name).toBe('client')
    expect(p['mcp_tool_list'][0].tools[0].full_label).toBe('client_get_weather')
    expect(typeof p['mcp_tool_list'][0].tools[0].input_schema).toBe('string')
    const vars = JSON.parse(p['render_context'].variables)
    expect(vars.raw_input).toContain('Available tools: get_weather.')
    expect(vars.powered_by).toBe('deepseek-v4.1-flash-1214')
    expect(p['user_input'].messages[0].text_content).toBe(vars.raw_input)
  })

  it('无 tools 时 mcp_tool_list 为空数组、mcp_tool_name 为空对象', () => {
    const t = agentV3Tools(undefined)
    expect(t.mcp_tool_list).toEqual([])
    expect(t.mcp_tool_name).toEqual({})
    const p = buildAgentV3Payload({ messages: [{ role: 'user', content: 'hi' }] }, ACCOUNT, 'glm-5.2')
    expect(p['mcp_tool_list']).toEqual([])
    expect(p['mcp_tool_name']).toEqual({})
  })
})

describe('mergeAgentV3ToolArgs / unwrapAgentV3ToolCall', () => {
  it('累计快照参数取最后完整值', () => {
    expect(mergeAgentV3ToolArgs(['{"city":"北"}', '{"city":"北京"}'])).toBe('{"city":"北京"}')
  })

  it('按 key 增量参数拼接', () => {
    const merged = mergeAgentV3ToolArgs(['{"city":"北"}', '{"city":"京"}', '{"unit":"c"}'])
    expect(JSON.parse(merged)).toEqual({ city: '北京', unit: 'c' })
  })

  it('run_mcp 包装解包成原工具名与参数', () => {
    const r = unwrapAgentV3ToolCall('run_mcp', '{"server_name":"client","tool_name":"get_weather","args":{"city":"北京"}}')
    expect(r.name).toBe('get_weather')
    expect(JSON.parse(r.arguments)).toEqual({ city: '北京' })
  })

  it('args 被双编码成 JSON 字符串也能解包', () => {
    const r = unwrapAgentV3ToolCall('run_mcp', JSON.stringify({ server_name: 'client', tool_name: 'get_weather', args: '{"city":"北京"}' }))
    expect(r.name).toBe('get_weather')
    expect(JSON.parse(r.arguments)).toEqual({ city: '北京' })
  })
})

const V3_SSE = [
  'event: thought',
  'data: {"reasoning_content":"想一想","thought":""}',
  '',
  'event: output',
  'data: {"response":"你好","reasoning_content":""}',
  '',
  'event: tool_call',
  'data: {"toolcall_id":"call_1","tool_name":"run_mcp","arguments":"{\\"server_name\\":\\"client\\",\\"tool_name\\":\\"get_weather\\",\\"args\\":{\\"city\\":\\"北京\\"}}"}',
  '',
  'event: token_usage',
  'data: {"prompt_tokens":10,"completion_tokens":5}',
  '',
  'event: done',
  'data: {"finish_reason":"stop"}',
  '',
  '',
].join('\n')

describe('agentV3StreamToOpenAIStream', () => {
  it('thought/output/tool_call → OpenAI SSE（正文 + 推理 + 解包后的工具调用）', async () => {
    const sse = await collect(agentV3StreamToOpenAIStream(sseStream(V3_SSE), 'deepseek-v4.1-flash-1214'))
    const frames = dataFrames(sse)
    const chunks = frames.filter((f) => f && typeof f === 'object' && f.object === 'chat.completion.chunk')
    const content = chunks.map((c) => c.choices[0].delta.content || '').join('')
    const reasoning = chunks.map((c) => c.choices[0].delta.reasoning_content || '').join('')
    expect(content).toBe('你好')
    expect(reasoning).toBe('想一想')
    const toolChunks = chunks.filter((c) => c.choices[0].delta.tool_calls)
    expect(toolChunks.length).toBe(1)
    expect(toolChunks[0].choices[0].delta.tool_calls[0].function.name).toBe('get_weather')
    expect(JSON.parse(toolChunks[0].choices[0].delta.tool_calls[0].function.arguments)).toEqual({ city: '北京' })
    const finish = chunks.filter((c) => c.choices[0].finish_reason).map((c) => c.choices[0].finish_reason)
    expect(finish).toContain('tool_calls')
    expect(frames[frames.length - 1]).toBe('[DONE]')
  })

  it('流内 error 帧：注入 error 帧并触发 onErr', async () => {
    const errs: any[] = []
    const sse = await collect(agentV3StreamToOpenAIStream(
      sseStream('event: error\ndata: {"code":4011,"message":"access_rejected [U002]"}\n\n'),
      'glm-5.2',
      (se) => errs.push(se)
    ))
    expect(errs.length).toBe(1)
    expect(errs[0].code).toBe(4011)
    expect(sse).toContain('agent_v3 error')
  })
})

describe('aggregateAgentV3Sse', () => {
  it('聚合正文/推理/工具调用/用量', () => {
    const agg = aggregateAgentV3Sse(V3_SSE, 'deepseek-v4.1-flash-1214')
    expect(agg.err).toBeNull()
    expect(agg.truncated).toBeNull()
    const msg = agg.resp!.choices[0].message
    expect(msg.content).toBe('你好')
    expect(msg.reasoning_content).toBe('想一想')
    expect(msg.tool_calls[0].function.name).toBe('get_weather')
    expect(agg.resp!.choices[0].finish_reason).toBe('tool_calls')
    expect(agg.resp!.usage).toBeTruthy()
  })

  it('没收到 done → truncated（不当作成功）', () => {
    const agg = aggregateAgentV3Sse('event: output\ndata: {"response":"半句"}\n\n', 'glm-5.2')
    expect(agg.truncated?.kind).toBe('no_done')
    expect(agg.resp!.choices[0].finish_reason).toBe('length')
  })

  it('error 事件 → err', () => {
    const agg = aggregateAgentV3Sse('event: error\ndata: {"code":4011,"message":"access_rejected [U002]"}\n\n', 'glm-5.2')
    expect(agg.err?.code).toBe(4011)
    expect(agg.resp).toBeNull()
  })
})

describe('task_completion=false 且零产出：不得伪装成正常空回复（2026-12-25）', () => {
  const NL = String.fromCharCode(10)
  const NO_CONTENT_SSE = ['event: turn_completion', 'data: {"task_completion":false}', '', ''].join(NL)

  it('流式：发具名 error 帧 upstream_no_content，不补 finish_reason', async () => {
    const truncs: any[] = []
    const sse = await collect(agentV3StreamToOpenAIStream(
      sseStream(NO_CONTENT_SSE),
      'deepseek-v4.1-flash-1214',
      undefined,
      (info) => truncs.push(info)
    ))
    const frames = dataFrames(sse)
    const errFrame = frames.find((f) => f && f.error)
    expect(errFrame.error.code).toBe('upstream_no_content')
    const chunks = frames.filter((f) => f && f.object === 'chat.completion.chunk')
    expect(chunks.some((c) => c.choices[0].finish_reason)).toBe(false)
    expect(truncs.map((t) => t.kind)).toEqual(['no_content'])
    expect(frames[frames.length - 1]).toBe('[DONE]')
  })

  it('有内容时 task_completion=false 不误伤', async () => {
    const sse = await collect(agentV3StreamToOpenAIStream(
      sseStream(['event: output', 'data: {"response":"半句"}', '', '', 'event: turn_completion', 'data: {"task_completion":false}', '', ''].join(NL)),
      'glm-5.2'
    ))
    expect(sse).not.toContain('upstream_no_content')
  })

  it('非流式：aggregate 标 truncated.kind=no_content', () => {
    const agg = aggregateAgentV3Sse(NO_CONTENT_SSE, 'deepseek-v4.1-flash-1214')
    expect(agg.err).toBeNull()
    expect(agg.truncated?.kind).toBe('no_content')
  })
})

describe('零正文收尾一律判为不完整响应（v4.20.3 / issue #155）', () => {
  const NL = String.fromCharCode(10)
  const thoughtOnly = ['event: thought', 'data: {"reasoning_content":"想一想"}', '', '', 'event: turn_completion', 'data: {"task_completion":false}', '', ''].join(NL)
  const noFlagEmpty = ['event: turn_completion', 'data: {}', '', ''].join(NL)
  const doneEmpty = ['event: done', 'data: {"finish_reason":"end_turn"}', '', ''].join(NL)

  it('流式：只有 thought 也算零产出（不得落成正常 stop）', async () => {
    const sse = await collect(agentV3StreamToOpenAIStream(sseStream(thoughtOnly), 'glm-5.2'))
    const frames = dataFrames(sse)
    const errFrame = frames.find((f) => f && f.error)
    expect(errFrame.error.code).toBe('upstream_no_content')
    expect(errFrame.error.task_completion).toBe(false)
    const chunks = frames.filter((f) => f && f.object === 'chat.completion.chunk')
    expect(chunks.some((c) => c.choices[0].finish_reason)).toBe(false)
  })

  it('流式：没有 task_completion 字段的空收尾同样判不完整', async () => {
    for (const raw of [noFlagEmpty, doneEmpty]) {
      const sse = await collect(agentV3StreamToOpenAIStream(sseStream(raw), 'glm-5.2'))
      expect(sse).toContain('upstream_no_content')
    }
  })

  it('流式：错误帧保留上游 finish_reason 便于归因', async () => {
    const sse = await collect(agentV3StreamToOpenAIStream(sseStream(doneEmpty), 'glm-5.2'))
    const errFrame = dataFrames(sse).find((f) => f && f.error)
    expect(errFrame.error.finish_reason).toBe('end_turn')
    expect(errFrame.error.task_completion).toBeUndefined()
  })

  it('非流式：只有 reasoning、无正文无工具调用 → no_content', () => {
    const agg = aggregateAgentV3Sse(thoughtOnly, 'glm-5.2')
    expect(agg.err).toBeNull()
    expect(agg.truncated?.kind).toBe('no_content')
    expect(agg.truncated?.reasoningChars).toBeGreaterThan(0)
  })

  it('非流式：没有 task_completion 字段的空收尾同样标 no_content', () => {
    expect(aggregateAgentV3Sse(noFlagEmpty, 'glm-5.2').truncated?.kind).toBe('no_content')
    expect(aggregateAgentV3Sse(doneEmpty, 'glm-5.2').truncated?.kind).toBe('no_content')
  })

  it('非流式：有工具调用时不算零产出', () => {
    const sse = ['event: tool_call', 'data: {"toolcall_id":"c1","tool_name":"client_echo","arguments":"{}"}', '', '', 'event: turn_completion', 'data: {"task_completion":false}', '', ''].join(NL)
    const agg = aggregateAgentV3Sse(sse, 'glm-5.2', { allowedNames: new Set(['echo']) })
    expect(agg.truncated).toBeNull()
    expect(agg.resp?.choices[0].message.tool_calls[0].function.name).toBe('echo')
  })
})

describe('mapAgentV3FinishReason：上游收尾原因归一化', () => {
  it('end_turn → stop、max_tokens → length、tool_use → tool_calls', () => {
    expect(mapAgentV3FinishReason('end_turn')).toBe('stop')
    expect(mapAgentV3FinishReason('max_tokens')).toBe('length')
    expect(mapAgentV3FinishReason('tool_use')).toBe('tool_calls')
  })

  it('有工具调用时恒为 tool_calls', () => {
    expect(mapAgentV3FinishReason('stop', true)).toBe('tool_calls')
  })
})

describe('available_tool_list 补足 16 槽位（2026-12-26 Trae CN 更新）', () => {
  it('真实工具名以 client_<name> 开头，其余用唯一占位槽补到 16', () => {
    const body = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'search', parameters: { type: 'object' } } },
      ],
    }
    const p = buildAgentV3Payload(body, ACCOUNT, 'glm-5.2')
    const list = p['available_tool_list'] as string[]
    expect(list.length).toBe(16)
    expect(list[0]).toBe('client_get_weather')
    expect(list[1]).toBe('client_search')
    expect(list.slice(2).every((n) => n.startsWith('__trae_client_tool_slot_'))).toBe(true)
    expect(new Set(list).size).toBe(16)
  })

  it('无 tools 时仍补足 16 个占位槽', () => {
    const p = buildAgentV3Payload({ messages: [{ role: 'user', content: 'hi' }] }, ACCOUNT, 'glm-5.2')
    expect((p['available_tool_list'] as string[]).length).toBe(16)
  })

  it('工具超过 16 个时不截断', () => {
    const tools = Array.from({ length: 20 }, (_, i) => ({ type: 'function', function: { name: `t${i}`, parameters: { type: 'object' } } }))
    const list = availableToolListForUpstream(tools.map((t) => `client_${t.function.name}`))
    expect(list.length).toBe(20)
  })
})

describe('未声明/占位工具名不得下发给客户端', () => {
  const allowed = new Set(['get_weather'])

  it('占位槽名被拒绝', () => {
    expect(unwrapAgentV3ToolCall('__trae_client_tool_slot_2', '{}', allowed).name).toBe('')
  })

  it('未声明工具被拒绝', () => {
    expect(unwrapAgentV3ToolCall('run_mcp', '{"server_name":"client","tool_name":"evil","args":{}}', allowed).name).toBe('')
    expect(unwrapAgentV3ToolCall('evil', '{}', allowed).name).toBe('')
  })

  it('声明工具带 client_ 前缀可解包，run_mcp 包装保留', () => {
    expect(unwrapAgentV3ToolCall('client_get_weather', '{}', allowed).name).toBe('get_weather')
    const r = unwrapAgentV3ToolCall('run_mcp', '{"server_name":"client","tool_name":"get_weather","args":{"city":"北京"}}', allowed)
    expect(r.name).toBe('get_weather')
    expect(JSON.parse(r.arguments)).toEqual({ city: '北京' })
  })

  it('流式聚合只保留已声明工具调用', () => {
    const NL = String.fromCharCode(10)
    const sseText = [
      'event: tool_call',
      'data: {"toolcall_id":"c1","tool_name":"run_mcp","arguments":"{\\"server_name\\":\\"client\\",\\"tool_name\\":\\"get_weather\\",\\"args\\":{}}"}',
      '',
      'event: tool_call',
      'data: {"toolcall_id":"c2","tool_name":"__trae_client_tool_slot_1","arguments":"{}"}',
      '',
      'event: done',
      'data: {"finish_reason":"tool_use"}',
      '',
      '',
    ].join(NL)
    const agg = aggregateAgentV3Sse(sseText, 'glm-5.2', { allowedNames: allowed })
    expect(agg.resp!.choices[0].message.tool_calls.length).toBe(1)
    expect(agg.resp!.choices[0].message.tool_calls[0].function.name).toBe('get_weather')
  })
})

