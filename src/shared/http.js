/** 跨模块共用的响应工具：错误响应与管理接口共用同一份 CORS 与 JSON 头部。 */

export function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-admin-key',
  }
}

export function json(res, status, payload) {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders() })
  res.end(JSON.stringify(payload))
}

export function openAiError(res, status, code, message) {
  json(res, status, { error: { message, type: code, code } })
}

export async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    // 图片 base64 可能很大，给到 64MB；再大就拒绝，避免把内存吃穿。
    if (size > 64 * 1024 * 1024) return null
    chunks.push(chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 调用方断开时中止上游请求，别让上游继续烧积分。
 *
 * ⚠️ 必须监听 **res**，不是 req。`handleChat` 之前已经 readJson(req) 把请求体
 * 读完，`req` 的 close 早已触发、`readableEnded` 恒为 true，所以用
 * `req.once('close')` + `!req.readableEnded` 守卫的写法**永远不成立**——
 * 客户端走了，上游照样生成全额计费。正确信号是响应的 close 且未正常写完。
 */
export function abortSignalOf(req, res) {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  return controller.signal
}

/**
 * 036：这个错误是不是「客户端主动断开」造成的，而不是上游失败。
 * 上游自己的错误都带 kind（restricted / rate_limited / transport …），只有
 * abort 出来的裸 DOMException（name='AbortError'，code=20）没有 kind。
 */
export function isClientAbort(signal, error) {
  if (error !== null && error !== undefined && error.kind !== undefined && error.kind !== 'client_aborted') return false
  return signal?.aborted === true
    || error?.name === 'AbortError'
    || error?.cause?.name === 'AbortError'
    || error?.code === 'client_aborted'
    || error?.code === 'ABORT_ERR'
}

export function bearerOf(req) {
  const header = String(req.headers.authorization ?? '')
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return String(req.headers['x-api-key'] ?? '')
}

/** 019：可被 AbortSignal 中断的等待。 */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (!(ms > 0)) { resolve(); return }
    let timer = null
    const done = () => {
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done, { once: true })
  })
}
