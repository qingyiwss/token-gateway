/**
 * 商汤日日新（SenseNova）Token Plan 渠道。
 *
 * 与其它渠道不同，这个渠道是**文档化的 OpenAI 兼容接口**，不是逆向协议：
 *   base  https://token.sensenova.cn/v1
 *   auth  Authorization: Bearer <API Key>
 *
 * 所以请求体基本直传，不做字段白名单；只有模型目录在 /models 不可用时有
 * 一份兜底白名单（见 DEFAULT_MODELS）。
 *
 * 一个账号可以有多个 API Key（账号 × key）。同组 key 共享账号级/模型级冷却：
 * 429 的 scope='group' 由 pool.reportGroupLimited 写到同组所有 key 上。
 */

import { createHash } from 'node:crypto'

export const SENSENOVA_BASE = 'https://token.sensenova.cn/v1'
export const SENSENOVA_PROVIDER_ID = 'sensenova'

/** 标准 OpenAI /models 不带 supports_reasoning 时的默认档位。 */
export const SENSENOVA_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high'])

/** 已知不支持推理的模型清单（兜底用；上游显式返回布尔 supports_reasoning 时以上游为准）。 */
const SENSENOVA_NON_REASONING_MODELS = Object.freeze(new Set(['sensenova-u1.6-lite']))

/** 缺失 supports_reasoning 字段时按已知清单判断：除明确非推理模型外，其余均按推理模型处理。 */
function sensenovaSupportsReasoning(id, raw) {
  if (typeof raw === 'boolean') return raw
  return !SENSENOVA_NON_REASONING_MODELS.has(String(id ?? '').trim().toLowerCase())
}

function sensenovaModelEntry(id, name, contextWindow) {
  const supportsReasoning = sensenovaSupportsReasoning(id, undefined)
  return {
    id,
    name,
    contextWindow,
    supportsReasoning,
    ...(supportsReasoning ? { efforts: [...SENSENOVA_REASONING_EFFORTS] } : {}),
  }
}

/** /models 不可用时的兜底目录：Token Plan 页面上列出的模型，键位名以 /models 为准。 */
export const DEFAULT_MODELS = [
  sensenovaModelEntry('sensenova-6.8-flash-lite', 'SenseNova 6.8 Flash Lite', 131072),
  sensenovaModelEntry('kimi-k3', 'Kimi K3', 131072),
  sensenovaModelEntry('deepseek-flash', 'DeepSeek Flash', 131072),
  sensenovaModelEntry('sensenova-6.8-flash', 'SenseNova 6.8 Flash', 131072),
  sensenovaModelEntry('glm-5.3', 'GLM 5.3', 131072),
  sensenovaModelEntry('sensenova-u1.6-lite', 'SenseNova U1.6 Lite', 131072),
  sensenovaModelEntry('sensenova-6.9-flash', 'SenseNova 6.9 Flash', 131072),
]

const REQUEST_TIMEOUT_MS = 300_000

/** 429 文案分级（来自 sensenova-429-analysis 的 314 条样本与 st-rotator 的分类）。 */
const RPS_PATTERN = /rps|每秒|requests?\s*per\s*second/i
const TPM_PATTERN = /tpm|tokens?\s*per\s*minute|token\s*limit/i
const RPM_PATTERN = /rpm|requests?\s*per\s*minute/i
const QUOTA_PATTERN = /额度|余额|quota|balance|insufficient[_\s]*(?:balance|quota|tokens?)/i

const RPS_COOLDOWN_MS = 1_000
const TPM_COOLDOWN_MS = 5_000
const UNKNOWN_429_COOLDOWN_MS = 30_000

export class SensenovaError extends Error {
  constructor(message, {
    status = 0, code = 0, kind = 'unknown', retryable = false,
    resetAtMs = null, scope = 'account', rawBody = '',
  } = {}) {
    super(message)
    this.name = 'SensenovaError'
    this.status = status
    this.code = code
    this.kind = kind
    this.retryable = retryable
    this.resetAtMs = resetAtMs
    // 'group' = 同账号下所有 key 一起冷却（RPS/额度共享）；'account' = 只冷当前 key。
    this.scope = scope
    this.rawBody = rawBody
  }
}

