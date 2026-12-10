/**
 * Raccoon（商汤小浣熊）渠道适配器。
 *
 * 上游是 xiaohuanxiong.com——一个第三方站点，背后跑商汤 sensenova 等模型。
 * 协议从插件 channel-pack 的 raccoon.ts / raccoon-adapter.ts 提取，逐项照搬，
 * 因为那些常量是对该站点的实测结果，自行改写没有依据。
 *
 * ## 与 CodeBuddy 的关键差异
 *
 * | 方面 | CodeBuddy | Raccoon |
 * |---|---|---|
 * | 登录 | OAuth（服务端取 state，浏览器完成）| **客户端生成 code → 显示二维码 → 轮询** |
 * | 手机号 | 不涉及 | AES-128-CFB 加密（仅短信路径）|
 * | 协议头 | X-Product/X-IDE-* | X-Org-Code/X-Raccoon-Language |
 * | 对话路径 | /v2/chat/completions | /api/web/llm/v2/chat/completions |
 * | 错误码 | code 6004/11128 | code 402 表示积分不足 |
 *
 * ## 为什么只做扫码
 *
 * 短信路径需要阿里云滑块（sceneId `1pkmy0x3`），服务端无法自动完成。
 * 扫码不需要滑块，且与 CodeBuddy 的轮询范式同构，已有成熟实现可参照。
 */

import crypto from 'node:crypto'

export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'
export const RACCOON_USER_AGENT = 'Raccoon Work/1.0.35 (Windows)'
const AUTH_PREFIX = '/api/web/auth/v1'
const LLM_PREFIX = '/api/web/llm/v2'
const POINTS_PREFIX = '/api/web/points/v1'

const REQUEST_TIMEOUT_MS = 60_000

/** AES 加密手机号用的密钥。上游客户端硬编码此值，我们也照搬。 */
const PHONE_CIPHER_SECRET = 'senseraccoon2023'

/**
 * 二维码登录的轮询状态。上游返回的 `status` 字符串直接用这些值。
 */
const QR_STATUS = {
  pending: 'pending',
  logging: 'logging',
  canceled: 'canceled',
  success: 'success',
}

/** 上游的结构化错误。与 buddy 的 UpstreamError 同形状，便于上层统一处理。 */
export class RaccoonError extends Error {
  constructor(message, { status = 0, code = 0, kind = 'unknown', retryable = false, resetAtMs = null } = {}) {
    super(message)
    this.name = 'RaccoonError'
    this.status = status
    this.code = code
    this.kind = kind
    this.retryable = retryable
    this.resetAtMs = resetAtMs
  }
}

/**
 * 请求头。必须完整模仿官方桌面客户端。
 *
 * `X-Org-Code` 对个人账号是空串，但**客户端总是发送该头**——
 * 缺失可能被判定为非官方客户端。
 */
function raccoonHeaders(credential, { json = true } = {}) {
  const headers = {
    Authorization: `Bearer ${credential.access_token}`,
    'X-Org-Code': credential.office_identity ?? '',
    'X-Raccoon-Language': 'zh',
    'User-Agent': RACCOON_USER_AGENT,
  }
  if (json) {
    headers.Accept = 'application/json'
    headers['Content-Type'] = 'application/json'
  } else {
    headers.Accept = 'text/event-stream'
    headers['Content-Type'] = 'application/json'
  }
  return headers
}

/** 匿名请求头（登录相关接口不需要鉴权）。 */
function anonHeaders() {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': RACCOON_USER_AGENT,
  }
}

