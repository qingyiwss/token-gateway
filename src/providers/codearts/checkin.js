/**
 * CodeArts（华为云码道）每日签到。
 *
 * 动作（参考实现 codearts_checkin.rs，抓包对齐）：
 * - `GET  /v1/ops/delivery?channel=IDE` 活动列表 + 四态预检（唯一真相源）
 * - `POST /v1/ops/claim` 领取（幂等键 `claim_<uid>_<毫秒>`）
 * - `POST /v1/ops/confirm` 确认（claim 后或 CLAIMED 态补，失败忽略）
 *
 * 全程零凭据输出——只从 cred 读，不进返回值、不进日志文案。
 */

import { signRequest } from './sign.js'
import { clientHeaders } from './fingerprint.js'
import { accountIdFor } from './identity.js'

export const SNAP_HOST = 'snap-access.cn-north-4.myhuaweicloud.com'
export const OPS_DELIVERY_PATH = '/v1/ops/delivery'
export const OPS_CLAIM_PATH = '/v1/ops/claim'
export const OPS_CONFIRM_PATH = '/v1/ops/confirm'

// 账号级失败分类（写入 failKind）。
export const FAIL_PERMANENT = 'permanent_auth'
export const FAIL_EMPTY = 'empty'
export const FAIL_BLOCKED = 'blocked'

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function str(value) {
  return typeof value === 'string' ? value : ''
}

function envelopeCode(body) {
  return num(body?.code) ?? 0
}

function envelopeMessage(body) {
  return str(body?.message) || str(body?.msg)
}

/** 活动数组宽容提取：data 为数组直接用；data 为对象取 list/campaigns/items/records。 */
export function extractCampaigns(body) {
  const data = body?.data !== undefined && body?.data !== null ? body.data : body
  if (Array.isArray(data)) return data
  for (const key of ['list', 'campaigns', 'items', 'records']) {
    if (Array.isArray(data?.[key])) return data[key]
  }
  return []
}

/** 硬排除：邀请注册 / 学生认证不参与签到。 */
export function isExcluded(campaign) {
  const type = (str(campaign?.type) || str(campaign?.campaignType)).toUpperCase()
  return type === 'INVITE_USER' || type === 'STUDENT_CERTIFIED'
}

/** 每日签到活动：type === USER_LOGIN 或 campaignId === 1。 */
export function isDaily(campaign) {
  const type = (str(campaign?.type) || str(campaign?.campaignType)).toUpperCase()
  if (type === 'USER_LOGIN') return true
  return num(campaign?.campaignId ?? campaign?.campaign_id ?? campaign?.id) === 1
}

export function isClaimable(campaign) {
  const value = campaign?.claimable
  if (value === true) return true
  if (typeof value === 'number' || typeof value === 'string') return (num(value) ?? 0) > 0
  return false
}

function campaignIdOf(campaign) {
  const value = campaign?.campaignId ?? campaign?.campaign_id ?? campaign?.id
  return value === undefined ? null : value
}

/**
 * 一次签名请求。`agent-type: PromptCenter` 是小写参与签名的——
 * 写成大写会被 APIG 当系统头不入签名，直接 401 APIG.0301。
 *
 * 返回 `{ status, body, raw }`；status=0 表示网络/签名层失败（不抛）。
 */
