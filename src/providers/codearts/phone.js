/**
 * CodeArts 账号手机号：展示名手机号优先。
 *
 * 手机号只能从 IAM 读：`GET https://iam.cn-north-4.myhuaweicloud.com/v3.0/OS-USER/users/{id}`
 * 返回 `user.phone`（形如 `0086-13800138000`），用登录换来的临时 AK/SK + security_token
 * 按同一套 SDK-HMAC-SHA256 签名即可。按 IAM 用户缓存 6 小时（失败也缓存为空串）。
 *
 * 全程 best-effort：任何一步失败都返回空串，展示名退回原昵称——
 * 取名绝不能拖垮登录或续期。
 */

import { jwtPayload } from '../../shared/identity.js'
import { signRequest } from './sign.js'

const IAM_HOST = 'https://iam.cn-north-4.myhuaweicloud.com'
const IAM_TIMEOUT_MS = 8_000
const PHONE_TTL_MS = 6 * 60 * 60 * 1000
const PHONE_CACHE_CAP = 1024

const phoneByIamUser = new Map()

/** 仅测试用：清空手机号缓存。 */
export function __clearCodeartsPhoneCache() {
  phoneByIamUser.clear()
}

function rememberPhone(iamUserId, phone) {
  if (phoneByIamUser.size >= PHONE_CACHE_CAP) {
    for (const [key, value] of phoneByIamUser) {
      if (Date.now() - value.at >= PHONE_TTL_MS) phoneByIamUser.delete(key)
    }
    if (phoneByIamUser.size >= PHONE_CACHE_CAP * 2) phoneByIamUser.clear()
  }
  phoneByIamUser.set(iamUserId, { at: Date.now(), phone })
}

/**
 * 手机号打码：`0086-13800138000` → `138****8000`。
 *
 * 去掉国家码；不足 11 位不算手机号，返回空串让调用方退回原昵称。
 */
export function maskPhone(raw) {
  let digits = String(raw ?? '').replace(/\D/g, '')
  if (digits.length > 11 && digits.startsWith('0086')) digits = digits.slice(4)
  else if (digits.length > 11 && digits.startsWith('86')) digits = digits.slice(2)
  if (digits.length < 11) return ''
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

function parseProfile(token) {
  const payload = jwtPayload(token)
  const raw = payload?.user_profile
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw === 'string' && raw !== '') {
    try {
      const text = Buffer.from(raw, 'base64url').toString('utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      try {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object') return parsed
      } catch {
        return null
      }
    }
  }
  return null
}

/** refresh_token 的 user_profile 里的 IAM 用户 id（`principal_id` 优先）。 */
export function principalIdFromRefreshToken(token) {
  const profile = parseProfile(token)
  if (profile === null) return ''
  for (const key of ['principal_id', 'user_id']) {
    const value = typeof profile[key] === 'string' ? profile[key].trim() : ''
    if (value !== '') return value
  }
  return ''
}

/**
 * 读账号自己的手机号（已打码）。失败返回空串，不抛。
 */
export async function fetchAccountPhone(credential, { fetchImpl, timeoutMs = IAM_TIMEOUT_MS } = {}) {
  const iamUserId = principalIdFromRefreshToken(credential?.refreshToken)
  const ak = typeof credential?.ak === 'string' ? credential.ak : ''
  const sk = typeof credential?.sk === 'string' ? credential.sk : ''
  const securityToken = typeof credential?.securityToken === 'string' ? credential.securityToken : ''
  if (iamUserId === '' || ak === '' || sk === '' || securityToken === '') return ''

  const hit = phoneByIamUser.get(iamUserId)
  if (hit !== undefined && Date.now() - hit.at < PHONE_TTL_MS) return hit.phone

  const doFetch = fetchImpl || globalThis.fetch
  try {
    const url = `${IAM_HOST}/v3.0/OS-USER/users/${encodeURIComponent(iamUserId)}`
    const signed = signRequest({ ak, sk, securityToken, method: 'GET', url, body: '' })
    const headers = { ...signed.headers }
    delete headers.host
    const response = await doFetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      rememberPhone(iamUserId, '')
      return ''
    }
    const body = await response.json().catch(() => null)
    const phone = maskPhone(body?.user?.phone)
    rememberPhone(iamUserId, phone)
    return phone
  } catch {
    rememberPhone(iamUserId, '')
    return ''
  }
}
