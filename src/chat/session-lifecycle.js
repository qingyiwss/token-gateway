/**
 * 044：直连与 combo 共用的一次请求会话生命周期。
 *
 * 租约 token 由 pool 选号时同步登记（onReserve），请求结束只释放自己的 token；
 * 失败只在自己的租约上走 affinity.fail，不会抹掉同会话并发兄弟请求的绑定/记账。
 */
export function createSessionTracker(affinity, { sessionKey = null, tenantId = '', routeTarget = '' } = {}) {
  if (affinity === null || affinity === undefined || sessionKey === null || sessionKey === undefined) return null
  let binding = affinity.get(sessionKey)
  let overLimitAvoidId = null
  if (binding !== null && affinity.isOverLimit(binding)) {
    overLimitAvoidId = binding.accountId
    affinity.dropBinding(sessionKey)
    binding = null
  }
  let activeToken = null
  return {
    get binding() { return binding },
    get avoidAccountId() { return overLimitAvoidId },
    pickOptions({ preferredAccountId = null, avoidAccountId = null, provider = null, tried = null } = {}) {
      const isTried = accountId => accountId !== null && accountId !== undefined
        && typeof tried?.has === 'function' && tried.has(accountId)
      return {
        // 在选号当刻读取会话当前绑定/最新租约，不沿用建 tracker 时的旧快照：
        // 同会话并发首轮可能都在任何一方 reserve 之前就建好了 tracker。
        get preferredAccountId() {
          const current = affinity.preferredTarget(sessionKey)
          if (current !== null) {
            if (affinity.isOverLimit(current) || isTried(current.accountId)) return null
            return current.accountId
          }
          return isTried(preferredAccountId) ? null : preferredAccountId
        },
        get avoidAccountId() {
          const current = affinity.preferredTarget(sessionKey)
          if (current !== null) return affinity.isOverLimit(current) ? current.accountId : null
          return overLimitAvoidId ?? avoidAccountId
        },
        activeAccountCounts: (now = Date.now()) => affinity.activeAccountCounts(provider, now, sessionKey),
        onReserve: (target) => {
          activeToken = affinity.reserve(sessionKey, {
            tenantId,
            routeTarget,
            provider: target.provider,
            model: target.model,
            accountId: target.accountId,
          })
          return activeToken
        },
        onCancel: (token) => {
          if (token === null || token === undefined) return
          affinity.release(sessionKey, token)
          if (activeToken === token) activeToken = null
        },
      }
    },
    adopt(picked) {
      if (picked?.sessionToken !== undefined && picked.sessionToken !== null) activeToken = picked.sessionToken
      return activeToken
    },
    discard() {
      if (activeToken === null) return
      affinity.release(sessionKey, activeToken)
      activeToken = null
    },
    bind({ provider, model, accountId }) {
      if (activeToken === null) return null
      binding = affinity.bind(sessionKey, {
        provider,
        model,
        accountId,
        creditDelta: 0,
        tenantId,
        routeTarget,
        token: activeToken,
      })
      return binding
    },
    succeed(creditDelta = 0, tokensDelta = 0) {
      if (activeToken === null) return null
      binding = affinity.addSpend(sessionKey, creditDelta, Date.now(), activeToken, tokensDelta)
      return binding
    },
    abandon() {
      if (activeToken === null) return
      affinity.fail(sessionKey, activeToken)
      activeToken = null
      binding = affinity.get(sessionKey) ?? null
    },
    finish() {
      if (activeToken === null) return
      affinity.release(sessionKey, activeToken)
      activeToken = null
    },
  }
}
