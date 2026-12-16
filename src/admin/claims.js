import { getProvider, hasProvider } from '../providers/registry.js'
import { fetchBuddyCheckinStatus } from '../claim/buddy.js'
import { fetchRaccoonClaimStatus } from '../claim/raccoon.js'

/**
 * 逐个账号查签到状态。
 *
 * 与续期、领取一样**串行**并留间隔：这是只读查询，但仍是对上游账号发请求，
 * 瞬时并发容易踩风控。结果由 /claims/status 做 30 秒缓存，不会因为管理台刷新反复打。
 */
export async function collectClaimStatus(ctx) {
  const { store } = ctx
  const state = await store.read()
  const results = []

  for (const account of state.accounts) {
    if (account.enabled === false) continue
    const providerId = String(account.provider ?? 'buddy')
    if (!hasProvider(providerId)) continue

    const provider = getProvider(providerId)

    // 商汤：读 setting_info 的 daily_point_claim，只报告状态不尝试领取。
    // 领取要过阿里云 TRACELESS 验证码，无头环境会被拒，只能人工在浏览器完成。
    if (providerId === 'raccoon') {
      try {
        const status = await fetchRaccoonClaimStatus(account.credential)
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: true,
          manualOnly: true,
          ok: status.claimable !== null,
          claimable: status.claimable === true,
          points: status.points ?? 0,
          claimedPoints: status.claimedPoints ?? 0,
          ...(status.reason === undefined ? {} : { reason: status.reason }),
          note: '领取需在浏览器中手动完成（上游有验证码）',
        })
      } catch (error) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: true,
          manualOnly: true,
          ok: false,
          claimable: null,
          reason: String(error?.message ?? error).slice(0, 120),
        })
      }
      await new Promise(resolve => setTimeout(resolve, 300))
      continue
    }

    if (providerId !== 'buddy') {
      // CodeArts：签到走 /v1/ops/*（只签名，不查状态端点）——只能「去领」，
      // 所以它和 buddy 一样是 supported:true，状态列用上次领取结果近似。
      if (providerId === 'codearts' && typeof provider.runCheckin === 'function') {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: true,
          ok: true,
          claimable: true,
          note: '点击「立即领取」后逐个账号查询可领活动并领取',
        })
        continue
      }
      results.push({
        id: account.id,
        nickname: account.nickname,
        provider: providerId,
        supported: false,
        reason: '该渠道暂不支持自动签到',
      })
      continue
    }

    try {
      const status = await fetchBuddyCheckinStatus(account.credential, provider)
      results.push({
        id: account.id,
        nickname: account.nickname,
        provider: providerId,
        supported: true,
        ...(status === null
          ? { ok: false, reason: '查询失败' }
          : {
            ok: true,
            claimable: status.active && !status.todayCheckedIn,
            todayCheckedIn: status.todayCheckedIn,
            dailyCredit: status.dailyCredit,
            streakDays: status.streakDays,
            totalCredits: status.totalCredits,
            activityName: status.activityName,
            endTime: status.endTime,
          }),
      })
    } catch (error) {
      results.push({
        id: account.id,
        nickname: account.nickname,
        provider: providerId,
        supported: true,
        ok: false,
        reason: String(error?.message ?? error).slice(0, 150),
      })
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }

  return { results }
}
