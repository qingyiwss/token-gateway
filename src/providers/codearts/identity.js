/**
 * CodeArts 账号身份：凭据 → 稳定 id、昵称、展示名。
 *
 * 两种凭据的身份规则不同（参考实现 codearts_common.rs）：
 * - AK/SK：`ca-` + sha256(`{ak}:{sk}`)[:12]
 * - OAuth：`ca-o-` + sha256(`u:{user_id}` 或 `d:{domain_id}`)[:12]
 *
 * OAuth 的 AK/SK 每次续期都会变，所以**绝不能**用 AK/SK 做 OAuth 账号的 id，
 * 否则每半小时就会出现一个新账号。
 */

import { createHash } from 'node:crypto'

import { jwtPayload } from '../../shared/identity.js'

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function accountIdOf(ak, sk) {
  return `ca-${digest(`${ak}:${sk}`).slice(0, 12)}`
}

export function oauthAccountIdOf(userId, domainId) {
  const uid = typeof userId === 'string' ? userId.trim() : ''
  const did = typeof domainId === 'string' ? domainId.trim() : ''
  if (uid !== '') return `ca-o-${digest(`u:${uid}`).slice(0, 12)}`
  return `ca-o-${digest(`d:${did}`).slice(0, 12)}`
}

export function isOauthCredential(credential) {
  return credential?.source === 'oauth'
    || (typeof credential?.securityToken === 'string' && credential.securityToken !== '')
}

/**
 * 账号稳定 id。OAuth 优先用解出来的 user_id；解不出来时退回 AK/SK 规则
 * （至少不会崩，代价是续期后会换 id，登录流程会尽量把 user_id 解出来）。
 */
export function accountIdFor(credential) {
  if (isOauthCredential(credential)) {
    const uid = String(credential?.userId ?? '')
    const did = String(credential?.domainId ?? '')
    if (uid !== '' || did !== '') return oauthAccountIdOf(uid, did)
  }
  return accountIdOf(String(credential?.ak ?? ''), String(credential?.sk ?? ''))
}

/**
 * 从 refresh_token（JWT）的 `user_profile` 解昵称。
 *
 * 上游没有任何在线端点能给用户名（`/snap-manager/v1/statistics/plugin`
 * 里没有用户名字段），refresh_token 的载荷是唯一来源。
 *
 * 取值顺序：`principal_urn` 末段 → `account_name`；
 * root 用户裸取，子用户拼成 `子用户名@账号名`。
 */
/** `user_profile` 可能是对象，也可能是 base64url 的 JSON 字符串。 */
function profileOfToken(token) {
  const payload = jwtPayload(token)
  const raw = payload?.user_profile
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw === 'string' && raw !== '') {
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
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

export function nicknameFromRefreshToken(token) {
  const profile = profileOfToken(token)
  if (profile === null || typeof profile !== 'object') return ''
  const urn = typeof profile.principal_urn === 'string' ? profile.principal_urn.trim() : ''
  const urnName = urn === '' ? '' : urn.split('/').filter(Boolean).pop() ?? ''
  const accountName = typeof profile.account_name === 'string' ? profile.account_name.trim() : ''
  const isRoot = profile.principal_is_root_user === true || profile.principal_is_root_user === 'true'
  const name = urnName !== '' ? urnName : accountName
  if (name === '') return ''
  if (isRoot || accountName === '' || name === accountName) return name
  return `${name}@${accountName}`
}

const isHex32 = value => /^[0-9a-f]{32}$/.test(value)
const isZero32 = value => /^0{32}$/.test(value)

/**
 * 从 STS 的 security_token 里解 user_id / domain_id。
 *
 * 双假设解码（参考实现）：① a-p 自编码（每字节两个字母，nibble = c - 'a'）；
 * ② base64url。解码后按 candidate 起点扫「32 位 hex 的 domain + 相邻 32B user」。
 *
 * 解不出来返回空串——登录流程会放宽处理，不因解不出身份就把凭据丢掉。
 */
export function identityFromSecurityToken(token) {
  const text = String(token ?? '')
  if (text === '') return { userId: '', domainId: '' }
  for (const raw of [decodeApEncoded(text), decodeB64url(text)]) {
    if (raw === '') continue
    const hit = scanIdentity(Buffer.from(raw, 'latin1'))
    if (hit !== null) return hit
  }
  return { userId: '', domainId: '' }
}

/** a-p 编码 → 原始字节（latin1 字符串，每字符一字节）。 */
function decodeApEncoded(token) {
  if (token.length % 2 !== 0 || token.length < 166 || !/^[a-p]+$/.test(token)) return ''
  let out = ''
  for (let i = 0; i < token.length; i += 2) {
    const hi = token.charCodeAt(i) - 97
    const lo = token.charCodeAt(i + 1) - 97
    out += String.fromCharCode((hi << 4) | lo)
  }
  return out
}

function decodeB64url(token) {
  const cleaned = token.trim().replace(/=+$/, '')
  if (cleaned.length < 111) return ''
  if (!/^[A-Za-z0-9\-_+/]+$/.test(cleaned)) return ''
  try {
    const buf = Buffer.from(cleaned.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    return buf.length >= 83 ? buf.toString('latin1') : ''
  } catch {
    return ''
  }
}

function scanIdentity(raw) {
  const candidates = []
  if (raw.length >= 3) {
    const plen = (raw[1] << 8) | raw[2]
    candidates.push(3 + plen, 3 + plen + 32)
  }
  if (raw.length >= 2) {
    const plen = (raw[0] << 8) | raw[1]
    candidates.push(2 + plen, 2 + plen + 32)
  }
  for (const base of candidates) {
    if (base + 64 > raw.length) continue
    const domain = raw.toString('latin1', base, base + 32)
    const user = raw.toString('latin1', base + 32, base + 64)
    if (!isHex32(domain) || isZero32(domain)) continue
    return {
      userId: isHex32(user) && !isZero32(user) ? user : '',
      domainId: domain,
    }
  }
  return null
}

/** `provider|uid:<id>` 形式的去重键，与 buddy/raccoon 同一形状。 */
export function identityKeyOf(credential) {
  return `codearts|uid:${accountIdFor(credential)}`
}

/** 展示名：手机号优先（打码）→ 昵称 → refresh_token 里解出的名字 → 账号 id。 */
export function displayNameOf(credential) {
  const phone = typeof credential?.user_phone === 'string' ? credential.user_phone.trim() : ''
  if (phone !== '') return phone
  const nickname = typeof credential?.nickname === 'string' ? credential.nickname.trim() : ''
  if (nickname !== '') return nickname
  const fromToken = nicknameFromRefreshToken(credential?.refreshToken)
  if (fromToken !== '') return fromToken
  return accountIdFor(credential)
}
