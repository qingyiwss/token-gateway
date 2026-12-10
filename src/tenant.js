/**
 * 租户管理与准入判断。
 *
 * 三件事：谁在用（key → tenant）、能不能用（启停/白名单/配额）、用完记多少。
 * 记录那部分在 usage.js，这里只管"准入"。
 *
 * ⚠️ key 只存 sha256。查询时把请求带来的 key 算 hash 再比对，
 * 数据库泄露不等于 key 泄露。
 */

import { hashKey, generateKey, getTenantSpend, nextDayStartMs, nextMonthStartMs } from './usage.js'

/** 内置默认租户的 id。兼容旧的单 key 部署，见 spec I2。 */
export const DEFAULT_TENANT_ID = 'default'

export class TenantError extends Error {
  constructor(message, { status = 400, code = 'invalid_request', resetAt = null } = {}) {
    super(message)
    this.name = 'TenantError'
    this.status = status
    this.code = code
    this.resetAt = resetAt
  }
}

/** 对外的租户视图：**绝不含 key 或其 hash**。 */
function toPublic(row) {
  if (row === undefined || row === null) return null
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: Number(row.enabled) === 1,
    dailyCredit: row.daily_credit === null ? null : Number(row.daily_credit),
    monthlyCredit: row.monthly_credit === null ? null : Number(row.monthly_credit),
    // token 配额（v2 新增）。老库升级后这两列可能不存在于旧行，用可选链兜底。
    dailyTokens: row.daily_tokens === null || row.daily_tokens === undefined ? null : Number(row.daily_tokens),
    monthlyTokens: row.monthly_tokens === null || row.monthly_tokens === undefined ? null : Number(row.monthly_tokens),
    allowedModels: parseAllowedModels(row.allowed_models),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  }
}

function parseAllowedModels(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const parsed = JSON.parse(String(raw))

    // 旧格式：扁平数组
    if (Array.isArray(parsed)) return parsed.map(String)

    // 新格式：按渠道分组的对象
    //
    // ⚠️ 必须认这种结构。只认数组的话，新格式会被解析成 null——
    // 而 null 的语义是「不限」，于是白名单静默失效，任何模型都放行。
    // 这是最糟的失败方向：不报错、不安全。
    if (parsed !== null && typeof parsed === 'object') {
      const out = {}
      for (const [channel, models] of Object.entries(parsed)) {
        if (Array.isArray(models)) out[channel] = models.map(String)
      }
      return Object.keys(out).length === 0 ? null : out
    }

    return null
  } catch {
    return null
  }
}

export function listTenants(db) {
  const rows = db.prepare('SELECT * FROM tenant ORDER BY created_at ASC').all()
  return rows.map(toPublic)
}

export function getTenant(db, id) {
  return toPublic(db.prepare('SELECT * FROM tenant WHERE id = ?').get(String(id)))
}

/**
 * 创建租户。返回的 `key` 是**明文，只此一次**——之后只能轮换不能查回。
 */
export function createTenant(db, {
  id, name,
  dailyCredit = null, monthlyCredit = null,
  dailyTokens = null, monthlyTokens = null,
  allowedModels = null,
}) {
  const tenantId = String(id ?? '').trim()
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenantId)) {
    throw new TenantError('租户 id 只能用小写字母、数字、下划线和连字符，1–64 位', { code: 'invalid_id' })
  }
  if (db.prepare('SELECT 1 FROM tenant WHERE id = ?').get(tenantId)) {
    throw new TenantError(`租户 ${tenantId} 已存在`, { status: 409, code: 'already_exists' })
  }

  const key = generateKey()
  db.prepare(`
    INSERT INTO tenant
      (id, name, key_hash, enabled, daily_credit, monthly_credit,
       daily_tokens, monthly_tokens, allowed_models, created_at)
    VALUES (?,?,?,1,?,?,?,?,?,?)
  `).run(
    tenantId,
    String(name ?? tenantId),
    hashKey(key),
    nullableNumber(dailyCredit),
    nullableNumber(monthlyCredit),
    nullableNumber(dailyTokens),
    nullableNumber(monthlyTokens),
    serializeAllowedModels(allowedModels),
    Date.now(),
  )
  return { tenant: getTenant(db, tenantId), key }
}

/** `null`/`undefined`/空串 → null（不限）；否则转数字。非法值直接报错，别静默存 NaN。 */
function nullableNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) {
    throw new TenantError(`配额必须是非负数：收到 ${JSON.stringify(value)}`, { code: 'invalid_quota' })
  }
  return num
}

/** 轮换 key。返回新明文一次。 */
export function rotateKey(db, id) {
  const tenant = getTenant(db, id)
  if (tenant === null) throw new TenantError('租户不存在', { status: 404, code: 'not_found' })
  const key = generateKey()
  db.prepare('UPDATE tenant SET key_hash = ? WHERE id = ?').run(hashKey(key), String(id))
  return { tenant: getTenant(db, id), key }
}

