// CodeArts 凭据续期：STS refresh_token + DPoP。
//
// 出处：.tmp/ref/twa_src-tauri_src_tasks_codearts_credential.rs
//
// 两条铁律：
//   1. STS 请求绝不带 Authorization（会被当 AK/SK 解析 → 401 APIGW.0301）；
//   2. 续期失败但旧凭据还没过期时，**返回旧凭据**——否则一次网络抖动会被上层
//      判成账号死亡，健康账号被下线。

import { STS_TOKEN_URL, buildDpopProof, parseStsResponse, DEFAULT_CLIENT_ID } from './oauth.js'

/** 提前续期窗口：spec A3 定为 30 分钟 */
export const REFRESH_LEAD_MS = 30 * 60 * 1000

/** 凭据缺续期材料、只能重新登录时抛这个 */
export class CodeartsReloginError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CodeartsReloginError'
    this.kind = 'relogin'
    this.retryable = false
  }
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

/** 剩余有效期（毫秒）；0 表示未知有效期 */
export function expiresAtMs(credential) {
  const at = Number(credential?.expiresAt)
  if (Number.isFinite(at) && at > 0) return at * 1000
  // 兜底：兼容 buddy 字段名 expires_at（毫秒；>1e12 视为毫秒，否则当秒）
  const fallback = Number(credential?.expires_at)
  if (Number.isFinite(fallback) && fallback > 0) return fallback > 1e12 ? fallback : fallback * 1000
  return 0
}

/** 快到期（或已过期）且还有 refresh_token —— 需要续期 */
export function needsRefresh(credential, leadMs = REFRESH_LEAD_MS) {
  if (!credential) return false
  if (!credential.refreshToken) return false
  const exp = expiresAtMs(credential)
  if (exp === 0) return false
  return exp - Date.now() <= leadMs
}

/** 现在还能用吗（无有效期 = 视为可用，交给上游判定） */
export function usableNow(credential) {
  const exp = expiresAtMs(credential)
  return exp === 0 || exp > Date.now()
}

/**
 * 续期。成功返回新凭据（AK/SK/ST 全换，refresh_token 轮换）。
 * 网络/5xx 失败且旧凭据仍在有效期 → 返回旧凭据并在 `stale` 上标记；
 * 缺 refresh_token 或上游明确判 auth → 抛 CodeartsReloginError。
 */
export async function refreshCredential(credential, { fetchImpl, timeoutMs = 15000, leadMs = REFRESH_LEAD_MS } = {}) {
  if (!credential || typeof credential !== 'object') {
    throw new CodeartsReloginError('CodeArts 凭据缺失')
  }
  if (!credential.refreshToken) {
    throw new CodeartsReloginError('CodeArts 凭据已过期且没有 refresh_token，请重新登录')
  }
  if (!needsRefresh(credential, leadMs)) return credential
  // STS 要求续期请求与首次登录携带**同一个** code_verifier（参考实现 oauth.rs
  // 的硬前置：没有它就抛「凭据缺少续期材料」）。只在本地判死，不发必然失败的请求。
  if (!credential.codeVerifier) {
    throw new CodeartsReloginError('CodeArts 凭据缺少 code_verifier（续期材料），请重新登录')
  }

  const doFetch = fetchImpl || globalThis.fetch
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: credential.refreshToken,
    code_verifier: credential.codeVerifier,
    client_id: process.env.CODEARTS_CLIENT_ID || DEFAULT_CLIENT_ID,
  })
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  }
  if (credential.dpopKeyPem) {
    try {
      const { createPrivateKey, createPublicKey } = await import('node:crypto')
      const privateKey = createPrivateKey(credential.dpopKeyPem)
      const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
      headers.DPoP = buildDpopProof(
        { pem: credential.dpopKeyPem, jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } },
        { method: 'POST', url: STS_TOKEN_URL },
      )
    } catch {
      // 密钥坏了：不带 DPoP 让上游判，别在这里造一个新错误类型
    }
  }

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
  } catch (error) {
    clearTimeout(timer)
    if (usableNow(credential)) return { ...credential, stale: true, refreshError: String(error?.message || error) }
    throw new CodeartsReloginError(`续期请求失败且凭据已过期：${error?.message || error}`)
  }
  clearTimeout(timer)

  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }

  if (!res.ok) {
    // 4xx（除 429）= 续期令牌失效，只能重新登录
    const relogin = res.status >= 400 && res.status < 500 && res.status !== 429
    if (relogin) {
      throw new CodeartsReloginError(
        `续期被拒 HTTP ${res.status}：${body?.error_description || body?.error_msg || body?.error || body?.error_code || ''}`.trim(),
      )
    }
    if (usableNow(credential)) return { ...credential, stale: true, refreshError: `HTTP ${res.status}` }
    throw new CodeartsReloginError(`续期失败 HTTP ${res.status} 且凭据已过期`)
  }

  let fresh
  try {
    fresh = parseStsResponse(body)
  } catch (error) {
    if (usableNow(credential)) return { ...credential, stale: true, refreshError: String(error?.message || error) }
    throw new CodeartsReloginError(`续期响应缺 AK/SK 且凭据已过期`)
  }

  return {
    ...credential,
    ak: fresh.ak,
    sk: fresh.sk,
    // 上游没下发新 ST 时必须显式清掉旧的：STS 临时凭据的 security_token 与
    // AK 绑定，沿用旧值会让新 AK 带着过期 ST 去签名（401 且看不出原因）。
    securityToken: fresh.securityToken,
    // 不能写 `fresh.expiresAt || credential.expiresAt`：解析不出有效期时
    // parseStsResponse 给 0，沿用旧值等于把「已过期」的旧期限贴到新凭据上，
    // 下一轮又会立刻判过期。0 = 未知，交给 usableNow 放行。
    expiresAt: fresh.expiresAt,
    refreshToken: fresh.refreshToken || credential.refreshToken,
    // 轮换后的 refresh_token 同样要保住 DPoP 私钥——没有它下一次续期会被 STS 拒。
    codeVerifier: credential.codeVerifier,
    dpopKeyPem: credential.dpopKeyPem,
    source: credential.source || 'oauth',
    stale: false,
  }
}

export { nowSec }
