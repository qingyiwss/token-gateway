import { corsHeaders, json } from '../shared/http.js'

/** 019：排队耗尽时 429 Retry-After 的缺省秒数（上游未给 retry-after 时用）。 */
export const QUEUE_DEFAULT_RETRY_AFTER_MS = 1_000

/**
 * 把一次失败摊平成 usage 的 error_code / error_message 两列。
 *
 * `code` 优先于 `status`：上游业务码（如 200109 / 10605）比 HTTP 状态更能说明
 * 问题，而 status 在网关侧错误里往往是凭空定的。两者都没有时留空，不编造。
 * 清洗（打码 / 截断）在 usage 层做，这里只负责取值。
 */
export function errorFieldsOf(error) {
  if (error === null || error === undefined) return { errorCode: null, errorMessage: null }
  const code = error.code ?? error.status ?? null
  return {
    errorCode: code === null || code === undefined ? null : String(code),
    errorMessage: error.message === null || error.message === undefined ? null : String(error.message),
  }
}

/** 018：所有可用账号都在并发上限上，等待槽位超时。429 + Retry-After，不返回 no_account。 */
export function capacityLimited(res, settings, model) {
  const queueMs = Number(settings?.raccoonQueueTimeoutMs)
  const retryAfterSec = Math.max(1, Math.ceil((Number.isFinite(queueMs) && queueMs > 0 ? queueMs : 30_000) / 1000))
  const payload = {
    error: {
      message: `模型 ${model} 当前所有账号都在处理中（并发已满），请 ${retryAfterSec} 秒后重试`,
      type: 'rate_limit_error',
      code: 'rate_limited',
    },
  }
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(429, {
    'content-type': 'application/json; charset=utf-8',
    'retry-after': String(retryAfterSec),
    ...corsHeaders(),
  })
  res.end(JSON.stringify(payload))
}

/** 429「全部限流」的人话说明。响应体与 usage 的 error_message 共用同一份文本。 */
export function rateLimitedMessage(model, summary) {
  const resetAt = summary?.resetAt ?? null
  const count = summary?.count ?? 0
  return resetAt === null
    ? `模型 ${model} 当前没有可用账号（均在限流或冷却中），请稍后重试`
    : `模型 ${model} 的 ${count} 个启用账号均在限流中，` +
      `最早 ${new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 解禁`
}

/** 429「账号均不可用」的人话说明（024）。响应体与 usage 的 error_message 共用。 */
export function unavailableMessage(model, summary) {
  const resetAt = summary?.resetAt ?? null
  const reason = summary?.reason ?? 'no_account'
  const reasonText = {
    channel_tripped: '渠道已熔断',
    account_restricted: '账号被上游风控受限',
    quota: '账号额度已耗尽',
    rate_limited: '账号均在限流中',
    throttled: '账号均处于节流冷却',
    relogin_cooldown: '账号需重新登录',
    no_account: '没有可用账号',
  }[reason] ?? '暂无可用账号'
  const scopeText = summary?.provider ? `渠道 ${summary.provider} 的 ` : ''
  const countText = Number(summary?.count) > 0 ? `${summary.count} 个账号` : ''
  // 036：200114 账号级永久限制 → 该号已停用、渠道永久熔断，人工到管理台启用账号并解除熔断后才恢复。
  // 036：无 resetAt 的熔断/受限（channel_tripped 永久熔断或 account_restricted）都要人工到管理台处理，
  // 不能写「恢复时间未知，请稍后重试」——那会让人以为等一会儿就好了。
  const needsManual = resetAt === null && (reason === 'channel_tripped' || reason === 'account_restricted')
  const whenText = resetAt === null
    ? (needsManual ? '需到管理台手动启用账号并解除渠道熔断后恢复' : '恢复时间未知，请稍后重试或到管理台检查')
    : `最早 ${new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 恢复`
  const codeText = summary?.errorCode ? `（错误码 ${summary.errorCode}）` : ''
  return `模型 ${model} 当前无可用账号：${scopeText}${countText}${reasonText}${codeText}，${whenText}`
}

/** 统一 429 响应：一定带 reset_at，让调用方能决定何时重试。 */
export function rateLimited(res, model, summary) {
  const resetAt = summary?.resetAt ?? null
  const message = rateLimitedMessage(model, summary)
  json(res, 429, {
    error: {
      message,
      type: 'rate_limit_error',
      code: 'rate_limited',
      ...(resetAt === null ? {} : { reset_at: new Date(resetAt).toISOString() }),
    },
  })
}

/**
 * 024：所有账号都不可用（渠道熔断 / 风控受限 / 模型限流 / 节流 / 重新登录冷却）时
 * 的 429 出口。带 Retry-After、reset_at 与 reason，消息点明渠道与最早恢复时刻。
 */
export function unavailable(res, model, summary) {
  const resetAt = summary?.resetAt ?? null
  const reason = summary?.reason ?? 'no_account'
  const resetMs = resetAt === null ? null : Math.max(1, resetAt - Date.now())
  const retryAfterSec = resetMs === null ? null : Math.max(1, Math.ceil(resetMs / 1000))
  const message = unavailableMessage(model, summary)
  if (res.headersSent) { res.end(); return }
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    ...corsHeaders(),
  }
  if (retryAfterSec !== null) headers['retry-after'] = String(retryAfterSec)
  res.writeHead(429, headers)
  res.end(JSON.stringify({
    error: {
      message,
      type: 'rate_limit_error',
      code: 'rate_limited',
      reason,
      ...(summary?.provider ? { provider: summary.provider } : {}),
      ...(resetAt === null ? {} : { reset_at: new Date(resetAt).toISOString() }),
    },
  }))
}

/** 034：上游容量紧张（14003）原地重试用尽 → 429 + Retry-After: 10。 */
export function capacityTight(res, model) {
  if (!res.headersSent) {
    res.writeHead(429, {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': '10',
      ...corsHeaders(),
    })
  }
  res.end(JSON.stringify({
    error: {
      message: `模型 ${model} 上游容量紧张（14003），请 10 秒后重试`,
      type: 'rate_limit_error',
      code: 'upstream_capacity',
    },
  }))
}

/** 019：排队重试用尽仍在上游排队，回 429 + Retry-After。 */
export function queuedExhausted(res, model, lastError) {
  const retryAfterSec = Math.max(1, Math.ceil((Number(lastError?.retryAfterMs) || QUEUE_DEFAULT_RETRY_AFTER_MS) / 1000))
  if (!res.headersSent) {
    res.writeHead(429, {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': String(retryAfterSec),
      ...corsHeaders(),
    })
  }
  res.end(JSON.stringify({
    error: {
      message: `模型 ${model} 上游繁忙排队中，请 ${retryAfterSec} 秒后重试`,
      type: 'rate_limit_error',
      code: 'rate_limited',
    },
  }))
}