async function signedRequest({ credential, accountId, method, path, body = '', fetchImpl, timeoutMs }) {
  const url = `https://${SNAP_HOST}${path}`
  const bodyText = body === '' ? '' : String(body)
  const signed = signRequest({
    ak: credential.ak,
    sk: credential.sk,
    securityToken: credential.securityToken,
    method,
    url,
    body: bodyText,
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { ...signed.headers, ...clientHeaders(accountId) },
      ...(method === 'POST' ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return { status: 0, body: null, raw: '' }
  }
  const raw = await response.text().catch(() => '')
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, raw }
}

async function confirmOne(ctx, campaignId) {
  if (campaignId === null) return
  await signedRequest({
    ...ctx,
    method: 'POST',
    path: OPS_CONFIRM_PATH,
    body: JSON.stringify({ campaignId }),
  })
}

/**
 * 跑一个账号的签到。
 *
 * @param {object} credential  CodeArts 凭据（含 ak/sk/securityToken）
 * @param {object} [opts]
 * @param {string} [opts.uid]  幂等键里的用户标识（默认账号 id）
 * @param {Function} [opts.fetchImpl]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.now]  测试注入
 * @returns {Promise<{kind: 'claimed'|'already-claimed'|'inactive'|'failed', status, message, reward?, failKind?}>}
 *   kind 与 buddy 的 claimBuddyCheckin 同一口径，方便上层统一落库/展示。
 */
export async function runCheckin(credential, opts = {}) {
  const { uid, fetchImpl = fetch, timeoutMs = 30_000, now = Date.now } = opts
  const accountId = accountIdFor(credential)
  const base = { credential, accountId, fetchImpl, timeoutMs }

  if (typeof credential?.ak !== 'string' || credential.ak === ''
    || typeof credential?.sk !== 'string' || credential.sk === '') {
    return { kind: 'failed', status: 'fail', message: '缺少 AK/SK 凭据', failKind: FAIL_PERMANENT }
  }
  const idempotentUid = typeof uid === 'string' && uid !== '' ? uid : accountId

  // ① 活动列表
  const list = await signedRequest({
    ...base,
    method: 'GET',
    path: `${OPS_DELIVERY_PATH}?channel=IDE`,
  })
  if (list.status === 401 || list.status === 403) {
    return { kind: 'failed', status: 'fail', message: `AK/SK 鉴权失败（HTTP ${list.status}，请检查密钥）`, failKind: FAIL_PERMANENT }
  }
  if (list.status === 429) {
    return { kind: 'failed', status: 'fail', message: '上游限流（HTTP 429），稍后自动重试', failKind: FAIL_BLOCKED }
  }
  if (list.status === 0) {
    return { kind: 'failed', status: 'fail', message: '网络不可达（活动列表）' }
  }
  if (list.status !== 200) {
    return {
      kind: 'failed',
      status: 'fail',
      message: `活动列表不可用（HTTP ${list.status}）`,
      ...(list.status >= 500 ? { failKind: FAIL_BLOCKED } : {}),
    }
  }
  if (list.body === null || typeof list.body !== 'object' || Array.isArray(list.body)) {
    return { kind: 'failed', status: 'fail', message: `活动列表响应非 JSON（${list.raw.slice(0, 120)}）` }
  }
  const listCode = envelopeCode(list.body)
  if (listCode !== 0) {
    return { kind: 'failed', status: 'fail', message: `活动列表业务错误（code=${listCode}）：${envelopeMessage(list.body)}` }
  }
  const campaigns = extractCampaigns(list.body)
  if (campaigns.length === 0) {
    return { kind: 'failed', status: 'fail', message: '当前不在活动期（活动列表为空）', failKind: FAIL_EMPTY }
  }

  // ② 逐活动四态处理
  let reward = 0
  let anyReward = false
  let didSuccess = false
  let didAlready = false
  let didEmpty = false
  let lastFail = null

  for (const campaign of campaigns) {
    if (isExcluded(campaign)) continue
    const st = str(campaign?.status).toUpperCase()
    const campaignId = campaignIdOf(campaign)
    const campaignIdKey = campaignId === null ? '' : String(campaignId)
    const daily = isDaily(campaign)
    const claimable = isClaimable(campaign)

    if (st === '') {
      didEmpty = true
      continue
    }
    // 只处理：每日签到活动，或其它 claimable 且 ELIGIBLE 的活动。
    if (!(daily || (claimable && st === 'ELIGIBLE'))) continue

    if (st === 'ELIGIBLE') {
      const payload = JSON.stringify({
        campaignId,
        channel: 'IDE',
        idempotentKey: `claim_${idempotentUid}_${now()}`,
      })
      const claim = await signedRequest({ ...base, method: 'POST', path: OPS_CLAIM_PATH, body: payload })
      if (claim.status === 401 || claim.status === 403) {
        return { kind: 'failed', status: 'fail', message: `AK/SK 鉴权失败（claim HTTP ${claim.status}）`, failKind: FAIL_PERMANENT }
      }
      if (claim.status === 0) {
        lastFail = { message: '网络不可达（claim）' }
        continue
      }
      if (claim.status === 429) {
        lastFail = { message: '上游限流（claim HTTP 429），稍后自动重试', failKind: FAIL_BLOCKED }
        continue
      }
      if (claim.status >= 500) {
        lastFail = { message: `claim 服务端错误（HTTP ${claim.status}）`, failKind: FAIL_BLOCKED }
        continue
      }
      const cc = claim.body !== null && typeof claim.body === 'object' ? envelopeCode(claim.body) : -1
      if (cc === 40001) {
        didAlready = true
      } else if (cc === 40401 || cc === 4006) {
        didEmpty = true
      } else if (cc === 0) {
        didSuccess = true
      } else {
        const msg = envelopeMessage(claim.body)
          || (claim.raw.slice(0, 120) || `claim 业务错误（code=${cc}）`)
        lastFail = { message: msg }
        continue
      }
      // reward：claim 响应 benefitAmount 优先，活动条目兜底
      const r = num(claim.body?.benefitAmount)
        ?? num(claim.body?.benefit_amount)
        ?? num(claim.body?.reward)
        ?? num(campaign?.benefitAmount)
        ?? num(campaign?.benefit_amount)
        ?? num(campaign?.reward)
      if (r !== undefined) {
        reward += r
        anyReward = true
      }
      await confirmOne(base, campaignId)
    } else if (st === 'CLAIMED') {
      didAlready = true
      await confirmOne(base, campaignId)
    } else if (st === 'CONFIRMED' || st === 'CONSUMED') {
      didAlready = true
    } else {
      lastFail = { message: `活动状态未识别（status=${st}, campaignId=${campaignIdKey}）` }
    }
  }

  // ③ 汇总结论（success > fail > already > empty）
  const rewardField = anyReward ? { reward } : {}
  if (didSuccess) {
    return { kind: 'claimed', status: 'success', message: '领取成功', ...rewardField }
  }
  if (lastFail !== null) {
    return {
      kind: 'failed',
      status: 'fail',
      message: lastFail.message,
      ...(lastFail.failKind !== undefined ? { failKind: lastFail.failKind } : {}),
      ...rewardField,
    }
  }
  if (didAlready) {
    return { kind: 'already-claimed', status: 'already', message: '今日已领取/已确认，无需重复操作', ...rewardField }
  }
  if (didEmpty) {
    return { kind: 'inactive', status: 'fail', message: '当前不在活动期（无可领活动）', failKind: FAIL_EMPTY }
  }
  return { kind: 'inactive', status: 'fail', message: '无可处理的签到活动', failKind: FAIL_EMPTY }
}
