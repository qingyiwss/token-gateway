/**
 * 031：渠道参数的单一真源。
 *
 * 参数页、/admin/api/settings/channels、config.js 的默认值必须来自同一张表，
 * 否则「页面上写的 500」和「实际生效的 1000」会各说各话。表里只放**可在线调整**
 * 的项；`buddyRampUpMs`（风控恢复降速）与 `*RestrictedPauseMs`（冷却）不进页面。
 */

const MS = { unit: 'ms', min: 0, max: 24 * 3600 * 1000 }
const COUNT = { unit: '次', min: 0, max: 10_000 }
const POINTS = { unit: '积分', min: 0, max: 1_000_000 }

/** 渠道 → 参数项。`env` 用于判断来源（env 优先于配置文件）。 */
export const CHANNEL_SETTINGS = [
  {
    id: 'buddy',
    label: 'buddy',
    note: '积分按包到期消耗；每消耗满「重评步长」重新按最早到期选号。',
    items: [
      { key: 'buddyMaxConcurrency', env: 'CBG_BUDDY_MAX_CONCURRENCY', label: '单号并发上限', ...COUNT, fallback: 5, note: '0 = 不限' },
      { key: 'buddyQueueTimeoutMs', env: 'CBG_BUDDY_QUEUE_TIMEOUT_MS', label: '排队超时', ...MS, fallback: 30_000, note: '满载等待多久后放弃' },
      { key: 'buddyMinIntervalMs', env: 'CBG_BUDDY_MIN_INTERVAL_MS', label: '最小请求间隔', ...MS, fallback: 500, note: '同一账号两次请求的最短间隔' },
      { key: 'buddyHourlyLimit', env: 'CBG_BUDDY_HOURLY_LIMIT', label: '每小时上限', ...COUNT, fallback: 0, note: '0 = 关闭' },
      { key: 'buddySpendStep', env: 'CBG_BUDDY_SPEND_STEP', label: '重评步长', ...POINTS, fallback: 100, note: '累计消耗满这个数才重新选号' },
    ],
  },
  {
    id: 'raccoon',
    label: '商汤',
    note: '积分每天发放、7 天作废；重评时按台账里最早到期的批次选号。',
    items: [
      { key: 'raccoonMaxConcurrency', env: 'CBG_RACCOON_MAX_CONCURRENCY', label: '单号并发上限', ...COUNT, fallback: 3, note: '0 = 不限' },
      { key: 'raccoonQueueTimeoutMs', env: 'CBG_RACCOON_QUEUE_TIMEOUT_MS', label: '排队超时', ...MS, fallback: 30_000 },
      { key: 'raccoonMinIntervalMs', env: 'CBG_RACCOON_MIN_INTERVAL_MS', label: '最小请求间隔', ...MS, fallback: 1_000 },
      { key: 'raccoonHourlyLimit', env: 'CBG_RACCOON_HOURLY_LIMIT', label: '每小时上限', ...COUNT, fallback: 0, note: '0 = 关闭' },
      { key: 'raccoonSpendStep', env: 'CBG_RACCOON_SPEND_STEP', label: '重评步长', ...POINTS, fallback: 300 },
      { key: 'raccoonLedgerTime', env: null, label: '台账采集时刻', unit: '时刻', fallback: '08:00', note: '每天几点采集当日发放批次（HH:MM）' },
    ],
  },
]

const LEDGER_TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/

/**
 * 判断某个键的来源：env > 配置文件 > 默认。
 *
 * 配置文件里「值和默认值一样」时算默认：Config 首次启动会把整份归一化配置写回文件，
 * 于是每个键都"存在于文件里"，全报 config 就等于什么都没说。
 */
function sourceOf(item, stored) {
  if (item.env !== null && process.env[item.env] !== undefined && process.env[item.env] !== '') return 'env'
  if (item.key === 'raccoonLedgerTime') {
    const hour = stored?.raccoonLedgerHour
    const minute = stored?.raccoonLedgerMinute
    if (hour === undefined && minute === undefined) return 'default'
    return Number(hour ?? 8) === 8 && Number(minute ?? 0) === 0 ? 'default' : 'config'
  }
  if (stored?.[item.key] === undefined) return 'default'
  return stored[item.key] === item.fallback ? 'default' : 'config'
}

/** 读取快照（供 GET；也用于 POST 后回显）。 */
export async function readChannelSettings(config) {
  const settings = await config.load()
  const stored = typeof config.stored === 'function' ? await config.stored().catch(() => ({})) : {}
  return {
    channels: CHANNEL_SETTINGS.map(channel => ({
      id: channel.id,
      label: channel.label,
      note: channel.note,
      items: channel.items.map(item => ({
        key: item.key,
        label: item.label,
        unit: item.unit,
        note: item.note ?? '',
        default: item.fallback,
        source: sourceOf(item, stored),
        value: item.key === 'raccoonLedgerTime'
          ? `${String(settings.raccoonLedgerHour ?? 8).padStart(2, '0')}:${String(settings.raccoonLedgerMinute ?? 0).padStart(2, '0')}`
          : Number(settings[item.key] ?? item.fallback),
      })),
    })),
  }
}

const BY_KEY = new Map(
  CHANNEL_SETTINGS.flatMap(channel => channel.items.map(item => [item.key, item])),
)

/**
 * 校验并落盘。
 * 全部通过才写——任何一项不合法都返回 { ok:false, errors }，一个键都不落盘。
 * @returns {{ok:true, snapshot:object}|{ok:false, errors:string[]}}
 */
export async function applyChannelSettings(config, values) {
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
    if (item.key === 'raccoonLedgerTime') {
      const text = String(raw ?? '').trim()
      const match = LEDGER_TIME.exec(text)
      if (match === null) {
        errors.push(`${item.label}：需要 HH:MM 格式`)
        continue
      }
      patch.raccoonLedgerHour = Number(match[1])
      patch.raccoonLedgerMinute = Number(match[2])
      continue
    }
    // 只接受数字或非空数字字符串：Number('') === 0、Number([5]) === 5，
    // 放过去就会把「清空输入框」静默存成 0（并发 0 = 不限、间隔 0 = 关掉限速）。
    const numeric = typeof raw === 'number'
      ? raw
      : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
    const value = numeric
    if (!Number.isInteger(value)) {
      errors.push(`${item.label}：必须是整数`)
      continue
    }
    if (value < item.min || value > item.max) {
      errors.push(`${item.label}：取值需在 ${item.min}–${item.max} 之间`)
      continue
    }
    patch[key] = value
  }
  if (errors.length > 0) return { ok: false, errors }
  if (Object.keys(patch).length === 0) return { ok: false, errors: ['没有要保存的参数'] }
  await config.patch(patch)
  return { ok: true, snapshot: await readChannelSettings(config) }
}
