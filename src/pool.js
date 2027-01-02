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

import { refreshCredential, expiresAtMs, isRefreshable, UpstreamError, fetchCreditBalance, creditPackageExpireAt } from './upstream.js'
import { getProvider, hasProvider } from './providers/registry.js'
import { beijingDayKey } from './claim/raccoon.js'
import { capabilitiesOf, slotChannelIds } from './settings/channel-capabilities.js'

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

/** 渠道并发节流默认值（018/031）：配置缺失时兜底。 */
const DEFAULT_RACCOON_MAX_CONCURRENCY = 3
const DEFAULT_BUDDY_MAX_CONCURRENCY = 5
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000

/** 024/031：每账号节流默认值。最小间隔、每小时上限、风控恢复后的降速期；0 = 关闭。 */
// 028：小时上限会把槽位号卡住，默认关闭（0）；最小间隔对齐参考项目取 1000ms。
const DEFAULT_RACCOON_MIN_INTERVAL_MS = 1_000
const DEFAULT_BUDDY_MIN_INTERVAL_MS = 500
const DEFAULT_HOURLY_LIMIT = 0
const DEFAULT_RAMP_UP_MS = 30 * 60 * 1000
/** 027：受限恢复错峰上限（30 分钟）。 */
const DEFAULT_RACCOON_RESTRICTED_OFFSET_MS = 30 * 60 * 1000
/** 031：风控受限冷却。buddy 用配置（默认 2h）；商汤按错误码（200109=3h / 200108=12h）。 */
const DEFAULT_RACCOON_RESTRICTED_PAUSE_MS = 30 * 60 * 1000
const DEFAULT_BUDDY_RESTRICTED_PAUSE_MS = 2 * 3600 * 1000
/** 031：重评步长（积分）——槽位号累计消耗满这个数就重新选号。不是每日额度，不跨日归零。 */
const DEFAULT_RACCOON_SPEND_STEP = 300
const DEFAULT_BUDDY_SPEND_STEP = 100
/** 031：spent 落盘节流窗口（重启最多丢这么久）。 */
const SLOT_FLUSH_MS = 5 * 1000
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
 * 本实例是否允许自动续期（请求路径临期续期 + 定时巡检）。
 *
 * 多实例共用同一批账号时，只让主实例自动续期，其余实例设 CBG_AUTO_REFRESH=0，
 * 避免两边拿同一个 refresh_token 互相把对方的续期作废。手动续期不受此开关影响。
 */
export function autoRefreshEnabled() {
  const value = String(process.env.CBG_AUTO_REFRESH ?? '').trim().toLowerCase()
  return value !== '0' && value !== 'false'
}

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

