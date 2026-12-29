/**
 * 商汤（raccoon）每日积分：只查状态（领取需浏览器手动完成，上游有 TRACELESS 验证码）。
 * 从 src/claim.js 按渠道拆出（021 P2），并消除 claim → providers/raccoon.js 的反向依赖：
 * 这里不再 import raccoon 适配器，协议常量/头构造自持（与适配器实测一致）。
 *
 * ## 规则变更（2026-12-09 官方公告）
 *
 * > 即日起，商汤小浣熊每日积分领取方式已调整为手动领取，每日积分额度保持不变，
 * > 领取后仍可使用 7 天。
 *
 * 判据：`GET /api/web/office/v3/setting_info` 的 `data.daily_point_claim`：
 * `{enabled, status: 'claimable'|'claimed', points, business_date_timestamp}`。
 * 兜底读 bills 里的 `daily_grant`（有=已领）。
 */

import { checkinHeaders, num, str } from './buddy.js'

/** 商汤 API 基址（与 providers/raccoon.js 的 RACCOON_API_BASE 一致，避免反向依赖）。 */
const RACCOON_API_BASE = 'https://www.xiaohuanxiong.com'

/** 商汤的领取接口 */
const RACCOON_PREPARE = '/api/web/points/v2/daily-claim/prepare'
const RACCOON_CLAIM = '/api/web/points/v2/daily-claim'

/** 商汤的领取错误码。从客户端里读到的完整表。 */
const RACCOON_CLAIM_CODE = {
  1000201: 'captchaInvalid',
  1000202: 'captchaUnavailable',
  1000203: 'expired',
  1000204: 'alreadyClaimed',
  1000205: 'processing',
  1000206: 'failed',
  1000207: 'expired',
}

/** 北京时间日期键 YYYY-MM-DD */
export function beijingDayKey(date = new Date()) {
  const ms = date instanceof Date ? date.getTime() : Number.NaN
  if (!Number.isFinite(ms)) return ''
  const shifted = new Date(ms + 8 * 3600 * 1000)
  if (Number.isNaN(shifted.getTime())) return ''
  return shifted.toISOString().slice(0, 10)
}

/** 某天最后一毫秒（北京时间）的 epoch 毫秒 */
function dayEndMs(dayKey) {
  return Date.parse(`${dayKey}T23:59:59.999+08:00`)
}

/** 从 bills 响应里取出条目。上游在不同版本里用过 items / bills / 裸数组。 */
export function billItems(body) {
  const data = body?.data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.bills)) return data.bills
  if (Array.isArray(body)) return body
  if (Array.isArray(data)) return data
  return []
}

/**
 * 看账单里今天的每日积分状态（`setting_info` 不可用时的兜底判据）。
 *
 * 返回 `{ granted: false }` 或 `{ granted: true, extended, points, expireAt }`。
 */
export function todayGrantOf(items, now = new Date()) {
  const today = beijingDayKey(now)
  const grants = (Array.isArray(items) ? items : []).filter(item => {
    if (item === null || typeof item !== 'object') return false
    if (item.biz_type !== 'daily_grant') return false
    // 037：判「今天发放」用 created_at（发放时刻），不是 grant_at（批次标记）；
    // 0 积分的状态行不是发放记录，必须排除。这是 raccoon2api-hub README 的实测口径：
    // 原实现只看 grant_at 会把「今天的状态行」误判成「今天已发放」。
    if (!(Number(item.points ?? 0) > 0)) return false
    const stamp = typeof item.created_at === 'string' && item.created_at !== ''
      ? item.created_at
      : item.grant_at
    if (typeof stamp !== 'string' || stamp === '') return false
    const at = Date.parse(stamp)
    if (!Number.isFinite(at)) return false
    return beijingDayKey(new Date(at)) === today
  })

  if (grants.length === 0) return { granted: false }

  const grant = grants[0]
  const expireMs = Date.parse(String(grant.expire_at ?? ''))
  return {
    granted: true,
    extended: Number.isFinite(expireMs) && expireMs > dayEndMs(today),
    points: Math.abs(Number(grant.points ?? 0)) || 0,
    expireAt: String(grant.expire_at ?? ''),
  }
}

