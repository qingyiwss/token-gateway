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
import { beijingDayKey } from './claim/raccoon.js'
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
   * 030：拉一次商汤账单原始 body（台账与今日消耗共用同一条取数路径）。
   * 失败抛错，由调用方决定兜底（消耗当 0，台账当空）。
   */
  async function raccoonBillsBody(account) {
    const provider = getProvider('raccoon')
    // 官方 apiGetJson 查账单只发 Accept + Authorization。
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${account.credential.access_token}`,
    }
    const response = await fetch(`${provider.endpoint}${RACCOON_BILLS_PATH}`, {
      headers,
      signal: AbortSignal.timeout(RACCOON_BILLS_TIMEOUT_MS),
    })
    // 非 2xx 必须抛：以前返回 null，调用方会当成「今天 0 消耗 / 0 批次」，
    // 401 与 500 都被静默记成成功，台账与选号都会因此静默失准。
    if (!response.ok) throw new Error(`商汤账单 HTTP ${response.status}`)
    return response.json()
  }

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
    try {
      const body = await raccoonBillsBody(account)
      const value = body?.code === 0 ? todaySpendFromBills(body, day, now) : 0
      raccoonSpendCache.set(account.id, { at: now, day, value, error: false })
      return value
    } catch {
      raccoonSpendCache.set(account.id, { at: now, day, value: 0, error: true })
      return 0
    }
  }

  /**
   * 030：同步读「今日已用积分」——选号路径不能 await（占位必须先于 await）。
   *
   * **只读缓存，绝不触发上游请求**：pick 每轮循环都会跑，若在这里 lazily 刷新，
   * 每个号每分钟打一次账单接口、昼夜不停，正是 AGENTS.md 记录的风控触发模式
   * （同账号 20 分钟 40 次即 429 200109 封号数小时）。刷新统一走 warmTodaySpend。
   * 没有当天数据返回 null，调用方视为「不知道」，不按额度交班。
   */
  function todaySpendOf(account, now = Date.now()) {
    const day = beijingDayKey(new Date(now))
    const cached = raccoonSpendCache.get(account.id)
    if (cached === undefined || cached.day !== day) return null
    // 拉取失败的那次缓存写的是 value:0 + error:true——那不是「今天 0 消耗」，
    // 是「不知道」。当成 0 会让配额排序误判这个号还没消耗。
    if (cached.error === true) return null
    return cached.value ?? 0
  }

  /** 030：后台预热今日消耗——唯一允许在非管理台路径触发票据查询的入口。 */
  function warmTodaySpend(account, now = Date.now()) {
    return raccoonTodaySpend(account, beijingDayKey(new Date(now)), now, { defer: true }).catch(() => {})
  }

  return { raccoonTodaySpend, raccoonBillsBody, todaySpendOf, warmTodaySpend }
}
