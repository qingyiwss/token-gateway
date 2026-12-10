/**
 * 每日签到 / 领取积分。
 *
 * ## 各渠道的差异（实测）
 *
 * | 渠道 | 是否需人机验证 | 自动化程度 |
 * |---|---|---|
 * | codebuddy | **否** | 完全自动，可定时 |
 * | raccoon（商汤） | **是，阿里云滑块** | 只能半自动 |
 *
 * ## 商汤为什么自动化不了
 *
 * 它的领取分两步：`daily-claim/prepare` 拿令牌（无需验证），
 * `daily-claim` 提交时要求 `captcha_param` —— 里面含阿里云滑块的
 * `certifyId` 与 `deviceToken`，后者绑定真实鼠标轨迹与浏览器指纹。
 *
 * 客户端**也弹滑块**（代码里有 `initAliyunCaptcha`、`aliyunCaptcha-window-popup`），
 * 只是弹在客户端窗口内且无遮罩，视觉上容易忽略。
 *
 * 所以商汤只能「页面弹官方滑块 → 用户拖一下 → 后端完成」。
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
