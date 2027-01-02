/**
 * CodeArts（华为云码道）对话：请求体构造、发送、错误分类。
 *
 * 请求体按 IDE 抓包对齐（2026-10-30 参考实现笔记）：顶层键集固定 11 个，
 * 不往上游带调用方的任意字段。发送前签名（sign.js），客户端身份头另加
 * （fingerprint.js，不参与签名）。
 */

import { signRequest } from './sign.js'
import { clientHeaders } from './fingerprint.js'
import { accountIdFor } from './identity.js'
import { UpstreamError } from '../../upstream.js'
import { NO_THINKING, reasoningLevelsOf } from './reasoning.js'

export const SNAP_HOST = 'snap-access.cn-north-4.myhuaweicloud.com'
export const CHAT_PATH = '/api/v2/chat/completions'

/** 默认输出预算（IDE 抓包恒 32000）；上界 65536——不能把上界压到 32000，
 *  那会静默削掉调用方明确要求的长输出。 */
export const DEFAULT_MAX_TOKENS = 32_000
export const MAX_MAX_TOKENS = 65_536

export const REQUEST_TIMEOUT_MS = 180_000

export class CodeartsError extends UpstreamError {
  constructor(message, { status = 0, code = 0, kind = 'unknown', retryable = false, resetAtMs = null, rawBody = '' } = {}) {
    super(message, { status, code, kind, retryable, resetAtMs })
    this.name = 'CodeartsError'
    this.rawBody = rawBody
  }
}

/** 精确业务码 + 数字边界：`TM.00000001` 不能命中 `TM.000000011`。 */
export function hasBusinessCode(text, code) {
  if (typeof text !== 'string' || text === '') return false
  return new RegExp(`${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`).test(text)
}

function parseJson(text) {
  try {
    const body = JSON.parse(text)
    return body !== null && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/**
 * 把上游错误响应归类为 UpstreamError（带 retryable）。
 *
 * 契约（plan 3.6）：
 *  TM.00000001  → risk          不可重试（WAF 按 UA 拒发，换号也没用）
 *  TM.00001041  → concurrency   可重试（账号级并发 ≤3，换号或稍候）
 *  TM.000010051 → no_entitlement 不可重试（模型未在该租户开通）
 *  401/403      → auth          不可重试
 *  429          → rate          可重试（解析 resetAtMs）
 *  ≥500         → upstream      可重试
 *  其它 4xx     → bad_request   不可重试
 *  0            → transport     可重试（网络层）
 */
export function classifyCodeartsError(status, bodyText) {
  const text = String(bodyText ?? '')
  const body = parseJson(text)
  const message = String(
    body?.error_msg ?? body?.message ?? body?.error_description ?? body?.error ?? (text.slice(0, 200) || `HTTP ${status}`),
  )
  const httpStatus = Number(status) || 0

  if (hasBusinessCode(text, 'TM.00000001')) {
    return new CodeartsError(message, { status: httpStatus, code: 'TM.00000001', kind: 'risk', retryable: false, rawBody: text.slice(0, 1000) })
  }
  if (hasBusinessCode(text, 'TM.00001041')) {
    return new CodeartsError(message, { status: httpStatus, code: 'TM.00001041', kind: 'concurrency', retryable: true, rawBody: text.slice(0, 1000) })
  }
  if (hasBusinessCode(text, 'TM.000010051')) {
    return new CodeartsError(message, { status: httpStatus, code: 'TM.000010051', kind: 'no_entitlement', retryable: false, rawBody: text.slice(0, 1000) })
  }
  if (httpStatus === 0) {
    return new CodeartsError(message, { status: 0, kind: 'transport', retryable: true, rawBody: text.slice(0, 1000) })
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return new CodeartsError(message, { status: httpStatus, kind: 'auth', retryable: false, rawBody: text.slice(0, 1000) })
  }
  if (httpStatus === 429) {
    const raw = body?.resetAt ?? body?.reset_at ?? body?.reset
    const seconds = Number(raw)
    const resetAtMs = Number.isFinite(seconds) && seconds > 0
      ? (seconds > 1e12 ? seconds : seconds * 1000)
      : null
    return new CodeartsError(message, { status: httpStatus, kind: 'rate', retryable: true, resetAtMs, rawBody: text.slice(0, 1000) })
  }
  if (httpStatus >= 500) {
    return new CodeartsError(message, { status: httpStatus, kind: 'upstream', retryable: true, rawBody: text.slice(0, 1000) })
  }
  return new CodeartsError(message, { status: httpStatus, kind: 'bad_request', retryable: false, rawBody: text.slice(0, 1000) })
}

/** 最后一条真正的用户发言的纯文本。取不到返回空串（调用方省略该键）。 */
export function lastUserPrompt(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') {
      const trimmed = content.trim()
      if (trimmed !== '') return trimmed
      continue
    }
    if (Array.isArray(content)) {
      const texts = content
        .filter(part => part !== null && typeof part === 'object' && (part.type === 'text' || part.type === 'input_text'))
        .map(part => String(part.text ?? ''))
        .join('')
        .trim()
      if (texts !== '') return texts
    }
  }
  return ''
}

