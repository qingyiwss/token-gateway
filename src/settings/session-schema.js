/** 044：会话粘性路由参数与默认值（/admin/api/settings/session、config.js、SessionAffinity 共用）。 */

export const SESSION_DEFAULTS = Object.freeze({
  sessionActiveMs: 5 * 60 * 1000,
  sessionTtlMs: 30 * 60 * 1000,
  sessionMaxSpend: 0,
  sessionMaxRequests: 0,
})

export const SESSION_SETTINGS = {
  id: 'session',
  label: '会话粘性路由',
  note: '纯内存：重启清零。活跃窗内多会话错峰占槽；粘性期回来自动粘回原账号/渠道。',
  items: [
    { key: 'sessionActiveMs', env: 'CBG_SESSION_ACTIVE_MS', label: '活跃占槽窗口', unit: 'ms', min: 0, max: 24 * 3600 * 1000, fallback: SESSION_DEFAULTS.sessionActiveMs, note: '最近多久内有请求的会话视为活跃，新会话会避开其占用账号' },
    { key: 'sessionTtlMs', env: 'CBG_SESSION_TTL_MS', label: '会话粘性时长', unit: 'ms', min: 0, max: 24 * 3600 * 1000, fallback: SESSION_DEFAULTS.sessionTtlMs, note: '多久内回来的老会话仍优先粘回原账号/渠道' },
    { key: 'sessionMaxSpend', env: 'CBG_SESSION_MAX_SPEND', label: '单会话积分上限', unit: '积分', min: 0, max: 1_000_000, fallback: SESSION_DEFAULTS.sessionMaxSpend, note: '0 = 不限；达到后自动解绑换号并重置计数' },
    { key: 'sessionMaxRequests', env: 'CBG_SESSION_MAX_REQUESTS', label: '单会话请求上限', unit: '轮', min: 0, max: 100_000, fallback: SESSION_DEFAULTS.sessionMaxRequests, note: '0 = 不限；达到后自动解绑换号并重置计数' },
  ],
}

const BY_KEY = new Map(SESSION_SETTINGS.items.map(item => [item.key, item]))

function sourceOf(item, stored) {
  const envValue = item.env !== null ? process.env[item.env] : undefined
  if (envValue !== undefined && envValue !== '' && Number.isFinite(Number(envValue)) && Number(envValue) >= 0) return 'env'
  const storedValue = stored?.[item.key]
  if (storedValue === undefined || storedValue === null || storedValue === '' || !Number.isFinite(Number(storedValue)) || Number(storedValue) < 0) return 'default'
  return Number(storedValue) === item.fallback ? 'default' : 'config'
}

export async function readSessionSettings(config) {
  const settings = await config.load()
  const stored = typeof config.stored === 'function' ? await config.stored().catch(() => ({})) : {}
  return {
    id: SESSION_SETTINGS.id,
    label: SESSION_SETTINGS.label,
    note: SESSION_SETTINGS.note,
    items: SESSION_SETTINGS.items.map(item => ({
      key: item.key,
      label: item.label,
      unit: item.unit,
      note: item.note ?? '',
      default: item.fallback,
      source: sourceOf(item, stored),
      value: Number(settings[item.key] ?? item.fallback),
    })),
  }
}

export async function applySessionSettings(config, values) {
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, errors: ['请求体必须是 { values: { 键: 值 } }'] }
  }
  const errors = []
  const patch = {}
  for (const [key, raw] of Object.entries(values)) {
    const item = BY_KEY.get(key)
    if (item === undefined) {
      errors.push(`未知参数：${key}`)
      continue
    }
    const numeric = typeof raw === 'number'
      ? raw
      : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
    if (!Number.isInteger(numeric)) {
      errors.push(`${item.label}：必须是整数`)
      continue
    }
    if (numeric < item.min || numeric > item.max) {
      errors.push(`${item.label}：取值需在 ${item.min}–${item.max} 之间`)
      continue
    }
    patch[key] = numeric
  }
  if (errors.length > 0) return { ok: false, errors }
  if (Object.keys(patch).length === 0) return { ok: false, errors: ['没有要保存的参数'] }
  await config.patch(patch)
  return { ok: true, snapshot: await readSessionSettings(config) }
}
