/**
 * 上游账号的身份与展示名规则（buddy / raccoon 共用的纯函数）。
 *
 * 合并自 upstream.js 与 providers/raccoon.js 的两份重复实现（021 P2）：
 * jwtPayload / maskPhone / phoneFromCredential / nicknameOf 只保留这一份。
 */

/** 从 JWT 里取载荷；失败返回 undefined（不抛）。 */
export function jwtPayload(token) {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

/** 手机号打码：13800000000 → 138****0000。非手机号原样返回。 */
export function maskPhone(value) {
  if (typeof value !== 'string') return ''
  const digits = value.trim()
  if (!/^1[3-9]\d{9}$/.test(digits)) return digits
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

/**
 * 从凭据或 JWT 里找手机号。只认中国大陆手机号形态——
 * `preferred_username` 有时放邮箱，那种情况不能当手机号用。
 */
export function phoneFromCredential(credential, payload = jwtPayload(credential?.access_token)) {
  const candidates = [
    payload?.preferred_username,
    payload?.phone_number,
    credential?.phone,
    credential?.mobile,
    credential?.phone_number,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (/^1[3-9]\d{9}$/.test(trimmed)) return trimmed
    // 带国家码的也收下，去掉 +86 再判断一次
    if (/^\+?861[3-9]\d{9}$/.test(trimmed)) return trimmed.replace(/^\+?86/, '')
  }
  return ''
}

/**
 * 账号的展示名：**手机号优先**。
 *
 * 取值顺序：preferred_username/phone → credential.nickname → nickname/name。
 * 手机号一律打码后展示：完整号码是个人信息，管理台只需要能区分账号。
 */
export function nicknameOf(credential) {
  const payload = jwtPayload(credential?.access_token)

  const phone = phoneFromCredential(credential, payload)
  if (phone !== '') return maskPhone(phone)

  for (const candidate of [credential?.nickname, payload?.nickname, payload?.name]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return ''
}

/**
 * 上游账号的唯一身份。
 *
 * 用同一个上游 user_id 重复登录/导入时应更新原条目，而不是在池里多一条——
 * 否则同一个账号会被当成两个独立账号交替使用，等于对上游把并发翻倍。
 */
export function identityOf(credential, provider = 'buddy') {
  const userId = typeof credential?.user_id === 'string' ? credential.user_id.trim() : ''
  if (userId !== '') return `${provider}|uid:${userId}`
  const token = typeof credential?.access_token === 'string' ? credential.access_token : ''
  return token === '' ? '' : `${provider}|tok:${token}`
}
