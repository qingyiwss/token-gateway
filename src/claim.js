/**
 * 每日签到 / 领取积分。
 *
 * ## 两条完全不同的路
 *
 * | 渠道 | 签到动作 | 产生新积分 | 需人机验证 |
 * |---|---|---|---|
 * | codebuddy | `POST daily-checkin` | ✅ 每账号 100 credit | 否 |
 * | raccoon（商汤）| `GET user_info` | ❌ 0 点已自动发，签到是**续期** | 否 |
 *
 * **两者都能全自动。**
 *
 * ## 商汤的「签到」容易被误解
 *
 * 它的每日积分是服务端每天 0 点自动发放的，不需要"点领取"。网页原文：
 * 「每日积分每天 0 点发放，默认当天 24:00 失效；当天登录过，有效期延长到 7 天」。
 *
 * 所以签到 = 触发一次登录信号，把当天那笔积分的有效期从 1 天延到 7 天。
 * 它不产生新积分，但它是保住已有积分的唯一办法。
 *
 * ## 商汤的另一条路：daily-claim（本文件也实现了，但不是签到）
 *
 * `/points/v2/daily-claim/prepare` 拿令牌，`/points/v2/daily-claim` 提交时
 * 要求真实的阿里云滑块产物。实测 `captcha_param: "{}"` → `1000201 captcha_invalid`。
 *
 * 那条路只在「当天漏掉、想补领」时有用。它是**可选的手动操作**，
 * 不是每日签到——签到走 user_info 那条无需验证的路。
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

import { RACCOON_API_BASE } from './providers/raccoon.js'

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function str(value) {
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
 * 商汤的「每日签到」。
 *
 * ## 它到底是什么
 *
 * 小浣熊的每日积分是**服务端每天 0 点自动发放**的，不需要"点领取"。
 * 网页原文：「每日积分每天 0 点发放，默认当天 24:00 失效；当天登录过，
 * 有效期延长到 7 天」。
 *
 * 所以这里做的「签到」= 触发一次登录信号，把当天那笔积分的有效期从 1 天
 * 延到 7 天。**它不产生新积分**，但它是保住已有积分的唯一办法。
 *
 * ## 流程（照 dsh-model 的 xiaohuanxiongRunOne）
 *
 * ```
 * ① GET /points/v2/bills   签到前看一次
 * ② GET /auth/v1/user_info 这就是"当天登录"信号
 * ③ GET /points/v2/bills   签到后再看
 * ④ GET /points/v1/balance 顺带取余额
 * ```
 *
 * ## 「今天签过没」的判据
 *
 * 不是看有没有今天的 `daily_grant` —— 0 点自动发的那笔也有。要看它的
 * `expire_at` 有没有晚于今天 23:59:59.999。0 点刚发时是当天 24:00，
 * 续期后才会变成 7 天后。
 *
 * ## 为什么不用 /points/v2/daily-claim
 *
 * 那条路要真实的阿里云滑块产物（`captcha_param` 里的 certifyId + deviceToken
 * 需要真人鼠标轨迹）。实测 `captcha_param: "{}"` 返回 `1000201 captcha_invalid`。
 * 它只在「当天漏掉、想补领」时才有用，而 0 点已自动发放，不补也不会损失。
 * 所以签到走这条无需验证的路。
 */

/**
 * 北京时间日期键 YYYY-MM-DD。
 *
 * 非法日期返回空串而不是抛 RangeError——上游的 `grant_at` 偶尔会是空串或
 * 非 ISO 格式，那不该让整个签到流程崩掉。
 */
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
function billItems(body) {
  const data = body?.data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.bills)) return data.bills
  if (Array.isArray(data)) return data
  return []
}

/**
 * 看账单里今天的每日积分状态。
 *
 * 返回 `{ granted: false }` 或 `{ granted: true, extended, points, expireAt }`。
 * `extended === true` 表示有效期已延到明天之后 —— 即「今天签过了」。
 */
