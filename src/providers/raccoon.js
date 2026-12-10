/**
 * Raccoon（商汤小浣熊）渠道适配器。
 *
 * ## 协议来源
 *
 * 全部**实测得出**，不是照抄插件。插件里四处错误已逐一纠正（见下）。
 *
 * ## 登录机制：微信扫码
 *
 * 与 CodeBuddy 的 OAuth 完全同构 —— 服务端生成会话，用户在自己设备上完成认证，
 * 服务端轮询换 token。全程不需要人机验证（不需要滑块）。
 *
 * 手机号登录那条路走不通：`/api/iam/v1/sms/send` 要求真实的阿里云滑块产物
 * （`captcha_token` 内含 `certifyId` + `deviceToken`，后者绑定浏览器指纹与鼠标
 * 轨迹），服务端无法生成。扫码没有这个门槛。
 *
 * ## 实测协议
 *
 * ```
 * ① POST /api/iam/v1/auth/mp/qrcode          （无鉴权）
 *    {} → { qrcode_code, scan_path, expires_in, poll_interval, status }
 *
 * ② 二维码内容（从官网 SVG 点阵解码得出，49×49 模块）：
 *    {apiBase}{scan_path}?code={qrcode_code}&appname=商汤小浣熊&source=platform
 *
 * ③ POST /api/iam/v1/auth/mp/qrcode/login    （无鉴权）
 *    { qrcode_code } → { status, expires_in, poll_interval }
 *    status: pending → （扫码后）→ 带 token
 * ```
 *
 * ## 插件错在哪（四处）
 *
 * | 插件做法 | 实测 |
 * |---|---|
 * | 客户端 `randomBytes(16)` 自造 code | **服务端下发 `qr-` UUID** |
 * | URL 用 `/login/mp?code=x&appname=商汤小浣熊官网` | appname 是 `商汤小浣熊`，且需 `source=platform` |
 * | 轮询 `POST /api/web/auth/v1/login_with_qrcode_code` | 真实是 `/api/iam/v1/auth/mp/qrcode/login` |
 * | 轮询字段 `qrcode_code` | 字段名对，但那条路径根本不存在 |
 *
 * 手机号加密那部分插件是**对的**（AES-128-CFB + `senseraccoon2023`），
 * 实测能解密真实抓包，但那是以防将来需要，当前流程用不到。
 */

import crypto from 'node:crypto'

export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'
export const RACCOON_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const LLM_PREFIX = '/api/web/llm/v2'
const QR_CREATE_PATH = '/api/iam/v1/auth/mp/qrcode'
const QR_POLL_PATH = '/api/iam/v1/auth/mp/qrcode/login'

/** 二维码里 appname 参数的固定值（实测值，与插件写的不同）。 */
const QR_APP_NAME = '商汤小浣熊'

const REQUEST_TIMEOUT_MS = 60_000

/** AES 加密手机号用的密钥。当前流程用不到，为将来短信路径预留。 */
const PHONE_CIPHER_SECRET = 'senseraccoon2023'

export class RaccoonError extends Error {
  constructor(message, { status = 0, code = 0, kind = 'unknown', retryable = false, resetAtMs = null, rawBody = '' } = {}) {
    super(message)
    this.name = 'RaccoonError'
    this.status = status
    this.code = code
    this.kind = kind
    this.retryable = retryable
    this.resetAtMs = resetAtMs
    // 上游响应原文。上层用它做高危错误识别（风控文案、封停码），
    // 也用于在管理台展示「到底上游说了什么」。
    this.rawBody = rawBody
  }
}

/** 带鉴权的请求头。 */
function authHeaders(credential, { stream = false } = {}) {
  return {
    Authorization: `Bearer ${credential.access_token}`,
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': RACCOON_USER_AGENT,
    Origin: RACCOON_API_BASE,
    Referer: `${RACCOON_API_BASE}/`,
  }
}

