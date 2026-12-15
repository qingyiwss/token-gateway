/**
 * 商汤账单（credit 消耗）查询，带缓存与在途去重。
 *
 * 商汤的 SSE usage 不带 credit，今日扣分只能从账单页取；账单是第三方接口、
 * 慢到秒级，所以这里给 TTL 缓存，并由调用方决定等多久（见 settleWithin）。
 *
 * 缓存是**每个实例一份**（createBillingContext 返回闭包）：020 之前这里是
 * 模块级 Map，同一进程里的两个 server（测试，或将来同进程多实例）会互相串数据。
 */

import { getProvider } from './providers/registry.js'
import {
  todaySpendFromBills, settleWithin, RACCOON_BILLS_BUDGET_MS, RACCOON_BILLS_TIMEOUT_MS, PENDING,
} from './spend.js'

export { todaySpendFromBills, settleWithin, RACCOON_BILLS_BUDGET_MS, PENDING }

/** 账单页的 TTL：管理台一次刷新最多打一次上游，避免反复点击把共享账号打风控。 */
const RACCOON_SPEND_TTL_MS = 60 * 1000
const RACCOON_SPEND_ERROR_TTL_MS = 5 * 1000
const RACCOON_BILLS_PATH = '/api/web/points/v1/bills?paging.limit=50&paging.offset=0&type=all'

export function createBillingContext() {
  // 账单消耗只给管理台展示；缓存与在途去重确保一次刷新最多打每个账号一次上游。
  const raccoonSpendCache = new Map()
  const raccoonSpendInflight = new Map()

  /**
   * 单个商汤账号的今日账单消耗，带缓存与在途去重；失败不抛，管理台仍能显示本地 usage。
   *
   * defer=true 时调用方只拿到「已完成的」（未完成返回 PENDING），
   * 查询本身继续在后台跑，下一次请求就能命中缓存。
   */
  async function raccoonTodaySpend(account, day, now, { defer = false } = {}) {
    const cached = raccoonSpendCache.get(account.id)
    if (cached && cached.day === day && now - cached.at < (cached.error ? RACCOON_SPEND_ERROR_TTL_MS : RACCOON_SPEND_TTL_MS)) {
      return cached.value ?? 0
    }
    let pending = raccoonSpendInflight.get(account.id)
    if (pending === undefined) {
      pending = fetchBillSpend(account, day, now)
      raccoonSpendInflight.set(account.id, pending)
      pending.finally(() => raccoonSpendInflight.delete(account.id)).catch(() => {})
    }
    if (!defer) return pending
    return settleWithin([pending], 0).then(([value]) => value)
  }

  async function fetchBillSpend(account, day, now) {
    const credential = account.credential
    const provider = getProvider('raccoon')
    const headers = {
      ...provider.headerBuilder(credential),
      Authorization: `Bearer ${credential.access_token}`,
      Accept: 'application/json',
    }
    if (credential.user_id) headers['X-User-Id'] = credential.user_id
    try {
      const response = await fetch(`${provider.endpoint}${RACCOON_BILLS_PATH}`, {
        headers,
        signal: AbortSignal.timeout(RACCOON_BILLS_TIMEOUT_MS),
      })
      const body = response.ok ? await response.json() : null
      const value = response.ok && body?.code === 0 ? todaySpendFromBills(body, day, now) : 0
      raccoonSpendCache.set(account.id, { at: now, day, value, error: false })
      return value
    } catch {
      raccoonSpendCache.set(account.id, { at: now, day, value: 0, error: true })
      return 0
    }
  }

  return { raccoonTodaySpend }
}
