/**
 * 上游 SSE reader 的读块竞速：首字/分块超时与客户端 abort 都要能立刻打断等待。
 */
export async function readSseChunk(reader, ms, code, signal = null) {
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
