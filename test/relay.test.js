/**
 * 022/P0 前置直测：relay（SSE 透传 / 非流式折叠 / 帧内错误 / 首帧排队 / 空闲超时）。
 * 只测 relay 本身，不经过 server 路由。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { relay } from '../src/chat/relay.js'
import { UpstreamError } from '../src/upstream.js'

const encoder = new TextEncoder()

function sse(frames, { delays = [], status = 200 } = {}) {
  let i = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= frames.length) { controller.close(); return }
      const delay = delays[Math.min(i, delays.length - 1)] ?? 0
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      controller.enqueue(encoder.encode(frames[i].endsWith('\n\n') ? frames[i] : frames[i] + '\n\n'))
      i += 1
    },
  })
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } })
}

function frame(obj) {
  return 'data: ' + JSON.stringify(obj)
}

function okFrames(model, text) {
  return [
    frame({ id: 'c1', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
    frame({ id: 'c1', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    'data: [DONE]',
  ]
}

function fakeRes() {
  const res = {
    headersSent: false, writableEnded: false, statusCode: 0, headers: {},
    chunks: [],
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}); this.headersSent = true },
    setHeader(k, v) { this.headers[k] = v },
    write(chunk) { this.chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); this.writableEnded = true },
  }
  res.body = () => res.chunks.join('')
  return res
}

test('relay 流式：逐帧透传、补齐 [DONE]、返回 usage 与 ttftMs', async () => {
  const res = fakeRes()
  const out = await relay(sse(okFrames('m1', 'hello')), res, true, 'm1', { startedAt: Date.now() - 5 })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  assert.match(res.body(), /hello/)
  assert.match(res.body(), /\[DONE\]/)
  assert.equal(out.ok, true)
  assert.equal(out.promptTokens, 3)
  assert.equal(out.completionTokens, 2)
  assert.equal(Number.isInteger(out.ttftMs), true)
  assert.ok(out.ttftMs >= 0)
  assert.equal(out.errorKind, null)
})

test('relay 流式：帧内错误写 error 帧且不补 [DONE]，errorKind=stream_interrupted', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: 'half' }, finish_reason: null }] }),
    frame({ code: 6004, msg: 'rate limited', resetAt: Math.floor(Date.now() / 1000) + 60 }),
  ]
  const out = await relay(sse(frames), res, true, 'm1', {})
  assert.equal(out.ok, false)
  assert.equal(out.errorKind, 'stream_interrupted')
  assert.match(res.body(), /"error"/)
  assert.doesNotMatch(res.body(), /\[DONE\]/)
})

test('relay 流式：首帧排队帧抛 queued 错误且未写响应头', async () => {
  const res = fakeRes()
  const queued = { code: 10605, msg: 'queued', data: { isQueued: true, serviceAvailable: false, retry_after_ms: 1500 } }
  await assert.rejects(
    () => relay(sse([frame(queued)]), res, true, 'm1', {}),
    error => error instanceof UpstreamError && error.kind === 'queued' && error.retryAfterMs === 1500,
  )
  assert.equal(res.headersSent, false)
})

test('relay 流式：首字超时写 first_token_timeout 帧，不伪造 [DONE]', async () => {
  const res = fakeRes()
  const out = await relay(sse(okFrames('m1', 'late'), { delays: [60] }), res, true, 'm1', { startedAt: Date.now(), firstTokenTimeoutMs: 10 })
  assert.equal(out.ok, false)
  assert.equal(out.errorKind, 'first_token_timeout')
  assert.match(res.body(), /first_token_timeout/)
  assert.doesNotMatch(res.body(), /\[DONE\]/)
})

test('relay 非流式：折叠 reasoning_content 与 tool_calls，返回 usage 与 ttftMs', async () => {
  const res = fakeRes()
  const frames = [
    frame({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { reasoning_content: 'think', content: 'hi', tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'fn', arguments: '{"a"' } }] }, finish_reason: null }] }),
    frame({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 1, prompt_cache_hit_tokens: 2 } }),
    'data: [DONE]',
  ]
  const out = await relay(sse(frames), res, false, 'm1', { startedAt: Date.now() })
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body())
  assert.equal(payload.object, 'chat.completion')
  assert.equal(payload.choices[0].message.content, 'hi')
  assert.equal(payload.choices[0].message.reasoning_content, 'think')
  assert.equal(payload.choices[0].message.tool_calls[0].function.arguments, '{"a":1}')
  assert.equal(payload.choices[0].finish_reason, 'tool_calls')
  assert.equal(out.ok, true)
  assert.equal(out.promptTokens, 4)
  assert.equal(out.cacheHitTokens, 2)
  assert.ok(out.ttftMs >= 0)
})

test('relay 非流式：空闲超时抛 502 UpstreamError(kind=chunk_timeout)', async () => {
  const res = fakeRes()
  const stream = sse(okFrames('m1', 'x'), { delays: [0, 60, 60] })
  await assert.rejects(
    () => relay(stream, res, false, 'm1', { startedAt: Date.now(), firstTokenTimeoutMs: 50, chunkTimeoutMs: 15 }),
    error => error instanceof UpstreamError && error.kind === 'chunk_timeout' && error.status === 502 && error.retryable === false,
  )
})

// ── 036：客户端主动断开（signal abort）不是上游失败 ──────────────

test('036 流式：客户端读到一半 abort → clientAborted、不写 error 帧也不补 [DONE]、不抛', async () => {
  const res = fakeRes()
  const controller = new AbortController()
  const pending = relay(sse(okFrames('m1', 'hello'), { delays: [0, 40, 40] }), res, true, 'm1', {
    startedAt: Date.now(),
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 15)
  const out = await pending
  assert.equal(out.clientAborted, true)
  assert.equal(out.ok, true)
  assert.equal(out.errorKind, 'client_aborted')
  assert.doesNotMatch(res.body(), /\[DONE\]/)
  assert.doesNotMatch(res.body(), /"error"/)
  assert.equal(res.writableEnded, false, '客户端已断开，不再 end 响应')
  assert.equal(res.statusCode, 200)
})

test('036 流式：首帧前 abort → clientAborted、不写响应头、不抛', async () => {
  const res = fakeRes()
  const controller = new AbortController()
  const pending = relay(sse(okFrames('m1', 'late'), { delays: [200, 0, 0] }), res, true, 'm1', {
    startedAt: Date.now(),
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 15)
  const out = await pending
  assert.equal(out.clientAborted, true)
  assert.equal(out.ok, true)
  assert.equal(out.errorKind, 'client_aborted')
  assert.equal(res.headersSent, false)
  assert.equal(res.writableEnded, false)
  assert.equal(res.body(), '')
})


test('046 relay 流式：收到 [DONE] 后客户端立刻断开（signal.aborted），仍按正常完结记账，不记 client_aborted', async () => {
  const controller = new AbortController()
  const res = fakeRes()
  const origWrite = res.write.bind(res)
  res.write = (chunk) => {
    const ok = origWrite(chunk)
    // 模拟客户端看到 [DONE] 就抢在服务端 res.end() 前关闭连接
    if (String(chunk).includes('[DONE]')) controller.abort()
    return ok
  }
  const out = await relay(sse(okFrames('m1', 'complete')), res, true, 'm1', {
    startedAt: Date.now() - 5,
    signal: controller.signal,
  })
  assert.equal(out.ok, true)
  assert.equal(out.clientAborted, undefined)
  assert.equal(out.errorKind, null)
  assert.equal(out.promptTokens, 3)
  assert.equal(out.completionTokens, 2)
})

test('046 relay 流式：未收到 [DONE] 时客户端断开，仍记 client_aborted', async () => {
  const controller = new AbortController()
  const res = fakeRes()
  const origWrite = res.write.bind(res)
  res.write = (chunk) => {
    const ok = origWrite(chunk)
    controller.abort()
    return ok
  }
  const out = await relay(sse(okFrames('m1', 'half'), { delays: [0, 30, 30] }), res, true, 'm1', {
    startedAt: Date.now() - 5,
    signal: controller.signal,
  })
  assert.equal(out.ok, true)
  assert.equal(out.clientAborted, true)
  assert.equal(out.errorKind, 'client_aborted')
})