export function setTenantEnabled(db, id, enabled) {
  const changed = db.prepare('UPDATE tenant SET enabled = ? WHERE id = ?')
    .run(enabled ? 1 : 0, String(id)).changes
  if (changed === 0) throw new TenantError('租户不存在', { status: 404, code: 'not_found' })
  return getTenant(db, id)
}

export function updateTenant(db, id, patch = {}) {
  const tenant = getTenant(db, id)
  if (tenant === null) throw new TenantError('租户不存在', { status: 404, code: 'not_found' })

  const sets = []
  const params = []
  if (patch.name !== undefined) { sets.push('name = ?'); params.push(String(patch.name)) }
  if (patch.dailyCredit !== undefined) { sets.push('daily_credit = ?'); params.push(nullableNumber(patch.dailyCredit)) }
  if (patch.monthlyCredit !== undefined) { sets.push('monthly_credit = ?'); params.push(nullableNumber(patch.monthlyCredit)) }
  if (patch.dailyTokens !== undefined) { sets.push('daily_tokens = ?'); params.push(nullableNumber(patch.dailyTokens)) }
  if (patch.monthlyTokens !== undefined) { sets.push('monthly_tokens = ?'); params.push(nullableNumber(patch.monthlyTokens)) }
  if (patch.allowedModels !== undefined) {
    sets.push('allowed_models = ?')
    params.push(serializeAllowedModels(patch.allowedModels))
  }
  if (sets.length === 0) return tenant

  params.push(String(id))
  db.prepare(`UPDATE tenant SET ${sets.join(', ')} WHERE id = ?`).run(...params)
  return getTenant(db, id)
}

/**
 * 删除租户。
 *
 * ⚠️ 必须同时清掉它的 `tenant_day` 与 `usage` 行。否则用同一个 id 重建时，
 * 新租户会**继承旧租户的已用额度**——配额没花就被判超限，且没有任何界面能看出原因。
 * （这是实测发现的缺陷：删掉用过 0.8 credit 的租户，重建后立刻显示已用 0.8。）
 *
 * 保留 usage 明细会让「已删除租户」的流水继续可查，这在审计上也有误导。
 * 若将来需要审计留痕，应改为软删除（标记 deleted_at）而不是保留孤儿行。
 */
