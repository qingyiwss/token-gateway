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

/** 账号级风控受限（200108/200109）：基准冷却 200109=3h、200108=12h，连续命中翻倍，封顶 24h。 */
const RESTRICTED_BASE_MS = { 200108: 12 * 3600 * 1000, 200109: 3 * 3600 * 1000 }
const RESTRICTED_MAX_MS = 24 * 3600 * 1000

/** 全渠道账号在此时长内陆续受限，视为整体风控，需要自动暂停渠道。 */
const RESTRICTED_BURST_WINDOW_MS = 10 * 60 * 1000

/** raccoon 并发节流默认值（018）：配置缺失时兜底。 */
const DEFAULT_RACCOON_MAX_CONCURRENCY = 3
const DEFAULT_RACCOON_QUEUE_TIMEOUT_MS = 30_000

/** 024：每账号节流默认值（仅 raccoon）。最小间隔、每小时上限、风控恢复后的降速期；0 = 关闭。 */
// 028：独占轮值下小时上限会把值班号卡在 40 次就交班，默认关闭（0）；最小间隔对齐参考项目取 1000ms。
const DEFAULT_RACCOON_MIN_INTERVAL_MS = 1_000
const DEFAULT_RACCOON_HOURLY_LIMIT = 0
const DEFAULT_RACCOON_RAMP_UP_MS = 30 * 60 * 1000
/** 027：时段独占轮值默认值（12 小时换班）与受限恢复错峰上限（30 分钟）。 */
const DEFAULT_RACCOON_SHIFT_MS = 12 * 3600 * 1000
const DEFAULT_RACCOON_RESTRICTED_OFFSET_MS = 30 * 60 * 1000
/** 030：每号每日积分额度，默认 300 与商汤每日发放量一致（0 = 关闭额度交班）。 */
const DEFAULT_RACCOON_DAILY_QUOTA = 300
/** 030：402 上报的有效期——这段时间内的交班原因优先判「额度烧完」，不被缓存里的旧账单覆盖。 */
const QUOTA_REPORT_MEMORY_MS = 5 * 60 * 1000
/** 每小时上限的滑动窗口长度。 */
const HOURLY_WINDOW_MS = 60 * 60 * 1000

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

/**
 * 渠道宿主钩子。渠道可以在适配器上提供自己的实现，pool 不再硬编码字段名：
 *   identityOf(credential) → 去重用的身份键
 *   expiresAtMs(credential) → 有效期（毫秒），0 = 未知
 *   needsRefresh(credential) → 是否已进入续期窗口
 *   refreshCredential(credential) → 续期（缺省退回 upstream.js 的实现）
 *
 * 没有实现这些钩子的渠道（buddy / raccoon / 测试里的假渠道）走 Buddy 规则，
 * 与改动前完全一致。取不到适配器时（渠道未注册）一律走 Buddy 规则，不抛。
 */
function providerOf(account) {
  const id = String(account?.provider ?? 'buddy')
  return hasProvider(id) ? getProvider(id) : null
}

/** 渠道身份键；不认识的渠道按 Buddy 规则（跑在本地判断里，不能抛）。 */
export function identityFor(credential, provider = 'buddy') {
  const id = String(provider ?? 'buddy')
  if (hasProvider(id)) {
    const adapter = getProvider(id)
    if (typeof adapter.identityOf === 'function') return String(adapter.identityOf(credential) ?? '')
  }
  const userId = typeof credential?.user_id === 'string' ? credential.user_id.trim() : ''
  if (userId !== '') return `${id}|uid:${userId}`
  const token = typeof credential?.access_token === 'string' ? credential.access_token : ''
  return token === '' ? '' : `${id}|tok:${token}`
}

/** 有效期（毫秒）；undefined 表示该渠道不提供有效期，0 表示未知。 */
export function expiresAtFor(account) {
  const adapter = providerOf(account)
  if (adapter !== null && typeof adapter.expiresAtMs === 'function') {
    const at = Number(adapter.expiresAtMs(account.credential))
    return Number.isFinite(at) && at > 0 ? at : undefined
  }
  return expiresAtMs(account.credential)
}

/** 是否可续期。 */
export function refreshableFor(account) {
  const adapter = providerOf(account)
  if (adapter !== null && typeof adapter.needsRefresh === 'function') {
    // 有续期钩子 = 有续期材料（钩子内部已判 refreshToken 是否存在）。
    return adapter.needsRefresh(account.credential) || adapterHasRenewableSecret(account.credential)
  }
  return isRefreshable(account.credential)
}

/** 凭据里带着续期材料（refresh_token 或 CodeArts 的 refreshToken）。 */
function adapterHasRenewableSecret(credential) {
  return ['refresh_token', 'refreshToken'].some(key => {
    const secret = credential?.[key]
    return typeof secret === 'string' && secret !== ''
  })
}

/** 调渠道续期；渠道没提供时退回 upstream.js。 */
function callRefresh(account) {
  const adapter = providerOf(account)
  if (adapter !== null && typeof adapter.refreshCredential === 'function'
    && String(account?.provider ?? 'buddy') !== 'buddy') {
    return adapter.refreshCredential(account.credential)
  }
  return refreshCredential(account.credential)
}

/**
 * 是否已进入续期窗口。
 *
 * 渠道提供 needsRefresh 钩子时按渠道自己的提前量（CodeArts 30 分钟）；
 * 否则退回 Buddy 的规则：有效期未知或还早在窗口外 = 不需要续期。
 */
export function needsRenewalFor(account, now = Date.now()) {
  const adapter = providerOf(account)
  if (adapter !== null && typeof adapter.needsRefresh === 'function') {
    return adapter.needsRefresh(account.credential) === true
  }
  const expiresAt = expiresAtFor(account)
  return expiresAt !== undefined && expiresAt - now <= REFRESH_AHEAD_MS
}

/**
 * 定时巡检的续期窗口宽度。
 *
 * Buddy 用 6 小时（见 mostExpiring 的推导）；提供了 needsRefresh 钩子的渠道
 * 用自己的窗口（CodeArts 是「剩余 ≤30 分钟」）——它的 token 只有 15 分钟量级的
 * 寿命，套 6 小时窗口会让巡检队列被它长期占满，Buddy 的续期被挤后。
 */
