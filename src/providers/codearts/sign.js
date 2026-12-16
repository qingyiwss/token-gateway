/**
 * CodeArts（华为云 Snap 平台）请求签名：华为云 APIG 的 SDK-HMAC-SHA256。
 *
 * 纯函数，零网络——签名最容易错又最难查（错一个字节就是 401 APIG.0301，
 * 上游不会告诉你差在哪），所以单独成文件，并配四组官方向量做逐字节断言
 * （见 test/codearts-sign.test.js）。
 *
 * 出处：参考实现 `.tmp/ref/twa_src-tauri_src_tasks_codearts_sign.rs`（逐函数对齐）。
 */

import { createHash, createHmac } from 'node:crypto'

const ALGORITHM = 'SDK-HMAC-SHA256'
const UNRESERVED = /[A-Za-z0-9\-_.~]/g

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

export function hmacSha256Hex(key, data) {
  return createHmac('sha256', key).update(data).digest('hex')
}

/** UTC 时间戳：20261117T120000Z。 */
export function fmtSdkDate(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/** RFC3986 编码：只保留 A-Z a-z 0-9 - _ . ~，其余 %XX 大写。 */
export function uriEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * 规范化查询串：逐对编码后按 (key, value) 字典序排序再用 & 连接。
 *
 * 参考实现按编码后的字符串排序，且把不带 `=` 的裸参数视为 value 为空串。
 */
export function canonicalQuery(search) {
  const raw = String(search ?? '').replace(/^\?/, '')
  if (raw === '') return ''
  const pairs = []
  for (const part of raw.split('&')) {
    if (part === '') continue
    const eq = part.indexOf('=')
    const key = eq === -1 ? part : part.slice(0, eq)
    const value = eq === -1 ? '' : part.slice(eq + 1)
    pairs.push([uriEncode(decodeSafe(key)), uriEncode(decodeSafe(value))])
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

function decodeSafe(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 规范化 URI：取 path，不以 / 结尾时补 /。 */
export function canonicalPath(pathname) {
  const path = pathname === '' ? '/' : pathname
  return path.endsWith('/') ? path : `${path}/`
}

/**
 * 生成本次请求要发的头。
 *
 * @param {object} input
 * @param {string} input.ak              AccessKeyId
 * @param {string} input.sk             SecretAccessKey
 * @param {string} [input.securityToken] OAuth 临时凭据的 security_token
 * @param {string} input.method          GET / POST
 * @param {string} input.url             完整 URL（协议 + host [+ 端口] + path + query）
 * @param {string|Buffer} [input.body]   请求体；GET 传空
 * @param {Record<string,string>} [input.extraHeaders] 参与签名的小写头
 * @param {string} [input.sdkDate]       固定时间戳（测试用）
 * @returns {{headers: Record<string,string>, canonicalRequest: string, stringToSign: string, authorization: string}}
 */
export function signRequest({ ak, sk, securityToken, method, url, body = '', extraHeaders = {}, sdkDate }) {
  const u = new URL(url)
  const date = sdkDate ?? fmtSdkDate()
  const bodyText = Buffer.isBuffer(body) ? body.toString('utf8') : String(body ?? '')
  const bodyHash = sha256Hex(bodyText)

  // 参与签名的头：小写、按名排序。extra 头在前（值相同则按名序覆盖不了，
  // 这里用 Map 合并后统一排序，名字重复以 extra 为准）。
  const merged = new Map()
  for (const [name, value] of Object.entries(extraHeaders)) {
    merged.set(name.toLowerCase(), String(value).trim())
  }
  // 总是补 content-type：参考实现对 GET 也补，缺了签名对不上。
  if (!merged.has('content-type')) merged.set('content-type', 'application/json')
  if (!merged.has('host')) merged.set('host', u.host)
  merged.set('x-sdk-date', date)
  if (typeof securityToken === 'string' && securityToken !== '') {
    merged.set('x-security-token', securityToken)
    merged.set('x-sdk-content-sha256', bodyHash)
  }

  const names = [...merged.keys()].sort()
  const canonicalHeaders = names.map(name => `${name}:${merged.get(name)}\n`).join('')
  const signedHeaders = names.join(';')

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(u.pathname),
    canonicalQuery(u.search),
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n')

  const stringToSign = `${ALGORITHM}\n${date}\n${sha256Hex(canonicalRequest)}`
  const signature = hmacSha256Hex(sk, stringToSign)
  const authorization = `${ALGORITHM} Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  // 发给上游的头：签名头 + Authorization。不在上面的头（UA、ide-*、traceid）
  // 不参与签名，由调用方另加。
  const headers = { ...Object.fromEntries(merged) }
  headers.authorization = authorization
  return { headers, canonicalRequest, stringToSign, authorization }
}
