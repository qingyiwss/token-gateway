/**
 * 商汤账单的纯函数部分：把账单条目折成「今日消耗」，以及「最多等多久」的同步预算。
 *
 * 拆到这里是因为它们不需要网络、不需要实例状态，单独测试最省事。
 */

import { billItems } from './claim/raccoon.js'

/**
 * 商汤账单里的「今日消耗」= 北京时间当天、负 points 的绝对值之和。
 * daily_grant 等正向入账不算消耗；rate-limited 被拒的请求本来也扣 0 分，不会出现在账单里。
 */
export function todaySpendFromBills(body, day, now = Date.now()) {
  const startMs = Date.parse(`${day}T00:00:00+08:00`)
  // 非法/空的日键不能落进区间判断：NaN 比较恒 false 会把全部历史负分都算成今日消耗。
  if (!Number.isFinite(startMs)) return 0
  const endMs = startMs + 24 * 3600 * 1000
  let spend = 0
  for (const item of billItems(body)) {
    if (item === null || typeof item !== 'object') continue
    const points = Number(item.points ?? 0)
    if (!Number.isFinite(points) || points >= 0) continue
    const createdMs = Date.parse(String(item.created_at ?? ''))
    if (!Number.isFinite(createdMs) || createdMs < startMs || createdMs >= endMs) continue
    spend += -points
  }
  return Math.round(spend * 100) / 100
}

/** 账单查询的同步预算：超过就让 /accounts 先返回（billsPending），查询在后台继续。 */
export const RACCOON_BILLS_BUDGET_MS = 4_000

/** 账单请求本身的超时：后台查询可以慢一点，但不该无限挂着。 */
export const RACCOON_BILLS_TIMEOUT_MS = 8_000

/** settleWithin 的未完成标记（null 是合法的「值为空」）。 */
export const PENDING = Symbol('pending')

/**
 * 最多等 budgetMs：已完成的取结果，未完成的标记为 PENDING（调用方继续在后台跑）。
 */
export async function settleWithin(promises, budgetMs) {
  const states = promises.map(() => ({ done: false, value: undefined }))
  const settled = promises.map((promise, index) => promise.then(
    value => { states[index] = { done: true, value } },
    () => { states[index] = { done: true, value: undefined } },
  ))
  let timer = null
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, budgetMs)) })
  try {
    await Promise.race([Promise.all(settled), timeout])
  } finally {
    clearTimeout(timer)
  }
  return states.map(state => (state.done ? state.value : PENDING))
}
