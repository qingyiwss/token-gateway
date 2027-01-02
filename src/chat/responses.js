/**
 * 043：Responses API（/v1/responses）协议转换。
 *
 * 请求层把 Responses body 转成 Chat Completions body，复用 handleChat 的
 * 租户/配额/选号/换号重试/用量记账；响应层直接消费上游 Chat SSE，输出
 * Responses 对象或带 event 与 sequence_number 的 SSE。
 */

import { randomUUID } from 'node:crypto'

import { RATE_LIMITED_BUSINESS_CODE, UpstreamError } from '../upstream.js'
import { QUEUE_BUSINESS_CODE } from '../providers/raccoon.js'
import { corsHeaders, isClientAbort, json, openAiError } from '../shared/http.js'
import { PRESERVE_INSTRUCTIONS } from '../shared/message-marks.js'
import { absorbUsage } from './usage-sink.js'
import { handleChat } from './chat.js'
import { inbandOfObject, queuedErrorFrom } from './relay.js'
import { readSseChunk } from './sse-read.js'
import { deriveSessionKey } from '../session-affinity.js'

export class ResponsesRequestError extends Error {}

function fail(message) {
  throw new ResponsesRequestError(message)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (typeof part === 'string') return part
      if (!isObject(part)) return ''
      if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text' || part.type === undefined)
        && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

function outputText(output) {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) return messageText(output)
  if (output === null || output === undefined) return ''
  if (typeof output === 'object') return JSON.stringify(output)
  return String(output)
}

function mapTools(tools) {
  if (tools === undefined || tools === null) return []
  if (!Array.isArray(tools)) fail('tools 必须是数组')
  const mapped = []
  for (const tool of tools) {
    if (!isObject(tool) || tool.type !== 'function') continue
    const def = isObject(tool.function) ? tool.function : tool
    const name = typeof def.name === 'string' ? def.name.trim() : ''
    if (name === '') continue
    const fn = { name }
    if (typeof def.description === 'string') fn.description = def.description
    if (isObject(def.parameters)) fn.parameters = def.parameters
    mapped.push({ type: 'function', function: fn })
  }
  return mapped
}

function mapToolChoice(choice) {
  if (choice === undefined || choice === null) return null
  if (typeof choice === 'string') {
    return choice === 'auto' || choice === 'none' || choice === 'required' ? choice : null
  }
  if (!isObject(choice)) fail('tool_choice 类型不支持')
  if (choice.type !== 'function') return null
  const name = typeof choice.name === 'string'
    ? choice.name
    : (isObject(choice.function) && typeof choice.function.name === 'string' ? choice.function.name : '')
  return name === '' ? null : { type: 'function', function: { name } }
}

function mapResponseFormat(body) {
  const text = body.text
  if (text === undefined || text === null) return null
  if (!isObject(text)) fail('text 必须是对象')
  const format = text.format
  if (format === undefined || format === null) return null
  if (!isObject(format)) fail('text.format 必须是对象')
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type !== 'json_schema') return null
  if (typeof format.name !== 'string' || format.name === '' || !isObject(format.schema)) {
    fail('text.format json_schema 需要 name 与 schema')
  }
  const jsonSchema = { name: format.name, schema: format.schema }
  if (typeof format.description === 'string') jsonSchema.description = format.description
  if (typeof format.strict === 'boolean') jsonSchema.strict = format.strict
  return { type: 'json_schema', json_schema: jsonSchema }
}

/**
 * Responses 请求 → Chat Completions 请求。
 * 字段类型非法、input 缺失/为空、完全无有效消息都抛 ResponsesRequestError（路由层 400）。
 */