/** 031：按渠道分组（保持入参顺序）。 */
function groupByProvider(accounts) {
  const groups = new Map()
  for (const account of accounts) {
    const id = String(account.provider ?? 'buddy')
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(account)
  }
  return groups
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
  /** 044：最近一次成功/失败读取的渠道设置缓存（同步只读，供到期排序复用）。 */
  #settingsCache = new Map()
  /** 044：账号列表同步快照（由 read()/prepareExpiryCache 刷新）。 */
  #accountsSnapshot = null

  constructor({ store, channelStore = null, log = () => {}, config = null, shiftStore = null, ledger = null, spend = null, balanceOf = null }) {
    this.#store = store
    this.#channelStore = channelStore
    this.#log = log
    this.#config = config
    this.#shiftStore = shiftStore
    this.#ledger = ledger
    this.#spendOf = spend
    this.#balanceLookup = balanceOf
  }

  /** 031：余额查询的注入点（测试离线验到期排序用）；为 null 时走真实上游。 */
  #balanceLookup = null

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

  /** 031：最近一次换号原因（给管理台解释「为什么换号」）。 */
  #shiftReasons = new Map()
  /** 031：spent 的落盘节流时刻与待落盘定时器（按渠道）。 */
  #slotFlushAt = new Map()
  #slotTimers = new Map()

  /** 余额缓存：accountId → { at, value, error? }。value 为 null 表示查询失败，error 是失败原因（仅展示用）。 */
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
    let error = null
    const gotError = detail => {
      error = {
        ...(Number.isInteger(detail?.status) ? { status: detail.status } : {}),
        ...(detail?.code !== undefined && detail?.code !== null ? { code: detail.code } : {}),
        message: String(detail?.message ?? '').slice(0, 200) || '未知原因',
      }
    }
    try {
      if (this.#balanceLookup !== null) {
        value = await this.#balanceLookup(account, { onError: gotError })
      } else {
        // 按账号归属的渠道查余额。未注册的渠道（降级插件后残留的账号）直接当查询失败，
        // 不让它阻断选号。
        const providerId = String(account.provider ?? 'buddy')
        if (hasProvider(providerId)) {
          value = await getProvider(providerId).fetchBalance(account.credential, { onError: gotError })
        } else {
          gotError({ message: `渠道 ${providerId} 未注册` })
        }
      }
    } catch (caught) {
      value = null
      gotError({ message: `余额查询异常：${caught?.message ?? caught}` })
    }
    if (value !== null) error = null
    this.#balances.set(account.id, { at: now, value, error })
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
    this.#accountsSnapshot = state.accounts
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
   * 044：同步只读——该渠道对目标模型当前可用的账号（复用 pick 的基础可用性判定）。
   * 只读内存快照，不发网络请求；快照未加载时返回空数组。
   */
  #usableAccountsFor(providerId, model, now = Date.now()) {
    const id = String(providerId)
    const accounts = this.#accountsSnapshot ?? this.#store.peek?.()?.accounts ?? []
    return accounts.filter(account => {
      if (String(account.provider ?? 'buddy') !== id) return false
      if (account.enabled === false) return false
      if (this.#inReloginCooldown(account, now)) return false
      if (this.#trippedEntry(id, now) !== null) return false
      const resetAt = account.limits?.[model]
      if (resetAt !== undefined && Number(resetAt) > now) return false
      if (Number(account.rateLimitedUntil ?? 0) > now) return false
      if (Number(account.restrictedUntil ?? 0) > now) return false
      if (this.#quotaExhausted(account, now)) return false
      const settings = this.#settingsCache.get(id)
      if (settings !== undefined && settings !== null && this.#hourlyExhausted(account.id, now, settings)) return false
      return true
    })
  }

  /** 044：该渠道是否存在当前可用账号（同步读缓存）。 */
  hasUsableAccount(providerId, model, now = Date.now()) {
    return this.#usableAccountsFor(providerId, model, now).length > 0
  }

  /**
   * 044：该渠道当前可用账号里最早的有效到期时间戳；未知 / 无可用账号 → Infinity。
   * 只用已缓存设置与 #expireKey 缓存，不发网络请求；未预热（无设置缓存）同样 Infinity。
   */
  earliestExpireAt(providerId, model, now = Date.now()) {
    const id = String(providerId)
    const settings = this.#settingsCache.get(id)
    if (settings === undefined || settings === null) return Number.POSITIVE_INFINITY
    let earliest = Number.POSITIVE_INFINITY
    for (const account of this.#usableAccountsFor(id, model, now)) {
      const at = this.#expireKey(settings, account.id, now)
      if (Number.isFinite(at) && at < earliest) earliest = at
    }
    return earliest
  }

  /** 044：预热渠道设置与账号快照，供 Combo 新会话排序同步读缓存（不查上游）。 */
  async prepareExpiryCache(providerIds = []) {
    const ids = [...new Set((Array.isArray(providerIds) ? providerIds : []).map(id => String(id)))]
    await Promise.all(ids.map(id => this.#channelSettings(id).catch(() => null)))
    try {
      const state = await this.#store.read()
      this.#accountsSnapshot = state.accounts
    } catch {
      // 读不到就继续用旧快照 / peek；到期排序未知一律 Infinity。
    }
  }

  /**
   * 只读余额缓存快照（同步，不查上游；未命中或上次查询失败返回 null）。
   *
   * 形状与 /admin/api/accounts 的 balance 一致：原始余额对象 + nextExpireAt
   * （有效且有余量的包中最早的到期时刻，口径同 #expireKey / admin）。
   */
  cachedBalance(accountId, now = Date.now()) {
    const entry = this.#balances.get(accountId) ?? this.#balances.get(String(accountId))
    const value = entry?.value
    if (value === null || typeof value !== 'object') return null
    let nextExpireAt = null
    for (const item of Array.isArray(value.packages) ? value.packages : []) {
      if (item?.active === false) continue
      if (!(Number(item?.remaining ?? 0) > 0)) continue
      const at = creditPackageExpireAt(item)
      if (typeof at === 'number' && at > now && (nextExpireAt === null || at < nextExpireAt)) nextExpireAt = at
    }
    return { ...value, nextExpireAt }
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

  /**
   * 余额查询失败的原因（给管理台解释「查询失败」用）。
   *
   * 只读缓存，不发起请求；查询成功、尚未查询、或渠道没报告原因时返回 null。
   * 这是展示信息：不要把它当成账号失效的依据（有的渠道余额 401 但聊天照常）。
   */
  balanceError(accountId) {
    return this.#balances.get(String(accountId))?.error ?? null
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
    const providers = [...new Set(state.accounts.map(account => String(account.provider ?? 'buddy')))]
    const slots = new Map()
    for (const providerId of providers) {
      const settings = await this.#channelSettings(providerId)
      if (!this.#slotActive(settings)) { slots.set(providerId, null); continue }
      await this.#ensureSlotLoaded(providerId)
      const entry = this.#slotOf(providerId)
      const holder = entry?.holderId ? state.accounts.find(account => account.id === entry.holderId) ?? null : null
      slots.set(providerId, {
        holderId: entry?.holderId ?? null,
        since: Number(entry?.since ?? 0),
        spent: holder === null ? Number(entry?.spent ?? 0) : this.#slotSpent(settings, entry, holder, now),
        step: settings.spendStep,
      })
    }
    return state.accounts.map(account => {
      const provider = String(account.provider ?? 'buddy')
      const slot = slots.get(provider) ?? null
      const expiresAt = expiresAtFor(account)
      const limits = Object.entries(account.limits ?? {})
        .filter(([, resetAt]) => Number(resetAt) > now)
        .map(([model, resetAt]) => ({ model, resetAt: Number(resetAt) }))
      return {
        id: account.id,
        nickname: account.nickname,
        enabled: account.enabled !== false,
        provider: account.provider,
        // 038：同账号下多把 key 的组标识（管理台/接口用来区分同一账号的 key）。
        groupId: account.groupId ?? null,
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
        // 037：今日签到状态（runner 写进账号池，按北京时间日切换）。
        checkin: account.checkin ?? null,
        authFailures: Number(account.authFailures ?? 0),
        lastError: account.lastError ?? null,
        // 031：账号级额度耗尽（402），到点自动恢复；不再写进 limits（模型级）。
        quotaExhaustedUntil: Number(account.quotaExhaustedUntil ?? 0),
        // 038：账号级 RPS 冷却（同组共享）。
        rateLimitedUntil: Number(account.rateLimitedUntil ?? 0),
        // 031：槽位状态（两渠道统一）：holder / waiting / off，以及本步已消耗 / 步长。
        shift: slot === null ? 'off' : (slot.holderId === account.id ? 'holder' : 'waiting'),
        slotSpent: slot !== null && slot.holderId === account.id ? slot.spent : null,
        slotStep: slot === null ? null : slot.step,
        slotSince: slot !== null && slot.holderId === account.id ? slot.since : null,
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
  /**
   * 031：渠道级参数（两渠道同一套形状，键前缀 buddy/raccoon）。
   *
   * 只有配置里显式给出该渠道的步长键（生产 config.js 总会给）才启用槽位；
   * 未提供配置字段的嵌入式/测试池保持按请求轮换、无节流。
   */
  async #channelSettings(providerId) {
    const id = String(providerId)
    // 031：能力（是否槽位/计数来源/恢复时刻/间隔语义）全部查表，见 channel-capabilities.js。
    // codearts 等未启用槽位的渠道沿用 raccoon 那组键与默认值，随后被中性化。
    const caps = capabilitiesOf(id)
    const usesBuddyDefaults = caps.configPrefix === 'buddy'
    const prefix = caps.configPrefix
    let loaded = null
    if (this.#config !== null) {
      try { loaded = await this.#config.load() } catch { loaded = null }
    }
    const read = key => Number(loaded?.[prefix + key])
    const given = key => loaded?.[prefix + key] !== undefined
    const nonNegative = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback
    const settings = {
      providerId: id,
      throttle: caps.throttle,
      counter: caps.counter,
      maxConcurrency: nonNegative(read('MaxConcurrency'), usesBuddyDefaults ? DEFAULT_BUDDY_MAX_CONCURRENCY : DEFAULT_RACCOON_MAX_CONCURRENCY),
      queueTimeoutMs: nonNegative(read('QueueTimeoutMs'), DEFAULT_QUEUE_TIMEOUT_MS),
      minIntervalMs: nonNegative(read('MinIntervalMs'), usesBuddyDefaults ? DEFAULT_BUDDY_MIN_INTERVAL_MS : DEFAULT_RACCOON_MIN_INTERVAL_MS),
      hourlyLimit: nonNegative(read('HourlyLimit'), DEFAULT_HOURLY_LIMIT),
      rampUpMs: nonNegative(read('RampUpMs'), DEFAULT_RAMP_UP_MS),
      restrictedPauseMs: nonNegative(read('RestrictedPauseMs'), usesBuddyDefaults ? DEFAULT_BUDDY_RESTRICTED_PAUSE_MS : DEFAULT_RACCOON_RESTRICTED_PAUSE_MS),
      spendStep: nonNegative(read('SpendStep'), usesBuddyDefaults ? DEFAULT_BUDDY_SPEND_STEP : DEFAULT_RACCOON_SPEND_STEP),
      slotConfigured: caps.slot && given('SpendStep'),
      configured: caps.slot && (given('MinIntervalMs') || given('HourlyLimit')),
    }
    // 031 只覆盖 buddy / raccoon：其它渠道（codearts）在 031 前是「无节流、无并发上限」，
    // 这里显式还原，避免它们静默继承商汤或 buddy 的参数。
    const result = !caps.slot
      ? { ...settings, maxConcurrency: 0, minIntervalMs: 0, hourlyLimit: 0, rampUpMs: 0 }
      : settings
    this.#settingsCache.set(id, result)
    return result
  }

  /** 031：该渠道是否启用槽位（显式配置步长；步长 0 等价于每个请求都重评）。 */
  #slotActive(settings) {
    return settings !== null && settings !== undefined && settings.slotConfigured === true
  }

  /** 024：仅按每小时上限判断账号是否耗尽（最小间隔节流不属于「不可用」，不触发换号）。 */
  #hourlyExhausted(accountId, now, settings) {
    const { hourlyLimit } = settings
    if (!this.#throttleActive(settings) || !(hourlyLimit > 0)) return false
    const ramping = (this.#rampUntil.get(accountId) ?? 0) > now
    const limit = ramping ? Math.max(1, Math.floor(hourlyLimit / 2)) : hourlyLimit
    const recent = (this.#recentPicks.get(accountId) ?? []).filter(ts => ts > now - HOURLY_WINDOW_MS)
    return recent.length >= limit
  }

  /** 031：读取某渠道槽位状态（先载入磁盘，再读内存副本）。 */
  async #ensureSlotLoaded(providerId) {
    const id = String(providerId)
    if (this.#shiftMem.has(id)) return
    let entry = null
    if (this.#shiftStore !== null) {
      try {
        entry = await this.#shiftStore.readProvider(id)
      } catch (error) {
        // 只有文件不存在才是空状态；坏文件/权限错误不能静默当成空——否则会把
        // 磁盘上的持班者当成没有槽位，下一次选号就重新选人并写盘覆盖掉它。
        if (error?.code === 'ENOENT') {
          entry = null
        } else {
          this.#log(`[pool] 读槽位状态失败（${id}）：${error?.message ?? error}`)
          return
        }
      }
    }
    if (!this.#shiftMem.has(id)) this.#shiftMem.set(id, entry)
  }

  /** 031：槽位内存副本（同步——占位不变量要求选号前不 await）。 */
  #slotOf(providerId) {
    return this.#shiftMem.get(String(providerId)) ?? null
  }

  /** 031：写槽位（内存立即生效，磁盘异步落盘；并发写由 ShiftStore 串行化）。 */
  #writeSlot(providerId, entry) {
    const id = String(providerId)
    this.#shiftMem.set(id, entry)
    if (this.#shiftStore !== null) {
      this.#shiftStore.write(id, entry).catch(error => {
        this.#log(`[pool] 写槽位状态失败：${error?.message ?? error}`)
      })
    }
  }

  /** 031：spent 落盘节流——每个响应都会涨，但没必要每次都写文件（重启最多丢 5s）。 */
  #flushSlot(providerId, entry) {
    const id = String(providerId)
    const now = Date.now()
    const last = this.#slotFlushAt.get(id) ?? 0
    if (now - last >= SLOT_FLUSH_MS) {
      this.#slotFlushAt.set(id, now)
      this.#writeSlot(id, entry)
      return
    }
    if (this.#slotTimers.has(id)) return
    const timer = setTimeout(() => {
      this.#slotTimers.delete(id)
      const current = this.#shiftMem.get(id)
      if (current === undefined || current === null) return
      this.#slotFlushAt.set(id, Date.now())
      this.#writeSlot(id, current)
    }, SLOT_FLUSH_MS - (now - last))
    if (typeof timer.unref === 'function') timer.unref()
    this.#slotTimers.set(id, timer)
  }

  /** 031：账号当前是否可担任槽位（停用 / 需重登 / 受限 / 达小时上限 / 对目标模型限流 均视为不可用）。 */
  #shiftAccountUsable(account, now, settings, model) {
    if (account.enabled === false) return false
    if (this.#inReloginCooldown(account, now)) return false
    if (Number(account.restrictedUntil ?? 0) > now) return false
    if (this.#hourlyExhausted(account.id, now, settings)) return false
    const resetAt = account.limits?.[model]
    if (resetAt !== undefined && Number(resetAt) > now) return false
    return true
  }

  /** 033：余额缓存里的每日积分剩余总额（daily_points）；拿不到 / 非有限 / 负数 → null（不扣减）。 */
  #dailyRemaining(accountId) {
    const value = this.#balances.get(String(accountId))?.value
    const daily = value?.breakdown?.daily
    return typeof daily === 'number' && Number.isFinite(daily) && daily >= 0 ? daily : null
  }

  /** 030/033：台账里该账号最近一批的到期时刻（无台账 → null）；已消耗按余额 daily 扣减。 */
  #ledgerNextExpire(accountId, now) {
    if (this.#ledger === null) return null
    try {
      return this.#ledger.read(accountId, now, this.#dailyRemaining(accountId)).nextExpireAt ?? null
    } catch {
      return null
    }
  }

  /** 030：该账号今日已用积分（未知 → null）。选号路径禁止 await，只能读缓存。 */
  #todaySpend(account, now) {
    if (this.#spendOf === null) return null
    try {
      // 注入方（src/index.js）的签名是 (account, now) —— billing.todaySpendOf 自己取 account.id。
      const value = this.#spendOf(account, now)
      return Number.isFinite(value) ? value : null
    } catch {
      return null
    }
  }

  /** 031：账号级额度耗尽（402 上报，到点自动恢复）；与模型无关。 */
  #quotaExhausted(account, now = Date.now()) {
    return Number(account?.quotaExhaustedUntil ?? 0) > now
  }

  /**
   * 031：该号的「积分包最先到期时刻」（越小越先烧）。
   *
   * raccoon 用 030 的每日发放台账（7 天作废）；buddy 用余额缓存里的 packages
   * （035：`min(deductionEndTime, cycleEndTime)`，不是 ExpiredTime）。取不到一律 Infinity——排后，但不判不可用。
   */
  #expireKey(settings, accountId, now) {
    if (settings.counter === 'billDelta') {
      const value = this.#ledgerNextExpire(accountId, now)
      return value === null ? Number.POSITIVE_INFINITY : Number(value)
    }
    const packages = this.#balances.get(accountId)?.value?.packages
    if (!Array.isArray(packages)) return Number.POSITIVE_INFINITY
    let earliest = Number.POSITIVE_INFINITY
    for (const item of packages) {
      if (item?.active === false) continue
      if (!(Number(item?.remaining ?? 0) > 0)) continue
      const at = creditPackageExpireAt(item)
      // 035（评审 B1）：expireAt 已过的包余额作废，不能当排序键（否则永远是过去时刻、永久首选）。
      if (at !== null && at > now && at < earliest) earliest = at
    }
    return earliest
  }

  #activeCountsOf(affinity, now) {
    const counts = affinity?.activeAccountCounts
    return typeof counts === 'function' ? counts(now) : counts ?? null
  }

  /** 031/044：重评排序 = 402 软排后 → 规避号 → 活跃会话占用升 → 到期升 → 余额档升 → 在途升 → 最久未用升。 */
  #orderForSlot(settings, accounts, now, affinity = null) {
    const activeCounts = this.#activeCountsOf(affinity, now)
    const activeOf = account => Number(activeCounts?.get(account.id) ?? 0)
    return [...accounts].sort((a, b) => {
      const quotaA = this.#quotaExhausted(a, now) ? 1 : 0
      const quotaB = this.#quotaExhausted(b, now) ? 1 : 0
      if (quotaA !== quotaB) return quotaA - quotaB
      const avoidA = affinity?.avoidAccountId !== undefined && affinity?.avoidAccountId !== null && a.id === affinity.avoidAccountId ? 1 : 0
      const avoidB = affinity?.avoidAccountId !== undefined && affinity?.avoidAccountId !== null && b.id === affinity.avoidAccountId ? 1 : 0
      if (avoidA !== avoidB) return avoidA - avoidB
      const activeA = activeOf(a)
      const activeB = activeOf(b)
      if (activeA !== activeB) return activeA - activeB
      const expireA = this.#expireKey(settings, a.id, now)
      const expireB = this.#expireKey(settings, b.id, now)
      if (expireA !== expireB) return expireA - expireB
      const tierA = this.#cachedBalanceTier(a.id)
      const tierB = this.#cachedBalanceTier(b.id)
      if (tierA !== tierB) return tierA - tierB
      const inflightA = this.#inflight.get(a.id) ?? 0
      const inflightB = this.#inflight.get(b.id) ?? 0
      if (inflightA !== inflightB) return inflightA - inflightB
      return Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0)
    })
  }

  /**
   * 031：槽位内已消耗的积分。
   *
   * buddy 的 SSE 带 `usage.credit`，由 noteSpend() 逐请求累加；商汤 SSE 不带 credit，
   * 只能用「账单今日消耗 − 上次重评时的基线」倒推（60s 缓存，滞后不漏）。
   */
  #slotSpent(settings, entry, holder, now, persist = false) {
    const direct = Math.max(0, Number(entry?.spent ?? 0))
    if (settings.counter !== 'billDelta') return direct
    const today = this.#todaySpend(holder, now)
    if (today === null) return direct
    // 账单按北京日：跨过 0 点后 today 从 0 重计，而 spendBase 是昨天的值。
    // 所以每次观察都把「累计总额」和「基线」成对推进——spent 写成当前总额、spendBase
    // 写成当前 today。跨日只需把基线挪到新一天的当前值（差值为 0），昨天已观察到的
    // 部分早已累进 spent，既不会负数被吞，也不会像 max(spent, today) 那样把当天新消耗吞掉。
    const day = beijingDayKey(new Date(now))
    const sameDay = entry?.spendDay === day
    const base = sameDay ? Math.min(Number(entry?.spendBase ?? 0), today) : today
    const total = direct + (sameDay ? Math.max(0, today - base) : 0)
    // 只读路径（管理台 list/shiftHolder）不落盘：查看状态不该产生副作用。
    // 选号路径（#resolveSlot）才推进基线并落盘。
    if (persist && entry !== null && entry !== undefined
      && (Number(entry.spent ?? 0) !== total || Number(entry.spendBase ?? 0) !== today || entry.spendDay !== day)) {
      this.#flushSlot(settings.providerId, { ...entry, spent: total, spendBase: today, spendDay: day })
    }
    return total
  }

  /**
   * 031：解析当前槽位账号（同步，必须在不变量要求的 await 之前完成）。
   * - 槽位号在候选中且本步消耗未达步长 → 继续用它（不排序）
   * - 否则重评：候选 = 该渠道全部可用号（不按额度剔除），按 #orderForSlot 取第一个
   * - 选出来的可能就是原槽位号 → 只把 spent 归零，不记交班
   */
  #resolveSlot(settings, accounts, now, model, allAccounts, exclude = new Set(), affinity = null) {
    const providerId = settings.providerId
    const usable = accounts.filter(account =>
      !exclude.has(account.id) && this.#shiftAccountUsable(account, now, settings, model))
    if (usable.length === 0) return null
    const preferredId = affinity?.preferredAccountId ?? null
    const preferred = preferredId === null ? null : usable.find(account => account.id === preferredId) ?? null
    if (preferred !== null && !this.#quotaExhausted(preferred, now)) {
      const current = this.#slotOf(providerId)
      if (current?.holderId !== preferred.id) {
        this.#writeSlot(providerId, {
          holderId: preferred.id,
          since: now,
          spent: 0,
          spendBase: settings.counter === 'billDelta' ? (this.#todaySpend(preferred, now) ?? 0) : 0,
          spendDay: beijingDayKey(new Date(now)),
          lastHolderId: current?.holderId ?? current?.lastHolderId ?? null,
        })
      }
      return preferred.id
    }
    const entry = this.#slotOf(providerId)
    const holder = entry?.holderId ? usable.find(account => account.id === entry.holderId) ?? null : null
    // persist=true：选号路径观察到的账单消耗要推进基线（否则 spent 永远停在旧值）。
    if (holder !== null && this.#slotSpent(settings, entry, holder, now, true) < settings.spendStep) {
      const activeCounts = this.#activeCountsOf(affinity, now)
      const holderActive = activeCounts === null ? 0 : Number(activeCounts.get(holder.id) ?? 0)
      const minActive = activeCounts === null
        ? 0
        : Math.min(...usable.map(account => Number(activeCounts.get(account.id) ?? 0)))
      // 当前槽位号没被别的活跃会话占着（或所有号占用一样多）→ 保持单槽位原行为；
      // 被别的活跃会话占着且还有空闲号 → 让新会话错峰到占用更少的账号。
      const avoidId = affinity?.avoidAccountId ?? null
      // 所有会话都过了活跃窗（占用全为 0）时不沿用历史槽位，重新按到期优先收敛。
      const allIdle = activeCounts !== null && holderActive === 0 && minActive === 0
      if (avoidId !== holder.id && !allIdle && (holderActive === 0 || holderActive <= minActive)) return holder.id
    }
    const next = this.#orderForSlot(settings, usable, now, affinity)[0]
    // 402 会先把 holderId 清空再留 lastHolderId：原因判定要认得出「刚刚是谁被额度踢掉」，
    // 否则一次 402 换号在管理台上会显示成「首次选定」。
    const previous = entry?.holderId ?? entry?.lastHolderId ?? null
    const changed = next.id !== previous
    this.#writeSlot(providerId, {
      holderId: next.id,
      since: changed ? now : Number(entry?.since ?? now),
      spent: 0,
      // 商汤的消耗是账单差：重评时把当前账单值记成基线，下一段从 0 算。
      spendBase: settings.counter === 'billDelta' ? (this.#todaySpend(next, now) ?? 0) : 0,
      spendDay: beijingDayKey(new Date(now)),
      lastHolderId: changed ? previous : (entry?.lastHolderId ?? null),
    })
    if (changed) this.#noteShiftChange(providerId, next.id, previous, allAccounts, now, settings)
    return next.id
  }

  /** 031：记下这次重评换号的原因，供管理台解释。 */
  #noteShiftChange(providerId, holderId, previousId, accounts, now, settings) {
    const previous = previousId === null
      ? null
      : accounts.find(account => account.id === previousId) ?? null
    let reason = 'initial'
    if (previous !== null) {
      if (this.#quotaExhausted(previous, now)) reason = 'quota'
      else if (Number(previous.restrictedUntil ?? 0) > now) reason = 'restricted'
      else if (!this.#shiftAccountUsable(previous, now, settings, null)) reason = 'unavailable'
      else reason = 'reorder'
    }
    this.#shiftReasons.set(String(providerId), {
      reason, at: now, holderId, previous: previousId,
    })
  }

  /** 030：最近一次换号原因（只读，供 /accounts）。 */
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
      const { nextExpireAt, expiringPoints, activeLots } = this.#ledger.read(accountId, now, this.#dailyRemaining(accountId))
      return { nextExpireAt, expiringPoints, lots: activeLots }
    } catch {
      return null
    }
  }

  /** 031：管理台只读查询当前槽位（两渠道统一入口）。 */
  async shiftHolder(providerId, now = Date.now()) {
    const settings = await this.#channelSettings(providerId)
    if (!this.#slotActive(settings)) return null
    const id = String(providerId)
    await this.#ensureSlotLoaded(id)
    const entry = this.#slotOf(id)
    if (entry === null || entry.holderId === null || entry.holderId === undefined) return null
    const state = await this.#store.read()
    const holder = state.accounts.find(account => account.id === entry.holderId) ?? null
    return {
      provider: id,
      holderId: entry.holderId,
      since: Number(entry.since ?? 0),
      spent: holder === null ? Number(entry.spent ?? 0) : this.#slotSpent(settings, entry, holder, now),
      step: settings.spendStep,
    }
  }

  /**
   * 031：该渠道的排队等待预算（019 的 queued 重试与组合内的排队共用），取不到退回 30 秒。
   * 之前 chat/combo 都写死读 `raccoonQueueTimeoutMs`，buddy 成员会用商汤的预算。
   */
  async queueTimeoutMsFor(providerId) {
    try {
      const settings = await this.#channelSettings(providerId)
      const value = Number(settings?.queueTimeoutMs)
      return Number.isFinite(value) && value > 0 ? value : DEFAULT_QUEUE_TIMEOUT_MS
    } catch {
      return DEFAULT_QUEUE_TIMEOUT_MS
    }
  }

  /**
   * 031：记一次消耗（buddy 的 SSE 带 usage.credit；商汤走账单差，不调这里）。
   * 只有当前槽位号才累计；达到步长后由下一次 pick 重评。
   */
  noteSpend(accountId, credit) {
    const amount = Number(credit)
    if (!Number.isFinite(amount) || amount <= 0) return
    const id = String(accountId)
    for (const [providerId, entry] of this.#shiftMem) {
      if (entry === null || entry?.holderId !== id) continue
      // 只有按 SSE credit 计数的渠道才在这里累加；账单差渠道由 #slotSpent 倒推。
      if (capabilitiesOf(providerId).counter !== 'usage') continue
      const next = { ...entry, spent: Number(entry.spent ?? 0) + amount }
      this.#shiftMem.set(providerId, next)
      this.#flushSlot(providerId, next)
    }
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
    if (settings === null || settings === undefined) return false
    return settings.configured === true && (settings.minIntervalMs > 0 || settings.hourlyLimit > 0)
  }

  /** 024：该账号此刻是否被节流；被节流时返回最早可再次请求的时刻。 */
  #throttledAt(accountId, now, settings) {
    if (!this.#throttleActive(settings)) return null
    const { minIntervalMs, hourlyLimit } = settings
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
    const affinityOpts = opts?.sessionAffinity ?? null
    // 内部调用（如模型目录拉取）不占用户请求的节流预算，避免拉一次 /v1/models
    // 就把真实对话请求挡在 10s 最小间隔之外。
    const internal = opts?.internal === true
    const channelId = providerFilter !== null ? String(providerFilter) : null
    // 031：渠道参数按渠道取（buddy 不再借商汤的并发/间隔）；混合选号时两套都载入。
    const settingsMap = channelId !== null
      ? new Map([[channelId, await this.#channelSettings(channelId)]])
      : new Map(await Promise.all(slotChannelIds().map(async id => [id, await this.#channelSettings(id)])))
    const settingsOf = provider => settingsMap.get(String(provider)) ?? null
    const concurrencyOf = provider => {
      const value = Number(settingsOf(provider)?.maxConcurrency ?? 0)
      return value > 0 ? value : Infinity
    }
    const slotSettings = channelId !== null ? settingsMap.get(channelId) : null
    const slotActive = !internal && this.#slotActive(slotSettings)
    if (slotActive) await this.#ensureSlotLoaded(slotSettings.providerId)
    const logLimit = channelId === null ? Infinity : concurrencyOf(channelId)
    const queueTimeoutMs = Number.isFinite(Number(opts?.queueTimeoutMs))
      ? Math.max(0, Number(opts.queueTimeoutMs))
      : Number(settingsMap.get(channelId ?? 'raccoon')?.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS)
    let deadline = null
    let loggedWait = false

    for (;;) {
      if (signal?.aborted) return null
      const state = await this.#store.read()
      this.#accountsSnapshot = state.accounts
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
        // 038：账号级 RPS 冷却（同组 key 共享）——整号（所有模型）一起停。
        if (Number(account.rateLimitedUntil ?? 0) > now) return false
        return true
      })

      // 账号级风控受限 + raccoon 并发上限 + 半开单探测（018）
      const candidates = []
      const busy = []
      // 031：槽位短路——本步消耗未达步长的槽位号直接用（不排序）；达步长或不可用才重评。
      // exclude 是「本次请求已试过的账号」：槽位号刚失败时应当换号，所以要带进可用性判定。
      // 原因判定要看**全部**账号：base 已把「对目标模型限流」的号滤掉，
      // 只用 base 会找不到刚被 402 的上一任，把额度换号误记成 initial。
      // buddy 的到期键只读 #balances 缓存（60s TTL）：刷新由 index.js 的启动预热与
      // 10 分钟巡检负责，不在选号路径发上游请求（见 warmBalances 注释与 AGENTS.md）。
      const holderId = slotActive
        ? this.#resolveSlot(slotSettings, base, now, model, state.accounts, exclude, affinityOpts)
        : null
      const preferredAccountId = affinityOpts?.preferredAccountId
      const stickyPreferredId = preferredAccountId !== undefined && preferredAccountId !== null
        ? String(preferredAccountId)
        : null
      // 非槽位渠道（如 CodeArts）的粘性首选：账号可用就只考虑它；满载/节流走下方排队。
      let preferredUsable = null
      if (!slotActive && affinityOpts?.preferredAccountId !== undefined && affinityOpts?.preferredAccountId !== null) {
        const preferredId = String(affinityOpts.preferredAccountId)
        const account = base.find(entry => entry.id === preferredId && !exclude.has(entry.id))
        if (account !== undefined) {
          const provider = String(account.provider ?? 'buddy')
          const restrictUntil = Number(account.restrictedUntil ?? 0)
          if (!(restrictUntil > now)
            && !this.#quotaExhausted(account, now)
            && !this.#hourlyExhausted(account.id, now, settingsOf(provider))) {
            preferredUsable = account
          }
        }
      }
      for (const account of base) {
        if (exclude.has(account.id)) continue
        if (slotActive && account.id !== holderId) continue
        if (preferredUsable !== null && account.id !== preferredUsable.id) continue
        const restrictedCount = Number(account.restrictedCount ?? 0)
        const restrictedUntil = Number(account.restrictedUntil ?? 0)
        // 账号级风控受限期间不参选（到期自动恢复）
        if (restrictedUntil > now) continue
        const provider = String(account.provider ?? 'buddy')
        // 031：buddy 的「最小间隔」是**节奏**不是拒绝。并发上限允许 >1 时，被间隔挡住的
        // 请求排队等到能发（≤ queueTimeout），否则 500ms 间隔 + 槽位独占会把 5 并发
        // 合成 1 并发，第二个请求直接 429（评审 B1）。商汤保持原语义：被节流即 429。
        const throttledAt = internal ? null : this.#throttledAt(account.id, now, settingsOf(provider))
        if (throttledAt !== null) {
          // 只有「间隔是节奏」的渠道（buddy）排队等；商汤沿用 027 的语义：被节流即让位。
          // 混合选号（未指定渠道）时 slotSettings 为 null，按商汤语义处理。
          const stickyPreferred = stickyPreferredId !== null && account.id === stickyPreferredId
          if (preferredUsable !== null || stickyPreferred || (slotSettings !== null && slotSettings.throttle === 'queue')) {
            busy.push({ account, wakeAt: throttledAt.resetAt })
          }
          continue
        }
        const inflight = this.#inflight.get(account.id) ?? 0
        const atLimit = inflight >= concurrencyOf(provider)
        // 半开态（受限冷却刚到期且之前受限过）：只允许在途为 0 时单探测
        const halfOpen = restrictedCount > 0 && restrictedUntil <= now
        if (atLimit || (halfOpen && inflight > 0)) {
          busy.push({ account, wakeAt: 0 })
          continue
        }
        candidates.push(account)
      }

      if (candidates.length === 0) {
        if (busy.length === 0) return null
        if (deadline === null) deadline = Date.now() + queueTimeoutMs
        const names = busy.map(entry => entry.account.nickname ?? entry.account.id).join(',')
        if (!loggedWait) {
          loggedWait = true
          const inflightText = busy.map(entry => `${entry.account.nickname ?? entry.account.id}=${this.#inflight.get(entry.account.id) ?? 0}`).join(',')
          this.#log(`[pool] 满载等待 模型=${model || '*'} 账号=${names} 在途=${inflightText} 上限=${logLimit === Infinity ? '∞' : logLimit}`)
        }
        const remaining = deadline - Date.now()
        if (queueTimeoutMs <= 0 || remaining <= 0) {
          const inflightText = busy.map(entry => this.#inflight.get(entry.account.id) ?? 0).join(',')
          this.#log(`[pool] 满载等待超时 模型=${model || '*'} 账号=${names} 在途=${inflightText}`)
          if (opts !== null && typeof opts === 'object') opts.capacityTimedOut = true
          return null
        }
        // 若等待的主要原因是「间隔未到」而不是「在途满」，到点就重试，不当作超时。
        const nowMs = Date.now()
        // 只按「有没有有限唤醒时刻」区分节流与在途满；不能再用 wakeAt > nowMs 过滤——
        // 判定节流与这里取 nowMs 之间时钟可能已越过 resetAt，过滤掉会让有限唤醒退化成
        // Infinity，把「已到点可重试」拖成睡满整个 remaining 后误报 429。
        const wakeAt = busy.reduce((min, entry) => (entry.wakeAt > 0 ? Math.min(min, entry.wakeAt) : min), Infinity)
        const waitMs = Number.isFinite(wakeAt) ? Math.max(1, Math.min(remaining, wakeAt - nowMs)) : remaining
        const outcome = await this.#waitForSlot(signal, waitMs)
        if (outcome === 'timeout' && waitMs < remaining) continue
        if (outcome === 'timeout') {
          const inflightText = busy.map(entry => this.#inflight.get(entry.account.id) ?? 0).join(',')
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
      const affinityCounts = affinityOpts === null ? null : this.#activeCountsOf(affinityOpts, now)
      const ordered = [...pool].sort((a, b) => {
        if (affinityOpts !== null) {
          const quotaA = this.#quotaExhausted(a, now) ? 1 : 0
          const quotaB = this.#quotaExhausted(b, now) ? 1 : 0
          if (quotaA !== quotaB) return quotaA - quotaB
          const avoidA = affinityOpts.avoidAccountId !== undefined && affinityOpts.avoidAccountId !== null && a.id === affinityOpts.avoidAccountId ? 1 : 0
          const avoidB = affinityOpts.avoidAccountId !== undefined && affinityOpts.avoidAccountId !== null && b.id === affinityOpts.avoidAccountId ? 1 : 0
          if (avoidA !== avoidB) return avoidA - avoidB
          const activeA = Number(affinityCounts?.get(a.id) ?? 0)
          const activeB = Number(affinityCounts?.get(b.id) ?? 0)
          if (activeA !== activeB) return activeA - activeB
          const settingsA = settingsOf(a.provider)
          const settingsB = settingsOf(b.provider)
          const expireA = settingsA === null ? Number.POSITIVE_INFINITY : this.#expireKey(settingsA, a.id, now)
          const expireB = settingsB === null ? Number.POSITIVE_INFINITY : this.#expireKey(settingsB, b.id, now)
          if (expireA !== expireB) return expireA < expireB ? -1 : 1
        }
        const tierA = this.#cachedBalanceTier(a.id)
        const tierB = this.#cachedBalanceTier(b.id)
        if (tierA !== tierB) return tierA - tierB
        const inflightA = this.#inflight.get(a.id) ?? 0
        const inflightB = this.#inflight.get(b.id) ?? 0
        if (inflightA !== inflightB) return inflightA - inflightB
        return Number(a.lastUsedAt ?? 0) - Number(b.lastUsedAt ?? 0)
      })

      // 本轮是否真的试过账号的凭据：试过但全都 #ensureFresh 返回 null（过期且续期
      // 处于冷却/无 refresh_token）时不能再 continue——否则状态没变会无限重读重试。
      let triedFresh = false
      for (const account of ordered) {
        const provider = String(account.provider ?? 'buddy')
        const restrictedCount = Number(account.restrictedCount ?? 0)
        const restrictedUntil = Number(account.restrictedUntil ?? 0)
        const halfOpen = restrictedCount > 0 && restrictedUntil <= now
        const inflightNow = this.#inflight.get(account.id) ?? 0
        // 同步再校验一次：循环中前面的 await 可能让别的请求先占了槽位。
        if (inflightNow >= concurrencyOf(provider)) continue
        if (!internal && this.#throttledAt(account.id, Date.now(), settingsOf(provider)) !== null) continue
        if (halfOpen && inflightNow > 0) continue
        if (halfOpen) {
          this.#log(`[pool] 账号 ${account.nickname ?? account.id} 半开探测 模型=${model || '*'} 在途=${inflightNow}`)
        }
        // 同步占位：直到 release() 之前，其它并发请求会看到这个账号在途 +1。
        if (!internal && settingsOf(provider) !== null) this.#recordPick(account.id, Date.now())
        this.#inflight.set(account.id, inflightNow + 1)
        triedFresh = true
        // 044：会话租约必须与 inflight 同一 tick 写入（在 await 凭据续期之前），
        // 否则并发新会话会拿到同一份 activeCounts 快照而挤到同一账号。
        let sessionToken = null
        if (!internal && typeof affinityOpts?.onReserve === 'function') {
          sessionToken = affinityOpts.onReserve({ provider, model, accountId: account.id })
        }
        let credential = null
        try {
          credential = await this.#ensureFresh(account)
        } catch (error) {
          if (sessionToken !== null && sessionToken !== undefined) affinityOpts?.onCancel?.(sessionToken)
          this.release(account.id)
          throw error
        }
        if (credential !== null) {
          return sessionToken === null || sessionToken === undefined
            ? { account, credential }
            : { account, credential, sessionToken }
        }
        // 这个账号这次用不了，把占位还回去再试下一个。
        if (sessionToken !== null && sessionToken !== undefined) affinityOpts?.onCancel?.(sessionToken)
        this.release(account.id)
      }
      // 试过凭据但全不可用：换号重试由上层做（tried 集合），这里不能死循环。
      if (triedFresh) return null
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
  async #ensureFresh(account, { manual = false } = {}) {
    const expiresAt = expiresAtFor(account)
    if (expiresAt !== undefined && !needsRenewalFor(account)) {
      return account.credential
    }
    if (!manual && !autoRefreshEnabled()) {
      // 自动续期已关闭：未过期的旧凭据照常使用，过期的不自动续，也不标掉线
      // （账号本身没有坏，只是本实例不负责续期）。
      if (expiresAt === undefined || expiresAt > Date.now()) return account.credential
      return null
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
        const now = Date.now()
        const hasUsableToken = expiresAt !== undefined && expiresAt > now
        if (kind === 'relogin' && !hasUsableToken) {
          await this.#markRelogin(account.id, error.message)
        } else {
          await this.#store.mutate(state => {
            const target = state.accounts.find(entry => entry.id === account.id)
            if (target === undefined) return state
            target.lastError = String(error?.message ?? error)
            target.refreshFailedAt = now
            return state
          })
          if (kind === 'relogin') {
            this.#log(`[pool] 续期失败（凭证未过期，暂不标记掉线）${account.id}：${error?.message ?? error}`)
          } else {
            this.#log(`[pool] 续期失败（可重试）${account.id}：${error?.message ?? error}`)
          }
        }
        // 续期失败但 token 还没真过期时，仍可先用着。
        if (hasUsableToken) return account.credential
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
      target.reloginUntil = Date.now() + RELOGIN_COOLDOWN_MS
      target.lastError = String(reason ?? '需要重新登录')
      return state
    })
    this.#log(`[pool] 账号 ${accountId} 标记为需要重新登录：${reason}`)
  }

  /** 记一次成功：更新最后使用时间并清掉之前的小错误。 */
  async reportSuccess(accountId, model) {
    let recovered = null
    let provider = 'buddy'
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      provider = String(target.provider ?? 'buddy')
      target.lastUsedAt = Date.now()
      target.authFailures = 0
      target.needsRelogin = false
      target.reloginUntil = undefined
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
      const { rampUpMs } = await this.#channelSettings(provider)
      if (rampUpMs > 0) {
        const until = Date.now() + rampUpMs
        this.#rampUntil.set(accountId, until)
        this.#log(`[pool] 账号 ${recovered} 进入降速期至 ${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`)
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
    const enabled = state.accounts.filter(account => account.enabled !== false)
    if (enabled.length === 0) return { reason: 'no_account', resetAt: null, count: 0, provider: null }
    await this.refreshTripped().catch(() => null)
    const scope = channels !== null && channels.length > 0
      ? enabled.filter(account => channels.includes(String(account.provider ?? 'buddy')))
      : enabled
    if (scope.length === 0) return { reason: 'no_account', resetAt: null, count: 0, provider: null }
    // 031：槽位开启的渠道，只有槽位号（或它该换到的那一个）代表渠道可用性；
    // 其它排队账号算「可用」会把节流中的槽位号误报成 502。
    const settingsByChannel = new Map()
    for (const providerId of new Set(scope.map(account => String(account.provider ?? 'buddy')))) {
      settingsByChannel.set(providerId, await this.#channelSettings(providerId))
    }
    const effective = []
    for (const [providerId, list] of groupByProvider(scope)) {
      const settings = settingsByChannel.get(providerId) ?? null
      if (!this.#slotActive(settings)) { effective.push(...list); continue }
      await this.#ensureSlotLoaded(providerId)
      const usable = list.filter(account =>
        this.#shiftAccountUsable(account, now, settings, model)
        && !this.#quotaExhausted(account, now))
      const narrowed = usable.length > 0 ? this.#orderForSlot(settings, usable, now)[0] : list[0]
      effective.push(narrowed)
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
      const quotaUntil = Number(account.quotaExhaustedUntil ?? 0)
      if (quotaUntil > now) { resets.push(quotaUntil); continue }
      const throttled = this.#throttledAt(account.id, now, settingsByChannel.get(provider))
      if (throttled !== null) { resets.push(throttled.resetAt); continue }
      if (this.#inReloginCooldown(account, now)) {
        const until = Number(account.reloginUntil ?? 0)
        if (until > now) resets.push(until)
        continue
      }
      if (account.needsRelogin === true) continue
      allUnavailable = false
    }
    if (!allUnavailable) return null
    // 原因优先级：渠道熔断 > 风控受限 > 额度耗尽 > 模型限流 > 节流 > 重新登录冷却
    const trippedProvider = [...new Set(effective.map(a => String(a.provider ?? 'buddy')))]
      .find(id => this.#trippedEntry(id, now) !== null)
    const restrictedAccount = effective.find(a => Number(a.restrictedUntil ?? 0) > now)
    const quotaAccount = effective.find(a => Number(a.quotaExhaustedUntil ?? 0) > now)
    const limitedAccount = effective.find(a => Number(a.limits?.[model] ?? 0) > now)
    const throttledAccount = effective.find(a =>
      this.#throttledAt(a.id, now, settingsByChannel.get(String(a.provider ?? 'buddy'))) !== null)
    const reloginAccount = effective.find(a => this.#inReloginCooldown(a, now) || a.needsRelogin === true)
    let reason = 'relogin_cooldown'
    let provider = String(reloginAccount?.provider ?? '') || null
    if (throttledAccount !== undefined) { reason = 'throttled'; provider = String(throttledAccount.provider ?? 'raccoon') }
    if (limitedAccount !== undefined) { reason = 'rate_limited'; provider = String(limitedAccount.provider ?? '') || null }
    if (quotaAccount !== undefined) { reason = 'quota'; provider = String(quotaAccount.provider ?? '') || null }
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
   * 记一次限流。
   *
   * 031：`status === 402`（积分不足）是**账号级额度耗尽**——写 `quotaExhaustedUntil`，
   * 不写 `limits[model]`（模型级标记会让同号换个模型继续 402），并立即清空该渠道槽位，
   * 下一次选号必定重评。429/6004 仍是模型级频率限制，写 `limits[model]`。
   */
  async reportLimited(accountId, model, resetAtMs, status = null, quotaHint = false) {
    // 额度耗尽：HTTP 402，或渠道适配器标了 error.quota（上游可能 400 + 业务码 402）。
    const quota = Number(status) === 402 || quotaHint === true
    let resetAt = Number.isFinite(resetAtMs) ? resetAtMs : Date.now() + 3600_000
    let provider = 'buddy'
    if (quota) {
      // 额度耗尽按**结算时刻**恢复，而不是沿用上游那个粗粒度的「+24h」：
      // 商汤每天 ledger 时刻发新积分（默认 08:00），buddy 按自然日。
      // 否则 10:00 撞 402 会锁到次日 10:00，白丢两个小时的额度。
      const state = await this.#store.read()
      provider = String(state.accounts.find(entry => entry.id === accountId)?.provider ?? 'buddy')
      resetAt = await this.#quotaRecoveryAt(provider)
    }
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      provider = String(target.provider ?? 'buddy')
      if (quota) {
        // 只接受更晚的时刻：真值不该被兜底值覆盖。
        const current = Number(target.quotaExhaustedUntil ?? 0)
        if (resetAt > current) target.quotaExhaustedUntil = resetAt
        target.quotaReportedAt = Date.now()
        target.lastError = `积分不足，将于 ${new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 恢复`
        return state
      }
      if (target.limits === undefined) target.limits = {}
      const current = Number(target.limits[model] ?? 0)
      if (resetAt > current) target.limits[model] = resetAt
      target.lastError = `模型 ${model} 限流，将于 ${new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 解禁`
      return state
    })
    const now = Date.now()
    this.#shiftReasons.set(String(provider), {
      reason: quota ? 'quota' : 'rate_limited',
      at: now,
      holderId: null,
      previous: accountId,
    })
    // 402 后必须重评：清空槽位（写一条空槽位，避免被 #ensureSlotLoaded 用磁盘旧值复活）。
    // 只对启用了槽位的渠道写槽位——codearts 等未启用槽位的渠道不落槽位文件。
    if (quota) {
      const settings = await this.#channelSettings(provider).catch(() => null)
      if (this.#slotActive(settings)) {
        this.#writeSlot(provider, {
          holderId: null,
          since: 0,
          spent: 0,
          spendBase: 0,
          spendDay: beijingDayKey(new Date(now)),
          lastHolderId: accountId,
        })
      }
    }
  }

  /**
   * 038：组级限流——同一上游账号下的多把 key 共享 RPS/额度时，冷却写到整组。
   *
   * provider 的 429 分类会标 `scope:'group'`；RPS 是账号级（model=''），
   * TPM/RPM 只锁该模型（model 非空）。没有 groupId 的账号退化为只写自己。
   */
  async reportGroupLimited(accountId, model, resetAtMs, status = null, quotaHint = false) {
    const quota = Number(status) === 402 || quotaHint === true
    let resetAt = Number.isFinite(resetAtMs) ? resetAtMs : Date.now() + 60_000
    if (quota) {
      // 与 reportLimited 一致：额度耗尽按**结算时刻**恢复，不用上游给的粗粒度时刻。
      const before = await this.#store.read()
      const targetProvider = String(before.accounts.find(entry => entry.id === accountId)?.provider ?? 'buddy')
      resetAt = await this.#quotaRecoveryAt(targetProvider)
    }
    let provider = 'buddy'
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      provider = String(target.provider ?? 'buddy')
      const groupId = target.groupId ?? null
      const members = groupId === null
        ? [target]
        : state.accounts.filter(entry =>
          String(entry.provider ?? 'buddy') === provider
          && String(entry.groupId ?? '') === String(groupId))
      const at = Date.now()
      const label = quota ? '额度用尽' : (model === '' ? 'RPS 限流' : `模型 ${model} 限流`)
      for (const member of members) {
        if (quota) {
          const current = Number(member.quotaExhaustedUntil ?? 0)
          if (resetAt > current) member.quotaExhaustedUntil = resetAt
          member.quotaReportedAt = at
        } else if (model === '') {
          const current = Number(member.rateLimitedUntil ?? 0)
          if (resetAt > current) member.rateLimitedUntil = resetAt
        } else {
          if (member.limits === undefined) member.limits = {}
          const current = Number(member.limits[model] ?? 0)
          if (resetAt > current) member.limits[model] = resetAt
        }
        member.lastError = `${label}，将于 ${new Date(resetAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 解禁`
      }
      return state
    })
    this.#shiftReasons.set(String(provider), {
      reason: quota ? 'quota' : 'rate_limited',
      at: Date.now(),
      holderId: null,
      previous: accountId,
    })
  }

  /** 031：额度耗尽的恢复时刻——商汤取下一次台账采集点，其它渠道取次日北京时间 0 点。 */
  async #quotaRecoveryAt(providerId) {
    const now = Date.now()
    const offset = 8 * 3600 * 1000
    const shifted = new Date(now + offset)
    const day = shifted.toISOString().slice(0, 10)
    if (capabilitiesOf(providerId).recovery === 'ledger') {
      let hour = 8
      let minute = 0
      if (this.#config !== null) {
        try {
          const loaded = await this.#config.load()
          hour = Number(loaded?.raccoonLedgerHour ?? hour)
          minute = Number(loaded?.raccoonLedgerMinute ?? minute)
        } catch { /* 用默认 08:00 */ }
      }
      const hh = String(hour).padStart(2, '0')
      const mm = String(minute).padStart(2, '0')
      let at = Date.parse(`${day}T${hh}:${mm}:00+08:00`)
      if (!Number.isFinite(at)) at = now + 24 * 3600 * 1000
      while (at <= now) at += 24 * 3600 * 1000
      return at
    }
    const midnight = Date.parse(`${day}T00:00:00+08:00`) + 24 * 3600 * 1000
    return midnight > now ? midnight : now + 24 * 3600 * 1000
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

  /**
   * 036：账号级永久限制（200114）—— 停用该号并留下原因，管理台展开可见。
   * 与 setEnabled(false) 的区别：不清 restricted* 字段，而是把它们写成停用原因；
   * 恢复只能人工「启用」（setEnabled(true) 会一并清掉这些字段）。
   */
  async disableRestricted(accountId, { errorCode = 200114, reason = '' } = {}) {
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.enabled = false
      target.restrictedErrorCode = Number(errorCode) || 200114
      target.restrictedReason = String(reason ?? '')
      target.restrictedAt = Date.now()
      // 036：清掉此前 200109 冷却留下的 restrictedUntil/restrictedCount——
      // 否则账号页会先显示旧的「风控受限至 …」，看不到「已停用·账号级限制（200114）」。
      target.restrictedUntil = 0
      target.restrictedCount = 0
      return pool
    })
    if (state === undefined) return false
    this.#log(`[pool] 账号 ${accountId} 账号级永久限制 ${errorCode}，已停用（需人工启用）：${String(reason ?? '').slice(0, 120)}`)
    return state.accounts.some(entry => entry.id === accountId)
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
        // 031：人工启用同时解除 402 额度软排后，否则点了启用仍被排到最后。
        target.quotaExhaustedUntil = 0
        target.quotaReportedAt = undefined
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
      // 031：人工重置同样解除 402 额度软排后。
      target.quotaExhaustedUntil = 0
      target.quotaReportedAt = undefined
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
    const currentState = await this.#store.read()
    const currentAccount = currentState.accounts.find(entry => entry.id === accountId) ?? null
    const providerId = String(currentAccount?.provider ?? 'buddy')
    const settings = await this.#channelSettings(providerId)
    // 031：受限冷却按能力表——buddy 用渠道配置（默认 2h），其它渠道按错误码（3h / 12h）。
    const byChannel = capabilitiesOf(providerId).restrictedBase === 'channel'
    const baseMs = byChannel && settings.restrictedPauseMs > 0 ? settings.restrictedPauseMs : RESTRICTED_BASE_MS[code]
    // 027：raccoon 账号的恢复时间加确定性错峰偏移（0–30 分钟），避免同秒解禁同时半开探测。
    // 仅当配置显式启用轮值时生效；未提供该配置的旧测试保持精确时长断言。
    let offsetMs = 0
    let result = null
    await this.#store.mutate(state => {
      const target = state.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return state
      const isRaccoon = String(target.provider ?? 'buddy') === 'raccoon'
      // 错峰只对商汤生效；未提供配置字段的旧池不加偏移。
      const applyOffset = isRaccoon && settings.slotConfigured === true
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
    this.#log(`[pool] 账号 ${accountId} 风控受限 ${code}：${reason}（至 ${new Date(result?.restrictedUntil ?? now).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}）`)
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
      const quotaUntil = Number(account.quotaExhaustedUntil ?? 0)
      const limitedUntil = Math.max(limitUntil, restrictedUntil, quotaUntil)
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

  /** 039：补写 groupId（旧数据/重复导入时修正组归属）。 */
  async setGroupId(accountId, groupId) {
    const clean = String(groupId ?? '').trim()
    if (clean === '') return null
    const state = await this.#store.mutate(pool => {
      const target = pool.accounts.find(entry => entry.id === accountId)
      if (target === undefined) return undefined
      target.groupId = clean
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
      const quotaUntil = Number(account.quotaExhaustedUntil ?? 0)
      const resetAt = Math.max(limitReset, restrictedUntil, quotaUntil)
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

    const refreshed = await this.#ensureFresh(
      {
        ...account,
        refreshFailedAt: undefined,
        // 把过期时间推到「已过期」，强制走续期分支（而不是「还很久才过期」的短路）。
        credential: forceExpiredCredential(account),
      },
      { manual: true },
    )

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
