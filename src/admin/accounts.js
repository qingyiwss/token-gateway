import {
  todayCreditsByAccount, todayAccountKey, latestQuotaSnapshot,
} from '../usage.js'
import { settleWithin, RACCOON_BILLS_BUDGET_MS, PENDING } from '../spend.js'
import { json } from '../shared/http.js'
import { creditPackageExpireAt } from '../upstream.js'

/**
 * buddy：余额缓存里有效且还有剩余的包中最先到期的时刻（毫秒）。
 *
 * 口径与选号 pool.js 的 #expireKey 一致：只认 active 且 remaining>0 的包，
 * 取 min(deductionEndTime, cycleEndTime)（035；不是名义 ExpiredTime）。没有 / 认不出 → null。
 */
function nextPackageExpireAt(balance, now = Date.now()) {
  const packages = balance?.packages
  if (!Array.isArray(packages)) return null
  let earliest = null
  for (const pkg of packages) {
    if (pkg?.active === false) continue
    if (!(Number(pkg?.remaining ?? 0) > 0)) continue
    const at = creditPackageExpireAt(pkg)
    if (!(Number.isFinite(at) && at > now)) continue
    if (earliest === null || at < earliest) earliest = at
  }
  return earliest
}

/**
 * GET /accounts：账号列表 + 余额 + 今日消耗。
 *
 * 商汤的 SSE usage 不带 credit，所以额外向账单接口问一次今日扣分；账单慢到秒级，
 * 用预算 + PENDING 让它在后台补齐，不挡首屏。
 */
export async function accounts(ctx, req, res) {
  // 附上余额、今日消耗与额度快照。
  //
  // 余额来自上游 /v2/billing/meter/get-user-resource（带 60 秒缓存），
  // 是**真实可用积分**，按「15 天内到期 / 永久」分级——选号也用它决定先烧哪个。
  const { config, pool, store, usageDb } = ctx
  const { raccoonTodaySpend } = ctx.billing
  const accounts = await pool.list()
  const today = todayCreditsByAccount(usageDb)
  const raw = (await store.read()).accounts
  const balances = await pool.balances(raw.filter(a => a.enabled !== false))
  // 只有商汤的 SSE usage 不带 credit；这里按需向权威账单取今日真实扣分。
  // 账单是第三方接口，慢到秒级，不能挡住首屏：有缓存先用缓存，没有就在预算内
  // 等一次（默认 4 秒），仍不回来就返回 billsPending，让查询在后台继续，
  // 前端稍后再拉一次即可拿到结果。
  const billSpendById = new Map()
  const needsBills = raw.filter(account => {
    if (account.provider !== 'raccoon' || account.enabled === false) return false
    const spend = today.byAccount.get(todayAccountKey('raccoon', account.nickname))
    return !spend || spend.credit === 0
  })
  const settings = await config.load().catch(() => ({}))
  const billJobs = needsBills.map(account => raccoonTodaySpend(account, today.day, Date.now(), { defer: true }))
  const settled = await settleWithin(billJobs, settings.raccoonBillsBudgetMs ?? RACCOON_BILLS_BUDGET_MS)
  settled.forEach((value, index) => {
    if (value !== null && value !== undefined && value !== PENDING) billSpendById.set(needsBills[index].id, value)
  })
  const enriched = accounts.map(account => {
    const spend = today.byAccount.get(todayAccountKey(account.provider, account.nickname)) ?? null
    const balance = balances.get(account.id) ?? null
    // 余额失败时把上游给的原因一并带上，管理台不再只显示笼统的「查询失败」。
    // 只是展示信息：查余额 401 不代表账号不能聊天，别据此标 needsRelogin。
    const balanceError = balance === null && account.enabled !== false ? (pool.balanceError(account.id) ?? null) : null
    const credit = spend?.credit || 0
    // 本地已上报 credit 时不覆盖；只给 0 的商汤账号用账单扣分兜底。
    const billSpend = billSpendById.get(account.id)
    const todayCredit = credit === 0 && account.provider === 'raccoon' && billSpend !== undefined
      ? billSpend
      : credit
    return {
      ...account,
      todayCredit,
      todayCreditSource: credit === 0 && account.provider === 'raccoon' && todayCredit > 0 ? 'bills' : 'usage',
      todayTokens: spend === null ? 0 : spend.tokens,
      todayRequests: spend === null ? 0 : spend.requests,
      quotaSnapshot: latestQuotaSnapshot(usageDb, account.nickname),
      balance: balance === null ? null : {
        total: balance.total,
        expiring: balance.expiring,
        permanent: balance.permanent,
        activePackageCount: balance.activePackageCount,
        fetchedAt: balance.fetchedAt,
        // buddy 的逐包到期时刻（商汤没有 packages，走下面的 ledger）
        nextExpireAt: nextPackageExpireAt(balance),
      },
      balanceError,
      // 030：商汤账号附上台账摘要（最近到期 / 在期积分 / 批次数），前端据此解释交班。
      ledger: account.provider === 'raccoon' ? pool.ledgerSummary(account.id) : null,
    }
  })
  json(res, 200, {
    accounts: enriched,
    today: today.day,
    billsPending: settled.some(value => value === PENDING),
    // 030：渠道级「最近一次为什么换号」（quota / restricted / unavailable / expire / initial）。
    // 031：槽位换号原因按渠道给（管理台按渠道展示「上次重评为什么换了/没换」）。
    shiftReasons: {
      buddy: pool.shiftReason('buddy'),
      raccoon: pool.shiftReason('raccoon'),
    },
    shiftReason: pool.shiftReason('raccoon'),
  })
  return
}