export function todayGrantOf(items, now = new Date()) {
  const today = beijingDayKey(now)
  const grants = (Array.isArray(items) ? items : []).filter(item => {
    if (item === null || typeof item !== 'object') return false
    if (item.biz_type !== 'daily_grant') return false
    if (typeof item.grant_at !== 'string' || item.grant_at === '') return false
    const at = Date.parse(item.grant_at)
    if (!Number.isFinite(at)) return false
    return beijingDayKey(new Date(at)) === today
  })

  if (grants.length === 0) return { granted: false }

  const grant = grants[0]
  const expireMs = Date.parse(String(grant.expire_at ?? ''))
  return {
    granted: true,
    // 关键判据：有效期晚于今天 24:00 才算续上了
    extended: Number.isFinite(expireMs) && expireMs > dayEndMs(today),
    points: Math.abs(Number(grant.points ?? 0)) || 0,
    expireAt: String(grant.expire_at ?? ''),
  }
}

/** GET 一个商汤接口，返回 { status, body, text }。不抛。 */
async function raccoonGet(path, credential, timeoutMs = 25_000) {
  try {
    const response = await fetch(`${RACCOON_API_BASE}${path}`, {
      method: 'GET',
      headers: checkinHeaders(credential, { headerBuilder: undefined, apiDomain: 'xiaohuanxiong.com' }),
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

/** 读一次今天的账单条目。失败返回空数组（上层按「没记录」处理）。 */
async function fetchRaccoonBills(credential) {
  const result = await raccoonGet('/api/web/points/v2/bills?paging.limit=20&type=all', credential)
  if (result.status !== 200) return []
  return billItems(result.body)
}

/** 读余额。失败返回 null。 */
async function fetchRaccoonBalance(credential) {
  const result = await raccoonGet('/api/web/points/v1/balance', credential)
  if (result.status !== 200) return null
  const data = result.body?.data
  if (data === null || typeof data !== 'object') return null
  const total = Number(data.available_points ?? data.total ?? 0)
  return Number.isFinite(total) ? total : null
}

/**
 * 商汤签到：一个账号跑一遍。
 *
 * 返回 kind：
 * - `claimed`   续期成功（今天第一次签）
 * - `already`   今天已签过
 * - `no-task`   今天没有 daily_grant（账号当天才注册，或该类型不发每日积分）
 * - `not-yet`   已登录但明细里的有效期还没变（上游明细有延迟）
 * - `needs-login` token 失效
 * - `failed`    其它错误
 */
export async function signInRaccoon(credential) {
  // ① 签到前
  const beforeItems = await fetchRaccoonBills(credential)
  const before = todayGrantOf(beforeItems)

  // ② 当天登录信号。这一步就是"签到动作"本身。
  const user = await raccoonGet('/api/web/auth/v1/user_info', credential)
  if (user.status === 401 || user.status === 403) {
    return { kind: 'needs-login', message: '登录已失效，请重新扫码' }
  }
  if (user.status !== 200) {
    return { kind: 'failed', message: `user_info 返回 HTTP ${user.status}` }
  }

  const nickname = String(user.body?.data?.name ?? user.body?.data?.user_name ?? '')

  // ③ 签到后
  const afterItems = await fetchRaccoonBills(credential)
  const after = todayGrantOf(afterItems)

  // ④ 余额
  const balance = await fetchRaccoonBalance(credential)

  const base = {
    nickname,
    ...(balance === null ? {} : { balance }),
  }

  if (!after.granted) {
    // 今天没有 daily_grant：账号当天才注册，或该类型不发每日积分。
    // 已登录这件事本身有价值（下次 0 点发的积分会因此存 7 天），所以不算失败。
    return {
      kind: 'no-task',
      ...base,
      message: '今天的每日积分还没出现在明细里（服务端 0 点发放），已登录',
    }
  }

  if (before.granted && before.extended) {
    return {
      kind: 'already',
      ...base,
      points: before.points,
      expireAt: before.expireAt,
      message: `今天已签过，${before.points} 积分有效期已延长`,
    }
  }

  if (after.extended) {
    return {
      kind: 'claimed',
      ...base,
      points: after.points,
      expireAt: after.expireAt,
      message: `已签到，${after.points} 积分有效期延长到 7 天`,
    }
  }

  return {
    kind: 'not-yet',
    ...base,
    points: after.points,
    expireAt: after.expireAt,
    message: '已登录，但明细里的有效期还没变（上游有延迟），稍后再确认',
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

/**
 * 签到请求的头。
 *
 * 与业务请求共用的部分（Authorization / X-Domain / X-Product* / UA）
 * 与各渠道自己的鉴权头保持一致——上游对签到接口的校验与对话接口一致。
 */
function checkinHeaders(credential, product) {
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