export function toChatRequest(body) {
  if (!isObject(body)) fail('请求体必须是 JSON 对象')
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model === '') fail('缺少 model 字段')

  const rawInput = body.input
  if (typeof rawInput !== 'string' && !Array.isArray(rawInput)) fail('缺少 input 字段')
  if (typeof rawInput === 'string' && rawInput.trim() === '') fail('input 不能为空')
  if (Array.isArray(rawInput) && rawInput.length === 0) fail('input 不能为空')
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail('stream 必须是布尔值')

  const messages = []
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== 'string') fail('instructions 必须是字符串')
    if (body.instructions.trim() !== '') {
      messages.push({
        role: 'system',
        content: body.instructions,
        [PRESERVE_INSTRUCTIONS]: true,
      })
    }
  }

  const items = typeof rawInput === 'string' ? [rawInput] : rawInput
  let fallbackCall = 0
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim() !== '') messages.push({ role: 'user', content: item })
      continue
    }
    if (!isObject(item)) fail('input 数组元素必须是对象或字符串')

    if (item.type === 'function_call') {
      const callId = typeof item.call_id === 'string' && item.call_id !== ''
        ? item.call_id
        : (typeof item.id === 'string' && item.id !== '' ? item.id : `call_${++fallbackCall}`)
      if (typeof item.name !== 'string' || item.name.trim() === '') fail('function_call 缺少 name')
      const args = typeof item.arguments === 'string'
        ? item.arguments
        : (item.arguments === undefined || item.arguments === null ? '' : JSON.stringify(item.arguments))
      const toolCall = { id: callId, type: 'function', function: { name: item.name, arguments: args } }
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) {
        last.tool_calls.push(toolCall)
      } else if (last && last.role === 'assistant' && typeof last.content === 'string') {
        last.tool_calls = [toolCall]
      } else {
        messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] })
      }
      continue
    }
    if (item.type === 'function_call_output') {
      if (typeof item.call_id !== 'string' || item.call_id === '') fail('function_call_output 缺少 call_id')
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: outputText(item.output) })
      continue
    }
    if (item.type !== undefined && item.type !== 'message') continue

    const role = item.role
    if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'developer') {
      fail('input 消息的 role 不受支持')
    }
    if (item.content !== undefined && item.content !== null
      && typeof item.content !== 'string' && !Array.isArray(item.content)) {
      fail('消息 content 必须是字符串或数组')
    }
    const text = messageText(item.content ?? '')
    if (text.trim() === '') continue
    const message = { role: role === 'developer' ? 'system' : role, content: text }
    if (role === 'developer') message[PRESERVE_INSTRUCTIONS] = true
    messages.push(message)
  }
  if (messages.length === 0) fail('input 里没有有效消息')

  const chat = { model, messages, stream: body.stream === true }
  const tools = mapTools(body.tools)
  if (tools.length > 0) {
    chat.tools = tools
    const toolChoice = mapToolChoice(body.tool_choice)
    if (toolChoice !== null) chat.tool_choice = toolChoice
  } else if (body.tool_choice !== undefined && body.tool_choice !== null
    && typeof body.tool_choice !== 'string' && !isObject(body.tool_choice)) {
    fail('tool_choice 类型不支持')
  }

  if (body.max_output_tokens !== undefined && body.max_output_tokens !== null) {
    if (typeof body.max_output_tokens !== 'number' || !Number.isFinite(body.max_output_tokens)
      || body.max_output_tokens <= 0) fail('max_output_tokens 必须是正数')
    chat.max_tokens = Math.floor(body.max_output_tokens)
  }

  if (body.reasoning !== undefined && body.reasoning !== null) {
    if (!isObject(body.reasoning)) fail('reasoning 必须是对象')
    const effort = body.reasoning.effort
    if (effort !== undefined && effort !== null) {
      if (typeof effort !== 'string') fail('reasoning.effort 必须是字符串')
      if (effort.trim() !== '') chat.reasoning_effort = effort.trim()
    }
  }

  const responseFormat = mapResponseFormat(body)
  if (responseFormat !== null) chat.response_format = responseFormat

  for (const key of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty']) {
    if (body[key] === undefined || body[key] === null) continue
    if (typeof body[key] !== 'number' || !Number.isFinite(body[key])) fail(`${key} 必须是数字`)
    chat[key] = body[key]
  }
  if (body.seed !== undefined && body.seed !== null) {
    if (typeof body.seed !== 'number' || !Number.isInteger(body.seed)) fail('seed 必须是整数')
    chat.seed = body.seed
  }
  if (body.stop !== undefined && body.stop !== null) {
    if (typeof body.stop !== 'string'
      && !(Array.isArray(body.stop) && body.stop.every(entry => typeof entry === 'string'))) {
      fail('stop 必须是字符串或字符串数组')
    }
    chat.stop = body.stop
  }
  if (body.user !== undefined && body.user !== null) {
    if (typeof body.user !== 'string') fail('user 必须是字符串')
    chat.user = body.user
  }
  return chat
}