/** 凭据只存 api_key；key 的前 16 位哈希作为身份，避免把 key 本身写进日志/去重键。 */
export function sensenovaIdentity(credential) {
  const key = String(credential?.api_key ?? '').trim()
  if (key === '') return ''
  return `sensenova|key:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

function apiHeaders(credential) {
  return {
    Authorization: `Bearer ${String(credential?.api_key ?? '').trim()}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
}

export function classifySensenovaError(status, bodyText) {
  const raw = String(bodyText ?? '').slice(0, 1000)
  let body = null
  try { body = JSON.parse(bodyText) } catch { /* 非 JSON */ }
  const code = Number(body?.code ?? body?.error?.code ?? 0)
  const message = String(body?.error?.message ?? body?.message ?? body?.msg ?? bodyText ?? '').slice(0, 300)

  if (status === 401 || status === 403) {
    return new SensenovaError(message || `HTTP ${status}`, {
      status, code, kind: 'auth', retryable: true, rawBody: raw,
    })
  }

  if (status === 429) {
    if (QUOTA_PATTERN.test(message)) {
      const error = new SensenovaError(message || '额度已用尽', {
        status, code, kind: 'rate_limited', retryable: true,
        resetAtMs: Date.now() + 3600_000, scope: 'group', rawBody: raw,
      })
      // 额度墙：上层按「结算时刻恢复」处理，而不是 1 小时硬冷却。
      error.quota = true
      return error
    }
    if (RPS_PATTERN.test(message)) {
      // RPS 按账号算（st-rotator 实测）：同号所有 key 一起停，只停 1 秒。
      const error = new SensenovaError(message || 'rps 超限', {
        status, code, kind: 'rate_limited', retryable: true,
        resetAtMs: Date.now() + RPS_COOLDOWN_MS, scope: 'group', rawBody: raw,
      })
      error.accountRateLimited = true
      // 041：滚动窗口软限流——不是渠道级故障，上层不要走「429 无重置时间→永久熔断」兜底。
      error.softRate = true
      return error
    }
    if (TPM_PATTERN.test(message) || RPM_PATTERN.test(message)) {
      const error = new SensenovaError(message || 'tpm/rpm 超限', {
        status, code, kind: 'rate_limited', retryable: true,
        resetAtMs: Date.now() + TPM_COOLDOWN_MS, scope: 'group', rawBody: raw,
      })
      error.modelRateLimited = true
      // 041：`resource pool tpm exhausted` 属 B 类滚动窗口 429（429-analysis 314 条样本），
      // 几秒~几十秒恢复；标 softRate 让 chat.js 跳过渠道级高危兜底。
      error.softRate = true
      return error
    }
    const error = new SensenovaError(message || 'HTTP 429', {
      status, code, kind: 'rate_limited', retryable: true,
      resetAtMs: Date.now() + UNKNOWN_429_COOLDOWN_MS, scope: 'group', rawBody: raw,
    })
    // 041：未识别的 429 也按软限流处理（30 秒冷却 + 换号），不永久熔断渠道。
    error.softRate = true
    return error
  }

  if (status >= 500) {
    return new SensenovaError(message || `upstream ${status}`, {
      status, code, kind: 'server', retryable: true, rawBody: raw,
    })
  }
  return new SensenovaError(message || `HTTP ${status}`, {
    status, code, kind: 'request', retryable: false, rawBody: raw,
  })
}

/**
 * 发一次对话请求。OpenAI 兼容，请求体直传；返回原始 Response 交给 relay。
 *
 * 上游的用量（usage）只在流式最后一帧下发，所以这里强制 `stream:true`；
 * 客户端要不要流式由 relay 决定（非流式时它会把 SSE 聚合成一个 JSON）。
 * `include_usage` 官方默认已开，但显式写出来——上游哪天改默认值，
 * 用量不能跟着悄悄变成 0。
 */
