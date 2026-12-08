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
    allowedModels: parseAllowedModels(row.allowed_models),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  }
}

function parseAllowedModels(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const parsed = JSON.parse(String(raw))
    return Array.isArray(parsed) ? parsed.map(String) : null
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
export function createTenant(db, { id, name, dailyCredit = null, monthlyCredit = null, allowedModels = null }) {
  const tenantId = String(id ?? '').trim()
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenantId)) {
    throw new TenantError('租户 id 只能用小写字母、数字、下划线和连字符，1–64 位', { code: 'invalid_id' })
  }
  if (db.prepare('SELECT 1 FROM tenant WHERE id = ?').get(tenantId)) {
    throw new TenantError(`租户 ${tenantId} 已存在`, { status: 409, code: 'already_exists' })
  }

  const key = generateKey()
  db.prepare(`
    INSERT INTO tenant (id, name, key_hash, enabled, daily_credit, monthly_credit, allowed_models, created_at)
    VALUES (?,?,?,1,?,?,?,?)
  `).run(
    tenantId,
    String(name ?? tenantId),
    hashKey(key),
    dailyCredit === null ? null : Number(dailyCredit),
    monthlyCredit === null ? null : Number(monthlyCredit),
    Array.isArray(allowedModels) && allowedModels.length > 0 ? JSON.stringify(allowedModels.map(String)) : null,
    Date.now(),
  )
  return { tenant: getTenant(db, tenantId), key }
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
  if (patch.dailyCredit !== undefined) {
    sets.push('daily_credit = ?')
    params.push(patch.dailyCredit === null ? null : Number(patch.dailyCredit))
  }
  if (patch.monthlyCredit !== undefined) {
    sets.push('monthly_credit = ?')
    params.push(patch.monthlyCredit === null ? null : Number(patch.monthlyCredit))
  }
  if (patch.allowedModels !== undefined) {
    sets.push('allowed_models = ?')
    params.push(
      Array.isArray(patch.allowedModels) && patch.allowedModels.length > 0
        ? JSON.stringify(patch.allowedModels.map(String))
        : null,
    )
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
  return allowed.includes(String(model))
}

/**
 * 配额检查。
 *
 * 顺序很重要：**先白名单，后配额**（见 spec R1.6）。越权请求不该消耗额度，
 * 也不该让租户误以为额度被用了。
 *
 * 返回 `{ ok, code, resetAt, used, limit }`，不抛异常——调用方拿到结果自己决定。
 */
export function checkQuota(db, tenant, now = Date.now()) {
  if (tenant === null) {
    return { ok: false, code: 'invalid_key', resetAt: null }
  }
  if (tenant.enabled !== true) {
    return { ok: false, code: 'tenant_disabled', resetAt: null }
  }

  const spend = getTenantSpend(db, tenant.id, now)

  if (tenant.dailyCredit !== null && spend.todayCredit >= tenant.dailyCredit) {
    return {
      ok: false,
      code: 'quota_exceeded',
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
      scope: 'monthly',
      used: spend.monthCredit,
      limit: tenant.monthlyCredit,
      resetAt: nextMonthStartMs(now),
    }
  }
  return {
    ok: true,
    used: { today: spend.todayCredit, month: spend.monthCredit },
    limit: { daily: tenant.dailyCredit, monthly: tenant.monthlyCredit },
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