/**
 * 无鉴权请求头（登录相关）。
 *
 * 实测必须带 Origin 与 Referer：上游对 iam 端点做来源校验，
 * 裸 curl 不带这两个头时部分接口直接 403。
 */
function anonHeaders() {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': RACCOON_USER_AGENT,
    Origin: RACCOON_API_BASE,
    Referer: `${RACCOON_API_BASE}/login`,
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
 * 错误分类。
 *
 * 商汤的错误码体系：
 * - `402` 或文案含积分不足 → 限流类，换号
 * - HTTP 401/403 → 鉴权类，换号
 * - 5xx → 服务端类，换号
 * - 其余 → 请求类，不换号
 */
export function classifyRaccoonError(status, bodyText) {
  const raw = String(bodyText ?? '').slice(0, 1000)
  let body = null
  try { body = JSON.parse(bodyText) } catch { /* 非 JSON */ }

  const code = Number(body?.code ?? 0)
  const message = String(body?.message ?? body?.details ?? bodyText ?? '').slice(0, 300)

  const quotaLike = code === 402
    || /积分不足|余额不足|insufficient[_\s]*(?:points|balance|credits)/i.test(message)
  if (quotaLike) {
    return new RaccoonError(message || 'quota exhausted', {
      status: status || 402,
      code,
      kind: 'rate_limited',
      retryable: true,
      resetAtMs: Date.now() + 24 * 3600 * 1000,
      rawBody: raw,
    })
  }

  if (status === 401 || status === 403) {
    return new RaccoonError(message || `HTTP ${status}`, {
      status, code,
      kind: status === 401 ? 'auth' : 'forbidden',
      retryable: true,
      rawBody: raw,
    })
  }

  // 风控封号。⚠️ 必须可重试（换号），否则整个渠道会因为一个号被封而全线报错。
  //
  // 实测文案：「检测到异常调用或非官方客户端访问，账号已临时限制使用，
  // 限制将在几小时后自动解除」。code 200109。
  //
  // 这类错误的「重置时刻」是上游说了算（几小时），我们给一个偏保守的兜底，
  // 让这个号在冷却期内不被选中。
  const riskControlled = code === 200109 || /异常调用|非官方客户端/.test(message)
  if (riskControlled) {
    return new RaccoonError(message || '账号被风控限制', {
      status,
      code,
      kind: 'rate_limited',
      retryable: true,
      // 上游没说具体多久，按 4 小时兜底：太短会反复撞墙，太长会误伤正常使用的号
      resetAtMs: Date.now() + 4 * 3600 * 1000,
      rawBody: raw,
    })
  }

  // 其它 429（普通频率限制）也可换号
  if (status === 429) {
    return new RaccoonError(message || 'HTTP 429', {
      status, code, kind: 'rate_limited', retryable: true,
      resetAtMs: Date.now() + 60_000,
      rawBody: raw,
    })
  }

  if (status >= 500) {
    return new RaccoonError(message || `upstream ${status}`, { status, code, kind: 'server', retryable: true, rawBody: raw })
  }
  return new RaccoonError(message || `HTTP ${status}`, { status, code, kind: 'request', retryable: false })
}

/** 发一次对话请求（OpenAI 兼容 SSE）。 */
export async function raccoonChat(credential, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}${LLM_PREFIX}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(credential, { stream: true }),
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
 * 商汤没有公开的模型清单接口。
 *
 * 实测过这些路径全部 404：
 * `/api/web/desktop/v1/models`、`/api/web/llm/v2/models`、
 * `/api/web/desktop/v1/config`、`/api/web/llm/v2/config`。
 * 官网 `/work/home` 是 SSR，HTML 里不含模型列表；前端是懒加载的。
 *
 * 所以这份清单是**逐个发真实对话请求验证出来的**（2026-12-10）。
 * 未列出的 ID 上游返回 `400 / code 100004 param model unsupport`。
 * 上游增删模型时这份清单会过期——过期表现是「这个模型报 400」，
 * 而不是静默失败，所以可诊断。
 */
const KNOWN_MODELS = [
  { id: 'sn-sensenova-6-8-flash', name: 'SenseNova-6.8-Flash', free: true },
  { id: 'sn-sensenova-6-8-flash-lite', name: 'SenseNova-6.8-Flash-Lite', free: true },
  { id: 'sn-glm-5-3', name: 'GLM-5.3', multiplier: 0.75 },
  { id: 'sn-glm-5-3-flash', name: 'GLM-5.3-Flash', multiplier: 0.2 },
]

/**
 * 拉模型目录。
 *
 * 先按内置清单返回；同时用凭据验证一次，把上游已下线的模型剔掉——
 * 这样清单不会长期停在过期状态。验证失败（网络/鉴权）时退回内置清单，
 * 不因为探测失败就让整个目录空掉。
 */
export async function raccoonFetchModels(credential) {
  const alive = []

  for (const model of KNOWN_MODELS) {
    try {
      const response = await fetch(`${RACCOON_API_BASE}${LLM_PREFIX}/chat/completions`, {
        method: 'POST',
        headers: authHeaders(credential, { stream: true }),
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(15_000),
      })

      if (response.ok) {
        // 只要握手成功就说明模型可用，不必读完流
        response.body?.cancel?.()
        alive.push(model)
      } else {
        // 400 表示模型不支持 → 从目录里剔掉；其它状态码（401/5xx）不代表模型没了
        if (response.status !== 400) alive.push(model)
      }
    } catch {
      // 网络抖动不能证明模型下线，保守保留
      alive.push(model)
    }
  }

  // 全都探测失败时退回完整清单：宁可多列几个，也不要给出空目录
  const list = alive.length > 0 ? alive : KNOWN_MODELS

  return list.map(m => ({
    id: m.id,
    name: m.free === true ? `${m.name} · 免费` : m.name,
    supportsImages: true,
    supportsToolCall: true,
    supportsReasoning: true,
    creditsRate: m.free === true ? 'x0' : (m.multiplier === undefined ? undefined : `x${m.multiplier}`),
    vendor: 'sensenova',
  }))
}

/**
 * 查积分余额。失败返回 null（不抛）。
 *
 * ⚠️ 这个端点是 **GET**，不是 POST —— 实测 POST 返回 404。
 *
 * 返回结构（实测）：
 * ```json
 * {"code":0,"data":{
 *   "available_points":3950,   // 可用总额，用它
 *   "daily_points":0,          // 当日获得
 *   "monthly_points":0,
 *   "reward_points":3950,      // 奖励积分
 *   "topup_points":0,          // 充值积分
 *   "enterprise_topup_points":0
 * }}
 * ```
 *
 * 商汤只有一个总额，没有 CodeBuddy 那种「积分包 + 到期时间」结构，
 * 所以归一化成相同形状时全部算 permanent —— 它的积分没有到期概念。
 */
export async function raccoonFetchBalance(credential) {
  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}/api/web/points/v1/balance`, {
      method: 'GET',
      headers: authHeaders(credential),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (!response.ok) return null

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code ?? -1) !== 0) return null

  const data = body.data
  if (data === null || typeof data !== 'object') return null

  // available_points 是可用总额；缺失时退回几个可能的字段名。
  const total = Number(data.available_points ?? data.reward_points ?? data.points ?? 0)
  if (!Number.isFinite(total)) return null

  return {
    total: Math.round(total * 100) / 100,
    expiring: 0,
    permanent: Math.round(total * 100) / 100,
    expiredTotal: 0,
    packageCount: 1,
    activePackageCount: total > 0 ? 1 : 0,
    packages: [],
    // 细分项留着，将来若要展示「奖励 vs 充值」可以取用
    breakdown: {
      reward: Number(data.reward_points ?? 0) || 0,
      topup: Number(data.topup_points ?? 0) || 0,
      daily: Number(data.daily_points ?? 0) || 0,
      monthly: Number(data.monthly_points ?? 0) || 0,
    },
    fetchedAt: Date.now(),
  }
}

/**
 * 发起微信扫码登录。
 *
 * 返回的 authUrl 就是二维码里编码的 URL —— 前端把它画成二维码给用户扫。
 * state 是服务端下发的 qrcode_code，轮询时原样带回。
 *
 * 同时保留了 pollIntervalMs / expiresInMs：上游明确告知这两个值，
 * 用它比自己拍一个 2 秒/5 分钟更可靠。
 */
export async function raccoonBeginLogin() {
  const result = await postJson(QR_CREATE_PATH, {}, anonHeaders())
  if (!result.response.ok) {
    throw classifyRaccoonError(result.response.status, result.text)
  }

  const data = result.parsed?.data
  if (data === null || typeof data !== 'object') {
    throw new RaccoonError('二维码创建响应缺少 data', { kind: 'server', retryable: true })
  }

  const code = String(data.qrcode_code ?? '')
  if (code === '') throw new RaccoonError('二维码创建响应缺少 qrcode_code', { kind: 'server', retryable: true })

  const scanPath = String(data.scan_path ?? '/login/mp')
  const params = new URLSearchParams({ code, appname: QR_APP_NAME, source: 'platform' })
  const authUrl = `${RACCOON_API_BASE}${scanPath}?${params.toString()}`

  return {
    state: code,
    authUrl,
    expiresInMs: (Number(data.expires_in) || 300) * 1000,
    pollIntervalMs: (Number(data.poll_interval) || 2) * 1000,
  }
}

/**
 * 轮询扫码结果。
 *
 * 返回凭据表示成功，null 表示「还没扫」——不是错误。
 * 只有明确的取消/过期才抛。
 */
export async function raccoonPollLogin(code) {
  let result
  try {
    result = await postJson(QR_POLL_PATH, { qrcode_code: code }, anonHeaders())
  } catch {
    return null
  }

  if (!result.response.ok) return null
  const parsed = result.parsed
  if (parsed === null || String(parsed.code ?? '') !== 'OK') return null

  const data = parsed.data
  if (data === null || typeof data !== 'object') return null

  const status = String(data.status ?? '')
  if (status === 'canceled' || status === 'expired') {
    throw new RaccoonError(`登录已${status === 'canceled' ? '取消' : '过期'}`, { kind: 'login' })
  }
  if (status !== 'success') return null

  // 字段名按上游惯例推测为 access_token / refresh_token。
  // 实测这一步需要真人扫码才能确认——如果上游用了别的字段名，
  // 这里会返回 null 而不报错，界面上表现为「一直等待」。
  const accessToken = String(data.access_token ?? data.accessToken ?? '')
  if (accessToken === '') return null

  const credential = {
    access_token: accessToken,
    refresh_token: String(data.refresh_token ?? data.refreshToken ?? ''),
    expires_at: jwtExpiryMs(accessToken),
    nickname: jwtNickname(accessToken) || String(data.nickname ?? ''),
    domain: 'xiaohuanxiong.com',
  }

  // ⚠️ JWT 的 payload 只有 sid/sub/jti，**没有**昵称也没有 user_id。
  // 不补 user_id 会导致 identityOf 退化成用 token 判断，
  // 于是同一个人重新登录会被当成新账号（实测扫两次产生两条记录）。
  //
  // 优先用 JWT 的 sub 兜底，它本身就是稳定的用户标识（pu-...）；
  // 再查 user_info 拿昵称与数字 id。
  credential.user_id = jwtSubject(accessToken)
  try {
    const info = await raccoonFetchUserInfo(credential)
    if (info !== null) {
      if (info.nickname !== '') credential.nickname = info.nickname
      if (info.userId !== '') credential.user_id = info.userId
    }
  } catch {
    /* 昵称与 id 只是显示/去重用，查不到不该让登录失败 */
  }

  return credential
}

/**
 * 查用户信息（昵称、手机号）。
 *
 * 实测：`GET /api/web/auth/v1/user_info`
 * → `{"code":0,"data":{"name":"RaccoonBenjamin","phone":"13383313311","id":"7633808",...}}`
 *
 * access_token 是纯 JWT，payload 里**没有**昵称或手机号（只有 sid/sub/jti），
 * 所以必须查这个接口才能给出可读的账号名。查不到时返回空串，
 * 让上层的「未命名账号」兜底生效。
 */
export async function raccoonFetchUserInfo(credential) {
  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}/api/web/auth/v1/user_info`, {
      method: 'GET',
      headers: authHeaders(credential),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (!response.ok) return null

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code ?? -1) !== 0) return null

  const data = body.data
  if (data === null || typeof data !== 'object') return null

  const name = typeof data.name === 'string' ? data.name : ''
  const phone = typeof data.phone === 'string' ? data.phone : ''
  return {
    name,
    phone,
    userId: String(data.id ?? ''),
    uuid: String(data.uuid ?? ''),
    // 昵称优先用 name，没有就用打码手机号（比「未命名账号」有用）
    nickname: name !== '' ? name : maskPhone(phone),
  }
}