/** 入口：Responses 路由调用。 */
export async function handleResponses(ctx, req, res, body, tenant) {
  let chat
  try {
    chat = toChatRequest(body)
  } catch (error) {
    if (error instanceof ResponsesRequestError) {
      openAiError(res, 400, 'invalid_request_error', error.message)
      return
    }
    throw error
  }
  const meta = {
    responseId: `resp_${randomUUID().replace(/-/g, '')}`,
    createdAt: Math.floor(Date.now() / 1000),
    instructions: typeof body.instructions === 'string' && body.instructions.trim() !== '' ? body.instructions : null,
    maxOutputTokens: chat.max_tokens ?? null,
    // 实际生效档位由 handleChat 通过 relay opts 的 reasoningEffort 传入（来自 effectiveReasoning）；
    // 这里先留 null，模型不支持思考时不要硬填 medium。
    reasoningEffort: null,
    temperature: chat.temperature ?? 1,
    topP: chat.top_p ?? 1,
    user: chat.user ?? null,
  }
  // meta.reasoningEffort 只是兜底 null；handleChat/handleComboChat 通过 opts.reasoningEffort
  // 传入本次实际生效档位，必须优先于 meta 里的初始值。
  const relayFn = (response, targetRes, wantsStream, model, opts = {}) =>
    relayResponses(response, targetRes, wantsStream, model, {
      ...meta,
      ...opts,
      reasoningEffort: opts.reasoningEffort ?? meta.reasoningEffort,
    })
  // 044：prompt_cache_key 在协议转换时会被丢弃，必须从原始 Responses body 取会话键；
  // 原始 body 只有 input（没有 messages），取不到时交给 handleChat 用转换后的首条 user 兜底。
  const rawModel = typeof body.model === 'string' ? body.model.trim() : ''
  const rawSessionKey = deriveSessionKey({
    headers: req.headers,
    body,
    tenantId: tenant.id,
    routeTarget: rawModel,
  })
  const options = { relay: relayFn }
  if (rawSessionKey !== null) options.sessionKey = rawSessionKey
  await handleChat(ctx, req, res, chat, tenant, options)
}

function responsesUsage(captured, totalTokens, reasoningTokens) {
  const input = captured.promptTokens || 0
  const output = captured.completionTokens || 0
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: captured.cacheHitTokens || 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoningTokens || 0 },
    total_tokens: Number.isFinite(totalTokens) ? totalTokens : input + output,
  }
}

/** 响应体的 reasoning.effort：只有本次实际生效了档位才回显；不支持思考时保持 null。 */
function reasoningField(effort) {
  const name = typeof effort === 'string' ? effort.trim() : ''
  return { effort: name !== '' ? name : null, summary: null }
}

function responseObject(meta, model, status, output, usage, error, extra = {}) {
  const response = {
    id: meta.responseId,
    object: 'response',
    created_at: meta.createdAt,
    status,
    error: error ?? null,
    incomplete_details: null,
    instructions: meta.instructions ?? null,
    max_output_tokens: meta.maxOutputTokens ?? null,
    max_tool_calls: null,
    model,
    output,
    parallel_tool_calls: true,
    previous_response_id: null,
    prompt_cache_key: null,
    prompt_cache_retention: null,
    reasoning: reasoningField(meta.reasoningEffort),
    safety_identifier: null,
    service_tier: 'default',
    store: false,
    temperature: meta.temperature ?? 1,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_logprobs: 0,
    top_p: meta.topP ?? 1,
    truncation: 'disabled',
    usage,
    user: meta.user ?? null,
    metadata: {},
  }
  if (extra.output_text !== undefined) response.output_text = extra.output_text
  return response
}

