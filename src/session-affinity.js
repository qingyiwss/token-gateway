import crypto from 'node:crypto'

const DEFAULTS = Object.freeze({
  activeWindowMs: 5 * 60 * 1000,
  stickyTtlMs: 30 * 60 * 1000,
  maxSpend: 0,
  maxRequests: 0,
  maxSessions: 2000,
})

function finiteNonNegative(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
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

export class SessionAffinity {
  #bindings = new Map()
  #pending = new Map()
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
      if (entry.lastSeenAt + this.#config.stickyTtlMs < Date.now()) this.#bindings.delete(key)
    }
    return this
  }

  configureFromSettings(settings = {}) {
    return this.configure({
      activeWindowMs: settings?.sessionActiveMs,
      stickyTtlMs: settings?.sessionTtlMs,
      maxSpend: settings?.sessionMaxSpend,
      maxRequests: settings?.sessionMaxRequests,
    })
  }

  get(key, now = Date.now()) {
    if (key === null || key === undefined) return null
    const entry = this.#bindings.get(key)
    if (entry === undefined) {
      // 同一会话的首轮请求尚在等待上游时，用 pending 占位视图保证并发的
      // 第二轮仍首选同一账号（满载时排队），而不是立刻跳到别的账号。
      const pending = this.#pending.get(key)
      if (pending === undefined) return null
      if (now - pending.at > this.#config.stickyTtlMs) {
        this.#pending.delete(key)
        return null
      }
      return {
        accountId: pending.accountId,
        provider: pending.provider,
        model: pending.model,
        lastSeenAt: pending.at,
        spent: 0,
        requests: 0,
        tenantId: pending.meta?.tenantId ?? '',
        routeTarget: pending.meta?.routeTarget ?? '',
      }
    }
    if (now - entry.lastSeenAt > this.#config.stickyTtlMs) {
      this.#bindings.delete(key)
      return null
    }
    return entry
  }

  isOverLimit(entry) {
    if (entry === null || entry === undefined) return false
    const { maxSpend, maxRequests } = this.#config
    if (maxSpend > 0 && entry.spent >= maxSpend) return true
    if (maxRequests > 0 && entry.requests >= maxRequests) return true
    return false
  }

  bind(key, { provider, model, accountId, creditDelta = 0, tenantId = '', routeTarget = '' } = {}, now = Date.now()) {
    if (key === null || key === undefined) return null
    const delta = finiteNonNegative(creditDelta, 0)
    const target = { provider: String(provider ?? ''), model: String(model ?? ''), accountId: String(accountId ?? '') }
    const existing = this.get(key, now)
    const same = existing !== null
      && existing.provider === target.provider
      && existing.model === target.model
      && existing.accountId === target.accountId
    const previousMeta = this.#pending.get(key)?.meta ?? null
    const entry = same
      ? { ...existing, lastSeenAt: now, requests: existing.requests + 1, spent: existing.spent + delta }
      : {
          ...target,
          lastSeenAt: now,
          spent: delta,
          requests: 1,
          tenantId: String(tenantId || existing?.tenantId || previousMeta?.tenantId || ''),
          routeTarget: String(routeTarget || existing?.routeTarget || previousMeta?.routeTarget || ''),
        }
    this.#bindings.delete(key)
    this.#bindings.set(key, entry)
    this.#pending.delete(key)
    while (this.#bindings.size > this.#config.maxSessions) {
      const oldest = this.#bindings.keys().next().value
      this.#bindings.delete(oldest)
    }
    return entry
  }

  unbind(key) {
    if (key === null || key === undefined) return
    this.#bindings.delete(key)
    this.#pending.delete(key)
  }

  /** 请求结束时补记真实消耗，不重复计一次请求轮数。 */
  addSpend(key, creditDelta = 0, now = Date.now()) {
    const entry = this.get(key, now)
    if (entry === null) return null
    const delta = finiteNonNegative(creditDelta, 0)
    const next = { ...entry, spent: entry.spent + delta, lastSeenAt: now }
    this.#bindings.delete(key)
    this.#bindings.set(key, next)
    return next
  }

  reserve(key, { tenantId = '', routeTarget = '', provider, model, accountId } = {}, now = Date.now()) {
    if (key === null || key === undefined) return
    this.#pending.set(key, {
      accountId: String(accountId ?? ''),
      provider: String(provider ?? ''),
      model: String(model ?? ''),
      at: now,
      meta: { tenantId: String(tenantId ?? ''), routeTarget: String(routeTarget ?? '') },
    })
  }

  release(key) {
    if (key === null || key === undefined) return
    this.#pending.delete(key)
  }

  #targetOf(key, entry, now) {
    const pending = this.#pending.get(key)
    if (pending !== undefined && now - pending.at <= this.#config.activeWindowMs) {
      return {
        accountId: pending.accountId,
        provider: pending.provider,
        model: pending.model,
        routeTarget: pending.meta?.routeTarget ?? entry.routeTarget ?? '',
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
    const keys = new Set([...this.#bindings.keys(), ...this.#pending.keys()])
    const entries = []
    for (const key of keys) {
      const entry = this.#bindings.get(key)
      if (entry !== undefined) entries.push([key, this.#targetOf(key, entry, now)])
      else {
        const pending = this.#pending.get(key)
        if (pending !== undefined && now - pending.at <= this.#config.activeWindowMs) {
          entries.push([key, {
            accountId: pending.accountId,
            provider: pending.provider,
            model: pending.model,
            routeTarget: pending.meta?.routeTarget ?? '',
            active: true,
          }])
        }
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