/** 手机号打码：13383313311 → 133****3311。 */
function maskPhone(phone) {
  if (typeof phone !== 'string' || phone.length < 7) return ''
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`
}

/** 用 refresh_token 换新凭据。 */
export async function raccoonRefreshCredential(credential) {
  if (typeof credential?.refresh_token !== 'string' || credential.refresh_token === '') {
    throw new RaccoonError('没有 refresh_token，请重新登录', { kind: 'relogin' })
  }
  let result
  try {
    result = await postJson('/api/iam/v1/auth/refresh', { refresh_token: credential.refresh_token }, authHeaders(credential))
  } catch (error) {
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }
  if (!result.response.ok) {
    const classified = classifyRaccoonError(result.response.status, result.text)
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
 * AES-128-CFB 加密手机号（短信路径备用）。
 *
 * 实测正确：用这个密钥能解密真实抓包。
 * 注意上游用的是**不带 padding 的 base64**，直接用 `toString('base64')`
 * 会多出 `=`，虽然多数情况无碍，但按实测格式去掉更稳妥。
 */
export function encryptRaccoonPhone(phone, iv) {
  const key = Buffer.from(PHONE_CIPHER_SECRET, 'utf8')
  const nonce = iv ?? crypto.randomBytes(16)
  const cipher = crypto.createCipheriv('aes-128-cfb', key, nonce)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(phone, 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ciphertext]).toString('base64').replace(/=+$/, '')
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

function jwtSubject(token) {
  const payload = jwtPayload(token)
  const sub = payload?.sub
  return typeof sub === 'string' ? sub : ''
}

function jwtNickname(token) {
  const payload = jwtPayload(token)
  const name = payload?.nickname ?? payload?.preferred_username ?? payload?.name
  return typeof name === 'string' ? name : ''
}

export const raccoonProvider = {
  id: 'raccoon',
  displayName: 'Raccoon (商汤)',
  modelPrefixes: ['sn-'],
  endpoint: RACCOON_API_BASE,
  userAgent: RACCOON_USER_AGENT,

  chat: raccoonChat,
  fetchModels: raccoonFetchModels,
  fetchBalance: raccoonFetchBalance,
  fetchUserInfo: raccoonFetchUserInfo,
  beginLogin: raccoonBeginLogin,
  pollLogin: raccoonPollLogin,
  refreshCredential: raccoonRefreshCredential,
  classifyError: classifyRaccoonError,
  UpstreamError: RaccoonError,
}