/** GET 一个商汤接口（仅 Accept/Authorization，与官方 apiGetJson 一致），返回 { status, body, text }。不抛。 */
async function raccoonGet(path, credential, timeoutMs = 25_000) {
  try {
    const response = await fetch(`${RACCOON_API_BASE}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.access_token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    return { status: response.status, body, text }
  } catch (error) {
    return { status: 0, body: null, text: String(error?.message ?? error) }
  }
}

/**
 * 查商汤账号今天的领取状态。
 *
 * 返回：
 * - `claimable: true`  今天还能领（`points` 是可领额度）
 * - `claimable: false` 今天已领
 * - `claimable: null`  查不到（token 失效或接口异常），附 `reason`
 *
 * 这是**只读**操作，可以放心地按任意频率调用。
 */
export async function fetchRaccoonClaimStatus(credential, now = new Date()) {
  // 主判据：setting_info
  const setting = await raccoonGet('/api/web/office/v3/setting_info', credential)

  if (setting.status === 401 || setting.status === 403) {
    return { claimable: null, reason: '登录已失效，请重新扫码' }
  }

  const claim = setting.body?.data?.daily_point_claim
  if (setting.status === 200 && claim !== null && typeof claim === 'object') {
    // 037：业务日必须是今天。跨日后 setting_info 可能还带着昨天的状态，
    // 拿它判「今天已领/可领」会错一天——不是今日就退回 bills 兜底。
    const businessMs = Number(claim.business_date_timestamp)
    const businessKnown = Number.isFinite(businessMs) && businessMs > 0
    // 037：业务日缺失时只采信「已领」（保守，不会多发）；claimable 走 bills 兜底，
    // 避免把跨日残留的 claimable 当成今天可领。
    const businessIsToday = businessKnown
      ? beijingDayKey(new Date(businessMs)) === beijingDayKey(now)
      : String(claim.status ?? '') === 'claimed'
    if (businessIsToday) {
      const status = String(claim.status ?? '')
      const enabled = claim.enabled !== false
      const points = Number(claim.points ?? 0) || 0

      if (!enabled) {
        return { claimable: false, enabled: false, points: 0, reason: '每日积分活动未开启' }
      }
      if (status === 'claimed') {
        return { claimable: false, enabled: true, points: 0, claimedPoints: points }
      }
      if (status === 'claimable') {
        return { claimable: true, enabled: true, points }
      }
      // 其它未知状态：不臆断
      return { claimable: null, enabled, points, reason: `未知状态 ${status || '(空)'}` }
    }
  }

  // 兜底：读 bills 看今天有没有 daily_grant
  const bills = await raccoonGet('/api/web/points/v2/bills?paging.limit=10&type=all', credential)
  if (bills.status !== 200) {
    return { claimable: null, reason: `查询失败 HTTP ${bills.status}` }
  }
  const grant = todayGrantOf(billItems(bills.body), now)
  return grant.granted
    ? { claimable: false, enabled: true, points: 0, claimedPoints: grant.points, via: 'bills' }
    : { claimable: true, enabled: true, points: 0, via: 'bills', reason: '未在账单中找到今日发放' }
}

/**
 * 兼容旧调用点：原本的「商汤签到」。
 *
 * 新规则下签到不复存在（没有自动发放可续期），这里改为只查状态。
 * 保留导出名是为了不让调用方改了又漏——实际语义已变成「检查」。
 *
 * @deprecated 用 fetchRaccoonClaimStatus
 */
export async function signInRaccoon(credential) {
  const status = await fetchRaccoonClaimStatus(credential)

  if (status.claimable === null) {
    return { kind: 'failed', message: status.reason ?? '查询失败' }
  }
  if (status.claimable === false) {
    return {
      kind: 'already',
      points: status.claimedPoints ?? 0,
      message: status.claimedPoints > 0
        ? `今天已领取 ${status.claimedPoints} 积分`
        : '今天已领取',
    }
  }
  // 可领但领不了——需要用户在浏览器里手动点
  return {
    kind: 'needs-manual',
    points: status.points,
    message: `今日 ${status.points || 300} 积分待领取，需在浏览器中手动领取`,
  }
}

/**
 * 商汤：申请领取令牌。
 *
 * 这一步**不需要人机验证**，可以安全调用——它只返回「今天能领多少」，
 * 不消耗额度。
 */
export async function prepareRaccoonClaim(credential, product) {
  let response
  try {
    response = await fetch(`${product.endpoint}${RACCOON_PREPARE}`, {
      method: 'POST',
      headers: checkinHeaders(credential, product),
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    return { ok: false, message: `网络错误：${error?.message ?? error}` }
  }

  const body = await response.json().catch(() => null)
  if (body === null) return { ok: false, message: `响应不是 JSON（HTTP ${response.status}）` }
  if (Number(body.code) !== 0) {
    const code = Number(body.code)
    return { ok: false, code, message: str(body.details) || str(body.message) || '申请失败' }
  }

  const data = body.data
  if (data === null || typeof data !== 'object') return { ok: false, message: '响应缺少 data' }

  return {
    ok: true,
    claimToken: str(data.claim_token),
    businessDate: str(data.business_date),
    points: num(data.points),
  }
}

/**
 * 商汤：提交领取。
 *
 * `captchaParam` 必须来自**官方滑块的返回值**。这里不做任何伪造——
 * 拿不到有效值时会返回 captchaInvalid。
 */
export async function claimRaccoonPoints(credential, product, { claimToken, captchaParam }) {
  if (typeof claimToken !== 'string' || claimToken === '') {
    return { kind: 'failed', message: '缺少 claim_token' }
  }
  if (typeof captchaParam !== 'string' || captchaParam === '') {
    return { kind: 'failed', message: '缺少 captcha_param（需要先完成滑块验证）' }
  }

  let response
  try {
    response = await fetch(`${product.endpoint}${RACCOON_CLAIM}`, {
      method: 'POST',
      headers: checkinHeaders(credential, product),
      body: JSON.stringify({ claim_token: claimToken, captcha_param: captchaParam }),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    return { kind: 'failed', message: `网络错误：${error?.message ?? error}` }
  }

  const body = await response.json().catch(() => null)
  if (body === null) return { kind: 'failed', message: `响应不是 JSON（HTTP ${response.status}）` }

  const code = Number(body.code)
  if (code === 0) {
    const data = body.data ?? {}
    return {
      kind: 'claimed',
      points: num(data.points ?? data.credit),
      availablePoints: num(data.available_points),
    }
  }

  const kind = RACCOON_CLAIM_CODE[code]
  if (kind === 'alreadyClaimed') return { kind: 'already-claimed', message: str(body.details) || '今天已领取' }
  if (kind === 'captchaInvalid') return { kind: 'captcha-invalid', message: str(body.details) || '验证失败，请重新验证' }
  if (kind === 'expired') return { kind: 'expired', message: '领取令牌已过期，请重新申请' }

  return { kind: 'failed', code, message: str(body.details) || str(body.message) || '领取失败' }
}