export async function sensenovaChat(credential, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  const wire = {
    ...(body ?? {}),
    stream: true,
    stream_options: { ...(body?.stream_options ?? {}), include_usage: true },
  }

  let response
  try {
    response = await fetch(`${SENSENOVA_BASE}/chat/completions`, {
      method: 'POST',
      headers: apiHeaders(credential),
      body: JSON.stringify(wire),
      signal: controller,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new SensenovaError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw classifySensenovaError(response.status, text)
  }
  return response
}

/** 拉模型目录；/models 不可用（网络/权限）时退回兜底白名单，不让整个目录变空。 */
export async function sensenovaFetchModels(credential) {
  let response
  try {
    response = await fetch(`${SENSENOVA_BASE}/models`, {
      headers: apiHeaders(credential),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return DEFAULT_MODELS.map(model => ({ ...model }))
  }
  if (!response.ok) {
    // 401 说明 key 无效；这里不抛，让账号在对话时暴露。目录退回兜底。
    return DEFAULT_MODELS.map(model => ({ ...model }))
  }
  const payload = await response.json().catch(() => null)
  const rows = Array.isArray(payload?.data) ? payload.data : []
  if (rows.length === 0) return DEFAULT_MODELS.map(model => ({ ...model }))
  return rows
    .filter(row => typeof row?.id === 'string' && row.id !== '')
    .map(row => {
      const supportsReasoning = sensenovaSupportsReasoning(row.id, row.supports_reasoning)
      return {
        id: row.id,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
        contextWindow: Number.isFinite(row.context_window) ? row.context_window : undefined,
        maxOutputTokens: Number.isFinite(row.max_output_tokens) ? row.max_output_tokens : undefined,
        supportsImages: row.supports_images === true,
        supportsToolCall: row.supports_tool_call !== false,
        supportsReasoning,
        ...(supportsReasoning ? { efforts: [...SENSENOVA_REASONING_EFFORTS] } : {}),
      }
    })
}

/** Token Plan 没有余额接口（P2 再补）；返回 null 让管理台显示「未知」。 */
export async function sensenovaFetchBalance() {
  return null
}

/** API Key 渠道没有登录流程。 */
export async function sensenovaBeginLogin() {
  throw new Error('SenseNova 渠道使用 API Key 导入，不支持网页登录')
}

export async function sensenovaPollLogin() {
  throw new Error('SenseNova 渠道使用 API Key 导入，不支持网页登录')
}

/** API Key 不会过期，续期是空操作。 */
export async function sensenovaRefreshCredential(credential) {
  return credential
}

export const sensenovaProvider = {
  id: SENSENOVA_PROVIDER_ID,
  displayName: 'SenseNova (日日新)',
  // 模型前缀只做「辅助判断」，当前代码没有用它路由；留空避免和 buddy 的 deepseek-* 混淆。
  modelPrefixes: [],
  endpoint: SENSENOVA_BASE,
  userAgent: '',
  // 管理台据此渲染「API Key 批量导入」而不是登录按钮。
  loginMode: 'api_key',

  chat: sensenovaChat,
  fetchModels: sensenovaFetchModels,
  fetchBalance: sensenovaFetchBalance,
  beginLogin: sensenovaBeginLogin,
  pollLogin: sensenovaPollLogin,
  refreshCredential: sensenovaRefreshCredential,
  classifyError: classifySensenovaError,
  identityOf: sensenovaIdentity,
  reasoningOf(body) {
    if (body === null || typeof body !== 'object') return null
    return typeof body.reasoning_effort === 'string' && body.reasoning_effort !== ''
      ? body.reasoning_effort
      : null
  },
  UpstreamError: SensenovaError,
}

export default sensenovaProvider
