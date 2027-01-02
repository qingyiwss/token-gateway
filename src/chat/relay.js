/**
 * 对外 OpenAI 兼容调用的纯工具：SSE 转发与 in-band 错误识别。
 *
 * 只依赖 shared/http.js / upstream.js / raccoon.js，不碰 pool / store，可单独测。
 */

import { UpstreamError } from '../upstream.js'
import { parseQueuedError, queuedDelayMs, QUEUE_BUSINESS_CODE } from '../providers/raccoon.js'
import { corsHeaders, isClientAbort, json } from '../shared/http.js'
import { absorbUsage } from './usage-sink.js'

export { absorbUsage }

/** 019：把 in-band/JSON 错误体里的排队信息转成可重试的 queued 错误。 */
export function queuedErrorFrom(value, status) {
  const parsed = parseQueuedError(value)
  if (parsed === null) return null
  const error = new UpstreamError('上游排队中', {
    status: status ?? 429,
    code: QUEUE_BUSINESS_CODE,
    kind: 'queued',
    retryable: true,
  })
  error.queued = true
  error.retryAfterMs = queuedDelayMs(parsed)
  return error
}

/** 从一坨 SSE 文本里找 in-band 错误帧。 */
function detectInbandError(text) {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (payload === '' || payload === '[DONE]') continue
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    const found = inbandOfObject(chunk)
    if (found !== null) return found
  }
  return null
}

/**
 * 判断一个 SSE 帧/JSON 对象是不是「伪装成正常响应的错误」。
 *
 * 已知形态：`{code: 6004, msg: '...', resetAt: <unix秒>}`（限流）、
 * `{error: {message, code}}`（通用错误）。正常帧一定带 `choices`，所以
 * 只要没有 choices 又有 code/error，就按错误处理。
 */
export function inbandOfObject(chunk) {
  if (chunk === null || typeof chunk !== 'object') return null
  if (Array.isArray(chunk.choices) && chunk.choices.length > 0) return null
  const hasError = chunk.error !== undefined && chunk.error !== null
  const code = Number(chunk.code ?? chunk.error?.code ?? 0)
  if (!hasError && !(Number.isFinite(code) && code !== 0)) return null

  const message = String(
    chunk.msg ?? chunk.message ?? chunk.error?.message ?? `上游返回错误 code=${code || '?'}`,
  )
  let resetAtMs = null
  const raw = Number(chunk.resetAt ?? chunk.extra?.resetAt ?? 0)
  if (Number.isFinite(raw) && raw > 0) resetAtMs = raw > 1e12 ? raw : raw * 1000
  return { message, code: Number.isFinite(code) ? code : 0, resetAtMs }
}

/**
 * 把上游 SSE 转成调用方要的形态。
 *
 * 流式：逐帧透传（只补 `[DONE]`，因为有些客户端认这个）。
 * 非流式：把 SSE 累积成一个 chat.completion 对象再回，
 * 顺带把 `reasoning_content` 折进 message，避免思考内容丢失。
 */
