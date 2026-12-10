/**
 * 账号池调度：选号、限流记忆、鉴权失败计数、自动续期。
 *
 * 选号判据（按优先级）：
 *   1. 账号 enabled 且未处于 needs_relogin
 *   2. token 未过期（过期先尝试续期）
 *   3. 该账号对目标模型未限流
 *   4. 在满足上述条件的账号里，选「最久没被用过」的那个（round-robin 等价）
 *
 * 限流是「账号 × 模型」二维的：同一账号对 A 模型限流，不影响 B 模型。
 * 这条来自上游实际行为——限流响应里带的是具体模型的重置时刻。
 */

import { refreshCredential, expiresAtMs, isRefreshable, UpstreamError, fetchCreditBalance } from './upstream.js'
import { getProvider, hasProvider } from './providers/registry.js'

/** token 剩余不足这么多就先续期，避免在请求中途过期。 */
const REFRESH_AHEAD_MS = 10 * 60 * 1000

/** 续期失败但可重试时的冷却，避免每个请求都去打上游续期接口。 */
const REFRESH_RETRY_COOLDOWN_MS = 5 * 60 * 1000

/**
 * 「需重新登录」是**带冷却的观察**，不是终态。
 *
 * 曾经的实现把它做成单向门：一旦置位，pick() 就跳过该账号，而唯一能清除它的
 * 续期路径又只在 pick() 里调用 —— 于是永远走不出来。上游一次 403 波（风控、
 * token 轮换抖动、并发把计数器打成 3）就能让整个池子永久停摆，管理台点「启用」
 * 也救不回来（它只清 authFailures，不清这个位）。
 *
 * 现在：置位后等待冷却，冷却期内不参与选号（避免持续用坏 token 打上游），
 * 冷却到期自动重新参选并重试。真正需要人工重新登录的账号，会由新 token 仍失败
 * 反复置位持续体现，而不是被冻死。
 */
const RELOGIN_COOLDOWN_MS = 30 * 60 * 1000

/** 连续鉴权失败到该次数才置位，且计数器带时间窗（见 reportAuthFailure）。 */
const AUTH_FAILURE_THRESHOLD = 3

/** 计数窗口：超出这个跨度就重新计数，避免「一天里零散失败三次」被判死。 */
const AUTH_FAILURE_WINDOW_MS = 10 * 60 * 1000

/**
 * 提前续期的窗口宽度。
 *
 * 这个值**不是**「还剩多久就续」，而是直接决定续期频率的阈值：
 * token 寿命 L≈27.3h，窗口 W，续期发生在剩余 L−W 时，之后每 (L−W) 小时续一次。
 * 要 ~1 次/天，W 必须明显大于 L/2（约 13.6h）；取 6h 得 ≈21.3h 一次。
 */
const REFRESH_WINDOW_MS = 6 * 3600 * 1000

/**
 * 余额缓存时长。
 *
 * 60 秒是从插件照搬的值：余额变化只可能来自我们自己的调用（已记账）或
 * 用户在他处的消耗，一分钟的滞后无影响，但能把查询请求压到可忽略。
 * 失败缓存更短（5 秒），避免上游抖动时长时间污染判断。
 */
const BALANCE_TTL_MS = 60 * 1000
const BALANCE_ERROR_TTL_MS = 5 * 1000

/** 上游账号身份：优先 user_id，缺失时退到 access_token。与 server.js 的 identityOf 同规则。 */
function identifyAccount(credential) {
  const userId = typeof credential?.user_id === 'string' ? credential.user_id.trim() : ''
  if (userId !== '') return `uid:${userId}`
  const token = typeof credential?.access_token === 'string' ? credential.access_token : ''
  return token === '' ? '' : `tok:${token}`
}

export class Pool {
  #store
  #log
  #refreshing = new Map()
  /** 已被本次进程发出的请求占住的账号：accountId → 计数。用于并发下的公平分配。 */
  #inflight = new Map()