function completedMessage(id, text) {
  return {
    id,
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}

function completedFunctionCall(state) {
  return {
    id: state.itemId,
    type: 'function_call',
    status: 'completed',
    call_id: state.callId,
    name: state.name,
    arguments: state.arguments,
  }
}

/**
 * 专用 Responses relay：直接读上游 Chat SSE，输出 Responses 对象或 SSE。
 * 与旧 relay 同签名，可被 handleChat 的 options.relay 注入。
 * opts.reasoningEffort 不传即为 null（不默认 medium）：调用方应传本次实际生效的对外档位名
 * （见 displayReasoningEffort），模型不支持思考时回显 null。
 */
export async function relayResponses(response, res, wantsStream, model, opts = {}) {
  if (response === null || response === undefined || response.body === null
    || typeof response.body.getReader !== 'function') {
    throw new UpstreamError('上游没有返回响应体', { status: 502, kind: 'transport', retryable: true })
  }
  const meta = {
    responseId: opts.responseId ?? `resp_${randomUUID().replace(/-/g, '')}`,
    createdAt: Number.isFinite(opts.createdAt) ? opts.createdAt : Math.floor(Date.now() / 1000),
    instructions: opts.instructions ?? null,
    maxOutputTokens: opts.maxOutputTokens ?? null,
    reasoningEffort: opts.reasoningEffort ?? null,
    temperature: opts.temperature ?? 1,
    topP: opts.topP ?? 1,
    user: opts.user ?? null,
  }
  const firstTokenTimeoutMs = Number(opts.firstTokenTimeoutMs) > 0 ? Number(opts.firstTokenTimeoutMs) : 0
  const chunkTimeoutMs = Number(opts.chunkTimeoutMs) > 0 ? Number(opts.chunkTimeoutMs) : 0
  const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now()
  const signal = opts.signal ?? null
  const reader = response.body.getReader()
  const decoder = new TextDecoder()

  const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
  let totalTokens = null
  let reasoningTokens = 0
  let content = ''
  let ttftMs = null
  let firstFrame = true
  let sawDone = false
  let finishReason = null
  let failed = null
  let aborted = false
  let buffer = ''

  let headersWritten = false
  let createdSent = false
  let sequence = 0
  let nextOutputIndex = 0
  let message = null
  const toolStates = new Map()
  const outputOrder = []

  const ensureHeaders = () => {
    if (headersWritten || res.headersSent) return
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...corsHeaders(),
    })
    headersWritten = true
  }
  const send = (type, fields) => {
    if (res.writableEnded) return
    ensureHeaders()
    const payload = { type, sequence_number: sequence, ...fields }
    sequence += 1
    res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  const usageNow = () => responsesUsage(captured, totalTokens, reasoningTokens)
  const ensureCreated = () => {
    if (!wantsStream || createdSent) return
    createdSent = true
    send('response.created', {
      response: responseObject(meta, model, 'in_progress', [], null, null),
    })
  }
  const ensureCallId = (state) => {
    if (state.callId === '') state.callId = `call_${randomUUID().replace(/-/g, '')}`
    return state.callId
  }
  const announceMessage = () => {
    if (message !== null) return
    message = {
      kind: 'message',
      outputIndex: nextOutputIndex,
      itemId: `msg_${randomUUID().replace(/-/g, '')}`,
    }
    nextOutputIndex += 1
    outputOrder.push(message)
    if (!wantsStream) return
    send('response.output_item.added', {
      output_index: message.outputIndex,
      item: { id: message.itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    })
    send('response.content_part.added', {
      item_id: message.itemId,
      output_index: message.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    })
  }
  const announceTool = (state) => {
    if (state.announced) return
    state.announced = true
    state.outputIndex = nextOutputIndex
    nextOutputIndex += 1
    outputOrder.push(state)
    if (!wantsStream) return
    ensureCallId(state)
    send('response.output_item.added', {
      output_index: state.outputIndex,
      item: {
        id: state.itemId,
        type: 'function_call',
        status: 'in_progress',
        call_id: state.callId,
        name: state.name,
        arguments: '',
      },
    })
    if (state.arguments !== '') {
      send('response.function_call_arguments.delta', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        delta: state.arguments,
      })
    }
  }
  const absorbContent = (delta) => {
    if (typeof delta !== 'string' || delta === '') return
    content += delta
    if (!wantsStream) return
    announceMessage()
    send('response.output_text.delta', {
      item_id: message.itemId,
      output_index: message.outputIndex,
      content_index: 0,
      delta,
    })
  }
  const absorbToolCall = (call) => {
    if (!isObject(call)) return
    const index = Number(call.index ?? 0)
    let state = toolStates.get(index)
    if (state === undefined) {
      state = {
        kind: 'function_call',
        chatIndex: index,
        outputIndex: null,
        itemId: `fc_${randomUUID().replace(/-/g, '')}`,
        callId: '',
        name: '',
        arguments: '',
        announced: false,
      }
      toolStates.set(index, state)
    }
    if (typeof call.id === 'string' && call.id !== '') state.callId = call.id
    const nameDelta = typeof call.function?.name === 'string' ? call.function.name : ''
    const argsDelta = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
    if (nameDelta !== '') state.name += nameDelta
    if (argsDelta !== '') state.arguments += argsDelta
    if (!wantsStream) return
    if (!state.announced && state.name !== '') announceTool(state)
    else if (state.announced && argsDelta !== '') {
      send('response.function_call_arguments.delta', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        delta: argsDelta,
      })
    }
  }

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) return false
    const payload = line.slice(5).trim()
    if (payload === '') return false
    if (payload === '[DONE]') {
      sawDone = true
      return false
    }
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      return false
    }
    if (chunk.usage !== undefined && chunk.usage !== null) {
      absorbUsage(captured, chunk.usage)
      const total = Number(chunk.usage.total_tokens)
      if (Number.isFinite(total)) totalTokens = total
      const reasoning = Number(chunk.usage.completion_tokens_details?.reasoning_tokens)
      if (Number.isFinite(reasoning)) reasoningTokens = reasoning
    }
    const inband = inbandOfObject(chunk)
    if (inband !== null) {
      if (inband.code === QUEUE_BUSINESS_CODE) {
        const queued = queuedErrorFrom(chunk, 429)
        if (queued !== null) throw queued
      }
      if (!wantsStream) {
        throw new UpstreamError(inband.message, {
          status: 429,
          code: inband.code,
          kind: inband.code === RATE_LIMITED_BUSINESS_CODE ? 'rate_limited' : 'server',
          retryable: true,
          resetAtMs: inband.resetAtMs ?? Date.now() + 3600_000,
        })
      }
      failed = {
        message: inband.message,
        code: inband.code === RATE_LIMITED_BUSINESS_CODE ? 'rate_limited' : 'stream_interrupted',
      }
      return true
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (choice === undefined || choice === null) return false
    const delta = isObject(choice.delta) ? choice.delta : {}
    if (typeof delta.content === 'string') absorbContent(delta.content)
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) absorbToolCall(call)
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason
    }
    return false
  }

  let stopReading = false
  try {
    while (!stopReading) {
      let result
      const timeoutCode = firstFrame ? 'first_token_timeout' : 'chunk_timeout'
      const timeoutMs = firstFrame ? firstTokenTimeoutMs : chunkTimeoutMs
      try {
        result = await readSseChunk(reader, timeoutMs, timeoutCode, signal)
      } catch (readError) {
        if (isClientAbort(signal, readError)) {
          aborted = true
          await reader.cancel().catch(() => {})
          break
        }
        if (readError?.code === 'first_token_timeout' || readError?.code === 'chunk_timeout') {
          if (wantsStream) {
            failed = { message: readError.message, code: readError.code }
            await reader.cancel().catch(() => {})
            break
          }
          await reader.cancel().catch(() => {})
          throw new UpstreamError(readError.message, { status: 502, kind: readError.code, retryable: false })
        }
        if (wantsStream) {
          failed = { message: String(readError?.message ?? readError), code: 'stream_interrupted' }
          await reader.cancel().catch(() => {})
          break
        }
        throw readError
      }
      if (result.done) break
      const text = decoder.decode(result.value, { stream: true })
      if (text.length === 0) continue
      if (ttftMs === null) ttftMs = Math.max(0, Math.round(Date.now() - startedAt))
      if (firstFrame) {
        firstFrame = false
        const queued = queuedErrorFrom(text.replace(/^data:\s*/gm, ''), 429)
        if (queued !== null) {
          await reader.cancel().catch(() => {})
          throw queued
        }
      }
      if (wantsStream) ensureCreated()
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (processLine(line)) {
          stopReading = true
          break
        }
      }
      if (stopReading) {
        await reader.cancel().catch(() => {})
        break
      }
      if (wantsStream && sawDone) {
        await reader.cancel().catch(() => {})
        break
      }
    }
    if (!aborted && !stopReading && !(wantsStream && sawDone)) {
      const tail = decoder.decode()
      if (tail.length > 0) {
        if (wantsStream) ensureCreated()
        buffer += tail
      }
      if (buffer !== '') processLine(buffer)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (error?.kind === 'queued' && !headersWritten) throw error
    if (isClientAbort(signal, error)) {
      aborted = true
    } else if (error?.kind === 'queued') {
      failed = { message: String(error?.message ?? '上游排队中'), code: 'queued' }
    } else if (wantsStream) {
      failed = failed ?? { message: String(error?.message ?? error), code: 'stream_interrupted' }
    } else if (!wantsStream) {
      throw error
    }
  }

  if (aborted || signal?.aborted === true) {
    await reader.cancel().catch(() => {})
    return {
      ok: true,
      ...captured,
      ttftMs,
      clientAborted: true,
      errorKind: 'client_aborted',
      errorMessage: '客户端已断开',
    }
  }

  const completed = finishReason !== null || sawDone
  if (failed === null && !completed) {
    failed = { message: '上游流式响应在完成前中断', code: 'stream_interrupted' }
  }

  if (failed !== null) {
    const timedOut = failed.code === 'first_token_timeout' || failed.code === 'chunk_timeout'
    if (wantsStream) {
      if (!res.writableEnded) {
        ensureCreated()
        send('response.failed', {
          response: responseObject(meta, model, 'failed', [], usageNow(), {
            code: failed.code ?? 'stream_interrupted',
            message: failed.message ?? '上游流式响应失败',
          }),
        })
        res.end()
      }
      return {
        ok: false,
        ...captured,
        ttftMs,
        errorKind: timedOut || failed.code === 'rate_limited' || failed.code === 'queued'
          ? failed.code : 'stream_interrupted',
        errorMessage: failed.message ?? null,
      }
    }
    throw new UpstreamError(failed.message ?? '上游流式响应失败', {
      status: 502,
      kind: failed.code ?? 'stream_interrupted',
      retryable: true,
    })
  }

  const orderedToolStates = () => [...toolStates.values()].sort((a, b) => a.chatIndex - b.chatIndex)
  const finalItems = () => {
    const items = []
    if (message !== null) items.push(completedMessage(message.itemId, content))
    for (const state of orderedToolStates()) {
      if (state.name === '') state.name = 'unknown_tool'
      ensureCallId(state)
      items.push(completedFunctionCall(state))
    }
    return items
  }

  if (!wantsStream) {
    const output = []
    if (content !== '' || toolStates.size === 0) {
      output.push(completedMessage(`msg_${randomUUID().replace(/-/g, '')}`, content))
    }
    for (const state of orderedToolStates()) {
      if (state.name === '') state.name = 'unknown_tool'
      ensureCallId(state)
      output.push(completedFunctionCall(state))
    }
    json(res, 200, responseObject(meta, model, 'completed', output, usageNow(), null, { output_text: content }))
    return { ok: true, ...captured, ttftMs, errorKind: null, errorMessage: null }
  }

  for (const state of orderedToolStates()) {
    if (!state.announced) {
      if (state.name === '') state.name = 'unknown_tool'
      announceTool(state)
    }
  }
  if (outputOrder.length === 0) announceMessage()
  ensureCreated()
  for (const state of outputOrder) {
    if (state.kind === 'message') {
      const part = { type: 'output_text', text: content, annotations: [] }
      send('response.output_text.done', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        content_index: 0,
        text: content,
      })
      send('response.content_part.done', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        content_index: 0,
        part,
      })
      send('response.output_item.done', {
        output_index: state.outputIndex,
        item: completedMessage(state.itemId, content),
      })
    } else {
      if (state.name === '') state.name = 'unknown_tool'
      ensureCallId(state)
      send('response.function_call_arguments.done', {
        item_id: state.itemId,
        output_index: state.outputIndex,
        name: state.name,
        arguments: state.arguments,
      })
      send('response.output_item.done', {
        output_index: state.outputIndex,
        item: completedFunctionCall(state),
      })
    }
  }
  send('response.completed', {
    response: responseObject(meta, model, 'completed', finalItems(), usageNow(), null, { output_text: content }),
  })
  if (!res.writableEnded) res.end()
  return { ok: true, ...captured, ttftMs, errorKind: null, errorMessage: null }
}
