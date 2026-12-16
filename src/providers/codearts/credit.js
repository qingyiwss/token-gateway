/**
 * CodeArts 积分统计（额度）查询。
 *
 * 端点 `GET /snap-manager/v1/statistics/plugin`，必须带签名头里的
 * `agent-type: PromptCenter`，且路径**不能**省略 `snap-manager` 前缀
 * （`/v1/ops/*` 没有前缀，两者不同）。
 *
 * 解析逻辑全部是纯函数：上游把额度放在 `metrics[].package_credit_*`，
 * `value` 只是类型标记——把 `value` 当额度用会得到 67 之类的无意义数字，
 * 这是最容易踩的坑，所以单独写清楚并加单测锁住。
 */

import { signRequest } from './sign.js'
import { clientHeaders } from './fingerprint.js'
import { accountIdFor } from './identity.js'

export const STATS_PLUGIN_PATH = '/snap-manager/v1/statistics/plugin'

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** 到期时间归一为 Unix 秒：>1e11 视为毫秒；字符串支持 RFC3339。 */
export function parseEndDate(value) {
  const n = num(value)
  if (n !== undefined) {
    if (n <= 0) return undefined
    return n > 100_000_000_000 ? Math.floor(n / 1000) : Math.floor(n)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return Math.floor(ms / 1000)
  }
  return undefined
}

/** 兼容裸数组与多种包裹形态，取 metrics 数组。 */
function metricsOf(body) {
  if (Array.isArray(body)) return body
  if (body === null || typeof body !== 'object') return []
  const root = body.data !== null && typeof body.data === 'object' ? body.data : body
  for (const key of ['metrics', 'list', 'items', 'records']) {
    if (Array.isArray(root[key])) return root[key]
  }
  return Array.isArray(root) ? root : []
}

/** {key,name} + {value|amount|total|num} 形态展平成宽字段，兼容旧接口形态。 */
function flattenMetricEntries(items) {
  const out = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const key = item.key ?? item.name ?? item.metric ?? item.metricKey
    if (typeof key !== 'string' || key === '') continue
    const value = item.value ?? item.amount ?? item.total ?? item.num
    const flat = { [key]: value }
    if (item.end_date !== undefined) flat.end_date = item.end_date
    else if (item.endDate !== undefined) flat.endDate = item.endDate
    out.push(flat)
  }
  return out
}

function metricOf(metrics, keys) {
  for (const item of metrics) {
    if (item === null || typeof item !== 'object') continue
    for (const key of keys) {
      const n = num(item[key])
      if (n !== undefined) return { value: n, item }
    }
  }
  return undefined
}

/**
 * 解析积分统计响应。
 *
 * 返回 `{ total, used, remain, basicAmount, basicRemain, bonusAmount, bonusRemain, expiring, earned, consumed, endDate }`，
 * 未识别到的字段为 `undefined`；全空时 `message` 给出原因。
 */
