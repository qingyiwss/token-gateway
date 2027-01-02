/**
 * 积分包 T-2 天到期企微主动提醒。
 *
 * 零新增上游请求：只读本机缓存（buddy 余额缓存、商汤每日批次台账）与账号池快照。
 * 每天最多推送一次（按北京时间日键去重，重启不重复），单条企微消息汇总所有临期账号。
 */

import fs from 'node:fs/promises'
import { atomicWriteFile } from './shared/atomic-write.js'
import { notifyWebhook } from './breaker.js'

/** T-2 天提醒窗口。 */
export const EXPIRY_ALERT_WINDOW_MS = 2 * 86400 * 1000

const FILE_MODE = 0o600
const BEIJING_OFFSET_MS = 8 * 3600000
const BEIJING_TIME_ZONE = 'Asia/Shanghai'

const PROVIDER_LABELS = {
  buddy: 'buddy',
  raccoon: '商汤',
}

const beijingFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: BEIJING_TIME_ZONE,
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

/** 北京时间日期键 YYYY-MM-DD。 */
export function beijingDayKey(now = Date.now()) {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

/** 北京时间可读时间 YYYY-MM-DD HH:mm:ss，显式带 timeZone: 'Asia/Shanghai'。 */
export function formatBeijingTime(ms) {
  const parts = beijingFormatter.formatToParts(new Date(ms))
  const pick = type => parts.find(part => part.type === type)?.value ?? ''
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}:${pick('second')}`
}

function providerLabel(provider) {
  const id = String(provider ?? 'buddy')
  return PROVIDER_LABELS[id] ?? id
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return null
  try {
    return fn(...args) ?? null
  } catch {
    return null
  }
}

/**
 * 收集未来 windowMs 内到期（且尚未过期）的启用账号。
 *
 * 口径与 src/ui/overview.js 一致：商汤优先看台账（nextExpireAt/expiringPoints），
 * 否则看余额包（balance.nextExpireAt/expiring）。
 */
export function collectExpiringAccounts({
  accounts,
  getBalance = () => null,
  getLedger = () => null,
  now = Date.now(),
  windowMs = EXPIRY_ALERT_WINDOW_MS,
}) {
  const list = Array.isArray(accounts) ? accounts : []
  const limit = now + windowMs
  const items = []
  for (const account of list) {
    if (account === null || typeof account !== 'object') continue
    if (account.enabled === false) continue
    const id = account.id
    if (id === undefined || id === null) continue
    const ledger = safeCall(getLedger, id, now)
    const ledgerAt = Number(ledger?.nextExpireAt ?? 0)
    let expireAt
    let rawPoints
    if (ledgerAt > 0) {
      expireAt = ledgerAt
      rawPoints = ledger?.expiringPoints
    } else {
      const balance = safeCall(getBalance, id, now)
      expireAt = Number(balance?.nextExpireAt ?? 0)
      rawPoints = balance?.expiring
    }
    if (!(expireAt > now) || expireAt > limit) continue
    const points = Number(rawPoints)
    items.push({
      id,
      nickname: account.nickname ?? id,
      provider: String(account.provider ?? 'buddy'),
      expireAt,
      points: Number.isFinite(points) ? points : 0,
    })
  }
  items.sort((a, b) => a.expireAt - b.expireAt)
  return items
}

async function readState(file) {
  try {
    const text = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw error
  }
}

/**
 * 创建到期提醒执行器。
 *
 * 只使用缓存读取余额/台账，不发起任何上游请求：
 * - buddy：pool.cachedBalance(id)（不存在时返回 null，不发请求）
 * - 商汤：ledger.summary(id, now)，兼容 ledger.read(id, now) / pool.ledgerSummary(id, now)
 */
export function createExpiryAlertRunner({
  store,
  pool,
  ledger,
  config,
  file,
  notify = notifyWebhook,
  log = () => {},
}) {
  const getBalance = (id, now) => {
    if (typeof pool?.cachedBalance === 'function') return safeCall(pool.cachedBalance.bind(pool), id, now)
    return null
  }

  const getLedger = (id, now) => {
    if (typeof ledger?.summary === 'function') return safeCall(ledger.summary.bind(ledger), id, now)
    if (typeof ledger?.read === 'function') return safeCall(ledger.read.bind(ledger), id, now)
    if (typeof pool?.ledgerSummary === 'function') return safeCall(pool.ledgerSummary.bind(pool), id, now)
    return null
  }

  return {
    async run(now = Date.now()) {
      const dayKey = beijingDayKey(now)
      const previous = await readState(file)
      if (previous.lastSentDay === dayKey) {
        return { skipped: 'already-sent', count: 0 }
      }

      const state = await store.read()
      const items = collectExpiringAccounts({
        accounts: Array.isArray(state?.accounts) ? state.accounts : [],
        getBalance,
        getLedger,
        now,
      })
      if (items.length === 0) {
        return { skipped: 'none', count: 0 }
      }

      const settings = await config.load().catch(() => ({}))
      const webhookUrl = settings?.wecomWebhookUrl
      if (typeof webhookUrl !== 'string' || webhookUrl === '') {
        return { skipped: 'no-webhook', count: items.length }
      }

      const lines = []
      for (const item of items) {
        lines.push(
          `**账号**：${item.nickname}（${providerLabel(item.provider)}）`,
          `**剩余积分**：${item.points}`,
          `**到期时间**：${formatBeijingTime(item.expireAt)}（北京时间）`,
        )
      }
      lines.push('**操作**：打开管理台 → 总览 / 账号池')

      const sent = await notify(webhookUrl, {
        title: '积分包即将到期（2 天内）',
        lines,
      })
      if (sent === false) {
        log(`[expiry-alert] 企微推送失败，本次不记已发送（${items.length} 个账号）`)
        return { skipped: 'notify-failed', count: items.length }
      }

      await atomicWriteFile(
        file,
        `${JSON.stringify({ lastSentDay: dayKey, lastSentAt: now, count: items.length }, null, 2)}\n`,
        { mode: FILE_MODE },
      )
      log(`[expiry-alert] 已推送 ${items.length} 个临期积分包账号（${dayKey}）`)
      return { skipped: null, count: items.length, dayKey }
    },
  }
}