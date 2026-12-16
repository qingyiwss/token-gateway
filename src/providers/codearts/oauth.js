// CodeArts（华为云码道）授权登录：授权 URL 构造、code 换 STS、粘贴串解析。
//
// 协议出处：
//   - .tmp/ref/twa_src-tauri_src_commands_codearts_oauth.rs（Tauri 客户端命令层，逐函数读过）
//   - .tmp/ref/twa_src-tauri_src_tasks_codearts_{identity,credential}.rs
//
// 关键事实（都踩过）：
//   1. STS 换票只发 DPoP 头，**绝不发 Authorization**——带了会被当 AK/SK 解析，
//      返回 401 APIGW.0301。
//   2. 授权页回传的 state 是华为自己签发的，不是我们发出的那个；拿它比对会让每次
//      真实回调被拒。防伪造靠 PKCE 一次性 verifier + 回环地址 + code 单次消费。
//   3. 远端部署收不到 127.0.0.1 回调（spec A1），主路径是「打开授权页 + 粘贴回调
//      串」，所以 parsePastedCode 必须宽容。

import crypto from 'node:crypto'

import { accountIdOf } from './identity.js'

export const PORTAL_AUTHORIZE = 'https://codearts.huaweicloud.com/portal/authorize'
export const PORTAL_LOGIN = 'https://codearts.huaweicloud.com/portal/login'
export const STS_TOKEN_URL = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'

/** 回调端口：与官方客户端的本地隧道端口一致（华为侧按它校验 redirect_uri） */
export const OAUTH_CALLBACK_PORT = 17389
export const OAUTH_REDIRECT_URI = `http://127.0.0.1:${OAUTH_CALLBACK_PORT}/oauth/callback`
export const URI_SCHEME = 'codearts-agent'

// 对齐参考实现 build_authorize_url（tasks/codearts_oauth.rs:22-32）：
// client_id == uri_scheme == "codearts-agent"，插件标识 snap_AIIDE / 5.2.0。
export const DEFAULT_CLIENT_ID = 'codearts-agent'
export const LOGIN_PLUGIN_NAME = 'snap_AIIDE'
export const LOGIN_PLUGIN_VERSION = '5.2.0'
const PASTED_MAX_LEN = 8192

/** PKCE：verifier = 64 hex（CSPRNG），challenge = base64url(sha256(verifier))；华为参数名 SHA-256 */
export function makePkce() {
  const verifier = crypto.randomBytes(32).toString('hex')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge, method: 'SHA-256' }
}

export function makeTicketId() {
  return crypto.randomBytes(32).toString('hex')
}

/**
 * 构造授权页 URL。
 * ticketId 会回传在回调里（callback_gate 用它绑定回调与发起方）。
 */
export function buildAuthorizeUrl({ ticketId, codeChallenge, port = OAUTH_CALLBACK_PORT, clientId } = {}) {
  if (!ticketId) throw new Error('buildAuthorizeUrl: 缺少 ticketId')
  if (!codeChallenge) throw new Error('buildAuthorizeUrl: 缺少 codeChallenge')
  const params = new URLSearchParams({
    client_id: clientId || process.env.CODEARTS_CLIENT_ID || DEFAULT_CLIENT_ID,
    theme: '2',
    locale: 'zh-cn',
    uri_scheme: URI_SCHEME,
    port: String(port),
    code_challenge: codeChallenge,
    code_challenge_method: 'SHA-256',
    ticket_id: ticketId,
    'plugin-name': LOGIN_PLUGIN_NAME,
    'plugin-version': LOGIN_PLUGIN_VERSION,
  })
  return `${PORTAL_AUTHORIZE}?${params.toString()}`
}

export function makeDpopKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  return {
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  }
}