export function parseStats(body) {
  const root = body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object'
    ? body.data
    : body
  const rawMetrics = metricsOf(body)
  const metrics = [...rawMetrics, ...flattenMetricEntries(rawMetrics)]

  const namedItem = names => rawMetrics.find(
    item => item !== null && typeof item === 'object' && names.includes(item.name),
  )

  const totalItem = namedItem(['usageTotalPackageCredit', 'totalCredit', 'total_credit', 'total'])
  const pkgAmount = num(totalItem?.package_credit_amount)
  const pkgUsed = num(totalItem?.package_credit_used)
  const pkgRemain = num(totalItem?.package_credit_remain)
  const expiring = num(totalItem?.package_credit_expiring_amount) ?? num(totalItem?.package_credit_expiring)

  const totalMetric = metricOf(metrics, ['usageTotalPackageCredit', 'totalCredit', 'total_credit', 'total'])

  const basicItem = namedItem(['usageBasicPackageCredit', 'basicCredit', 'basic_credit'])
  const bonusItem = namedItem(['usageBonusPackageCredit', 'bonusCredit', 'bonus_credit'])
  const pkgPair = item => [
    num(item?.package_credit_amount) ?? num(item?.value),
    num(item?.package_credit_remain),
  ]
  const [basicAmount, basicRemain] = pkgPair(basicItem)
  const [bonusAmount, bonusRemain] = pkgPair(bonusItem)

  // 总额：package_credit_amount 优先，其次 metric 值，再次 套餐 + 福利的 value 之和。
  const basicVal = num(basicItem?.value)
  const bonusVal = num(bonusItem?.value)
  const pairSum = basicVal !== undefined || bonusVal !== undefined
    ? (basicVal ?? 0) + (bonusVal ?? 0)
    : undefined
  const total = pkgAmount ?? totalMetric?.value ?? pairSum

  const used = pkgUsed
    ?? (totalMetric ? num(totalMetric.item.usageTotalPackageCreditUsed ?? totalMetric.item.used ?? totalMetric.item.usedCredit ?? totalMetric.item.used_credit) : undefined)
    ?? metricOf(metrics, ['usageTotalPackageCreditUsed', 'usedCredit', 'used_credit'])?.value

  const remainDirect = pkgRemain
    ?? metricOf(metrics, [
      'usageTotalPackageCreditRemain',
      'usageTotalPackageCreditRemaining',
      'remainCredit',
      'remainingCredit',
      'remaining_credit',
      'remain',
      'remaining',
    ])?.value
  const remain = remainDirect ?? (total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined)

  // end_date：顶层 → data 层 → 任一 metric 内
  const endDate = ['end_date', 'endDate', 'expireAt', 'expire_at']
    .map(key => parseEndDate(body?.[key]))
    .find(v => v !== undefined)
    ?? ['end_date', 'endDate', 'expireAt', 'expire_at']
      .map(key => parseEndDate(root?.[key]))
      .find(v => v !== undefined)
    ?? metrics
      .map(item => ['end_date', 'endDate', 'expireAt', 'expire_at']
        .map(key => parseEndDate(item?.[key]))
        .find(v => v !== undefined))
      .find(v => v !== undefined)

  return {
    total,
    used,
    remain,
    basicAmount,
    basicRemain,
    bonusAmount,
    bonusRemain,
    expiring,
    // earned / consumed 在顶层或 data 层都存在过，两处都看。
    earned: num(body?.earned) ?? num(root?.earned),
    consumed: num(body?.consumed) ?? num(root?.consumed),
    endDate,
    message: total === undefined && remain === undefined ? '积分统计结构未识别（接口可能已变更）' : '',
  }
}

/** 一次签名 GET 积分统计。失败返回 `{ ok: false, message }`，不抛。 */
export async function fetchCredit(credential, { host = 'snap-access.cn-north-4.myhuaweicloud.com', timeoutMs = 15_000, fetchImpl = fetch } = {}) {
  const accountId = accountIdFor(credential)
  const url = `https://${host}${STATS_PLUGIN_PATH}`
  const signed = signRequest({
    ak: credential.ak,
    sk: credential.sk,
    securityToken: credential.securityToken,
    method: 'GET',
    url,
    body: '',
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { ...signed.headers, ...clientHeaders(accountId) },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, message: `网络不可达（积分统计）：${error?.message ?? error}` }
  }
  const text = await response.text().catch(() => '')
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: response.status, message: `AK/SK 鉴权失败（HTTP ${response.status}）` }
  }
  if (response.status !== 200) {
    return { ok: false, status: response.status, message: `积分统计不可用（HTTP ${response.status}）` }
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return { ok: false, status: response.status, message: '积分统计响应非 JSON' }
  }
  const stats = parseStats(body)
  if (stats.total === undefined && stats.remain === undefined) {
    return { ok: false, status: response.status, message: stats.message }
  }
  return { ok: true, ...stats }
}