export function renewalWindowOf(account) {
  const adapter = providerOf(account)
  if (adapter === null) return null
  const windowMs = Number(adapter.renewalWindowMs)
  return Number.isFinite(windowMs) && windowMs > 0 ? windowMs : null
}

/** 强制续期时，把凭据的「有效期」字段推到已过期，两种字段名都要处理。 */
function forceExpiredCredential(account) {
  const credential = { ...account.credential }
  // 必须是「一个过去的时间戳」而不是 0：0 在多种渠道里表示「有效期未知」，
  // needsRefresh 会直接放行，续期钩子变成 no-op。
  const past = 1
  if (Object.hasOwn(credential, 'expiresAt')) credential.expiresAt = past
  else credential.expires_at = past
  return credential
}

/**
 * 续期后凭据是否真的换了。
 *
 * Buddy 看 access_token；其它渠道的 AK/SK 每次续期都轮换，用 AK 判断。
 * 用同一个判断区分「续期失败但返回旧凭据」与真正成功。
 */
function credentialReplaced(account, refreshed) {
  if (refreshed === null || refreshed === undefined) return false
  if (typeof refreshed.access_token === 'string') {
    return refreshed.access_token !== account.credential?.access_token
  }
  return refreshed.ak !== account.credential?.ak || refreshed.securityToken !== account.credential?.securityToken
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
  #tripped = new Map()

  /** 配置（018）：读取 raccoon 并发上限/排队超时；为 null 时用默认常量。 */
  #config = null

  /** 满载等待者（018）：release() 时唤醒，让 pick 重新读状态并同步占位。 */
  #waiters = []

  /** 024：每账号节流的内存状态（不落盘，重启清零）。 */
  #lastPickAt = new Map()
  #recentPicks = new Map()
  #rampUntil = new Map()

  constructor({ store, channelStore = null, log = () => {}, config = null, shiftStore = null, ledger = null, spend = null }) {
    this.#store = store
    this.#channelStore = channelStore
    this.#log = log
    this.#config = config
    this.#shiftStore = shiftStore
    this.#ledger = ledger
    this.#spendOf = spend
  }

  /** 渠道熔断状态。为 null 时不做熔断过滤（测试/降级场景）。 */
  #channelStore = null

  /** 027：轮值状态存储；为 null 时只用内存（重启不保留）。 */
  #shiftStore = null

  /** 027：轮值内存副本（无 shiftStore 时的兜底）。 */
  #shiftMem = new Map()

  /** 030：每日积分批次台账（同步读；为 null 时排序退回 tier）。 */
  #ledger = null

  /** 030：同步读「某账号今日已用积分」的注入函数（billing.todaySpendOf）；为 null 时不按额度交班。 */
  #spendOf = null

  /** 030：最近一次交班原因（给管理台解释「为什么换号」）。 */
  #shiftReasons = new Map()
  /** 030：最近一次 402（额度耗尽）上报的账号与时刻——交班原因重算时优先采信它。 */
  #quotaReported = new Map()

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
      // 024：保留 until（0 表示永久熔断/需人工解除），供 429 reset_at 使用。
      this.#tripped = new Map(list.map(item => [String(item.id), Number(item.until ?? 0) || 0]))
    } catch (error) {
      this.#log(`[pool] 读熔断状态失败（保留旧值）：${error?.message ?? error}`)
    }
  }

  /** 当前被熔断的渠道集合（给上层做告警/展示用）。 */
  trippedChannels() {
    return new Set(this.#tripped.keys())
  }

  /** 渠道熔断条目；未熔断或自动暂停已到期返回 null。 */
  #trippedEntry(channelId, now = Date.now()) {
    const until = this.#tripped.get(String(channelId))
    if (until === undefined) return null
    const untilMs = Number(until) || 0
    if (untilMs > 0 && untilMs <= now) return null
    return { until: untilMs > 0 ? untilMs : 0 }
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
  async pickForModel(model, exclude = new Set(), candidateChannels = null, opts = {}) {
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
      .filter(id => this.#trippedEntry(id, now) === null)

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
      const picked = await this.pick(model, exclude, channelId, opts)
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
    const settings = await this.#raccoonSettings()
    const shiftEnabled = this.#shiftActive(settings)
    let raccoonHolder = null
    if (shiftEnabled) {
      await this.#ensureShiftLoaded('raccoon')
      // 与 pick 同一套判定：到期/不可用即视为交班给下一个可用账号（只读，不写盘）。
      raccoonHolder = this.#effectiveShift(state.accounts, now, settings, null)?.holderId ?? null
    }
    return state.accounts.map(account => {
      const isRaccoon = String(account.provider ?? 'buddy') === 'raccoon'
      const expiresAt = expiresAtFor(account)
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
        refreshable: refreshableFor(account),
        needsRelogin: account.needsRelogin === true,
        activeLimits: limits,
        restrictedUntil: Number(account.restrictedUntil ?? 0),
        restrictedCount: Number(account.restrictedCount ?? 0),
        restrictedErrorCode: account.restrictedErrorCode ?? null,
        restrictedAt: Number(account.restrictedAt ?? 0),
        restrictedReason: account.restrictedReason ?? null,
        authFailures: Number(account.authFailures ?? 0),
        lastError: account.lastError ?? null,
        // 027：只读轮值状态（不含凭据）：值班中 / 排队 / 关闭
        shift: isRaccoon && shiftEnabled
          ? (raccoonHolder === account.id ? 'holder' : 'waiting')
          : 'off',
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
  async #raccoonSettings() {
    let loaded = null
    if (this.#config !== null) {
      try { loaded = await this.#config.load() } catch { loaded = null }
    }
    const concurrency = Number(loaded?.raccoonMaxConcurrency)
    const queueTimeout = Number(loaded?.raccoonQueueTimeoutMs)
    const nonNegative = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback
    return {
      maxConcurrency: nonNegative(concurrency, DEFAULT_RACCOON_MAX_CONCURRENCY),
      queueTimeoutMs: nonNegative(queueTimeout, DEFAULT_RACCOON_QUEUE_TIMEOUT_MS),
      minIntervalMs: nonNegative(Number(loaded?.raccoonMinIntervalMs), DEFAULT_RACCOON_MIN_INTERVAL_MS),
      hourlyLimit: nonNegative(Number(loaded?.raccoonHourlyLimit), DEFAULT_RACCOON_HOURLY_LIMIT),
      rampUpMs: nonNegative(Number(loaded?.raccoonRampUpMs), DEFAULT_RACCOON_RAMP_UP_MS),
      shiftMs: nonNegative(Number(loaded?.raccoonShiftMs), DEFAULT_RACCOON_SHIFT_MS),
      // 030：每号每日额度（积分），默认 300 与商汤每日发放量一致。
      // 显式配 0 = 关闭额度交班（只按台账到期排序）。
      dailyQuota: nonNegative(Number(loaded?.raccoonDailyQuota), DEFAULT_RACCOON_DAILY_QUOTA),
      // 只有配置里显式给出轮值项才启用 027 的轮值与恢复错峰；
      // 未提供配置字段的嵌入式/测试池保持旧行为（按请求轮换、无偏移）。
      shiftConfigured: loaded?.raccoonShiftMs !== undefined,
      // 只有配置里显式给出节流项（生产 config.js 会补默认值）才启用节流；
      // 未提供配置字段的嵌入式/测试池不节流，避免影响既有行为。
      configured: loaded?.raccoonMinIntervalMs !== undefined || loaded?.raccoonHourlyLimit !== undefined,
    }
  }

  /** 027：仅按每小时上限判断账号是否耗尽（最小间隔节流不属于「不可用」，不触发换号）。 */
  #hourlyExhausted(accountId, now, settings) {
    const { hourlyLimit } = settings
    if (!this.#throttleActive(settings) || !(hourlyLimit > 0)) return false
    const ramping = (this.#rampUntil.get(accountId) ?? 0) > now
    const limit = ramping ? Math.max(1, Math.floor(hourlyLimit / 2)) : hourlyLimit
    const recent = (this.#recentPicks.get(accountId) ?? []).filter(ts => ts > now - HOURLY_WINDOW_MS)
    return recent.length >= limit
  }

  /** 027：读取某渠道轮值状态（先载入磁盘，再读内存副本）。 */
  async #ensureShiftLoaded(providerId) {
    if (this.#shiftMem.has(providerId)) return
    let entry = null
    if (this.#shiftStore !== null) {
      try { entry = await this.#shiftStore.readProvider(providerId) } catch { entry = null }
    }
    if (!this.#shiftMem.has(providerId)) this.#shiftMem.set(providerId, entry)
  }

  /** 027：写轮值状态（内存立即生效，磁盘异步落盘；并发写由 ShiftStore 串行化）。 */
  #writeShift(providerId, entry) {
    this.#shiftMem.set(providerId, entry)
    if (this.#shiftStore !== null) {
      this.#shiftStore.write(providerId, entry).catch(error => {
        this.#log(`[pool] 写轮值状态失败：${error?.message ?? error}`)
      })
    }
  }

  /**
   * 027：解析 raccoon 值班账号（同步，必须在不变量要求的 await 之前完成）。
   * - 当前值班账号仍可用且未到期 → 继续值班
   * - 到期或不可用（受限/停用/需重登/小时上限）→ 交班给下一个可用账号，排除刚交班者
   */
  #shiftActive(settings) {
    return settings.shiftConfigured === true && settings.shiftMs > 0
  }

  /** 027：账号当前是否可担任值班（停用 / 需重登 / 受限 / 达小时上限 / 对目标模型限流 均视为不可用）。 */
  #shiftAccountUsable(account, now, settings, model) {
    if (account.enabled === false) return false
    if (this.#inReloginCooldown(account, now)) return false
    if (Number(account.restrictedUntil ?? 0) > now) return false
    if (this.#hourlyExhausted(account.id, now, settings)) return false
    const resetAt = account.limits?.[model]
    if (resetAt !== undefined && Number(resetAt) > now) return false
    return true
  }

  /** 030：台账里该账号最近一批的到期时刻（无台账 → null）。 */
  #ledgerNextExpire(accountId, now) {
    if (this.#ledger === null) return null
    try {
      return this.#ledger.read(accountId, now).nextExpireAt ?? null
    } catch {
      return null
    }
  }

  /** 030：该账号今日已用积分（未知 → null）。选号路径禁止 await，只能读缓存。 */
  #todaySpend(account, now) {
    if (this.#spendOf === null) return null
    try {
      const value = this.#spendOf(account, now)
      return Number.isFinite(value) ? value : null
    } catch {
      return null
    }
  }

  /** 030：今日额度是否烧完。未配置额度、或消耗未知，都不算烧完。 */
  #quotaExhausted(account, now, settings) {
    const quota = Number(settings?.dailyQuota ?? 0)
    if (!(quota > 0)) return false
    const spend = this.#todaySpend(account, now)
    return spend !== null && spend >= quota
  }

  /** 027：选出值班账号（只读，不写盘）：未到期且可用则续任，否则交班给下一个可用账号。 */
  #nextShiftHolder(providerId, usable, now, settings) {
    const entry = this.#shiftMem.get(providerId) ?? null
    const isUsable = id => usable.some(account => account.id === id)
    if (entry !== null && entry.holderId && entry.until > now && isUsable(entry.holderId)) {
      return { holderId: entry.holderId, changed: false, previous: entry.lastHolderId ?? null }
    }
    const previous = entry?.holderId ?? entry?.lastHolderId ?? null
    const ordered = [...usable].sort((a, b) => {
      // 030：超额账号已在 #effectiveShift 里被滤掉（全超额才有它们在列表里，
      // 那时两者的键恒等），所以排序只按「谁会先作废」——最近到期的那批优先烧；
      // 无台账的排在已知之后。
      const expireA = this.#ledgerNextExpire(a.id, now)
      const expireB = this.#ledgerNextExpire(b.id, now)
      if (expireA !== expireB) {
        if (expireA === null) return 1
        if (expireB === null) return -1
        return expireA - expireB
      }
      const tierA = this.#cachedBalanceTier(a.id)
      const tierB = this.#cachedBalanceTier(b.id)
      if (tierA !== tierB) return tierA - tierB
      return Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0)
    })
    // 030：去掉「排除上一任」的硬约束——原值班号若仍是最优（额度没烧完、到期更早）就该续任。
    const next = ordered[0]
    return { holderId: next.id, changed: true, previous }
  }

  /** 027：同一套值班判定（pick / list / shiftHolder / unavailableSummary 共用；只读，不写盘）。
   *  model 传入时把「对目标模型限流」也算不可用；只读视图传 null（不按模型筛）。 */
  #effectiveShift(accounts, now, settings, model) {
    const entry = this.#shiftMem.get('raccoon') ?? null
    const candidates = accounts.filter(account =>
      String(account.provider ?? 'buddy') === 'raccoon'
      && this.#shiftAccountUsable(account, now, settings, model))
    if (candidates.length === 0) return null
    // 030：额度烧完的账号只是「排在后面」，不是不可用——全烧完时总得有人接活。
    const withinQuota = candidates.filter(account => !this.#quotaExhausted(account, now, settings))
    const usable = withinQuota.length > 0 ? withinQuota : candidates
    const { holderId, changed, previous } = this.#nextShiftHolder('raccoon', usable, now, settings)
    if (!changed) return { holderId, since: entry.since, until: entry.until, changed: false, previous }
    return { holderId, since: now, until: now + settings.shiftMs, changed: true, previous }
  }

  #resolveShift(providerId, accounts, now, settings, model, allAccounts = accounts) {
    const shift = this.#effectiveShift(accounts, now, settings, model)
    if (shift === null) return null
    if (shift.changed) {
      this.#writeShift(providerId, {
        holderId: shift.holderId,
        since: shift.since,
        until: shift.until,
        lastHolderId: shift.previous,
      })
      // 原值班号续任（12 小时到期后重选，R5 允许续任）不是换号，不该记一条假交班。
      if (shift.previous !== shift.holderId) {
        this.#noteShiftChange(providerId, shift, allAccounts, now, settings)
      }
    }
    return shift.holderId
  }

  /**
   * 030：记下这次交班的原因，供管理台解释。
   * 判定顺序：原值班号额度烧完 → 受限/限流 → 到期 → 其它（排序变化）。
   */
  #noteShiftChange(providerId, shift, accounts, now, settings) {
    const previous = shift.previous === null
      ? null
      : accounts.find(account => account.id === shift.previous) ?? null
    let reason = 'initial'
    if (previous !== null) {
      // 402 的上报比账单缓存更权威：TTL 内账单仍显示 299.x，重算会把 quota 改写成 reorder。
      const quotaAt = this.#quotaReported.get(previous.id) ?? 0
      if (quotaAt > now - QUOTA_REPORT_MEMORY_MS) reason = 'quota'
      else if (this.#quotaExhausted(previous, now, settings)) reason = 'quota'
      else if (Number(previous.restrictedUntil ?? 0) > now) reason = 'restricted'
      else if (!this.#shiftAccountUsable(previous, now, settings, null)) reason = 'unavailable'
      else reason = 'reorder'
    }
    this.#shiftReasons.set(String(providerId), {
      reason, at: now, holderId: shift.holderId, previous: shift.previous,
    })
  }

  /** 030：最近一次交班原因（只读，供 /accounts）。 */
  shiftReason(providerId) {
    return this.#shiftReasons.get(String(providerId)) ?? null
  }

  /**
   * 030：账号台账摘要（只读，供 /accounts）。
   * 台账缺失时返回 null——让前端能区分「没有台账」和「台账里最近到期是 null」。
   */
  ledgerSummary(accountId, now = Date.now()) {
    if (this.#ledger === null) return null
    try {
      const { lots, nextExpireAt, expiringPoints } = this.#ledger.read(accountId, now)
      return { nextExpireAt, expiringPoints, lots: lots.length }
    } catch {
      return null
    }
  }

  /** 027：管理台只读查询当前值班账号（统一入口，渠道与账号列表共用）。 */
  async shiftHolder(providerId, now = Date.now()) {
    const settings = await this.#raccoonSettings()
    if (!this.#shiftActive(settings)) return null
    const id = String(providerId)
    await this.#ensureShiftLoaded(id)
    const state = await this.#store.read()
    const shift = this.#effectiveShift(state.accounts, now, settings, null)
    if (shift === null) return null
    return { provider: id, holderId: shift.holderId, since: shift.since, until: shift.until }
  }

  /** 024：账号固定的抖动比例（0–25%），按账号 id 确定性派生，避免每次选号抖动不同。 */
  #pickJitter(accountId) {
    const text = String(accountId)
    let hash = 0
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    return ((hash % 1000) / 1000) * 0.25
  }

  /** 027：受限恢复错峰偏移（0–30 分钟），按账号 id 确定性派生，同账号可复现。 */
  #restrictedOffset(accountId) {
    const text = String(accountId)
    let hash = 0
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    return hash % DEFAULT_RACCOON_RESTRICTED_OFFSET_MS
  }

  /**
   * 024：节流是否对该账号生效。
   *
   * 只对 raccoon 账号生效，且仅当配置里显式给出节流项（生产 config.js 统一补
   * 默认值）——未配置的嵌入式/测试池保持原行为。
   */
  #throttleActive(settings) {
    return settings.configured === true && (settings.minIntervalMs > 0 || settings.hourlyLimit > 0)
  }

  /** 024：该账号此刻是否被节流；被节流时返回最早可再次请求的时刻。 */
  #throttledAt(accountId, now, settings) {
    const { minIntervalMs, hourlyLimit } = settings
    if (!this.#throttleActive(settings)) return null
    if (!(minIntervalMs > 0) && !(hourlyLimit > 0)) return null
    const ramping = (this.#rampUntil.get(accountId) ?? 0) > now
    let resetAt = 0
    if (minIntervalMs > 0) {
      const last = this.#lastPickAt.get(accountId) ?? 0
      if (last > 0) {
        const interval = minIntervalMs * (ramping ? 2 : 1) * (1 + this.#pickJitter(accountId))
        const release = last + interval
        if (release > now) resetAt = release
      }
    }
    if (hourlyLimit > 0) {
      const limit = ramping ? Math.max(1, Math.floor(hourlyLimit / 2)) : hourlyLimit
      const all = this.#recentPicks.get(accountId) ?? []
      const recent = all.filter(ts => ts > now - HOURLY_WINDOW_MS)
      if (recent.length !== all.length) this.#recentPicks.set(accountId, recent)
      if (recent.length >= limit) {
        const release = recent[recent.length - limit] + HOURLY_WINDOW_MS
        if (release > resetAt) resetAt = release
      }
    }
    return resetAt > now ? { resetAt } : null
  }

  /** 024：同步记一次选号（在任何 await 之前调用），供节流判定。 */
  #recordPick(accountId, now) {
    this.#lastPickAt.set(accountId, now)
    const recent = (this.#recentPicks.get(accountId) ?? []).filter(ts => ts > now - HOURLY_WINDOW_MS)
    recent.push(now)
    this.#recentPicks.set(accountId, recent)
  }

  async pick(model, exclude = new Set(), providerFilter = null, opts = {}) {
    const signal = opts?.signal
    // 内部调用（如模型目录拉取）不占用户请求的节流预算，避免拉一次 /v1/models
    // 就把真实对话请求挡在 10s 最小间隔之外。
    const internal = opts?.internal === true
    const throttling = await this.#raccoonSettings()
    const shiftActive = !internal && providerFilter !== null && String(providerFilter) === 'raccoon'
      && this.#shiftActive(throttling)
    if (shiftActive) await this.#ensureShiftLoaded('raccoon')
    const limit = throttling.maxConcurrency > 0 ? throttling.maxConcurrency : Infinity
    const queueTimeoutMs = Number.isFinite(Number(opts?.queueTimeoutMs))
      ? Math.max(0, Number(opts.queueTimeoutMs))
      : throttling.queueTimeoutMs
    let deadline = null
    let loggedWait = false

    for (;;) {
      if (signal?.aborted) return null
      const state = await this.#store.read()
      const now = Date.now()

      const base = state.accounts.filter(account => {
        if (account.enabled === false) return false
        if (this.#inReloginCooldown(account, now)) return false
        // combo 要求「必须来自某个渠道」时按 provider 过滤
        if (providerFilter !== null && String(account.provider ?? 'buddy') !== providerFilter) return false
        // 被熔断的渠道整体不参与选号
        if (this.#trippedEntry(String(account.provider ?? 'buddy'), now) !== null) return false
        const resetAt = account.limits?.[model]
        if (resetAt !== undefined && Number(resetAt) > now) return false
        return true
      })

      // 账号级风控受限 + raccoon 并发上限 + 半开单探测（018）
      const candidates = []
      const busy = []
      // 027：raccoon 时段独占轮值——只让值班账号参选；到期或不可用时在这里同步交班。
      // ⚠️ exclude 是「本次请求已试过的账号」，不代表值班账号不可用：解析交班时不带 exclude，
      // 否则一次临时重试就会把值班账号踢掉。
      // 原因判定要看**全部**账号：base 已把「对目标模型限流」的号滤掉，
      // 只用 base 会找不到刚被 402 的上一任，把额度交班误记成 initial。
      const holderId = shiftActive
        ? this.#resolveShift('raccoon', base, now, throttling, model, state.accounts)
        : null
      for (const account of base) {
        if (exclude.has(account.id)) continue
        if (shiftActive && account.id !== holderId) continue
        const restrictedCount = Number(account.restrictedCount ?? 0)
        const restrictedUntil = Number(account.restrictedUntil ?? 0)
        // 账号级风控受限期间不参选（到期自动恢复）
        if (restrictedUntil > now) continue
        const provider = String(account.provider ?? 'buddy')
        // 024：被节流的 raccoon 账号不参选（不进入满载等待，直接换成 429 + reset_at）。
        if (!internal && provider === 'raccoon' && this.#throttledAt(account.id, now, throttling) !== null) continue
        const inflight = this.#inflight.get(account.id) ?? 0
        const atLimit = provider === 'raccoon' && inflight >= limit
        // 半开态（受限冷却刚到期且之前受限过）：只允许在途为 0 时单探测
        const halfOpen = restrictedCount > 0 && restrictedUntil <= now
        if (atLimit || (halfOpen && inflight > 0)) {
          busy.push(account)
          continue
        }
        candidates.push(account)
      }

      if (candidates.length === 0) {
        if (busy.length === 0) return null
        if (deadline === null) deadline = Date.now() + queueTimeoutMs
        const names = busy.map(a => a.nickname ?? a.id).join(',')
        if (!loggedWait) {
          loggedWait = true
          const inflightText = busy.map(a => `${a.nickname ?? a.id}=${this.#inflight.get(a.id) ?? 0}`).join(',')
          this.#log(`[pool] 满载等待 模型=${model || '*'} 账号=${names} 在途=${inflightText} 上限=${limit === Infinity ? '∞' : limit}`)
        }
        const remaining = deadline - Date.now()
        if (queueTimeoutMs <= 0 || remaining <= 0) {
          const inflightText = busy.map(a => this.#inflight.get(a.id) ?? 0).join(',')
          this.#log(`[pool] 满载等待超时 模型=${model || '*'} 账号=${names} 在途=${inflightText}`)
          if (opts !== null && typeof opts === 'object') opts.capacityTimedOut = true
          return null
        }
        const outcome = await this.#waitForSlot(signal, remaining)
        if (outcome === 'timeout') {
          const inflightText = busy.map(a => this.#inflight.get(a.id) ?? 0).join(',')
          this.#log(`[pool] 满载等待超时 模型=${model || '*'} 账号=${names} 在途=${inflightText}`)
          if (opts !== null && typeof opts === 'object') opts.capacityTimedOut = true
          return null
        }
        if (outcome === 'aborted') return null
        continue
      }

      // 先试没有过期风险的；同组内按「最久未用 + 当前在途数」排序。
      const fresh = candidates.filter(account => {
        const expiresAt = expiresAtFor(account)
        if (expiresAt === undefined) return true
        return !needsRenewalFor(account, now)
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
        const provider = String(account.provider ?? 'buddy')
        const restrictedCount = Number(account.restrictedCount ?? 0)
        const restrictedUntil = Number(account.restrictedUntil ?? 0)
        const halfOpen = restrictedCount > 0 && restrictedUntil <= now
        const inflightNow = this.#inflight.get(account.id) ?? 0
        // 同步再校验一次：循环中前面的 await 可能让别的请求先占了槽位。
        if (provider === 'raccoon' && inflightNow >= limit) continue
        if (!internal && provider === 'raccoon' && this.#throttledAt(account.id, Date.now(), throttling) !== null) continue
        if (halfOpen && inflightNow > 0) continue
        if (halfOpen) {
          this.#log(`[pool] 账号 ${account.nickname ?? account.id} 半开探测 模型=${model || '*'} 在途=${inflightNow}`)
        }
        // 同步占位：直到 release() 之前，其它并发请求会看到这个账号在途 +1。
        if (!internal && provider === 'raccoon') this.#recordPick(account.id, Date.now())
        this.#inflight.set(account.id, inflightNow + 1)
        const credential = await this.#ensureFresh(account)
        if (credential !== null) {
          return { account, credential }
        }
        // 这个账号这次用不了，把占位还回去再试下一个。
        this.release(account.id)
      }
      // 全部在循环中被并发抢走槽位：重新读状态，进入等待或返回 null。
      continue
    }
  }

  /** 等待槽位释放（018）：release 唤醒、超时、abort 三选一。 */
  #waitForSlot(signal, timeoutMs) {
    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve('aborted')
        return
      }
      let settled = false
      let timer = null
      let onAbort = null
      const waiter = { release: () => finish('released') }
      const finish = reason => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        if (onAbort !== null && signal) signal.removeEventListener('abort', onAbort)
        const index = this.#waiters.indexOf(waiter)
        if (index !== -1) this.#waiters.splice(index, 1)
        resolve(reason)
      }
      if (signal) {
        onAbort = () => finish('aborted')
        signal.addEventListener('abort', onAbort, { once: true })
      }
      timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs))
      this.#waiters.push(waiter)
    })
  }

  /** 请求结束（无论成败）时释放占位。 */
  release(accountId) {
    const current = this.#inflight.get(accountId) ?? 0
    if (current <= 1) this.#inflight.delete(accountId)
    else this.#inflight.set(accountId, current - 1)
    if (this.#waiters.length > 0) {
      const waiters = this.#waiters
      this.#waiters = []
      for (const waiter of waiters) waiter.release()
    }
  }

  /**
   * 保证凭据可用：临近过期就先续期，续期失败且属「需要重新登录」则把账号标死。
   *
   * 返回 null 表示这个账号这次用不了，调用方应该换下一个。
   */
  async #ensureFresh(account) {
    const expiresAt = expiresAtFor(account)
    if (expiresAt !== undefined && !needsRenewalFor(account)) {
      return account.credential
    }
    if (!refreshableFor(account)) {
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
        const refreshed = await callRefresh(account)
        // 渠道续期在「不在窗口内」时可能原样返回旧凭据（no-op）。不能当成功写盘 + 报「已续期」，
        // 否则过期 token 永远轮换不掉。按可重试失败处理，交给下面的 catch 分支。
        if (!credentialReplaced(account, refreshed)) {
          throw new Error('续期未返回新凭据（渠道判定无需续期或响应无新凭据）')
        }
        await this.#store.mutate(state => {
          const target = state.accounts.find(entry => entry.id === account.id)
          if (target === undefined) return state
          target.credential = refreshed
          target.expiresAt = expiresAtFor({ provider: account.provider, credential: refreshed })
          // 续期时渠道可能刚拿到手机号展示名（CodeArts），同步到账号昵称。
          // 只在凭据自己带 user_phone 时同步，避免覆盖用户手改的昵称。
          if (typeof refreshed?.user_phone === 'string' && refreshed.user_phone !== '') {
            target.nickname = refreshed.user_phone
          }
          target.needsRelogin = false
          target.lastError = null
          target.refreshFailedAt = undefined
          return state
        })
        this.#log(`[pool] 已续期账号 ${account.id}（${account.nickname}）`)
        return refreshed
      } catch (error) {
        const kind = error instanceof UpstreamError ? error.kind : (error?.kind ?? 'server')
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
    let recovered = null
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      target.lastUsedAt = Date.now()
      target.authFailures = 0
      target.lastError = null
      // 成功请求说明账号已恢复正常：清掉受限冷却与计数。
      const wasRestricted = Number(target.restrictedCount ?? 0) > 0 || Number(target.restrictedUntil ?? 0) > 0
      target.restrictedUntil = 0
      target.restrictedCount = 0
      target.restrictedErrorCode = null
      target.restrictedAt = 0
      target.restrictedReason = null
      if (wasRestricted) recovered = target.nickname ?? accountId
      // 请求成功说明该模型已解禁，顺手清掉过期标记。
      if (target.limits !== undefined && model !== undefined) {
        const resetAt = target.limits[model]
        if (resetAt !== undefined && Number(resetAt) <= Date.now()) {
          delete target.limits[model]
        }
      }
      return state
    })
    if (recovered !== null) {
      const inflight = this.#inflight.get(accountId) ?? 0
      this.#log(`[pool] 账号 ${recovered} 风控恢复 模型=${model ?? '*'} 在途=${inflight}`)
      // 024：风控恢复后进入降速期（最小间隔 ×2、每小时上限 ÷2），避免解除后按原速率
      // 立刻再次被上游命中（12-14、12-15 两次解除后几分钟内又重新受限）。
      const { rampUpMs } = await this.#raccoonSettings()
      if (rampUpMs > 0) {
        const until = Date.now() + rampUpMs
        this.#rampUntil.set(accountId, until)
        this.#log(`[pool] 账号 ${recovered} 进入降速期至 ${new Date(until).toLocaleString('zh-CN')}`)
      }
    }
  }

  /**
   * 024：解释「为什么没号可用」并给出最早恢复时刻。
   *
   * 与 allLimitedFor 的区别：后者只在**确实全部**因限流/受限不可用时才返回非 null
   * 且不区分原因；这里把所有不可用原因（渠道熔断、账号风控受限、模型限流、节流、
   * 重新登录冷却）合并成一个摘要，供 429 出口给出准确的 reason 与 reset_at。
   *
   * @returns {{reason: string, resetAt: number|null, count: number, provider: string|null}|null}
   *   summary 为 null 表示仍有账号可用；reason ∈ channel_tripped | account_restricted |
   *   rate_limited | throttled | relogin_cooldown | no_account
   */
  async unavailableSummary(model, channels = null, now = Date.now()) {
    const state = await this.#store.read()
    const settings = await this.#raccoonSettings()
    const enabled = state.accounts.filter(account => account.enabled !== false)
    if (enabled.length === 0) return { reason: 'no_account', resetAt: null, count: 0, provider: null }
    await this.refreshTripped().catch(() => null)
    const scope = channels !== null && channels.length > 0
      ? enabled.filter(account => channels.includes(String(account.provider ?? 'buddy')))
      : enabled
    if (scope.length === 0) return { reason: 'no_account', resetAt: null, count: 0, provider: null }
    // 027：raccoon 时段独占轮值开启时，只有值班账号（或其应交接到的下一个可用账号）
    // 代表整个渠道的可用性；其它排队账号不能算「可用」，否则节流中的值班账号会被误报为 502。
    let effective = scope
    const shiftEnabled = this.#shiftActive(settings)
    if (shiftEnabled) {
      const raccoonScope = scope.filter(account => String(account.provider ?? 'buddy') === 'raccoon')
      if (raccoonScope.length > 0) {
        await this.#ensureShiftLoaded('raccoon')
        const others = scope.filter(account => String(account.provider ?? 'buddy') !== 'raccoon')
        const shift = this.#effectiveShift(raccoonScope, now, settings, model)
        if (shift === null) {
          effective = others
        } else {
          const holder = raccoonScope.find(account => account.id === shift.holderId) ?? raccoonScope[0]
          effective = [...others, holder]
        }
        if (effective.length === 0) {
          // 全部 raccoon 账号都不可用：走下面的原因归并，范围用原 scope 以给出准确 resetAt。
          effective = scope
        }
      }
    }
    const resets = []
    let allUnavailable = true
    for (const account of effective) {
      const provider = String(account.provider ?? 'buddy')
      const tripped = this.#trippedEntry(provider, now)
      if (tripped !== null) { if (tripped.until > 0) resets.push(tripped.until); continue }
      const restrictedUntil = Number(account.restrictedUntil ?? 0)
      if (restrictedUntil > now) { resets.push(restrictedUntil); continue }
      const limitUntil = Number(account.limits?.[model] ?? 0)
      if (limitUntil > now) { resets.push(limitUntil); continue }
      if (provider === 'raccoon') {
        const throttled = this.#throttledAt(account.id, now, settings)
        if (throttled !== null) { resets.push(throttled.resetAt); continue }
      }
      if (this.#inReloginCooldown(account, now)) {
        const until = Number(account.reloginUntil ?? 0)
        if (until > now) resets.push(until)
        continue
      }
      if (account.needsRelogin === true) continue
      allUnavailable = false
    }
    if (!allUnavailable) return null
    // 原因优先级：渠道熔断 > 风控受限 > 模型限流 > 节流 > 重新登录冷却
    const trippedProvider = [...new Set(effective.map(a => String(a.provider ?? 'buddy')))]
      .find(id => this.#trippedEntry(id, now) !== null)
    const restrictedAccount = effective.find(a => Number(a.restrictedUntil ?? 0) > now)
    const limitedAccount = effective.find(a => Number(a.limits?.[model] ?? 0) > now)
    const throttledAccount = effective.find(a => String(a.provider ?? 'buddy') === 'raccoon'
      && this.#throttledAt(a.id, now, settings) !== null)
    const reloginAccount = effective.find(a => this.#inReloginCooldown(a, now) || a.needsRelogin === true)
    let reason = 'relogin_cooldown'
    let provider = String(reloginAccount?.provider ?? '') || null
    if (throttledAccount !== undefined) { reason = 'throttled'; provider = String(throttledAccount.provider ?? 'raccoon') }
    if (limitedAccount !== undefined) { reason = 'rate_limited'; provider = String(limitedAccount.provider ?? '') || null }
    if (restrictedAccount !== undefined) { reason = 'account_restricted'; provider = String(restrictedAccount.provider ?? '') || null }
    if (trippedProvider !== undefined) { reason = 'channel_tripped'; provider = trippedProvider }
    const withTime = resets.filter(value => Number.isFinite(value) && value > now)
    return {
      reason,
      resetAt: withTime.length > 0 ? Math.min(...withTime) : null,
      count: scope.length,
      provider,
    }
  }

  /**
   * 记一次限流：按上游给的精确重置时刻记忆。
   * 030 起多收一个 `status`：商汤 402（积分不足）与 429（频率限制）都走这里，
   * 但只有 402 该在管理台被说成「额度烧完」。
   */
  async reportLimited(accountId, model, resetAtMs, status = null) {
    const resetAt = Number.isFinite(resetAtMs) ? resetAtMs : Date.now() + 3600_000
    let isRaccoon = false
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      isRaccoon = String(target.provider ?? 'buddy') === 'raccoon'
      if (target.limits === undefined) target.limits = {}
      // 只接受更晚的时刻：真值不该被兜底值覆盖（插件侧同类修复的同一理由）。
      const current = Number(target.limits[model] ?? 0)
      if (resetAt > current) target.limits[model] = resetAt
      target.lastError = `模型 ${model} 限流，将于 ${new Date(resetAt).toLocaleString('zh-CN')} 解禁`
      return state
    })
    // 030：记下「为什么换号」。402 是额度耗尽，其余 429 只是频率限制——不能混为一谈，
    // 否则管理台会把「慢点发」误报成「这个号今天的 300 用完了」。
    if (isRaccoon) {
      const reason = Number(status) === 402 ? 'quota' : 'rate_limited'
      this.#shiftReasons.set('raccoon', { reason, at: Date.now(), holderId: null, previous: accountId })
      // 只有 402 记入「额度上报」，供随后的交班原因重算采信。
      if (Number(status) === 402) this.#quotaReported.set(accountId, Date.now())
    }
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
        // 人工启用是明确干预，同时解除风控受限冷却。
        target.restrictedUntil = 0
        target.restrictedCount = 0
        target.restrictedErrorCode = null
        target.restrictedAt = 0
        target.restrictedReason = null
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
      target.restrictedUntil = 0
      target.restrictedCount = 0
      target.restrictedErrorCode = null
      target.restrictedAt = 0
      target.restrictedReason = null
      return pool
    })
    return state.accounts.some(entry => entry.id === accountId)
  }

  /**
   * 记一次账号级风控受限（200108/200109）。
   * - 首次：按错误码取基准（200109=3h，200108=12h）
   * - 冷却期外再次命中：连续次数 +1，时长翻倍，封顶 24h
   * - 冷却期内重复命中：不升级、不重置截止时刻，只更新最近原因
   */
  async reportRestricted(accountId, { errorCode = 200109, reason = '', now = Date.now() } = {}) {
    const code = Number(errorCode) === 200108 ? 200108 : 200109
    const baseMs = RESTRICTED_BASE_MS[code]
    const settings = await this.#raccoonSettings()
    // 027：raccoon 账号的恢复时间加确定性错峰偏移（0–30 分钟），避免同秒解禁同时半开探测。
    // 仅当配置显式启用轮值时生效；未提供该配置的旧测试保持精确时长断言。
    let offsetMs = 0
    let result = null
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      const isRaccoon = String(target.provider ?? 'buddy') === 'raccoon'
      // 错峰属于 R3，独立于轮值开关（raccoonShiftMs=0 也生效）；未提供配置字段的旧池不加偏移。
      const applyOffset = isRaccoon && settings.shiftConfigured === true
      offsetMs = applyOffset ? this.#restrictedOffset(accountId) : 0
      const currentUntil = Number(target.restrictedUntil ?? 0)
      target.restrictedErrorCode = code
      target.restrictedReason = String(reason ?? '')
      if (currentUntil > now) {
        // 冷却期内重复命中：不升级、不重置，只刷新原因
        return state
      }
      const count = Number(target.restrictedCount ?? 0) + 1
      const multiplier = 2 ** (count - 1)
      const duration = Math.min(baseMs * multiplier, RESTRICTED_MAX_MS)
      target.restrictedCount = count
      target.restrictedUntil = now + duration + offsetMs
      target.restrictedAt = now
      result = { restrictedUntil: target.restrictedUntil, restrictedCount: count }
      return state
    })
    this.#log(`[pool] 账号 ${accountId} 风控受限 ${code}：${reason}（至 ${new Date(result?.restrictedUntil ?? now).toLocaleString('zh-CN')}）`)
    return result
  }

  /**
   * 判断某渠道全部启用账号是否都在 windowMs 内进入受限。
   * 只有“全部可用账号”中招才返回 all=true，避免个别账号中招就误停整个渠道。
   */
  async allRestrictedFor(providerId, windowMs = RESTRICTED_BURST_WINDOW_MS, now = Date.now()) {
    const state = await this.#store.read()
    const accounts = state.accounts.filter(
      account => account.enabled !== false && String(account.provider ?? 'buddy') === String(providerId),
    )
    if (accounts.length === 0) return { all: false, ids: [] }
    const ids = []
    for (const account of accounts) {
      const until = Number(account.restrictedUntil ?? 0)
      const at = Number(account.restrictedAt ?? 0)
      if (!(until > now && at >= now - windowMs)) return { all: false, ids: [] }
      ids.push(account.id)
    }
    return { all: true, ids }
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
      const limitUntil = Number(account.limits?.[model] ?? 0)
      const restrictedUntil = Number(account.restrictedUntil ?? 0)
      const limitedUntil = Math.max(limitUntil, restrictedUntil)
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

  /**
   * 按上游身份找已有账号（去重用）。
   *
   * 身份键带渠道前缀（`buddy|uid:…` / `codearts|uid:…`）：不同渠道的 id 空间无关，
   * 不带前缀会让两个渠道的同名 user_id 互相顶掉。老测试与老调用方用的无前缀
   * `uid:…` 仍然匹配——那时只有 Buddy 一家。
   */
  async findByIdentity(identity) {
    if (typeof identity !== 'string' || identity === '') return null
    const state = await this.#store.read()
    return (
      state.accounts.find(account => {
        const key = identityFor(account.credential, account.provider)
        if (key === identity) return true
        const sep = key.indexOf('|')
        return sep > 0 && key.slice(sep + 1) === identity
      }) ?? null
    )
  }

  /** 用新凭据更新已有账号（重新登录/重复导入），保留 id 与人工设置。 */
  async replaceCredential(accountId, credential) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.credential = structuredClone(credential)
      target.expiresAt = expiresAtFor({ provider: target.provider, credential })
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
      const limitReset = Number(account.limits?.[model] ?? 0)
      const restrictedUntil = Number(account.restrictedUntil ?? 0)
      const resetAt = Math.max(limitReset, restrictedUntil)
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
      .filter(account => refreshableFor(account))
      .map(account => ({ account, expiresAt: expiresAtFor(account) }))
      .filter(entry => entry.expiresAt !== undefined
        && entry.expiresAt - now < (renewalWindowOf(entry.account) ?? REFRESH_WINDOW_MS))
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
      target.expiresAt = expiresAtFor({ provider: target.provider, credential })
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
    if (!refreshableFor(account)) return null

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
      credential: forceExpiredCredential(account),
    })

    // #ensureFresh 在续期失败但旧 token 尚未真过期时会**返回旧凭据**。对自动
    // 路径这是合理的，对手动续期则是谎报成功——必须区分出来。
    if (refreshed === null) return null
    return credentialReplaced(account, refreshed) ? refreshed : null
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
        const expiresAt = expiresAtFor(account)
        return expiresAt !== undefined && expiresAt > now && expiresAt - now < 24 * 3600 * 1000
      }).length,
      expired: accounts.filter(account => {
        const expiresAt = expiresAtFor(account)
        return expiresAt !== undefined && expiresAt <= now
      }).length,
    }
  }
}
