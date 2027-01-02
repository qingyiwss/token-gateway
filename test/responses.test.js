/**
 * 043：Responses API 协议转换、专用 relay、指令保留与路由接入。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb, listRecent } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { ComboStore } from '../src/combo-store.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { UpstreamError, chat as upstreamChat, neutralizeSystem, prepareCodebuddyMessages } from '../src/upstream.js'
import { PRESERVE_INSTRUCTIONS } from '../src/shared/message-marks.js'
import {
  ResponsesRequestError,
  handleResponses,
  relayResponses,
  toChatRequest,
} from '../src/chat/responses.js'

const encoder = new TextEncoder()

function frame(obj) {
  return 'data: ' + JSON.stringify(obj)
}

function sse(frames, { delays = [] } = {}) {
  let i = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= frames.length) { controller.close(); return }
      const delay = delays[Math.min(i, delays.length - 1)] ?? 0
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      const text = frames[i]
      controller.enqueue(encoder.encode(text.endsWith('\n\n') ? text : text + '\n\n'))
      i += 1
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function textFrames(model, text, usage = { prompt_tokens: 3, completion_tokens: 2 }) {
  return [
    frame({ id: 'c1', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
    frame({ id: 'c1', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }),
    'data: [DONE]',
  ]
}

function fakeRes() {
  const res = {
    headersSent: false, writableEnded: false, statusCode: 0, headers: {}, chunks: [],
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}); this.headersSent = true },
    setHeader(k, v) { this.headers[k] = v },
    write(chunk) { this.chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); this.writableEnded = true },
  }
  res.body = () => res.chunks.join('')
  return res
}

function parseSse(body) {
  return body.split('\n\n').filter(Boolean).map(block => {
    const event = block.match(/^event: (.+)$/m)?.[1]
    const data = JSON.parse(block.match(/^data: (.+)$/m)[1])
    return { event, data }
  })
}

test('043 转换：Responses 请求 → Chat Completions（字段白名单、工具、推理、格式）', () => {
  const chat = toChatRequest({
    model: 'm-1', stream: true,
    instructions: '你是 Codex，遵守工作区规则。',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '工具说明 A' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我列目录' }] },
      { type: 'reasoning', summary: [] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'a.txt\nb.txt' },
      { type: 'message', role: 'user', content: '继续' },
    ],
    tools: [
      { type: 'function', name: 'exec_command', description: '执行命令', parameters: { type: 'object', properties: { cmd: { type: 'string' } } }, strict: false },
      { type: 'namespace', name: 'multi_agent_v1', tools: [] },
      { type: 'web_search' },
    ],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    max_output_tokens: 1234,
    reasoning: { effort: 'high', summary: 'auto' },
    text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true } },
    temperature: 0.2, top_p: 0.9, seed: 9, user: 'u1',
    store: false, prompt_cache_key: 'pc', client_metadata: { x: '1' }, include: ['reasoning.encrypted_content'],
  })
  assert.equal(chat.model, 'm-1')
  assert.equal(chat.stream, true)
  assert.deepEqual(chat.messages.map(m => m.role), ['system', 'system', 'user', 'assistant', 'tool', 'user'])
  assert.equal(chat.messages[0].content, '你是 Codex，遵守工作区规则。')
  assert.equal(chat.messages[0][PRESERVE_INSTRUCTIONS], true)
  assert.equal(chat.messages[1].content, '工具说明 A')
  assert.equal(chat.messages[1][PRESERVE_INSTRUCTIONS], true)
  assert.equal(chat.messages[2].content, '帮我列目录')
  assert.deepEqual(chat.messages[4], { role: 'tool', tool_call_id: 'call_1', content: 'a.txt\nb.txt' })
  assert.equal(chat.messages[3].tool_calls[0].id, 'call_1')
  assert.deepEqual(chat.tools, [{
    type: 'function',
    function: { name: 'exec_command', description: '执行命令', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  }])
  assert.equal(chat.tool_choice, 'auto')
  assert.equal(chat.max_tokens, 1234)
  assert.equal(chat.reasoning_effort, 'high')
  assert.deepEqual(chat.response_format, { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } })
  assert.equal(chat.temperature, 0.2)
  assert.equal(chat.top_p, 0.9)
  assert.equal(chat.seed, 9)
  assert.equal(chat.user, 'u1')
  for (const key of ['store', 'prompt_cache_key', 'client_metadata', 'include', 'parallel_tool_calls', 'input', 'instructions', 'reasoning', 'text', 'max_output_tokens']) {
    assert.equal(key in chat, false, `不应该透传 ${key}`)
  }
  assert.doesNotMatch(JSON.stringify(chat.messages), /gateway\.preserveInstructions/)
})

test('043 转换：扁平函数名 tool_choice、字符串 input、连续 function_call 合并到 assistant', () => {
  const chat = toChatRequest({
    model: 'm', input: '你好',
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', name: 'f' },
  })
  assert.deepEqual(chat.messages, [{ role: 'user', content: '你好' }])
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'f' } })
  assert.equal(chat.stream, false)
  const withCalls = toChatRequest({
    model: 'm',
    input: [
      { type: 'message', role: 'user', content: 'do' },
      { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{"x":1}' },
      { type: 'function_call', id: 'c2', name: 'b', arguments: {} },
    ],
  })
  assert.equal(withCalls.messages.length, 2)
  assert.equal(withCalls.messages[1].tool_calls.length, 2)
  assert.equal(withCalls.messages[1].tool_calls[1].id, 'c2')
  assert.equal(withCalls.messages[1].tool_calls[1].function.arguments, '{}')
  const outputArray = toChatRequest({
    model: 'm',
    input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }] }],
  })
  assert.equal(outputArray.messages[0].content, 'ok')
})

test('043 转换：非法请求抛 ResponsesRequestError', () => {
  assert.throws(() => toChatRequest(null), ResponsesRequestError)
  assert.throws(() => toChatRequest({ input: 'x' }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm' }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: '' }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: '   ' }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: [] }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: 'x', stream: 'yes' }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: [42] }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: [{ type: 'message', role: 'user', content: 42 }] }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: [{ type: 'reasoning' }] }), ResponsesRequestError)
  assert.throws(() => toChatRequest({ model: 'm', input: 'x', tools: 'bad' }), ResponsesRequestError)
})

test('043 handleResponses：非法请求直接 400 invalid_request_error', async () => {
  const res = fakeRes()
  await handleResponses({}, {}, res, { model: 'm' }, {})
  assert.equal(res.statusCode, 400)
  const payload = JSON.parse(res.body())
  assert.equal(payload.error.type, 'invalid_request_error')
})

test('043 指令保留：CodeBuddy 渠道 system 槽位换中性文案，原文前插首条 user；其它渠道只看到普通 system', () => {
  const messages = [
    { role: 'system', content: 'instructions 原文', [PRESERVE_INSTRUCTIONS]: true },
    { role: 'system', content: 'developer 原文', [PRESERVE_INSTRUCTIONS]: true },
    { role: 'system', content: '普通 system' },
    { role: 'user', content: [{ type: 'text', text: '用户问题' }] },
    { role: 'assistant', content: '旧回复' },
  ]
  const forCodebuddy = prepareCodebuddyMessages(messages)
  assert.equal(forCodebuddy[0].role, 'system')
  assert.equal(forCodebuddy[0].content, neutralizeSystem({ role: 'system', content: '' }).content)
  assert.equal(forCodebuddy[2].content, neutralizeSystem({ role: 'system', content: '' }).content)
  assert.equal(forCodebuddy[3].role, 'user')
  assert.equal(forCodebuddy[3].content[0].type, 'text')
  assert.equal(forCodebuddy[3].content[0].text, 'instructions 原文\n\ndeveloper 原文')
  assert.equal(forCodebuddy[3].content[1].text, '用户问题')
  const stringUser = prepareCodebuddyMessages([
    { role: 'developer', content: 'dev', [PRESERVE_INSTRUCTIONS]: true },
    { role: 'user', content: 'hi' },
  ])
  assert.equal(stringUser[1].content, 'dev\n\nhi')
  const noUser = prepareCodebuddyMessages([
    { role: 'developer', content: 'dev', [PRESERVE_INSTRUCTIONS]: true },
    { role: 'assistant', content: 'a' },
  ])
  assert.equal(noUser.at(-1).role, 'user')
  assert.equal(noUser.at(-1).content, 'dev')
  const plain = messages.map(({ [PRESERVE_INSTRUCTIONS]: _mark, ...rest }) => rest)
  assert.deepEqual(prepareCodebuddyMessages(plain), plain.map(neutralizeSystem))
  assert.doesNotMatch(JSON.stringify(forCodebuddy), /preserveInstructions/)
})

test('043 指令保留：CodeBuddy upstream.chat 实际发出的 messages 已前插原文且 system 已中性化', async () => {
  const originalFetch = globalThis.fetch
  let wire = null
  globalThis.fetch = async (url, init) => {
    wire = JSON.parse(init.body)
    return new Response(textFrames(wire.model, 'ok').join('\n\n') + '\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }
  try {
    const converted = toChatRequest({
      model: 'm', instructions: '工作区规则原文', input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '开发者说明原文' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '执行任务' }] },
      ],
    })
    const response = await upstreamChat({ access_token: 'tok-test', user_id: 'u' }, converted)
    await response.text()
    assert.equal(wire.messages[0].role, 'system')
    assert.equal(wire.messages[0].content, neutralizeSystem({ role: 'system', content: '' }).content)
    assert.equal(wire.messages[1].role, 'system')
    assert.equal(wire.messages[1].content, neutralizeSystem({ role: 'system', content: '' }).content)
    assert.equal(wire.messages[2].role, 'user')
    assert.equal(wire.messages[2].content, '工作区规则原文\n\n开发者说明原文\n\n执行任务')
    assert.doesNotMatch(JSON.stringify(wire), /preserveInstructions/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('043 relay 非流式：文本 + tool_calls 折叠成 Responses 对象与 usage', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { reasoning_content: 'think', content: '你好', tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":' } }] }, finish_reason: null }] }),
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: '世界', tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14, prompt_cache_hit_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }),
    'data: [DONE]',
  ]
  const out = await relayResponses(sse(frames), res, false, 'm', {})
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body())
  assert.equal(payload.object, 'response')
  assert.equal(payload.status, 'completed')
  assert.match(payload.id, /^resp_/)
  assert.equal(payload.output_text, '你好世界')
  assert.equal(payload.output[0].type, 'message')
  assert.deepEqual(payload.output[0].content, [{ type: 'output_text', text: '你好世界', annotations: [] }])
  assert.equal(payload.output[1].type, 'function_call')
  assert.equal(payload.output[1].call_id, 't1')
  assert.equal(payload.output[1].name, 'exec_command')
  assert.equal(payload.output[1].arguments, '{"cmd":"ls"}')
  assert.deepEqual(payload.usage, {
    input_tokens: 9, input_tokens_details: { cached_tokens: 4 },
    output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 14,
  })
  assert.equal(out.ok, true)
  assert.equal(out.promptTokens, 9)
  assert.equal(out.completionTokens, 5)
  assert.equal(out.errorKind, null)
})

test('043 relay 流式：文本事件成对、event 与 sequence_number 递增、completed 收尾', async () => {
  const res = fakeRes()
  const out = await relayResponses(sse(textFrames('m', 'hello')), res, true, 'm', { startedAt: Date.now() - 3 })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  const events = parseSse(res.body())
  const names = events.map(e => e.event)
  for (const event of events) assert.equal(event.data.type, event.event)
  assert.deepEqual(events.map(e => e.data.sequence_number), events.map((_, i) => i))
  assert.equal(names[0], 'response.created')
  assert.equal(events[0].data.response.status, 'in_progress')
  assert.equal(names.at(-1), 'response.completed')
  assert.ok(names.includes('response.output_item.added'))
  assert.ok(names.includes('response.content_part.added'))
  assert.ok(names.includes('response.output_text.delta'))
  assert.ok(names.includes('response.output_text.done'))
  assert.ok(names.includes('response.content_part.done'))
  assert.ok(names.includes('response.output_item.done'))
  assert.equal(names.indexOf('response.output_text.delta') < names.indexOf('response.output_text.done'), true)
  const done = events.at(-1).data.response
  assert.equal(done.status, 'completed')
  assert.equal(done.output_text, 'hello')
  assert.equal(done.output[0].content[0].text, 'hello')
  assert.equal(done.usage.input_tokens, 3)
  assert.equal(done.usage.output_tokens, 2)
  assert.equal(done.usage.total_tokens, 5)
  assert.equal(out.ok, true)
  assert.equal(out.errorKind, null)
  assert.equal(typeof out.ttftMs, 'number')
})

test('043 relay 流式：function_call 增量累加，参数 delta 与 done 齐全', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":' } }] }, finish_reason: null }] }),
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
    'data: [DONE]',
  ]
  const out = await relayResponses(sse(frames), res, true, 'm', {})
  const events = parseSse(res.body())
  const names = events.map(e => e.event)
  assert.equal(names.at(-1), 'response.completed')
  const arguedDelta = events.filter(e => e.event === 'response.function_call_arguments.delta').map(e => e.data.delta).join('')
  assert.equal(arguedDelta, '{"cmd":"ls"}')
  const done = events.find(e => e.event === 'response.function_call_arguments.done').data
  assert.equal(done.name, 'exec_command')
  assert.equal(done.arguments, '{"cmd":"ls"}')
  const itemDone = events.find(e => e.event === 'response.output_item.done').data.item
  assert.equal(itemDone.type, 'function_call')
  assert.equal(itemDone.call_id, 't1')
  assert.equal(itemDone.status, 'completed')
  const final = events.at(-1).data.response
  assert.equal(final.output.length, 1)
  assert.equal(final.output[0].type, 'function_call')
  assert.equal(final.output[0].arguments, '{"cmd":"ls"}')
  assert.equal(out.ok, true)
})

test('043 relay 流式：正文/工具参数含字面量 [DONE] 不会被当成结束标记', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: 'SSE 结束标记是 data: [DONE] ' }, finish_reason: null }] }),
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: '后面还有正文' }, finish_reason: 'stop' }] }),
    'data: [DONE]',
  ]
  const out = await relayResponses(sse(frames), res, true, 'm', {})
  const events = parseSse(res.body())
  assert.equal(events.at(-1).event, 'response.completed')
  assert.equal(events.at(-1).data.response.output_text, 'SSE 结束标记是 data: [DONE] 后面还有正文')
  assert.equal(out.ok, true)

  const toolRes = fakeRes()
  const toolFrames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'write_file', arguments: '{"text":"[DONE]' } }] }, finish_reason: null }] }),
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: 'tool_calls' }] }),
    'data: [DONE]',
  ]
  const toolOut = await relayResponses(sse(toolFrames), toolRes, true, 'm', {})
  const toolEvents = parseSse(toolRes.body())
  assert.equal(toolEvents.at(-1).event, 'response.completed')
  assert.equal(toolEvents.at(-1).data.response.output[0].arguments, '{"text":"[DONE]"}')
  assert.equal(toolOut.ok, true)
})

test('043 relay 流式：上游中途 EOF（无 finish_reason/[DONE]）发 response.failed，绝无 completed', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: '半截' }, finish_reason: null }] }),
  ]
  const out = await relayResponses(sse(frames), res, true, 'm', {})
  const events = parseSse(res.body())
  const names = events.map(e => e.event)
  assert.equal(names.at(-1), 'response.failed')
  assert.equal(names.includes('response.completed'), false)
  const failed = events.at(-1).data.response
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'stream_interrupted')
  assert.equal(out.ok, false)
  assert.equal(out.errorKind, 'stream_interrupted')
})

test('043 relay 流式：帧内错误发 response.failed；首帧排队/空流抛 queued；非流式中途失败抛 UpstreamError', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: '半' }, finish_reason: null }] }),
    frame({ code: 6004, msg: 'rate limited' }),
  ]
  const out = await relayResponses(sse(frames), res, true, 'm', {})
  const events = parseSse(res.body())
  assert.equal(events.at(-1).event, 'response.failed')
  assert.equal(events.at(-1).data.response.error.code, 'rate_limited')
  assert.equal(out.ok, false)

  const queuedMidRes = fakeRes()
  const queuedMid = await relayResponses(sse([
    frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: '半' }, finish_reason: null }] }),
    frame({ code: 10605, msg: '排队中', data: { isQueued: true, serviceAvailable: false, retry_after_ms: 1200 } }),
  ]), queuedMidRes, true, 'm', {})
  const queuedMidEvents = parseSse(queuedMidRes.body())
  assert.equal(queuedMidEvents.at(-1).event, 'response.failed')
  assert.equal(queuedMidEvents.at(-1).data.response.error.code, 'queued')
  assert.equal(queuedMid.ok, false)
  assert.equal(queuedMid.errorKind, 'queued')

  const queuedRes = fakeRes()
  const queued = { code: 10605, msg: 'queued', data: { isQueued: true, serviceAvailable: false, retry_after_ms: 1500 } }
  await assert.rejects(
    () => relayResponses(sse([frame(queued)]), queuedRes, true, 'm', {}),
    error => error instanceof UpstreamError && error.kind === 'queued' && error.retryAfterMs === 1500,
  )
  assert.equal(queuedRes.headersSent, false)

  await assert.rejects(
    () => relayResponses(sse([frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] })]), fakeRes(), false, 'm', {}),
    error => error instanceof UpstreamError && error.status === 502,
  )
  await assert.rejects(
    () => relayResponses(sse([frame({ id: 'c1', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: null }] })]), fakeRes(), false, 'm', {}),
    error => error instanceof UpstreamError && error.kind === 'stream_interrupted',
  )
})

test('043 relay 流式：首字超时发 failed；客户端 abort 返回 clientAborted 且不写 completed/failed', async () => {
  const lateRes = fakeRes()
  const late = await relayResponses(sse(textFrames('m', 'late'), { delays: [60] }), lateRes, true, 'm', { startedAt: Date.now(), firstTokenTimeoutMs: 10 })
  const lateEvents = parseSse(lateRes.body())
  assert.equal(lateEvents.at(-1).event, 'response.failed')
  assert.equal(lateEvents.at(-1).data.response.error.code, 'first_token_timeout')
  assert.equal(late.ok, false)

  const idleRes = fakeRes()
  const idle = await relayResponses(sse(textFrames('m', 'late'), { delays: [0, 80] }), idleRes, true, 'm', { startedAt: Date.now(), firstTokenTimeoutMs: 200, chunkTimeoutMs: 10 })
  const idleEvents = parseSse(idleRes.body())
  assert.equal(idleEvents.at(-1).event, 'response.failed')
  assert.equal(idleEvents.at(-1).data.response.error.code, 'chunk_timeout')
  assert.equal(idle.errorKind, 'chunk_timeout')

  const abortRes = fakeRes()
  const controller = new AbortController()
  controller.abort()
  const aborted = await relayResponses(sse(textFrames('m', 'never')), abortRes, true, 'm', { signal: controller.signal })
  assert.equal(aborted.clientAborted, true)
  assert.equal(aborted.errorKind, 'client_aborted')
  assert.equal(abortRes.chunks.length, 0)
  assert.equal(abortRes.headersSent, false)
})

function sseResponse(model, text) {
  return sse(textFrames(model, text))
}

function fakeProvider(handler) {
  return {
    id: 'raccoon', displayName: 'raccoon', modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: 'm-1', name: 'm-1', object: 'model', supportsReasoning: true }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup(providerChat, combos = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-responses-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  if (combos !== null) fs.writeFileSync(path.join(dir, 'combos.json'), JSON.stringify({ combos }))
  const entry = toAccountEntry(
    { access_token: 'tok-0', refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: '号0', user_id: 'uid-0' },
    { nickname: '号0', provider: 'raccoon' },
  )
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const channelStore = new ChannelStore(dir)
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 0, wecomWebhookUrl: '',
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't-r', name: 't-r' })
  __clearProviders()
  registerProvider(fakeProvider(providerChat))
  const srv = createServer({
    config, pool, store, usageDb, channelStore,
    comboStore: combos === null ? null : new ComboStore(path.join(dir, 'combos.json')),
    log: () => {},
  })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, key, usageDb, close }
}

function postResponses(base, key, body) {
  return fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('043 路由端到端：Bearer 鉴权 + 非流式 Responses 对象 + 模型内部转为 system', async () => {
  const seen = []
  const ctx = await setup(async (cred, body) => {
    seen.push(body)
    return sseResponse(body.model, 'pong')
  })
  try {
    const response = await postResponses(ctx.base, ctx.key, {
      model: 'm-1', instructions: 'rule', stream: false,
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ping' }] },
      ],
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.object, 'response')
    assert.equal(payload.status, 'completed')
    assert.equal(payload.output_text, 'pong')
    assert.equal(seen.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(seen[0].messages)), [
      { role: 'system', content: 'rule' },
      { role: 'system', content: 'dev' },
      { role: 'user', content: 'ping' },
    ])
    assert.equal(seen[0].reasoning_effort, 'medium')
    assert.equal(seen[0].model, 'm-1')
  } finally {
    await ctx.close()
  }
})

test('043 路由端到端：流式 SSE、非法缺 input 400、无 Key 401', async () => {
  const ctx = await setup(async (cred, body) => sseResponse(body.model, 'stream-ok'))
  try {
    const response = await postResponses(ctx.base, ctx.key, { model: 'm-1', input: 'hi', stream: true })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const events = parseSse(await response.text())
    assert.equal(events[0].event, 'response.created')
    assert.equal(events.at(-1).event, 'response.completed')
    assert.equal(events.at(-1).data.response.output_text, 'stream-ok')
    assert.deepEqual(events.map(e => e.data.sequence_number), events.map((_, i) => i))

    const bad = await postResponses(ctx.base, ctx.key, { model: 'm-1' })
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error.type, 'invalid_request_error')
    assert.equal(listRecent(ctx.usageDb, { limit: 10 }).length, 0, '非法请求不能写用量')

    const unauthorized = await fetch(`${ctx.base}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-1', input: 'hi' }),
    })
    assert.equal(unauthorized.status, 401)
  } finally {
    await ctx.close()
  }
})

test('043 路由端到端：combo 组合路由同样返回 Responses 形状', async () => {
  const seen = []
  const ctx = await setup(async (cred, body) => {
    seen.push(body)
    return sseResponse(body.model, 'combo-ok')
  }, [{ name: 'c1', members: [{ provider: 'raccoon', model: 'm-1', weight: 1 }] }])
  try {
    const response = await postResponses(ctx.base, ctx.key, { model: 'combo/c1', input: 'hi' })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.object, 'response')
    assert.equal(payload.model, 'm-1')
    assert.equal(payload.status, 'completed')
    assert.equal(payload.output_text, 'combo-ok')
    assert.equal(seen[0].model, 'm-1')
  } finally {
    await ctx.close()
  }
})

test('043 路由端到端：客户端断开按 client_aborted/499 记账，不写 error 用量', async () => {
  let entered = false
  const ctx = await setup(async (cred, body, opts) => {
    entered = true
    await new Promise((resolve, reject) => {
      const abort = () => {
        const error = new Error('client aborted')
        error.name = 'AbortError'
        reject(error)
      }
      if (opts?.signal?.aborted) abort()
      else opts?.signal?.addEventListener('abort', abort, { once: true })
    })
  })
  try {
    const controller = new AbortController()
    const pending = fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-1', input: 'hi', stream: true }),
      signal: controller.signal,
    }).catch(() => null)
    const startedAt = Date.now()
    while (!entered && Date.now() - startedAt < 2000) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(entered, true)
    controller.abort()
    await pending
    let row = null
    const deadline = Date.now() + 2000
    while (row === null && Date.now() < deadline) {
      row = listRecent(ctx.usageDb, { limit: 10 }).find(item => item.errorKind === 'client_aborted') ?? null
      if (row === null) await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(row, '应写一条 client_aborted 用量记录')
    assert.equal(Number(row.status), 499)
    assert.equal(row.ok, true)
  } finally {
    await ctx.close()
  }
})
