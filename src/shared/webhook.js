/** 打码后的 webhook 尾巴：够用户确认配的是哪一条，又不泄露 key。 */
export function maskWebhook(url) {
  if (typeof url !== 'string' || url === '') return ''
  const match = /key=([A-Za-z0-9-]+)$/.exec(url)
  if (match === null) return '（已配置）'
  const key = match[1]
  return key.length <= 8 ? `…${key}` : `…${key.slice(-8)}`
}