  /**
   * 已熔断渠道的本地快照。
   *
   * 熔断状态存在磁盘文件里，但 pick() 是同步排序路径，不能 await。
   * 所以这里维护一份内存快照，由 refreshTripped() 定期刷新。
   * 快照为空（还没刷新过）时不做过滤——宁可多试，不可因为读不到状态就停摆。
   */
  #tripped = new Set()

  constructor({ store, channelStore = null, log = () => {} }) {
    this.#store = store
    this.#channelStore = channelStore
    this.#log = log
  }

  /** 渠道熔断状态。为 null 时不做熔断过滤（测试/降级场景）。 */
  #channelStore = null

  /** 余额缓存：accountId → { at, value }。value 为 null 表示查询失败。 */
  #balances = new Map()

  /**
   * 取账号余额（带缓存）。
   *
   * 余额查询是**额外**的上游请求，不能每次选号都打一次。
   * 失败不抛——余额只是选号的**辅助**判据，拿不到时退回按 lastUsedAt 排序。
   */
  async #balanceOf(account) {
    const cached = this.#balances.get(account.id)
    const now = Date.now()
    if (cached !== undefined) {
      const ttl = cached.value === null ? BALANCE_ERROR_TTL_MS : BALANCE_TTL_MS
      if (now - cached.at < ttl) return cached.value
    }

