/**
 * 030：商汤每日积分批次台账。
 *
 * 目的只有一个：知道每个账号「手里最快要作废的那批积分什么时候过期」，
 * 好让选号把请求先送去做废风险最高的账号（`#nextShiftHolder` 的排序键）。
 *
 * 与 `ShiftStore` 的两处刻意差异：
 * - 读是**同步**的：选号路径不允许 await（占位必须先于 await 完成，见 AGENTS.md）。
 * - 读失败（缺失/损坏/权限）一律当空台账、不抛：台账只是排序辅助，坏一天不影响正确性，
 *   不值得为它让请求失败。`ShiftStore` 则严格按 ENOENT 与非 ENOENT 区分。
 *
 * 结构：{ accounts: { [accountId]: { lots: [{ grantAt, expireAt, points }], updatedAt } } }
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { billItems } from './claim/raccoon.js'

const FILE_MODE = 0o600
export const LEDGER_FILE = 'raccoon-ledger.json'

/** 每账号最多留多少个批次：50 条账单最多 50 个 daily_grant，留 60 有余量。 */
const MAX_LOTS = 60
/** 过期批次留一天再裁掉，方便排查「昨天为什么换了号」。 */
const RETAIN_MS = 24 * 3600 * 1000
/** 7 天有效期是商汤每日积分的上限（口径见 `billItems` 里 expiring 字段的注释）。 */
const EXPIRING_WINDOW_MS = 7 * 24 * 3600 * 1000

/**
 * 把时间字段归一成毫秒：上游用过 ISO 字符串，也可能回秒级时间戳。
 * 解析不出来返回 null（调用方跳过该条）。
 */
function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e11 ? Math.round(value) : Math.round(value * 1000)
  }
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) return toMs(numeric)
  }
  return null
}

/**
 * 从账单响应里抽出每日积分批次。
 *
 * 只认 `biz_type === 'daily_grant'`：其它入账（monthly_grant / reward / topup）是否有到期字段
 * 未取证，见 spec 的未验证假设——宁可少记，不可乱排。
 */
export function grantLotsFromBills(body, now = Date.now()) {
  const lots = []
  for (const item of billItems(body)) {
    if (item === null || typeof item !== 'object') continue
    if (item.biz_type !== 'daily_grant') continue
    const grantAt = toMs(item.grant_at)
    const expireAt = toMs(item.expire_at)
    const points = Math.abs(Number(item.points ?? 0)) || 0
    if (grantAt === null || expireAt === null || points <= 0) continue
    if (expireAt <= now - RETAIN_MS) continue
    lots.push({ grantAt, expireAt, points })
  }
  return lots
}

/**
 * 台账摘要：最近到期时刻（已过期的不算）与仍在有效期内的积分总数。
 *
 * 033：传入 `remainingDaily`（余额接口的 `daily_points`，= 每日发放积分剩余总额）时，
 * 按 `expireAt` 升序（同到期按 `grantAt` 升序）FIFO 扣掉已消耗的部分，只统计还有剩余的批次。
 * 拿不到余额（null/非有限/负数）或大于批次总和时不扣减，退回旧口径。
 */
function summarize(lots, now, remainingDaily = null) {
  const active = lots.filter(lot => lot.expireAt > now)
  const deduct =
    typeof remainingDaily === 'number' && Number.isFinite(remainingDaily) && remainingDaily >= 0
  let consumed = 0
  if (deduct) {
    const total = active.reduce((sum, lot) => sum + lot.points, 0)
    consumed = Math.max(0, total - remainingDaily)
  }
  const ordered = deduct
    ? [...active].sort((a, b) => a.expireAt - b.expireAt || a.grantAt - b.grantAt)
    : active
  let nextExpireAt = null
  let expiringPoints = 0
  let activeLots = 0
  for (const lot of ordered) {
    const remaining = deduct ? Math.max(0, lot.points - consumed) : lot.points
    if (deduct) consumed = Math.max(0, consumed - lot.points)
    if (remaining <= 0) continue
    activeLots += 1
    if (nextExpireAt === null || lot.expireAt < nextExpireAt) nextExpireAt = lot.expireAt
    if (lot.expireAt <= now + EXPIRING_WINDOW_MS) expiringPoints += remaining
  }
  return { nextExpireAt, expiringPoints, activeLots }
}

export class RaccoonLedgerStore {
  #file
  #cache = null
  #queue = Promise.resolve()

  constructor(dataDir) {
    this.#file = path.join(dataDir, LEDGER_FILE)
  }

  /** 同步读一次文件（缺失/损坏都当空）。只读一次，之后用内存副本。 */
  #ensure() {
    if (this.#cache !== null) return this.#cache
    try {
      const parsed = JSON.parse(fsSync.readFileSync(this.#file, 'utf8'))
      const accounts = parsed?.accounts
      this.#cache = typeof accounts === 'object' && accounts !== null ? accounts : {}
    } catch {
      this.#cache = {}
    }
    return this.#cache
  }

  /** 某账号的台账摘要（同步，选号路径用）。remainingDaily 见 summarize。 */
  read(accountId, now = Date.now(), remainingDaily = null) {
    const entry = this.#ensure()[String(accountId)]
    const lots = Array.isArray(entry?.lots) ? entry.lots : []
    return { lots, ...summarize(lots, now, remainingDaily) }
  }

  /**
   * 合并一批新批次（按 `grantAt` 幂等），裁掉早于一天前过期的，落盘。
   * 返回本次新增/更新的批次数量与合并后的总数。
   */
  async record(accountId, lots, now = Date.now()) {
    const id = String(accountId)
    const run = async () => {
      const current = this.#ensure()
      const merged = new Map()
      for (const lot of Array.isArray(current[id]?.lots) ? current[id].lots : []) {
        merged.set(Number(lot.grantAt), { grantAt: Number(lot.grantAt), expireAt: Number(lot.expireAt), points: Number(lot.points) || 0 })
      }
      let added = 0
      for (const lot of Array.isArray(lots) ? lots : []) {
        const existing = merged.get(lot.grantAt)
        // 同一批次上游可能延长有效期（daily_grant 有 extended 情形），以新值为准。
        if (existing === undefined || existing.expireAt !== lot.expireAt || existing.points !== lot.points) added += 1
        merged.set(lot.grantAt, { grantAt: lot.grantAt, expireAt: lot.expireAt, points: lot.points })
      }
      const kept = [...merged.values()]
        .filter(lot => lot.expireAt > now - RETAIN_MS)
        .sort((a, b) => a.grantAt - b.grantAt)
        .slice(-MAX_LOTS)
      const draft = { ...current, [id]: { lots: kept, updatedAt: now } }
      await this.#persist(draft)
      return { added, total: kept.length }
    }
    const chained = this.#queue.then(run, run)
    this.#queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  async #persist(draft) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, `${JSON.stringify({ accounts: draft }, null, 2)}\n`, { mode: FILE_MODE })
    await fs.rename(temporary, this.#file)
    await fs.chmod(this.#file, FILE_MODE).catch(() => {})
    this.#cache = draft
  }

}
