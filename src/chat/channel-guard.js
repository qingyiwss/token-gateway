/**
 * 034：疑似渠道级错误的「最多再试 1 个号 → 自动暂停渠道」守卫。
 *
 * 为什么需要：2026-12-24 商汤 6 个账号齐 403（服务器出口 IP 被 WAF 整站拒绝）时，
 * `forbidden` 没有任何防御，每个请求都把 4 个号挨个撞一遍 403（maxRetries=3），
 * 越试越糟。单个 403 可能只是这个号的问题，但同一渠道两个不同号都 403 就是渠道级信号。
 *
 * 规则（spec 034 R4/R5）：同一请求内按 (渠道, 类别) 计数——第 1 个号命中 → 再试 1 个号；
 * 第 2 个号同类错误 → 自动暂停整条渠道（复用 channelStore.trip + until，到期自动恢复）
 * 并推企业微信。已由「首个即暂停」覆盖的渠道（商汤 200109/200108）不经过这里。
 */
import { notifyWebhook } from '../breaker.js'
import { capabilitiesOf } from '../settings/channel-capabilities.js'

/** 14003 原地重试等待序列（毫秒）：共 2 次重试、3 次尝试。 */
export const CAPACITY_RETRY_DELAYS_MS = [1500, 3000]
/** 疑似渠道级错误自动暂停：10 分钟起步，每次连续触发翻倍，封顶 6 小时。 */
export const GUARD_PAUSE_BASE_MS = 10 * 60 * 1000
export const GUARD_PAUSE_MAX_MS = 6 * 60 * 60 * 1000
/** 上次暂停结束超过 24 小时，连续次数从 1 重新计。 */
export const GUARD_PAUSE_RESET_MS = 24 * 60 * 60 * 1000

/** 容量重试等待序列。仅测试可用 settings.capacityRetryDelaysMs 覆盖（默认 [1500, 3000]）。 */
export function capacityRetryDelaysOf(settings) {
  const raw = settings?.capacityRetryDelaysMs
  if (!Array.isArray(raw)) return CAPACITY_RETRY_DELAYS_MS
  return raw.map(value => Number(value)).filter(value => Number.isFinite(value) && value >= 0)
}

/**
 * 这个错误是否属于「真正的限制或不确定」的疑似渠道级错误；返回类别或 null。
 * 401(auth) / 402(quota) / 普通 429(rate_limited) / 10605(queued) / capacity 都不算。
 */
export function suspectClassOf(error, channelId) {
  if (error === null || error === undefined) return null
  const kind = String(error.kind ?? '')
  if (kind === 'forbidden' || kind === 'server' || kind === 'transport') return kind
  if (kind === 'restricted') {
    return capabilitiesOf(channelId).channelPauseOnRestricted === false ? 'restricted' : null
  }
  return null
}

/**
 * 按「连续第 n 次自动暂停」计算 until 并写盘（翻倍封顶），推送企业微信。
 * 已有永久熔断（until === 0）不覆盖，返回 0；已有更晚的 until 不缩短。
 * 返回最终 until（毫秒）；channelStore 为 null 或写盘失败返回 0。
 */
export async function pauseChannelAfterRepeat(ctx, channelId, { reason, errorCode = 0, sample = '', cls = '' } = {}) {
  const { pool, channelStore, config } = ctx
  const log = typeof ctx.log === 'function' ? ctx.log : () => {}
  if (channelStore === null || channelStore === undefined) return 0
  const id = String(channelId)
  const now = Date.now()
  const before = await channelStore.read().catch(() => null)
  const existing = before?.channels?.[id]
  const existingUntil = Number(existing?.until ?? 0)
  // 人工永久熔断（until === 0）不被自动暂停覆盖
  if (existing?.disabled === true && existingUntil === 0) return 0
  const previous = Number(existing?.occurrences ?? 0)
  const previousEnd = existing?.disabled === true ? existingUntil : 0
  // 上次暂停结束已超 24 小时 → 连续次数从 1 重新计
  const stale = previousEnd > 0 && now - previousEnd > GUARD_PAUSE_RESET_MS
  const n = previousEnd > 0 && stale ? 1 : previous + 1
  const duration = Math.min(GUARD_PAUSE_BASE_MS * (2 ** Math.max(0, n - 1)), GUARD_PAUSE_MAX_MS)
  let until = now + duration
  if (existing?.disabled === true && existingUntil > until) until = existingUntil
  try {
    await channelStore.trip(id, {
      reason: String(reason ?? `同一请求内第 ${n} 个账号出现同类疑似渠道级错误`),
      errorCode: Number(errorCode) || 0,
      sample: String(sample ?? '').slice(0, 500),
      until,
    })
  } catch (tripError) {
    log(`[breaker] 写自动暂停状态失败：${tripError?.message ?? tripError}`)
    return 0
  }
  await pool.refreshTripped().catch(() => null)
  const whenText = new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
  log(`[breaker] 渠道 ${id} 疑似渠道级错误（${cls || reason || 'unknown'}），自动暂停至 ${whenText}（连续第 ${n} 次，${Math.round(duration / 60000)} 分钟）`)
  const settings = await config.load().catch(() => ({}))
  const lines = [
    `**原因**：${String(reason ?? '').slice(0, 200)}`,
    `**错误码**：${Number(errorCode) || '(无)'}`,
    `**次数**：连续第 ${n} 次自动暂停（${Math.round(duration / 60000)} 分钟）`,
    `**暂停至**：${whenText}（到期自动恢复）`,
  ]
  void notifyWebhook(settings?.wecomWebhookUrl, { title: `渠道自动暂停：${id}`, lines })
  return until
}

/**
 * 同一请求内的疑似渠道级错误计数：第 1 个号 → retry（再试 1 个号）；
 * 第 2 个号 → pauseChannelAfterRepeat 并返回 paused；不在范围内返回 none。
 * 调用方先查 capabilitiesOf(channelId).channelPauseOnRestricted 决定商汤不走这里。
 */
export async function observeSuspect(ctx, counts, { channelId, error, account }) {
  const log = typeof ctx.log === 'function' ? ctx.log : () => {}
  const cls = suspectClassOf(error, channelId)
  if (cls === null) return { action: 'none', cls: null, until: 0 }
  const id = String(channelId)
  const key = `${id}:${cls}`
  const count = Number(counts.get(key) ?? 0) + 1
  counts.set(key, count)
  const errorCode = Number(error?.code ?? error?.status ?? 0) || 0
  const sample = String(error?.rawBody ?? error?.message ?? '').slice(0, 500)
  if (count < 2) {
    log(`[guard] 渠道 ${id} 账号 ${account} 疑似渠道级错误（${cls}${errorCode ? `/${errorCode}` : ''}），再试 1 个号`)
    return { action: 'retry', cls, until: 0 }
  }
  if (ctx.channelStore === null || ctx.channelStore === undefined) {
    return { action: 'break', cls, until: 0 }
  }
  const until = await pauseChannelAfterRepeat(ctx, id, {
    reason: `同一请求内第 ${count} 个账号出现同类疑似渠道级错误（${cls}）`,
    errorCode,
    sample,
    cls,
  })
  if (until === 0) return { action: 'paused', cls, until: 0 }
  return { action: 'paused', cls, until }
}
