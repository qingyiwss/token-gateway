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
