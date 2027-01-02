import crypto from 'node:crypto'
import { SESSION_DEFAULTS } from './settings/session-schema.js'

const DEFAULTS = Object.freeze({
  activeWindowMs: SESSION_DEFAULTS.sessionActiveMs,
  stickyTtlMs: SESSION_DEFAULTS.sessionTtlMs,
  maxSpend: SESSION_DEFAULTS.sessionMaxSpend,
  maxRequests: SESSION_DEFAULTS.sessionMaxRequests,
  maxSessions: 2000,
})

function finiteNonNegative(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

function sameTarget(a, b) {
  return a.provider === b.provider && a.model === b.model && a.accountId === b.accountId
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (typeof part === 'string') return part
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

/** 首个非空 user 消息纯文本的哈希；没有 user 文本返回 null（退化为不粘）。 */
function fallbackKey(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = textOfContent(message.content).trim()
    if (text === '') continue
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
  }
  return null
}

/**
 * 044：派生会话粘性键。
 * 优先级：x-session-id → prompt_cache_key（原始请求体）→ 首条非空 user 文本哈希。
 * 拼上 tenantId 与 routeTarget（原始 model / combo/<name>），手动换模型立即启用新绑定。
 */
export function deriveSessionKey({ headers = {}, body = null, tenantId = '', routeTarget = '' } = {}) {
  const header = typeof headers?.['x-session-id'] === 'string' ? headers['x-session-id'].trim() : ''
  const cacheKey = typeof body?.prompt_cache_key === 'string' ? body.prompt_cache_key.trim() : ''
  const raw = header !== '' ? header : cacheKey !== '' ? cacheKey : fallbackKey(body)
  if (raw === null || raw === '') return null
  // 外部传入的标识最长保留 256 字符；超长时改为定长哈希，避免键无限膨胀。
  const identity = raw.length > 256 ? crypto.createHash('sha256').update(raw).digest('hex') : raw
  return `${String(tenantId ?? '')}|${String(routeTarget ?? '')}|${identity}`
}

/** 活跃会话按成员统计时使用的键。 */
export function memberKeyOf(provider, model) {
  return `${String(provider ?? '')}\u0000${String(model ?? '')}`
}

/** 047：管理台会话列表的键展示脱敏：过长时只保留首 8 + 尾 6 字符。 */
function previewKey(key) {
  const value = String(key ?? '')
  if (value.length <= 20) return value
  return `${value.slice(0, 8)}…${value.slice(-6)}`
}

export class SessionAffinity {
  #bindings = new Map()
  #leases = new Map()
  #bindingEpoch = new Map()
  #bindingCommitted = new Map()
  #plans = new Map()
  #nextEpoch = 0
  #nextLease = 0
  #config = { ...DEFAULTS }

  constructor(options = {}) {
    this.configure(options)
  }

  configure(options = {}) {
    const next = { ...this.#config }
    if (options.activeWindowMs !== undefined) next.activeWindowMs = finiteNonNegative(options.activeWindowMs, next.activeWindowMs)
    if (options.stickyTtlMs !== undefined) next.stickyTtlMs = finiteNonNegative(options.stickyTtlMs, next.stickyTtlMs)
    if (options.maxSpend !== undefined) next.maxSpend = finiteNonNegative(options.maxSpend, next.maxSpend)
    if (options.maxRequests !== undefined) next.maxRequests = finiteNonNegative(options.maxRequests, next.maxRequests)
    if (options.maxSessions !== undefined) next.maxSessions = Math.max(1, Math.floor(finiteNonNegative(options.maxSessions, next.maxSessions)))
    this.#config = next
    for (const [key, entry] of this.#bindings) {
      if (entry.lastSeenAt + this.#config.stickyTtlMs < Date.now()) this.#forgetBinding(key)
    }
    for (const [key, leases] of this.#leases) {
      for (const [token, lease] of leases) {
        if (lease.at + this.#config.stickyTtlMs < Date.now()) leases.delete(token)
      }
      if (leases.size === 0) this.#leases.delete(key)
    }
    for (const [key, plan] of this.#plans) {
      if (plan.at + this.#config.stickyTtlMs < Date.now()) this.#plans.delete(key)
    }
    return this
  }

  #forgetBinding(key) {
    this.#bindings.delete(key)
    this.#bindingEpoch.delete(key)
    this.#bindingCommitted.delete(key)
  }

  configureFromSettings(settings = {}) {
    return this.configure({
      activeWindowMs: settings?.sessionActiveMs,
      stickyTtlMs: settings?.sessionTtlMs,
      maxSpend: settings?.sessionMaxSpend,
      maxRequests: settings?.sessionMaxRequests,
    })
  }

  /** 取该会话最新的、未过粘性期的在途租约；顺带清理过期租约。 */
  #latestLease(key, now) {
    const leases = this.#leases.get(key)
    if (leases === undefined) return null
    let latest = null
    for (const [token, lease] of leases) {
      if (now - lease.at > this.#config.stickyTtlMs) {
        leases.delete(token)
        continue
      }
      if (latest === null || lease.at >= latest.at) latest = lease
    }
    if (leases.size === 0) this.#leases.delete(key)
    return latest
  }

  #viewOfLease(lease) {
    return {
      accountId: lease.accountId,
      provider: lease.provider,
      model: lease.model,
      lastSeenAt: lease.at,
      spent: 0,
      requests: 0,
      tokens: 0,
      tenantId: lease.meta?.tenantId ?? '',
      routeTarget: lease.meta?.routeTarget ?? '',
    }
  }

  get(key, now = Date.now()) {
    if (key === null || key === undefined) return null
    const entry = this.#bindings.get(key)
    if (entry !== undefined) {
      if (now - entry.lastSeenAt <= this.#config.stickyTtlMs) return entry
      this.#forgetBinding(key)
    }
    // 同一会话的首轮请求尚在等待上游时，用请求级租约视图保证并发的
    // 第二轮仍首选同一账号（满载时排队），而不是立刻跳到别的账号。
    const lease = this.#latestLease(key, now)
    return lease === null ? null : this.#viewOfLease(lease)
  }

  /**
   * 选号用的实时视图：绑定已超限但被在途租约保留时，优先返回新一代的
   * pending 租约，避免并发新请求看不到先到请求刚选的新账号。
   */
  preferredTarget(key, now = Date.now()) {
    const entry = this.get(key, now)
    if (entry === null || !this.isOverLimit(entry)) return entry
    const epoch = this.#bindingEpoch.get(key)
    const leases = this.#leases.get(key)
    if (leases === undefined) return entry
    let latest = null
    for (const [token, lease] of leases) {
      if (now - lease.at > this.#config.stickyTtlMs) {
        leases.delete(token)
        continue
      }
      if (lease.epoch === epoch && sameTarget(lease, entry)) continue
      if (latest === null || lease.at >= latest.at) latest = lease
    }
    if (leases.size === 0) this.#leases.delete(key)
    return latest === null ? entry : this.#viewOfLease(latest)
  }

  /**
   * 同一会话首次生成的 Combo 尝试计划先到先得；绑定成员或组合可用成员变化时
   * 上下文不同则重建，避免老会话被旧计划拉回已改绑/已禁用的成员。
   */
  claimPlan(key, context, build, now = Date.now()) {
    if (key === null || key === undefined) return build()
    const existing = this.#plans.get(key)
    if (existing !== undefined && existing.context === context && now - existing.at <= this.#config.stickyTtlMs) {
      return existing.plan.map(step => ({ ...step }))
    }
    const plan = build()
    this.#plans.delete(key)
    this.#plans.set(key, { plan: plan.map(step => ({ ...step })), context, at: now })
    while (this.#plans.size > this.#config.maxSessions) {
      this.#plans.delete(this.#plans.keys().next().value)
    }
    return plan
  }

  isOverLimit(entry) {
    if (entry === null || entry === undefined) return false
    const { maxSpend, maxRequests } = this.#config
    if (maxSpend > 0 && entry.spent >= maxSpend) return true
    if (maxRequests > 0 && entry.requests >= maxRequests) return true
    return false
  }

  bind(key, { provider, model, accountId, creditDelta = 0, tenantId = '', routeTarget = '', token = null } = {}, now = Date.now()) {
    if (key === null || key === undefined) return null
    const delta = finiteNonNegative(creditDelta, 0)
    const target = { provider: String(provider ?? ''), model: String(model ?? ''), accountId: String(accountId ?? '') }
    const lease = token === null || token === undefined ? null : this.#leases.get(key)?.get(token) ?? null
    let existing = this.#bindings.get(key)
    if (existing !== undefined && now - existing.lastSeenAt > this.#config.stickyTtlMs) {
      this.#forgetBinding(key)
      existing = undefined
    }
    // 超限后的同号重绑属于新一代请求：计数从 1/0 重新开始，旧代在途请求也不能再记进来。
    const same = existing !== undefined && sameTarget(existing, target) && !this.isOverLimit(existing)
    const previousEpoch = this.#bindingEpoch.get(key)
    const newEpoch = !same || previousEpoch === undefined
    const epoch = newEpoch ? ++this.#nextEpoch : previousEpoch
    const previousMeta = lease?.meta ?? this.#latestLease(key, now)?.meta ?? null
    const entry = same
      ? { ...existing, lastSeenAt: now, requests: existing.requests + 1, spent: existing.spent + delta }
      : {
          ...target,
          lastSeenAt: now,
          spent: delta,
          requests: 1,
          tokens: 0,
          tenantId: String(tenantId || existing?.tenantId || previousMeta?.tenantId || ''),
          routeTarget: String(routeTarget || existing?.routeTarget || previousMeta?.routeTarget || ''),
        }
    this.#bindings.delete(key)
    this.#bindings.set(key, entry)
    if (newEpoch) {
      this.#bindingEpoch.set(key, epoch)
      this.#bindingCommitted.set(key, 0)
    }
    if (lease !== null) {
      lease.epoch = epoch
      lease.at = now
    }
    this.#plans.delete(key)
    while (this.#bindings.size > this.#config.maxSessions) {
      const oldest = this.#bindings.keys().next().value
      this.#forgetBinding(oldest)
    }
    return entry
  }

  /** 强制解绑（测试/管理用）；带 token 时走单请求失败清理，不动兄弟请求的绑定。 */
  unbind(key, token = null) {
    if (key === null || key === undefined) return
    if (token !== null && token !== undefined) {
      this.fail(key, token)
      return
    }
    this.#forgetBinding(key)
    this.#leases.delete(key)
    this.#plans.delete(key)
  }

  /**
   * 触发上限解绑时调用：还有同会话请求在途就保留原绑定，避免抹掉兄弟请求的记账；
   * 本次请求仍由调用方在本地避开旧账号。
   */
  dropBinding(key, now = Date.now()) {
    if (key === null || key === undefined) return
    const entry = this.#bindings.get(key)
    if (entry === undefined) return
    const epoch = this.#bindingEpoch.get(key)
    const leases = this.#leases.get(key)
    if (leases !== undefined) {
      for (const lease of leases.values()) {
        if (lease.epoch === epoch && sameTarget(lease, entry) && now - lease.at <= this.#config.stickyTtlMs) return
      }
    }
    this.#forgetBinding(key)
    this.#plans.delete(key)
  }

  /** 请求结束时补记真实消耗，不重复计一次请求轮数。 */
  addSpend(key, creditDelta = 0, now = Date.now(), token = null, tokensDelta = 0) {
    const entry = this.#bindings.get(key)
    if (entry === undefined) return null
    if (now - entry.lastSeenAt > this.#config.stickyTtlMs) {
      this.#forgetBinding(key)
      return null
    }
    // 同会话旧请求仍在途时可能已超限改绑到新账号；旧请求的消耗只记给实际服务它的账号。
    if (token !== null && token !== undefined) {
      const lease = this.#leases.get(key)?.get(token)
      if (lease === undefined
        || lease.epoch !== this.#bindingEpoch.get(key)
        || !sameTarget(lease, entry)) return entry
    }
    const delta = finiteNonNegative(creditDelta, 0)
    const tokenIncrement = finiteNonNegative(tokensDelta, 0)
    const next = {
      ...entry,
      spent: entry.spent + delta,
      tokens: (entry.tokens ?? 0) + tokenIncrement,
      lastSeenAt: now,
    }
    this.#bindings.delete(key)
    this.#bindings.set(key, next)
    this.#bindingCommitted.set(key, (this.#bindingCommitted.get(key) ?? 0) + 1)
    if (token !== null && token !== undefined) {
      const lease = this.#leases.get(key)?.get(token)
      if (lease !== undefined) lease.at = now
    }
    return next
  }

  /** 为一个在途请求登记租约，返回请求级 token（由调用方在原 finally 中释放）。 */
  reserve(key, { tenantId = '', routeTarget = '', provider, model, accountId } = {}, now = Date.now()) {
    if (key === null || key === undefined) return null
    const token = `lease-${++this.#nextLease}`
    let leases = this.#leases.get(key)
    if (leases === undefined) {
      leases = new Map()
      this.#leases.set(key, leases)
    }
    leases.set(token, {
      accountId: String(accountId ?? ''),
      provider: String(provider ?? ''),
      model: String(model ?? ''),
      at: now,
      meta: { tenantId: String(tenantId ?? ''), routeTarget: String(routeTarget ?? '') },
      epoch: null,
    })
    return token
  }

  /** 只释放指定请求的租约；未给 token 时清空该会话所有租约（兼容旧调用）。 */
  release(key, token = null) {
    if (key === null || key === undefined) return
    const leases = this.#leases.get(key)
    if (leases === undefined) return
    if (token === null || token === undefined) {
      this.#leases.delete(key)
      return
    }
    leases.delete(token)
    if (leases.size === 0) this.#leases.delete(key)
  }

  /**
   * 单个请求失败：只清自己的租约；当前代绑定有其他在途请求或已有成功贡献时保留，
   * 否则把这条失败请求建立的绑定一并清掉。
   */
  fail(key, token) {
    if (key === null || key === undefined || token === null || token === undefined) return
    const leases = this.#leases.get(key)
    const lease = leases?.get(token) ?? null
    if (lease !== null) {
      leases.delete(token)
      if (leases.size === 0) this.#leases.delete(key)
    }
    const binding = this.#bindings.get(key)
    if (binding === undefined) return
    if (lease === null) return
    const epoch = this.#bindingEpoch.get(key)
    if (lease.epoch !== epoch || !sameTarget(lease, binding)) return
    const remaining = this.#leases.get(key)
    if (remaining !== undefined) {
      for (const other of remaining.values()) {
        if (other.epoch === epoch && sameTarget(other, binding)) return
      }
    }
    if ((this.#bindingCommitted.get(key) ?? 0) > 0) return
    this.#forgetBinding(key)
  }

  #targetOf(key, entry, now) {
    const lease = this.#latestLease(key, now)
    if (lease !== null && now - lease.at <= this.#config.activeWindowMs) {
      return {
        accountId: lease.accountId,
        provider: lease.provider,
        model: lease.model,
        routeTarget: lease.meta?.routeTarget ?? entry.routeTarget ?? '',
        active: true,
      }
    }
    return {
      accountId: entry.accountId,
      provider: entry.provider,
      model: entry.model,
      routeTarget: entry.routeTarget ?? '',
      active: now - entry.lastSeenAt <= this.#config.activeWindowMs,
    }
  }

  #entries(now) {
    const keys = new Set([...this.#bindings.keys(), ...this.#leases.keys()])
    const entries = []
    for (const key of keys) {
      let entry = this.#bindings.get(key)
      if (entry !== undefined && now - entry.lastSeenAt > this.#config.stickyTtlMs) {
        this.#forgetBinding(key)
        entry = undefined
      }
      if (entry !== undefined) {
        entries.push([key, this.#targetOf(key, entry, now)])
        continue
      }
      const lease = this.#latestLease(key, now)
      if (lease !== null && now - lease.at <= this.#config.activeWindowMs) {
        entries.push([key, {
          accountId: lease.accountId,
          provider: lease.provider,
          model: lease.model,
          routeTarget: lease.meta?.routeTarget ?? '',
          active: true,
        }])
      }
    }
    return entries
  }

  activeAccountCounts(provider, now = Date.now(), excludeSessionKey = null) {
    const counts = new Map()
    const providerFilter = provider === null || provider === undefined ? null : String(provider)
    for (const [key, target] of this.#entries(now)) {
      if (key === excludeSessionKey) continue
      if (!target.active) continue
      if (providerFilter !== null && target.provider !== providerFilter) continue
      if (target.accountId === '') continue
      counts.set(target.accountId, (counts.get(target.accountId) ?? 0) + 1)
    }
    return counts
  }

  activeMemberCounts(comboName, now = Date.now(), excludeSessionKey = null) {
    const counts = new Map()
    const wanted = String(comboName ?? '').startsWith('combo/') ? String(comboName) : `combo/${String(comboName ?? '')}`
    for (const [key, target] of this.#entries(now)) {
      if (key === excludeSessionKey) continue
      if (!target.active || target.routeTarget !== wanted) continue
      const memberKey = memberKeyOf(target.provider, target.model)
      counts.set(memberKey, (counts.get(memberKey) ?? 0) + 1)
    }
    return counts
  }

  /**
   * 047：管理台活跃会话明细。先经 #entries 清理过期绑定/租约，汇总活跃与粘性条目；
   * 排序：active（true 在前）→ lastSeenAt 降序。字段与 stats()/bind()/unbind() 语义一致。
   */
  list(now = Date.now()) {
    const rows = []
    for (const [key, target] of this.#entries(now)) {
      const binding = this.#bindings.get(key)
      const lease = this.#latestLease(key, now)
      const leaseCount = this.#leases.get(key)?.size ?? 0
      const lastSeenAt = Math.max(binding?.lastSeenAt ?? 0, lease?.at ?? 0)
      const expiresAt = lastSeenAt + this.#config.stickyTtlMs
      rows.push({
        sessionKey: key,
        keyPreview: previewKey(key),
        tenantId: String(lease?.meta?.tenantId || binding?.tenantId || ''),
        routeTarget: target.routeTarget ?? '',
        provider: target.provider ?? '',
        model: target.model ?? '',
        accountId: target.accountId ?? '',
        active: target.active === true,
        activeInFlight: leaseCount,
        requests: binding?.requests ?? 0,
        spend: binding?.spent ?? 0,
        tokens: binding?.tokens ?? 0,
        lastSeenAt,
        expiresAt,
        ttlRemainingMs: Math.max(0, expiresAt - now),
      })
    }
    rows.sort((a, b) => (Number(b.active) - Number(a.active)) || (b.lastSeenAt - a.lastSeenAt))
    return rows
  }

  stats(now = Date.now()) {
    let activeSessions = 0
    let stickySessions = 0
    for (const entry of this.#bindings.values()) {
      if (now - entry.lastSeenAt <= this.#config.activeWindowMs) activeSessions += 1
      if (now - entry.lastSeenAt <= this.#config.stickyTtlMs) stickySessions += 1
    }
    return { activeSessions, stickySessions }
  }
}