    let value = null
    try {
      // 按账号归属的渠道查余额。未注册的渠道（降级插件后残留的账号）直接当查询失败，
      // 不让它阻断选号。
      const providerId = String(account.provider ?? 'buddy')
      if (hasProvider(providerId)) {
        value = await getProvider(providerId).fetchBalance(account.credential)
      }
    } catch {
      value = null
    }
    this.#balances.set(account.id, { at: now, value })
    return value
  }

  /**
   * 刷新熔断渠道快照。由启动流程与定时巡检调用。
   *
   * 不抛错：读不到状态时保留旧快照，避免因为一次磁盘抖动让所有渠道"解禁"。
   */
  async refreshTripped() {
    if (this.#channelStore === null) return
    try {
      const list = await this.#channelStore.list()
      this.#tripped = new Set(list.map(item => String(item.id)))
    } catch (error) {
      this.#log(`[pool] 读熔断状态失败（保留旧值）：${error?.message ?? error}`)
    }
  }

  /** 当前被熔断的渠道集合（给上层做告警/展示用）。 */
  trippedChannels() {
    return new Set(this.#tripped)
  }

  /**
   * 按模型选号：**先定渠道，再在渠道内选号**。
   *
   * 这是二期「按渠道按模型」负载均衡的实现。与旧 pick(model) 的区别：
   *
   * | | 旧 | 新 |
   * |---|---|---|
   * | 顺序 | 全局混排 | 先按渠道分组，组内排序 |
   * | 跨渠道 | 会落到任意渠道 | 按模型归属决定渠道 |
   *
   * 为什么必须先定渠道：模型 ID 跨渠道不通用。`deepseek-v4.1-flash` 是 buddy 的，
   * `sn-deepseek-v4-1-flash` 是 raccoon 的，混排会让请求打到不识别的渠道。
   *
   * 组内仍走现有算法（余额分级 → 在途 → 最久未用），所以「优先烧快过期积分」
   * 依然生效，只是作用域从全局缩小到单个渠道。
   *
   * @param {string} model 上游模型 ID
   * @param {Set} exclude 已试过的账号 id
   * @param {string[]} candidateChannels 该模型可能所属的渠道（由模型目录决定）
   */
  async pickForModel(model, exclude = new Set(), candidateChannels = null) {
    const state = await this.#store.read()
    const now = Date.now()

    // 该模型在哪些渠道上有账号可用
    const channelsWithAccounts = [...new Set(
      state.accounts
        .filter(a => a.enabled !== false)
        .map(a => String(a.provider ?? 'buddy')),
    )]

    const candidates = (candidateChannels === null ? channelsWithAccounts : candidateChannels)
      .filter(id => channelsWithAccounts.includes(id))
      // 熔断的渠道直接跳过
      .filter(id => !this.#tripped.has(id))

    // 按渠道轮换：把「上次用得最少的渠道」排前面。
    // 这样同模型多渠道时会分摊，而不是永远压第一个渠道。
    const scored = []
    for (const channelId of candidates) {
      let earliestUsed = Number.POSITIVE_INFINITY
      let count = 0
      for (const account of state.accounts) {
        if (String(account.provider ?? 'buddy') !== channelId) continue
        if (account.enabled === false) continue
        count += 1
        const used = Number(account.lastUsedAt ?? 0)
        if (used < earliestUsed) earliestUsed = used
      }
      if (count === 0) continue
      scored.push({ channelId, earliestUsed: earliestUsed === Number.POSITIVE_INFINITY ? 0 : earliestUsed })
    }
    scored.sort((a, b) => a.earliestUsed - b.earliestUsed)

    for (const { channelId } of scored) {
      const picked = await this.pick(model, exclude, channelId)
      if (picked !== null) return picked
      // 这个渠道没号可用（限流/冷却），试下一个渠道
    }
    return null
  }

  /**
   * 读**缓存**里的余额分级（同步，不查上游）。
   *
   * 三档（越小越先烧）：
   *   0 expiring  —— 有 15 天内到期的积分，抢着用掉，否则作废
   *   1 permanent —— 只有不会很快过期的积分
   *   2 未知/无余额
   *
   * 缓存缺失一律返回 2：宁可把没抓过余额的账号排后面，也不在这个同步路径里
   * 发起网络请求（那会破坏并发占位的前提）。
   */
  #cachedBalanceTier(accountId) {
    const cached = this.#balances.get(accountId)
    if (cached === undefined || cached.value === null) return 2
    const expiring = Number(cached.value.expiring) || 0
    const permanent = Number(cached.value.permanent) || 0
    if (expiring > 0) return 0
    if (permanent > 0) return 1
    return 2
  }

  /**
   * 预热余额缓存（异步，**在 pick 之外调用**）。
   *
   * 由续期巡检与启动流程调用：先把余额抓回来放进缓存，
   * 之后的 pick 就能在同步路径里读到分级。
   *
   * 不预热也不会出错——只是选号退回「最久未用」的原始判据。
   */
  async warmBalances(accounts) {
    const list = accounts ?? (await this.#store.read()).accounts
    const usable = list.filter(a => a.enabled !== false && a.needsRelogin !== true)
    await Promise.all(usable.map(a => this.#balanceOf(a).catch(() => null)))
  }

  /**
   * 测试钩子：直接注入余额缓存。
   *
   * 存在的理由：余额分级是选号的核心判据之一，但它依赖上游网络。
   * 没有这个钩子就只能靠真实账号测，既慢又不稳定。
   * 生产代码不调用它。
   */
  __testSetBalance(accountId, value) {
    this.#balances.set(accountId, { at: Date.now(), value })
  }

  /** 清掉某账号的余额缓存（调用后余额变了，或手动刷新时调用）。 */
  invalidateBalance(accountId) {
    if (accountId === undefined) this.#balances.clear()
    else this.#balances.delete(accountId)
  }

  /** 各账号余额快照，给管理台展示用（并发查询，结果带缓存）。 */
  async balances(accounts) {
    const entries = await Promise.all(
      accounts.map(async account => [account.id, await this.#balanceOf(account)]),
    )
    return new Map(entries)
  }

  /** 账号此刻是否「因需重新登录而被冷却」。冷却到期即恢复参选。 */
  #inReloginCooldown(account, now = Date.now()) {
    if (account.needsRelogin !== true) return false
    const until = Number(account.reloginUntil ?? 0)
    if (until === 0) return true      // 旧数据无冷却时刻：当作仍在冷却，但会在下次成功时清掉
    return now < until
  }

  /** 对外的账号视图：**绝不含凭据**。 */
  async list() {
    const state = await this.#store.read()
    const now = Date.now()
    return state.accounts.map(account => {
      const expiresAt = expiresAtMs(account.credential)
      const limits = Object.entries(account.limits ?? {})
        .filter(([, resetAt]) => Number(resetAt) > now)
        .map(([model, resetAt]) => ({ model, resetAt: Number(resetAt) }))
      return {
        id: account.id,
        nickname: account.nickname,
        enabled: account.enabled !== false,
        provider: account.provider,
        createdAt: account.createdAt,
        lastUsedAt: account.lastUsedAt ?? 0,
        expiresAt: expiresAt ?? account.expiresAt ?? null,
        expiresInMs: expiresAt === undefined ? null : expiresAt - now,
        expired: expiresAt !== undefined && expiresAt <= now,
        refreshable: isRefreshable(account.credential),
        needsRelogin: account.needsRelogin === true,
        activeLimits: limits,
        authFailures: Number(account.authFailures ?? 0),
        lastError: account.lastError ?? null,
      }
    })
  }

  /**
   * 选一个可用于该模型的账号。
   *
   * @param model 目标模型 id（空串表示不限模型）
   * @param exclude 已试过、本次请求内不该再选的账号 id
   * @returns {{ account, credential }} ；没有任何可用账号时返回 null
   */
  async pick(model, exclude = new Set(), providerFilter = null) {
    const state = await this.#store.read()
    const now = Date.now()

    const candidates = state.accounts.filter(account => {
      if (account.enabled === false) return false
      if (this.#inReloginCooldown(account, now)) return false
      if (exclude.has(account.id)) return false
      // combo 要求「必须来自某个渠道」时按 provider 过滤
      if (providerFilter !== null && String(account.provider ?? 'buddy') !== providerFilter) return false
      // 被熔断的渠道整体不参与选号
      if (this.#tripped.has(String(account.provider ?? 'buddy'))) return false
      const resetAt = account.limits?.[model]
      if (resetAt !== undefined && Number(resetAt) > now) return false
      return true
    })

    if (candidates.length === 0) return null

    // 先试没有过期风险的；同组内按「最久未用 + 当前在途数」排序。
    const fresh = candidates.filter(account => {
      const expiresAt = expiresAtMs(account.credential)
      return expiresAt === undefined || expiresAt - now > REFRESH_AHEAD_MS
    })
    const pool = fresh.length > 0 ? fresh : candidates

    // ⚠️ 并发公平分配必须在**任何 await 之前**同步完成。
    //
    // `lastUsedAt` 只在请求完成后才更新，所以同一瞬间发出的多个请求会看到同一份
    // 旧排序，全部压到同一个账号上（实测 9 并发 9/9 落同一号）。这在上游「限流是
    // 账号×模型 二维」的前提下会提前撞额度，也让「轮换」名不副实。
    //
    // 关键在顺序：如果先 await #ensureFresh 再占位，9 个并发都会在 await 让出
    // 控制权之前算出同一个顺序——占位就白做了。所以这里同步选出目标并立即记账。
    // 余额分级：只用**已缓存**的余额，不在这里查上游。
    //
    // ⚠️ 为什么不能在这里 await 查余额：占位必须在这个函数让出控制权之前完成，
    // 否则并发的多个请求会算出同一个顺序、全压到一个账号上（实测 9 并发 9/9 落同号）。
    // 所以余额的**抓取**在 pick 之外预热（见 warmBalances），这里只读缓存。
    // 缓存缺失时该账号按「未知」处理，排在已知有余额的之后，但不影响并存请求的分配。
    const ordered = [...pool].sort((a, b) => {
      const tierA = this.#cachedBalanceTier(a.id)
      const tierB = this.#cachedBalanceTier(b.id)
      if (tierA !== tierB) return tierA - tierB
      const inflightA = this.#inflight.get(a.id) ?? 0
      const inflightB = this.#inflight.get(b.id) ?? 0
      if (inflightA !== inflightB) return inflightA - inflightB
      return Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0)
    })

    for (const account of ordered) {
      // 同步占位：直到 release() 之前，其它并发请求会看到这个账号在途 +1。
      this.#inflight.set(account.id, (this.#inflight.get(account.id) ?? 0) + 1)
      const credential = await this.#ensureFresh(account)
      if (credential !== null) {
        return { account, credential }
      }
      // 这个账号这次用不了，把占位还回去再试下一个。
      this.release(account.id)
    }
    return null
  }

  /** 请求结束（无论成败）时释放占位。 */
  release(accountId) {
    const current = this.#inflight.get(accountId) ?? 0
    if (current <= 1) this.#inflight.delete(accountId)
    else this.#inflight.set(accountId, current - 1)
  }

  /**
   * 保证凭据可用：临近过期就先续期，续期失败且属「需要重新登录」则把账号标死。
   *
   * 返回 null 表示这个账号这次用不了，调用方应该换下一个。
   */
  async #ensureFresh(account) {
    const expiresAt = expiresAtMs(account.credential)
    if (expiresAt !== undefined && expiresAt - Date.now() > REFRESH_AHEAD_MS) {
      return account.credential
    }
    if (!isRefreshable(account.credential)) {
      // 没有 refresh_token 且已过期 → 只能重新登录。
      if (expiresAt !== undefined && expiresAt <= Date.now()) {
        await this.#markRelogin(account.id, '凭证已过期且无 refresh_token')
        return null
      }
      return account.credential
    }

    // 续期刚失败过就等冷却，别让每个请求都再打一次上游续期接口。
    // 旧实现里 REFRESH_RETRY_COOLDOWN_MS 只有定义没有读取点，refreshFailedAt
    // 也只写不读——上游续期抖动时，每个请求都会补一刀。
    const failedAt = Number(account.refreshFailedAt ?? 0)
    if (failedAt !== 0 && Date.now() - failedAt < REFRESH_RETRY_COOLDOWN_MS) {
      // 冷却内：token 还没真过期就先用着，过期了才放弃。
      if (expiresAt !== undefined && expiresAt > Date.now()) return account.credential
      return null
    }

    // 同一账号的续期请求串行化，避免并发请求各烧一次 refresh_token。
    const inflight = this.#refreshing.get(account.id)
    if (inflight !== undefined) return inflight

    const task = (async () => {
      try {
        const refreshed = await refreshCredential(account.credential)
        await this.#store.mutate(state => {
          const target = state.accounts.find(entry => entry.id === account.id)
          if (target === undefined) return state
          target.credential = refreshed
          target.expiresAt = expiresAtMs(refreshed)
          target.needsRelogin = false
          target.lastError = null
          target.refreshFailedAt = undefined
          return state
        })
        this.#log(`[pool] 已续期账号 ${account.id}（${account.nickname}）`)
        return refreshed
      } catch (error) {
        const kind = error instanceof UpstreamError ? error.kind : 'server'
        if (kind === 'relogin') {
          await this.#markRelogin(account.id, error.message)
        } else {
          await this.#store.mutate(state => {
            const target = state.accounts.find(entry => entry.id === account.id)
            if (target === undefined) return state
            target.lastError = String(error?.message ?? error)
            target.refreshFailedAt = Date.now()
            return state
          })
          this.#log(`[pool] 续期失败（可重试）${account.id}：${error?.message ?? error}`)
        }
        // 续期失败但 token 还没真过期时，仍可先用着。
        if (expiresAt !== undefined && expiresAt > Date.now()) return account.credential
        return null
      } finally {
        this.#refreshing.delete(account.id)
      }
    })()

    this.#refreshing.set(account.id, task)
    return task
  }

  async #markRelogin(accountId, reason) {
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      target.needsRelogin = true
      target.lastError = String(reason ?? '需要重新登录')
      return state
    })
    this.#log(`[pool] 账号 ${accountId} 标记为需要重新登录：${reason}`)
  }

  /** 记一次成功：更新最后使用时间并清掉之前的小错误。 */
  async reportSuccess(accountId, model) {
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      target.lastUsedAt = Date.now()
      target.authFailures = 0
      target.lastError = null
      // 请求成功说明该模型已解禁，顺手清掉过期标记。
      if (target.limits !== undefined && model !== undefined) {
        const resetAt = target.limits[model]
        if (resetAt !== undefined && Number(resetAt) <= Date.now()) {
          delete target.limits[model]
        }
      }
      return state
    })
  }

  /** 记一次限流：按上游给的精确重置时刻记忆。 */
  async reportLimited(accountId, model, resetAtMs) {
    const resetAt = Number.isFinite(resetAtMs) ? resetAtMs : Date.now() + 3600_000
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      if (target.limits === undefined) target.limits = {}
      // 只接受更晚的时刻：真值不该被兜底值覆盖（插件侧同类修复的同一理由）。
      const current = Number(target.limits[model] ?? 0)
      if (resetAt > current) target.limits[model] = resetAt
      target.lastError = `模型 ${model} 限流，将于 ${new Date(resetAt).toLocaleString('zh-CN')} 解禁`
      return state
    })
  }

  /**
   * 记一次鉴权失败（只针对 401 token 失效，不含 403 风控）。
   *
   * 计数带**时间窗**：距上次失败超过 `AUTH_FAILURE_WINDOW_MS` 就重新计数。
   * 否则「一天里零散失败三次」也会被判死；而并发场景下一次抖动就能在
   * 同一瞬间把计数打到 3（同一账号上的多个在途请求同时收到 401）。
   *
   * 触发后置的是**带冷却的** needsRelogin：冷却期内不参选，到期自动重试。
   * 真正失效的账号会在重试后再次触发，持续体现在管理台上，不会被冻死。
   */
  async reportAuthFailure(accountId, reason) {
    const marked = await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state

      const now = Date.now()
      const windowStart = Number(target.authFailureWindowStart ?? 0)
      if (windowStart === 0 || now - windowStart > AUTH_FAILURE_WINDOW_MS) {
        target.authFailureWindowStart = now
        target.authFailures = 0
      }
      target.authFailures = Number(target.authFailures ?? 0) + 1
      target.lastError = String(reason ?? '鉴权失败')

      if (target.authFailures >= AUTH_FAILURE_THRESHOLD) {
        target.needsRelogin = true
        target.reloginUntil = now + RELOGIN_COOLDOWN_MS
        // 下次冷却到期再判，避免「一次抖动→永久置位」。
        target.authFailures = 0
        target.authFailureWindowStart = 0
      }
      return state
    })
    const target = marked.accounts.find(entry => entry.id === accountId)
    if (target?.needsRelogin === true) {
      this.#log(
        `[pool] 账号 ${accountId} 连续鉴权失败，进入 ${Math.round(RELOGIN_COOLDOWN_MS / 60000)} 分钟冷却：${reason}`,
      )
    }
  }

  /** 启用/停用单个账号。 */
  async setEnabled(accountId, enabled) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.enabled = Boolean(enabled)
      // ⚠️ 人工启用是明确的管理干预，必须一并清掉「需重新登录」冷却与失败计数。
      // 旧实现只清 authFailures，于是管理台的「启用」按钮对一个被冷却的账号
      // 完全无效——看起来能点，实际仍被 pick() 跳过。
      if (enabled) {
        target.authFailures = 0
        target.needsRelogin = false
        target.reloginUntil = undefined
        target.refreshFailedAt = undefined
      }
      return pool
    })
    return state.accounts.some(entry => entry.id === accountId)
  }

  /**
   * 清除账号的鉴权失效状态（管理台「重置」用）。
   *
   * 有些情况必须人工介入：确认过账号其实没坏（比如上游 403 是网络策略），
   * 但冷却还没到期，或者想立刻重试而不等 30 分钟。
   */
  async resetAuth(accountId) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.authFailures = 0
      target.needsRelogin = false
      target.reloginUntil = undefined
      target.refreshFailedAt = undefined
      target.lastError = null
      return pool
    })
    return state.accounts.some(entry => entry.id === accountId)
  }

  /**
   * 尽力给出「限流概况」，供 429 响应用。
   *
   * 与 allLimitedFor 的区别：后者只在**确实全部**限流时返回非 null；
   * 这里即使只有部分限流（或都卡在冷却里＝暂时也拿不到）也给一个最早解禁时刻，
   * 因为调用方此刻拿到 429 需要知道「等多久」。
   */
  async limitedSummary(model) {
    const state = await this.#store.read()
    const now = Date.now()
    const active = state.accounts.filter(account => account.enabled !== false)
    if (active.length === 0) return { empty: true, resetAt: null, count: 0 }

    const resets = []
    for (const account of active) {
      const limitedUntil = Number(account.limits?.[model] ?? 0)
      if (limitedUntil > now) resets.push(limitedUntil)
      else if (this.#inReloginCooldown(account, now)) {
        const until = Number(account.reloginUntil ?? 0)
        if (until > now) resets.push(until)
      }
    }
    if (resets.length === 0) return { empty: false, resetAt: null, count: active.length }
    return { empty: false, resetAt: Math.min(...resets), count: resets.length }
  }

  /** 删除账号。 */
  async remove(accountId) {
    const state = await this.#store.mutate(pool => {
      const next = pool.accounts.filter(entry => entry.id !== accountId)
      if (next.length === pool.accounts.length) return undefined
      return { ...pool, accounts: next }
    })
    return state.accounts.every(entry => entry.id !== accountId)
  }

  /** 新增账号（含登录流程产出的凭据）。 */
  async add(entry) {
    const state = await this.#store.mutate(pool => ({ ...pool, accounts: [...pool.accounts, entry] }))
    return state.accounts.find(candidate => candidate.id === entry.id) ?? entry
  }

  /** 按上游身份找已有账号（去重用）。 */
  async findByIdentity(identity) {
    if (typeof identity !== 'string' || identity === '') return null
    const state = await this.#store.read()
    return (
      state.accounts.find(account => identifyAccount(account.credential) === identity) ?? null
    )
  }

  /** 用新凭据更新已有账号（重新登录/重复导入），保留 id 与人工设置。 */
  async replaceCredential(accountId, credential) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.credential = structuredClone(credential)
      target.expiresAt = expiresAtMs(credential)
      target.needsRelogin = false
      target.reloginUntil = undefined
      target.authFailures = 0
      target.authFailureWindowStart = 0
      target.refreshFailedAt = undefined
      target.lastError = null
      if (typeof credential?.nickname === 'string' && credential.nickname !== '') {
        target.nickname = credential.nickname
      }
      return pool
    })
    return state.accounts.find(entry => entry.id === accountId) ?? null
  }

  /**
   * 判断「所有启用账号是否都对某模型限流」。
   *
   * 用途：全限流时对外给 429 + 最早解禁时间，而不是让它看起来像上游挂了。
   */
  async allLimitedFor(model) {
    const state = await this.#store.read()
    const now = Date.now()
    const active = state.accounts.filter(
      account => account.enabled !== false && account.needsRelogin !== true,
    )
    if (active.length === 0) return { empty: true, resetAt: null, count: 0 }
    const resets = active.map(account => {
      const resetAt = Number(account.limits?.[model] ?? 0)
      return resetAt > now ? resetAt : 0
    })
    if (resets.every(resetAt => resetAt > now)) {
      return { empty: false, resetAt: Math.min(...resets), count: active.length }
    }
    return null
  }

  /**
   * 找出最该提前续期的账号。
   *
   * 窗口宽度直接决定续期频率，这里必须算清楚：token 寿命约 27.3 小时。
   * - 旧值 24 小时 → 进入窗口的宽度只有 27.3−24 = 3.3 小时，续期后 expiresAt
   *   又回到 now+27.3h、仍在 24h 之外，于是每 3.3 小时再续一次 ≈ 7.4 次/天，
   *   而不是设计意图的 1 次/天。每次都是一次可能被风控注意到的 refresh 调用。
   * - 改成 6 小时 → 窗口宽度 21.3 小时，约 1.1 次/天。
   */
  async mostExpiring() {
    const state = await this.#store.read()
    const now = Date.now()
    const due = state.accounts
      .filter(account => account.enabled !== false)
      .filter(account => !this.#inReloginCooldown(account, now))
      .filter(account => isRefreshable(account.credential))
      .map(account => ({ account, expiresAt: expiresAtMs(account.credential) }))
      .filter(entry => entry.expiresAt !== undefined && entry.expiresAt - now < REFRESH_WINDOW_MS)
      .sort((a, b) => a.expiresAt - b.expiresAt)
    return due.length > 0 ? due[0].account : null
  }

  /**
   * 无条件续期指定账号（手动续期 / 巡检用）。
   *
   * 成功返回新凭据；失败返回 null。
   *
   * ⚠️ 与 `#ensureFresh` 的区别：这里**跳过失败冷却**。冷却存在的意义是防止
   * 自动化路径（每个请求、定时巡检）在上游抖动时反复打续期接口；而「用户
   * 在管理台主动点了续期」是明确的例外——他就是要现在试一次。若沿用冷却，
   * 按钮会立刻返回旧凭据，界面上看起来「续期成功」但其实什么都没发生。
   *
   * 同时清掉 refreshFailedAt，让续期成功后正常回到自动续期轨道。
   */
  /**
   * 写入一份新的凭据（续期后调用）。
   *
   * 与 forceRefresh 的区别：forceRefresh 自己走续期流程，这个方法只负责
   * 把已经拿到的凭据存进去。全局续期要逐个处理并给出逐条结果，
   * 所以续期动作在 server 层做，存储交给这里。
   */
  async updateCredential(accountId, credential) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.credential = structuredClone(credential)
      // 续期成功说明凭据可用，清掉失败计数与「需重新登录」标记
      target.authFailures = 0
      target.needsRelogin = false
      target.lastError = null
      target.refreshFailedAt = undefined
      if (typeof credential?.nickname === 'string' && credential.nickname !== '') {
        target.nickname = credential.nickname
      }
      return pool
    })
    const updated = state.accounts.find(entry => entry.id === accountId)
    this.#balances.delete(accountId)
    return updated ?? null
  }

  /**
   * 改账号昵称。
   *
   * 昵称是显示用的，改它不应该影响任何选号逻辑，所以只动 nickname 一个字段。
   */
  async renameAccount(accountId, nickname) {
    const clean = String(nickname ?? '').trim()
    if (clean === '') return null
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.nickname = clean
      if (target.credential !== null && typeof target.credential === 'object') {
        target.credential.nickname = clean
      }
      return pool
    })
    return state.accounts.find(entry => entry.id === accountId) ?? null
  }

  async forceRefresh(accountId) {
    const state = await this.#store.read()
    const account = state.accounts.find(entry => entry.id === accountId)
    if (account === undefined) return null
    if (!isRefreshable(account.credential)) return null

    // 清掉冷却标记，绕开 #ensureFresh 的冷却分支。
    if (account.refreshFailedAt !== undefined) {
      await this.#store.mutate(pool => {
        const target = pool.accounts.find(entry => entry.id === accountId)
        if (target !== undefined) target.refreshFailedAt = undefined
        return pool
      })
    }

    const refreshed = await this.#ensureFresh({
      ...account,
      refreshFailedAt: undefined,
      // 把过期时间推到「已过期」，强制走续期分支（而不是「还很久才过期」的短路）。
      credential: { ...account.credential, expires_at: 0 },
    })

    // #ensureFresh 在续期失败但旧 token 尚未真过期时会**返回旧凭据**。对自动
    // 路径这是合理的，对手动续期则是谎报成功——必须区分出来。
    if (refreshed === null) return null
    const tokenChanged = refreshed.access_token !== account.credential.access_token
    return tokenChanged ? refreshed : null
  }

  /** 健康摘要，给 /health 与需要观察的人看。 */
  async health() {
    const state = await this.#store.read()
    const now = Date.now()
    const accounts = state.accounts
    return {
      total: accounts.length,
      enabled: accounts.filter(account => account.enabled !== false).length,
      needsRelogin: accounts.filter(account => account.needsRelogin === true).length,
      expiringSoon: accounts.filter(account => {
        const expiresAt = expiresAtMs(account.credential)
        return expiresAt !== undefined && expiresAt > now && expiresAt - now < 24 * 3600 * 1000
      }).length,
      expired: accounts.filter(account => {
        const expiresAt = expiresAtMs(account.credential)
        return expiresAt !== undefined && expiresAt <= now
      }).length,
    }
  }
}
