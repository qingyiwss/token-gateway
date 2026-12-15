/**
 * codebuddy 每日签到（100 credit/天，全自动）。
 * 从 src/claim.js 按渠道拆出（021 P2）。
 */

/** codebuddy 的签到接口。与插件里实测的一致。 */
const BUDDY_CHECKIN_STATUS = '/v2/billing/meter/checkin-activity-status'
const BUDDY_DAILY_CHECKIN = '/v2/billing/meter/daily-checkin'

/** 领取结果码。来自实测 + 插件内的常量定义。 */
const CLAIM_CODE = {
  /** 成功 */
  ok: 0,
  /** 今天已签到（两个变体，上游都用过）*/
  alreadyClaimed: [10001, 1001],
  /** 无资格 */
  noQualification: 1002,
  /** 活动结束 */
  activityEnded: 1003,
}

export function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function str(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 查 codebuddy 的签到状态。
 *
 * 返回 `null` 表示查询失败（不抛），让调用方跳过这个账号继续处理别的。
 */
export async function fetchBuddyCheckinStatus(credential, product) {
  let response
  try {
    response = await fetch(`${product.endpoint}${BUDDY_CHECKIN_STATUS}`, {
      method: 'POST',
      headers: checkinHeaders(credential, product),
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return null
  }

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code) !== 0) return null

  const data = body.data
  if (data === null || typeof data !== 'object') return null

  return {
    active: data.active === true,
    todayCheckedIn: data.today_checked_in === true,
    streakDays: num(data.streak_days),
    dailyCredit: num(data.daily_credit),
    totalCredits: num(data.total_credits),
    activityName: str(data.activity_name),
    claimButtonText: str(data.claim_button_text),
    endTime: str(data.end_time),
  }
}

/**
 * 执行 codebuddy 签到。
 *
 * 返回 `{ kind, ... }`，kind 取值：
 * - `claimed` 领到了（带 credit / streakDays）
 * - `already-claimed` 今天已领过
 * - `inactive` 无资格或活动结束
 * - `failed` 其它失败
 */
export async function claimBuddyCheckin(credential, product) {
  let response
  try {
    response = await fetch(`${product.endpoint}${BUDDY_DAILY_CHECKIN}`, {
      method: 'POST',
      headers: checkinHeaders(credential, product),
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    return { kind: 'failed', message: `网络错误：${error?.message ?? error}` }
  }

  const body = await response.json().catch(() => null)
  if (body === null) {
    return { kind: 'failed', message: `响应不是 JSON（HTTP ${response.status}）` }
  }

  const code = Number(body.code)
  const message = str(body.msg)

  if (CLAIM_CODE.alreadyClaimed.includes(code)) {
    return { kind: 'already-claimed', message: message || '今天已签到' }
  }
  if (code === CLAIM_CODE.noQualification || code === CLAIM_CODE.activityEnded) {
    return { kind: 'inactive', message: message || '当前无领取资格' }
  }
  if (code !== CLAIM_CODE.ok) {
    return { kind: 'failed', code, message: message || '领取失败' }
  }

  const data = body.data
  if (data === null || typeof data !== 'object') {
    return { kind: 'failed', code, message: '领取响应缺少 data 字段' }
  }

  return {
    kind: 'claimed',
    credit: num(data.credit),
    streakDays: num(data.streak_days),
    isStreakDay: data.is_streak_day === true,
  }
}

/**
 * 签到请求的头（buddy 走基础头；raccoon 用 product.headerBuilder 注入完整头）。
 */
export function checkinHeaders(credential, product) {
  const headers = {
    Authorization: `Bearer ${credential.access_token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }

  if (product.headerBuilder !== undefined) {
    // 渠道自带完整的头构造（如 raccoon 需要 X-Client-* 系列）
    Object.assign(headers, product.headerBuilder(credential))
  } else {
    headers['X-Domain'] = product.apiDomain
    headers['X-Product'] = product.deploymentType ?? 'SaaS'
    headers['X-Product-Code'] = product.productCode
    headers['User-Agent'] = product.userAgent
  }

  if (typeof credential.user_id === 'string' && credential.user_id !== '') {
    headers['X-User-Id'] = credential.user_id
  }
  if (typeof credential.enterprise_id === 'string' && credential.enterprise_id !== '') {
    headers['X-Enterprise-Id'] = credential.enterprise_id
    headers['X-Tenant-Id'] = credential.enterprise_id
  }

  return headers
}