export function deleteTenant(db, id) {
  if (String(id) === DEFAULT_TENANT_ID) {
    throw new TenantError('默认租户不能删除（删了旧 accessKey 会立刻失效）', { code: 'protected' })
  }
  const tenantId = String(id)
  const exists = db.prepare('SELECT 1 FROM tenant WHERE id = ?').get(tenantId)
  if (exists === undefined) throw new TenantError('租户不存在', { status: 404, code: 'not_found' })

  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM tenant_day WHERE tenant_id = ?').run(tenantId)
    db.prepare('DELETE FROM usage WHERE tenant_id = ?').run(tenantId)
    db.prepare('DELETE FROM tenant WHERE id = ?').run(tenantId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return true
}

/**
 * 用请求带来的 key 换租户。
 *
 * 返回 null 表示这个 key 不认识——调用方应回 401，且**不记 usage**
 * （还不知道是哪个租户，记了没法归属）。
 */
export function resolveByKey(db, presentedKey) {
  const key = String(presentedKey ?? '')
  if (key === '') return null
  const row = db.prepare('SELECT * FROM tenant WHERE key_hash = ?').get(hashKey(key))
  if (row === undefined) return null

  // 顺手更新最后使用时间，供管理台看「谁还活着」。
  const now = Date.now()
  db.prepare('UPDATE tenant SET last_used_at = ? WHERE id = ?').run(now, String(row.id))
  return { ...toPublic(row), lastUsedAt: now }
}

/** 模型是否在该租户的白名单内。`allowedModels === null` 表示不限。 */
export function checkModelAllowed(tenant, model) {
  if (tenant === null) return false
  const allowed = tenant.allowedModels
  if (allowed === null) return true

  const target = String(model)

  if (Array.isArray(allowed)) {
    // 旧格式：扁平列表，对所有渠道生效。`*` 表示全放行。
    if (allowed.includes('*')) return true
    return allowed.includes(target)
  }

  if (typeof allowed === 'object') {
    // 新格式：按渠道分组的对象。任一渠道放行即可——
    // 模型归属哪个渠道在上层已按模型目录确定，这里只判断"有没有被允许"。
    for (const models of Object.values(allowed)) {
      if (!Array.isArray(models)) continue
      if (models.includes('*')) return true
      if (models.includes(target)) return true
    }
    return false
  }

  return false
}

/**
 * 把白名单归一化成按渠道分组的结构（只读用途，不改库）。
 *
 * 给 UI 与 API 用，让前端不用关心库里存的是哪种格式。
 * 旧格式归一成 `{ '*': [...] }`。
 */
export function normalizeAllowedModels(allowedModels) {
  if (allowedModels === null) return null
  if (Array.isArray(allowedModels)) return { '*': allowedModels.map(String) }
  if (typeof allowedModels === 'object') {
    const out = {}
    for (const [channel, models] of Object.entries(allowedModels)) {
      if (Array.isArray(models)) out[channel] = models.map(String)
    }
    return out
  }
  return null
}

/**
 * 把白名单序列化成库里存的字符串。
 *
 * 一律写成**按渠道分组**的结构。空列表一律存 null（表示不限），
 * 避免"空数组"与"不限"两种语义在库里混淆。
 */
function serializeAllowedModels(value) {
  if (value === null || value === undefined) return null

  if (Array.isArray(value)) {
    const list = value.map(String).filter(s => s !== '')
    return list.length === 0 ? null : JSON.stringify({ '*': list })
  }

  if (typeof value === 'object') {
    const out = {}
    let total = 0
    for (const [channel, models] of Object.entries(value)) {
      if (!Array.isArray(models)) continue
      const list = models.map(String).filter(s => s !== '')
      if (list.length === 0) continue
      out[String(channel)] = list
      total += list.length
    }
    return total === 0 ? null : JSON.stringify(out)
  }

  return null
}

/**
 * 配额检查（双口径：credit 与 tokens）。
 *
 * 顺序：停用 → credit → tokens。credit 优先是因为「钱比量重要」：
 * 两项都超时先让用户知道花钱超了。
 *
 * tokens 口径是 prompt+completion，不含缓存命中（详见 usage.js recordUsage）。
 *
 * 返回 `{ ok, code, resetAt, used, limit }`，不抛异常——调用方拿到结果自己决定。
 * 状态码映射（用户选择：tokens 超限用 402，语义比 429 更准）：
 *   credit 超限 → 429 quota_exceeded
 *   tokens 超限 → 402 token_quota_exceeded
 */
export function checkQuota(db, tenant, now = Date.now()) {
  if (tenant === null) {
    return { ok: false, code: 'invalid_key', resetAt: null }
  }
  if (tenant.enabled !== true) {
    return { ok: false, code: 'tenant_disabled', resetAt: null }
  }

  const spend = getTenantSpend(db, tenant.id, now)

  // ── credit 口径 ──
  if (tenant.dailyCredit !== null && spend.todayCredit >= tenant.dailyCredit) {
    return {
      ok: false,
      code: 'quota_exceeded',
      metric: 'credit',
      scope: 'daily',
      used: spend.todayCredit,
      limit: tenant.dailyCredit,
      resetAt: nextDayStartMs(now),
    }
  }
  if (tenant.monthlyCredit !== null && spend.monthCredit >= tenant.monthlyCredit) {
    return {
      ok: false,
      code: 'quota_exceeded',
      metric: 'credit',
      scope: 'monthly',
      used: spend.monthCredit,
      limit: tenant.monthlyCredit,
      resetAt: nextMonthStartMs(now),
    }
  }

  // ── tokens 口径 ──
  if (tenant.dailyTokens !== null && spend.todayTokens >= tenant.dailyTokens) {
    return {
      ok: false,
      code: 'token_quota_exceeded',
      metric: 'tokens',
      scope: 'daily',
      used: spend.todayTokens,
      limit: tenant.dailyTokens,
      resetAt: nextDayStartMs(now),
    }
  }
  if (tenant.monthlyTokens !== null && spend.monthTokens >= tenant.monthlyTokens) {
    return {
      ok: false,
      code: 'token_quota_exceeded',
      metric: 'tokens',
      scope: 'monthly',
      used: spend.monthTokens,
      limit: tenant.monthlyTokens,
      resetAt: nextMonthStartMs(now),
    }
  }

  return {
    ok: true,
    used: {
      todayCredit: spend.todayCredit,
      monthCredit: spend.monthCredit,
      todayTokens: spend.todayTokens,
      monthTokens: spend.monthTokens,
    },
    limit: {
      dailyCredit: tenant.dailyCredit,
      monthlyCredit: tenant.monthlyCredit,
      dailyTokens: tenant.dailyTokens,
      monthlyTokens: tenant.monthlyTokens,
    },
  }
}

/**
 * 确保默认租户存在。
 *
 * 启动时调用。若库里还没有任何租户，用现有的 `accessKey` 建默认租户，
 * 这样已接入的调用方一行都不用改（spec I2）。
 */
export function ensureDefaultTenant(db, existingAccessKey) {
  const existing = db.prepare('SELECT * FROM tenant WHERE id = ?').get(DEFAULT_TENANT_ID)
  if (existing !== undefined) return { created: false, tenant: toPublic(existing) }

  db.prepare(`
    INSERT INTO tenant (id, name, key_hash, enabled, daily_credit, monthly_credit, allowed_models, created_at)
    VALUES (?,?,?,1,NULL,NULL,NULL,?)
  `).run(DEFAULT_TENANT_ID, '默认租户', hashKey(existingAccessKey), Date.now())

  return { created: true, tenant: getTenant(db, DEFAULT_TENANT_ID) }
}