export async function relay(response, res, wantsStream, model, opts = {}) {
    const firstTokenTimeoutMs = Number(opts.firstTokenTimeoutMs) > 0 ? Number(opts.firstTokenTimeoutMs) : 0
    const chunkTimeoutMs = Number(opts.chunkTimeoutMs) > 0 ? Number(opts.chunkTimeoutMs) : 0
    const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now()
    // 036：客户端主动断开（abortSignalOf 在 res.close 时 abort）→ 记 client_aborted，
    // 不再当成上游失败（旧实现会把 AbortError 记成 502 upstream_error）。
    const signal = opts.signal ?? null
    const clientAborted = () => signal?.aborted === true
    const abortedOutcome = (error) => ({
      ok: true,
      promptTokens: 0,
      completionTokens: 0,
      cacheHitTokens: 0,
      credit: 0,
      ttftMs: null,
      clientAborted: true,
      errorKind: 'client_aborted',
      errorMessage: String(error?.message ?? 'client aborted'),
    })
    const readChunk = async (reader, ms, code) => {
      let timer = null
      let onAbort = null
      try {
        return await Promise.race([
          reader.read(),
          ...(ms > 0 ? [new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(code === 'first_token_timeout' ? '上游首字超时' : '上游流式分块空闲超时')
              error.code = code
              reject(error)
            }, ms)
          })] : []),
          // 036：客户端断开时 reader.read() 不一定马上 reject（上游还没发块时），
          // 用 abort 事件立刻结束等待，避免白等到首字/分块超时。
          // 没配超时（ms<=0）时也要竞速 abort，否则默认配置下 abort 根本不会被打断。
          ...(signal === null ? [] : [new Promise((_, reject) => {
            onAbort = () => {
              const error = new Error('客户端已断开')
              error.code = 'client_aborted'
              reject(error)
            }
            if (signal.aborted) onAbort()
            else signal.addEventListener('abort', onAbort, { once: true })
          })]),
        ])
      } finally {
        if (timer !== null) clearTimeout(timer)
        if (onAbort !== null && signal !== null) signal.removeEventListener('abort', onAbort)
      }
    }
    if (wantsStream) {
      let headersWritten = false
      let abortedBeforeHeaders = false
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
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let sawDone = false
      let failed = null
      let ttftMs = null
      let first = true
      // 流式是逐块透传，但用量统计仍要拿到——边转边从帧里摘 usage。
      // 上游在最后一帧给 usage（含 credit），提早返回就统计不到。
      let frameBuffer = ''
      const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
      let clientAbortedFlag = false
      // 036：客户端断开的统一收尾（取消 reader、保留已摘到的 usage）。
      const abortedStreamOut = async (error) => {
        await reader.cancel().catch(() => {})
        return { ...abortedOutcome(error), ...captured, ttftMs }
      }
      try {
        for (;;) {
          let chunkResult
          const timeoutCode = first ? 'first_token_timeout' : 'chunk_timeout'
          const timeoutMs = first ? firstTokenTimeoutMs : chunkTimeoutMs
          try {
            chunkResult = await readChunk(reader, timeoutMs, timeoutCode)
          } catch (readError) {
            if (isClientAbort(signal, readError)) {
              clientAbortedFlag = true
              await reader.cancel().catch(() => {})
              break
            }
            if (readError?.code === 'first_token_timeout' || readError?.code === 'chunk_timeout') {
              failed = { message: readError.message, code: readError.code }
              await reader.cancel().catch(() => {})
              break
            }
            throw readError
          }
          const { done, value } = chunkResult
          if (done) break
          const text = decoder.decode(value, { stream: true })
          if (ttftMs === null && text.length > 0) ttftMs = Math.max(0, Math.round(Date.now() - startedAt))
          if (first) {
            first = false
            // 019：首帧若是排队帧，此时还未写响应头，抛给上层换号/等待重试。
            const queued = queuedErrorFrom(text.replace(/^data:\s*/gm, ''), 429)
            if (queued !== null) {
              abortedBeforeHeaders = true
              await reader.cancel().catch(() => {})
              throw queued
            }
          }
          if (text.includes('[DONE]')) sawDone = true
          // 上游可能把错误塞进 200 的正文里（灰度改协议、模板拦截都可能）。
          // 帧内错误必须让下游看见，不能当成正常内容流过去。
          const inband = detectInbandError(text)
          if (inband !== null && failed === null) failed = inband
          ensureHeaders()

          // 摘 usage（不改变转发的字节）
          frameBuffer += text
          const lines = frameBuffer.split('\n')
          frameBuffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const payload = line.slice(6).trim()
            if (payload === '' || payload === '[DONE]') continue
            try {
              const chunk = JSON.parse(payload)
              if (chunk.usage) absorbUsage(captured, chunk.usage)
            } catch {
              /* 非 JSON 帧忽略 */
            }
          }

          if (!res.writableEnded) res.write(text)
        }
      } catch (error) {
        if (abortedBeforeHeaders) throw error
        // 036：客户端主动断开不是上游失败——直接按 client_aborted 收尾。
        if (isClientAbort(signal, error)) {
          clientAbortedFlag = true
          return await abortedStreamOut(error)
        }
        const isTimeout = error?.code === 'first_token_timeout' || error?.code === 'chunk_timeout' || failed !== null && (failed.code === 'first_token_timeout' || failed.code === 'chunk_timeout')
        if (!isTimeout) failed = failed ?? { message: String(error?.message ?? error), code: 'stream_interrupted' }
        throw error
      } finally {
        // ⚠️ 流被中途掐断时**不许**补 `[DONE]`。
        // 旧实现无条件补，于是「上游挂了、内容只出了一半」在下游看起来是一次
        // 完整成功的回复 —— 对 agent 来说半截代码比报错危险得多。
        // 036：客户端已断开时也不能再往下游写（连接没了），也不写 error 帧。
        if (!abortedBeforeHeaders && !res.writableEnded && !clientAbortedFlag) {
          ensureHeaders()
          if (failed !== null && !sawDone) {
            // 明确告知失败，而不是伪造正常结束。
            res.write(`data: ${JSON.stringify({ error: { message: failed.message, code: failed.code ?? 'stream_error', type: 'upstream_error' } })}\n\n`)
          } else if (!sawDone) {
            res.write('data: [DONE]\n\n')
          }
          res.end()
        }
      }
      // 036：客户端在两次读之间断开（例如正在写上一块时对端关闭），循环正常 break 也会到这里。
      if (clientAbortedFlag || clientAborted()) {
        return await abortedStreamOut(null)
      }
      const timedOut = failed !== null && (failed.code === 'first_token_timeout' || failed.code === 'chunk_timeout')
      const ok = failed === null || sawDone
      return {
        ok,
        ...captured,
        ttftMs,
        errorKind: ok ? null : (timedOut ? failed.code : 'stream_interrupted'),
        // 流中断的原因写进用量记录（028 之后），否则只剩一个 error_kind。
        errorMessage: ok ? null : (failed?.message ?? null),
      }
    }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let reasoning = ''
  let usage = null
  let finishReason = null
  const toolCalls = new Map()

  let ttftMs = null
  let first = true
  // 036：客户端断开的统一收尾（取消 reader + 保留已摘到的 usage）。
  const abortOut = async (error) => {
    await reader.cancel().catch(() => {})
    const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
    if (usage !== null) absorbUsage(captured, usage)
    return { ...abortedOutcome(error), ...captured, ttftMs }
  }
  try {
    for (;;) {
    const timeoutCode = first ? 'first_token_timeout' : 'chunk_timeout'
    const timeoutMs = first ? firstTokenTimeoutMs : chunkTimeoutMs
    let chunkResult
    try {
      chunkResult = await readChunk(reader, timeoutMs, timeoutCode)
    } catch (readError) {
      // 036：客户端主动断开 → client_aborted（不写 json，不当成 502）。
      if (isClientAbort(signal, readError)) {
        return await abortOut(readError)
      }
      if (readError?.code === 'first_token_timeout' || readError?.code === 'chunk_timeout') {
        await reader.cancel().catch(() => {})
        throw new UpstreamError(readError.message, { status: 502, kind: readError.code, retryable: false })
      }
      throw readError
    }
    const { done, value } = chunkResult
    if (done) break
    const text = decoder.decode(value, { stream: true })
    if (ttftMs === null && text.length > 0) ttftMs = Math.max(0, Math.round(Date.now() - startedAt))
    first = false
    buffer += text
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const payload = line.slice(6).trim()
      if (payload === '' || payload === '[DONE]') continue
      let chunk
      try {
        chunk = JSON.parse(payload)
      } catch {
        continue
      }
      if (chunk.usage !== undefined && chunk.usage !== null) usage = chunk.usage
      // 帧内错误：上游可能用 200 回一个 `{code:6004,...}` 或 `{error:{...}}`，
      // 直接折叠会变成一个「finish_reason: stop 的空回复」——静默错误最难查。
      const inband = inbandOfObject(chunk)
      if (inband !== null) {
        const queued = inband.code === QUEUE_BUSINESS_CODE ? queuedErrorFrom(chunk, 429) : null
        if (queued !== null) throw queued
        throw new UpstreamError(inband.message, {
          status: 429,
          code: inband.code,
          kind: inband.code === 6004 ? 'rate_limited' : 'server',
          retryable: true,
          resetAtMs: inband.resetAtMs ?? Date.now() + 3600_000,
        })
      }
      const choice = chunk.choices?.[0]
      if (choice === undefined) continue
      const delta = choice.delta ?? {}
      if (typeof delta.content === 'string') content += delta.content
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const index = Number(call.index ?? 0)
          const existing = toolCalls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (typeof call.id === 'string' && call.id !== '') existing.id = call.id
          if (typeof call.function?.name === 'string') existing.function.name += call.function.name
          if (typeof call.function?.arguments === 'string') existing.function.arguments += call.function.arguments
          toolCalls.set(index, existing)
        }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason
      }
    }
    }
  } catch (error) {
    // 036：非流式读块中途被客户端断开。
    if (isClientAbort(signal, error)) {
      return await abortOut(error)
    }
    throw error
  }
  if (clientAborted()) {
    return await abortOut(null)
  }

  const message = { role: 'assistant', content }
  if (reasoning !== '') message.reasoning_content = reasoning
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
    if (content === '') message.content = null
  }

  json(res, 200, {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason ?? 'stop' }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })

  const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
  if (usage !== null) absorbUsage(captured, usage)
  return { ok: true, ...captured, ttftMs }
}