async function postJson(path, body, headers, { signal } = {}) {
  const combined = signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(`${RACCOON_API_BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
    signal: combined,
  })
  const text = await response.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* 非 JSON */ }
  return { response, parsed, text }
}

/**
 * 把上游错误归类。
 *
 * 判据（照搬插件，实测得出的）：
 * - `code === 402` 或文案含「积分不足/余额不足/insufficient」→ 限流类（换号）
 * - HTTP 401/403 → 鉴权类（换号）
 * - 5xx → 服务端类（换号）
 * - 其余 → 请求类（不换号，换也没用）
 */
export function classifyRaccoonError(status, bodyText) {
  let body = null
  try { body = JSON.parse(bodyText) } catch { /* 非 JSON */ }

  const code = Number(body?.code ?? body?.biz_code ?? 0)
  const message = String(body?.message ?? body?.msg ?? bodyText ?? '').slice(0, 300)

  // 配额/积分不足：上游用 402 或文案表达
  const quotaLike = code === 402
    || /积分不足|余额不足|insufficient[_\s]*(?:points|balance|credits)/i.test(message)
  if (quotaLike) {
    return new RaccoonError(message || 'quota exhausted', {
      status: status || 402,
      code,
      kind: 'rate_limited',
      retryable: true,
      // 上游未给精确重置时刻，按次日零点兜底（与 buddy 的兜底策略一致）
      resetAtMs: Date.now() + 24 * 3600 * 1000,
    })
  }

  if (status === 401 || status === 403) {
    return new RaccoonError(message || `HTTP ${status}`, {
      status,
      code,
      kind: status === 401 ? 'auth' : 'forbidden',
      retryable: true,
    })
  }
  if (status >= 500) {
    return new RaccoonError(message || `upstream ${status}`, { status, code, kind: 'server', retryable: true })
  }
  return new RaccoonError(message || `HTTP ${status}`, { status, code, kind: 'request', retryable: false })
}

/**
 * 发一次对话请求。
 *
 * 上游是 OpenAI 兼容的 SSE。这里只负责把请求发出去并返回 Response，
 * 流式消费由调用方处理（与 buddy 一致）。
 */
export async function raccoonChat(credential, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}${LLM_PREFIX}/chat/completions`, {
      method: 'POST',
      headers: raccoonHeaders(credential, { json: false }),
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw classifyRaccoonError(response.status, text)
  }
  return response
}

/**
 * 拉模型目录。
 *
 * 上游的模型 ID 带 `sn-` 前缀（如 `sn-deepseek-v4-1-flash`），
 * 与 CodeBuddy 的 `deepseek-v4.1-flash` 不同——这正是 combo 要处理的事。
 */
export async function raccoonFetchModels(credential) {
  let result
  try {
    // 模型清单挂在 desktop 前缀下（与 llm 共用鉴权）
    result = await postJson('/api/web/desktop/v1/models', {}, raccoonHeaders(credential))
  } catch (error) {
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }
  if (!result.response.ok) {
    throw classifyRaccoonError(result.response.status, result.text)
  }

  const list = result.parsed?.data?.models ?? result.parsed?.data ?? []
  if (!Array.isArray(list)) return []

  return list
    .filter(m => typeof m?.id === 'string' && m.id !== '')
    .map(m => ({
      id: m.id,
      name: typeof m.name === 'string' && m.name !== '' ? m.name : m.id,
      contextWindow: Number.isFinite(m.contextWindow) ? m.contextWindow : undefined,
      maxOutputTokens: Number.isFinite(m.maxTokens) ? m.maxTokens : undefined,
      supportsImages: m.supportsImage === true || m.supportsImages === true,
      supportsToolCall: true,
      supportsReasoning: true,
      creditsRate: typeof m.effectiveMultiplier === 'number' ? `x${m.effectiveMultiplier}` : undefined,
      vendor: 'sensenova',
    }))
}

/**
 * 查积分余额。
 *
 * 上游积分用「points」这个词，与 CodeBuddy 的「credits」不同单位。
 * 失败返回 null（不抛）——余额只是辅助判据。
 */
export async function raccoonFetchBalance(credential) {
  let result
  try {
    result = await postJson(`${POINTS_PREFIX}/balance`, {}, raccoonHeaders(credential))
  } catch {
    return null
  }
  if (!result.response.ok || result.parsed === null) return null
  if (Number(result.parsed.code ?? 0) !== 0) return null

  const data = result.parsed.data ?? {}
  const total = Number(data.balance ?? data.points ?? data.total ?? 0)
  if (!Number.isFinite(total)) return null

  // 商汤只有一个总余额，没有 CodeBuddy 那种「积分包 + 到期分级」结构。
  // 统一成相同形状，让上层不用分支——全部算作 permanent（不会过期）。
  return {
    total: Math.round(total * 100) / 100,
    expiring: 0,
    permanent: Math.round(total * 100) / 100,
    expiredTotal: 0,
    packageCount: 1,
    activePackageCount: total > 0 ? 1 : 0,
    packages: [],
    fetchedAt: Date.now(),
  }
}

/**
 * 发起扫码登录。
 *
 * 机制（照搬插件）：客户端**自己生成**一个 16 字节 hex code，
 * 把它编进二维码 URL 展示给用户，然后轮询 `/login_with_qrcode_code`。
 * 与 CodeBuddy 不同：那边的 state 由服务端下发。
 */
export async function raccoonBeginLogin() {
  const code = crypto.randomBytes(16).toString('hex')
  const params = new URLSearchParams({ code, appname: '商汤小浣熊官网' })
  const authUrl = `${RACCOON_API_BASE}/login/mp?${params.toString()}`
  return { state: code, authUrl }
}

/**
 * 轮询扫码结果。
 *
 * 返回凭据或 null。null 表示"用户还没扫完"，不是错误。
 */
export async function raccoonPollLogin(code) {
  let result
  try {
    result = await postJson(`${AUTH_PREFIX}/login_with_qrcode_code`, { qrcode_code: code }, anonHeaders())
  } catch {
    return null
  }

  const parsed = result.parsed
  if (parsed === null || Number(parsed.code ?? -1) !== 0) return null
  const data = parsed.data
  if (data === null || typeof data !== 'object') return null

  const status = typeof data.status === 'string' ? data.status : ''
  if (status === QR_STATUS.canceled) {
    throw new RaccoonError('登录已取消', { kind: 'login' })
  }
  if (status !== QR_STATUS.success) return null   // pending / logging

  const accessToken = typeof data.access_token === 'string' ? data.access_token : ''
  if (accessToken === '') return null

  return {
    access_token: accessToken,
    refresh_token: typeof data.refresh_token === 'string' ? data.refresh_token : '',
    expires_at: jwtExpiryMs(accessToken),
    nickname: jwtNickname(accessToken),
    domain: 'xiaohuanxiong.com',
  }
}

/** 用 refresh_token 换新凭据。 */
export async function raccoonRefreshCredential(credential) {
  if (typeof credential?.refresh_token !== 'string' || credential.refresh_token === '') {
    throw new RaccoonError('没有 refresh_token，请重新扫码登录', { kind: 'relogin' })
  }
  let result
  try {
    result = await postJson(
      `${AUTH_PREFIX}/refresh`,
      { refresh_token: credential.refresh_token },
      raccoonHeaders(credential),
    )
  } catch (error) {
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }
  if (!result.response.ok) {
    const classified = classifyRaccoonError(result.response.status, result.text)
    // 401/403 对刷新而言意味着 refresh_token 失效，必须重新扫码
    if (classified.kind === 'auth' || classified.kind === 'forbidden') {
      throw new RaccoonError(classified.message, { kind: 'relogin' })
    }
    throw classified
  }

  const data = result.parsed?.data
  if (data === null || typeof data !== 'object') {
    throw new RaccoonError('刷新响应缺少 data', { kind: 'server', retryable: true })
  }
  const accessToken = String(data.access_token ?? credential.access_token)
  return {
    ...credential,
    access_token: accessToken,
    refresh_token: String(data.refresh_token ?? credential.refresh_token),
    expires_at: jwtExpiryMs(accessToken) ?? credential.expires_at,
  }
}

/**
 * 用上游要求的 AES-128-CFB 加密手机号。
 *
 * 只有短信路径需要。当前主流程走扫码，此函数为将来备用——
 * 但既然协议已查明，先实现并测试，免得以后重新逆向。
 */
export function encryptRaccoonPhone(phone, iv) {
  const key = Buffer.from(PHONE_CIPHER_SECRET, 'utf8')
  const nonce = iv ?? crypto.randomBytes(16)
  const cipher = crypto.createCipheriv('aes-128-cfb', key, nonce)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(phone, 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ciphertext]).toString('base64')
}

function jwtPayload(token) {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

function jwtExpiryMs(token) {
  const payload = jwtPayload(token)
  return typeof payload?.exp === 'number' ? String(payload.exp * 1000) : undefined
}

function jwtNickname(token) {
  const payload = jwtPayload(token)
  const name = payload?.nickname ?? payload?.preferred_username ?? payload?.name
  return typeof name === 'string' ? name : ''
}

export const raccoonProvider = {
  id: 'raccoon',
  displayName: 'Raccoon (商汤)',
  // 商汤的模型带 sn- 前缀，这是识别归属的特征
  modelPrefixes: ['sn-'],
  endpoint: RACCOON_API_BASE,
  userAgent: RACCOON_USER_AGENT,

  chat: raccoonChat,
  fetchModels: raccoonFetchModels,
  fetchBalance: raccoonFetchBalance,
  beginLogin: raccoonBeginLogin,
  pollLogin: raccoonPollLogin,
  refreshCredential: raccoonRefreshCredential,
  classifyError: classifyRaccoonError,
  UpstreamError: RaccoonError,
}