function thinkingEnabled(body) {
  if (typeof body?.reasoning_effort === 'string') {
    const raw = body.reasoning_effort.trim().toLowerCase()
    if (raw !== '') return !['off', 'none', 'disabled'].includes(raw)
  }
  const thinking = body?.thinking
  if (typeof thinking === 'string' && thinking.trim() !== '') {
    return !['off', 'none', 'disabled'].includes(thinking.trim().toLowerCase())
  }
  if (thinking !== null && typeof thinking === 'object') {
    const type = String(thinking.type ?? '').trim().toLowerCase()
    if (type !== '') return !['disabled', 'off', 'none'].includes(type)
    if (typeof thinking.enabled === 'boolean') return thinking.enabled
  }
  if (body?.enable_thinking === true) return true
  return false
}

/**
 * 构造发给上游的请求体（白名单 11 键，缺 user_prompt 时 10 键；另按需带
 * reasoning_effort / thinking）。
 *
 * 顶层键集严格对齐 IDE 抓包：enable_thinking, max_tokens, messages, model,
 * stream, stream_options, temperature, tool_choice, tool_stream, tools,
 * user_prompt。调用方的未知字段（api_key、metadata、prompt_cache_key…）全部丢弃。
 *
 * 推理档位（出处：.tmp/ref/flashzzw-index.mjs 的 prepareChatBody）：
 * - 该模型实测接受的档位原样转发为 reasoning_effort；不接受的档位丢弃，免得上游 400。
 * - none/off/disabled 不发 reasoning_effort（单独发上游仍会思考），改发
 *   thinking: { type: "disabled" }。
 */
export function buildChatBody(body) {
  const raw = body !== null && typeof body === 'object' ? body : {}
  const out = {}

  if (Array.isArray(raw.messages)) out.messages = raw.messages
  if (typeof raw.model === 'string') out.model = raw.model
  out.stream = true
  out.stream_options = { ...(raw.stream_options !== null && typeof raw.stream_options === 'object' ? raw.stream_options : {}), include_usage: true }
  out.temperature = Number.isFinite(Number(raw.temperature)) ? Number(raw.temperature) : 0
  const maxTokens = Number(raw.max_tokens)
  out.max_tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.min(Math.floor(maxTokens), MAX_MAX_TOKENS) : DEFAULT_MAX_TOKENS
  const rawSpoken = typeof raw.reasoning_effort === 'string' ? raw.reasoning_effort.trim().toLowerCase() : ''
  // Codex 会发 minimal；华为白名单表没有这一档，不在白名单会被丢弃变成默认思考，
  // 因此先归一映射为 low 再查表（xhigh / max 等表内档位不受影响）。
  const spoken = rawSpoken === 'minimal' ? 'low' : rawSpoken
  const levels = reasoningLevelsOf(raw.model)
  const noThinking = rawSpoken !== '' && NO_THINKING.has(rawSpoken)
  let reasoningEffort = ''
  if (spoken !== '' && !noThinking && (levels.length === 0 || levels.includes(spoken))) {
    reasoningEffort = spoken
  }
  out.enable_thinking = noThinking ? false : thinkingEnabled(raw)
  if (reasoningEffort !== '') out.reasoning_effort = reasoningEffort
  if (noThinking) out.thinking = { type: 'disabled' }

  if (Array.isArray(raw.tools) && raw.tools.length > 0) {
    out.tools = raw.tools
    out.tool_choice = raw.tool_choice ?? 'auto'
    out.tool_stream = true
  }
  const prompt = lastUserPrompt(raw.messages)
  if (prompt !== '') out.user_prompt = prompt
  return out
}

/** 发一次对话请求。返回上游原始 Response（SSE）。错误抛 CodeartsError。 */
export async function codeartsChat(credential, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const url = `https://${SNAP_HOST}${CHAT_PATH}`
  const upstreamBody = buildChatBody(body)
  const payload = JSON.stringify(upstreamBody)
  const signed = signRequest({
    ak: credential.ak,
    sk: credential.sk,
    securityToken: credential.securityToken,
    method: 'POST',
    url,
    body: payload,
  })
  const controller = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        ...signed.headers,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...clientHeaders(accountIdFor(credential)),
      },
      body: payload,
      signal: controller,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new CodeartsError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw classifyCodeartsError(response.status, text)
  }
  return response
}