/** DPoP proof（一次性）：绑定 method + url + 可选 ath */
export function buildDpopProof(key, { method, url, accessToken, nonce } = {}) {
  const header = {
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: key.jwk || key,
  }
  const payload = {
    jti: crypto.randomBytes(16).toString('base64url'),
    htm: String(method || 'POST').toUpperCase(),
    htu: url,
    iat: Math.floor(Date.now() / 1000),
  }
  if (accessToken) {
    payload.ath = crypto.createHash('sha256').update(accessToken).digest('base64url')
  }
  if (nonce) payload.nonce = nonce
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`
  const signature = crypto
    .sign('sha256', Buffer.from(input, 'utf8'), { key: key.pem || key, dsaEncoding: 'ieee-p1363' })
    .toString('base64url')
  return `${input}.${signature}`
}

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

/**
 * 解析用户粘贴的回调串。宽容六种形态：
 *   完整回调 URL / 只有 query（含 ?）/ 只有 code / `code: xxx` / 带 ticket_id 的 JSON / 浏览器地址栏整段
 * 返回 { code, ticketId|null }；认不出来抛错。
 */
export function parsePastedCode(text) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new Error('粘贴内容为空')
  if (raw.length > PASTED_MAX_LEN) throw new Error('粘贴内容过长')

  const fromParams = (qs) => {
    const p = new URLSearchParams(qs)
    const code = p.get('code') || p.get('auth_code') || p.get('authorization_code')
    if (!code) return null
    return { code, ticketId: p.get('ticket_id') || p.get('ticketId') || null }
  }

  // ① 整段 JSON
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw)
      const code = obj.code || obj.auth_code || obj.authorization_code
      if (code) return { code: String(code), ticketId: obj.ticket_id || obj.ticketId || null }
    } catch {
      // 落到后面按文本处理
    }
  }

  // ② URL / query
  const qIndex = raw.indexOf('?')
  if (qIndex >= 0) {
    const hit = fromParams(raw.slice(qIndex + 1).replace(/^[?#]+/, ''))
    if (hit) return hit
  }
  if (/^[a-z0-9_\-]+=/i.test(raw)) {
    const hit = fromParams(raw)
    if (hit) return hit
  }

  // ③ `code: xxx` / `code=xxx`
  const kv = raw.match(/^(?:code|auth_code)\s*[:=]\s*([A-Za-z0-9._\-+/=%]+)/i)
  if (kv) return { code: decodeLoose(kv[1]), ticketId: null }

  // ④ 裸 code（base64url/hex 风格，无空格）
  if (!/\s/.test(raw) && /^[A-Za-z0-9._\-+/=%]+$/.test(raw) && raw.length >= 8) {
    return { code: decodeLoose(raw), ticketId: null }
  }

  throw new Error('没认出回调码：请粘贴授权页跳转后的完整地址，或其中 code= 后面那串')
}

function decodeLoose(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** 从 STS 响应里取凭据（字段名有两套：驼峰与下划线） */
export function parseStsResponse(body) {
  if (!body || typeof body !== 'object') throw new Error('STS 响应不是对象')
  // 参考实现 credential_from_token：嵌套 credentials.{access_key_id,secret_access_key,
  // security_token,expiration} + 顶层 refresh_token。平铺旧形态保留兼容。
  if (body.credentials && typeof body.credentials === 'object') {
    const c = body.credentials
    const ak = c.access_key_id || sourceStr(c, ['access', 'access_key', 'accessKey', 'ak', 'AK'])
    const sk = c.secret_access_key || sourceStr(c, ['secret', 'secret_key', 'secretKey', 'sk', 'SK'])
    const securityToken = c.security_token || sourceStr(c, ['securitytoken', 'securityToken', 'token', 'ST'])
    if (!ak || !sk) throw new Error('STS 响应缺少 AK/SK')
    const expiresAt = parseExpiration(c.expiration) || parseExpiration(body.expiration)
    return {
      ak,
      sk,
      securityToken: securityToken || undefined,
      expiresAt,
      refreshToken: body.refresh_token || body.refreshToken || undefined,
    }
  }
  const pick = (...names) => {
    for (const n of names) {
      const v = body[n]
      if (typeof v === 'string' && v) return v
    }
    return ''
  }
  const ak = pick('access', 'access_key', 'accessKey', 'ak', 'AK')
  const sk = pick('secret', 'secret_key', 'secretKey', 'sk', 'SK')
  const securityToken = pick('securitytoken', 'security_token', 'securityToken', 'token', 'ST')
  if (!ak || !sk) throw new Error('STS 响应缺少 AK/SK')
  const fromExpiration = parseExpiration(body.expiration)
  const expiresIn = Number(body.expires_in ?? body.expiresIn ?? 0)
  const expiresAt = fromExpiration || (Number.isFinite(expiresIn) && expiresIn > 0
    ? Math.floor(Date.now() / 1000) + expiresIn
    : 0)
  return {
    ak,
    sk,
    securityToken: securityToken || undefined,
    expiresAt,
    refreshToken: pick('refresh_token', 'refreshToken') || undefined,
  }
}

function sourceStr(obj, names) {
  for (const n of names) {
    const v = obj[n]
    if (typeof v === 'string' && v) return v
  }
  return ''
}

/** expiration 可能是 RFC3339、秒或毫秒时间戳；统一为 Unix 秒，解析不出返回 0 */
function parseExpiration(v) {
  if (v === undefined || v === null || v === '') return 0
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const x = Number(v)
    if (!Number.isFinite(x) || x <= 0) return 0
    return x > 10_000_000_000 ? Math.floor(x / 1000) : Math.floor(x)
  }
  const ms = Date.parse(String(v))
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0
}

/**
 * code 换 STS 凭据。用注入的 fetch（测试离线打桩）。
 * 失败抛 CodeartsExchangeError，带 status / code 便于分类。
 */
export async function exchangeCode({ code, codeVerifier, dpopKey, redirectUri, clientId, fetchImpl, timeoutMs = 15000 } = {}) {
  if (!code) throw new Error('exchangeCode: 缺少 code')
  if (!codeVerifier) throw new Error('exchangeCode: 缺少 codeVerifier')
  const doFetch = fetchImpl || globalThis.fetch
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    client_id: clientId || process.env.CODEARTS_CLIENT_ID || DEFAULT_CLIENT_ID,
    redirect_uri: redirectUri || OAUTH_REDIRECT_URI,
  })
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  }
  // 关键：这里只加 DPoP，绝不能有 Authorization
  if (dpopKey) headers.DPoP = buildDpopProof(dpopKey, { method: 'POST', url: STS_TOKEN_URL })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  let text = ''
  try {
    res = await doFetch(STS_TOKEN_URL, {
      method: 'POST',
      headers,
      body: form.toString(),
      signal: controller.signal,
    })
    text = await res.text()
  } finally {
    clearTimeout(timer)
  }

  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  if (!res.ok) {
    const err = new Error(extractStsMessage(body, text) || `STS 换票失败 HTTP ${res.status}`)
    err.status = res.status
    err.code = body?.error || body?.error_code || null
    err.rawBody = text.slice(0, 500)
    throw err
  }
  const cred = parseStsResponse(body)
  cred.codeVerifier = codeVerifier
  if (dpopKey) cred.dpopKeyPem = dpopKey.pem
  cred.source = 'oauth'
  cred.nickname = cred.nickname || `codearts-${accountIdOf(cred.ak, cred.sk).slice(-4)}`
  return { credential: cred, body }
}

function extractStsMessage(body, text) {
  if (body && typeof body === 'object') {
    return body.error_description || body.message || body.error_msg || body.error || null
  }
  return String(text || '').slice(0, 200) || null
}
