/**
 * 030：商汤每日积分批次台账。全部离线。
 * - grantLotsFromBills：只认 daily_grant、支持 ISO / 秒 / 毫秒、跳过无效条目
 * - RaccoonLedgerStore：按 grantAt 幂等、过期裁剪、损坏→空台账、摘要口径
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RaccoonLedgerStore, LEDGER_FILE, grantLotsFromBills } from '../src/raccoon-ledger.js'

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-030-'))
}

const DAY = 24 * 3600 * 1000

test('030 R1：只认 daily_grant，其它入账不进台账', () => {
  const now = Date.parse('2026-12-22T10:00:00+08:00')
  const body = {
    code: 0,
    data: {
      items: [
        { biz_type: 'daily_grant', grant_at: '2026-12-22T08:00:00+08:00', expire_at: '2026-12-29T08:00:00+08:00', points: 300 },
        { biz_type: 'monthly_grant', grant_at: '2026-12-01T08:00:00+08:00', expire_at: '2026-12-31T08:00:00+08:00', points: 5000 },
        { biz_type: 'charge', grant_at: '2026-12-22T09:00:00+08:00', expire_at: '', points: -12 },
      ],
    },
  }
  const lots = grantLotsFromBills(body, now)
  assert.equal(lots.length, 1)
  assert.equal(lots[0].points, 300)
  assert.equal(lots[0].expireAt, Date.parse('2026-12-29T08:00:00+08:00'))
})

test('030 R1：时间戳兼容 ISO / 秒 / 毫秒，无效条目跳过', () => {
  const now = Date.parse('2026-12-22T10:00:00+08:00')
  const seconds = Math.floor(now / 1000)
  const body = {
    data: {
      items: [
        { biz_type: 'daily_grant', grant_at: seconds, expire_at: seconds + 7 * 86400, points: 300 },
        { biz_type: 'daily_grant', grant_at: seconds * 1000, expire_at: (seconds + 7 * 86400) * 1000, points: 300 },
        { biz_type: 'daily_grant', grant_at: '不是时间', expire_at: seconds + 7 * 86400, points: 300 },
        { biz_type: 'daily_grant', grant_at: seconds, expire_at: seconds + 86400, points: 0 },
      ],
    },
  }
  const lots = grantLotsFromBills(body, now)
  assert.equal(lots.length, 2, '秒与毫秒两种写法都收，无效时间/零积分不收')
  assert.equal(lots[0].grantAt, seconds * 1000)
  assert.equal(lots[1].grantAt, seconds * 1000)
})

test('030 R1：同一 grantAt 重复采集不会重复记账（幂等）', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.now()
    const lots = [{ grantAt: now - DAY, expireAt: now + 6 * DAY, points: 300 }]
    const first = await store.record('acc-1', lots, now)
    assert.deepEqual(first, { added: 1, total: 1 })
    const second = await store.record('acc-1', lots, now + 1000)
    assert.deepEqual(second, { added: 0, total: 1 }, '第二次采集同一批 → 新增 0')
    assert.ok(fs.existsSync(path.join(dir, LEDGER_FILE)))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R1：过期超过一天的批次被裁掉，账本不无限增长', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.now()
    await store.record('acc-1', [
      { grantAt: now - 10 * DAY, expireAt: now - 2 * DAY, points: 300 },   // 早过期一天以上 → 裁
      { grantAt: now - 2 * DAY, expireAt: now + 5 * DAY, points: 300 },    // 仍在期 → 留
    ], now)
    const summary = store.read('acc-1', now)
    assert.equal(summary.lots.length, 1)
    assert.equal(summary.nextExpireAt, now + 5 * DAY)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R2：台账损坏 / 缺失 → 空台账，不抛错', () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    assert.deepEqual(store.read('acc-1'), { lots: [], nextExpireAt: null, expiringPoints: 0, activeLots: 0 })
    fs.writeFileSync(path.join(dir, LEDGER_FILE), '{ 不是 json')
    const again = new RaccoonLedgerStore(dir)
    assert.deepEqual(again.read('acc-1'), { lots: [], nextExpireAt: null, expiringPoints: 0, activeLots: 0 })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R2：摘要取最近一批到期时刻，在期积分只算未过期的', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.now()
    await store.record('acc-1', [
      { grantAt: now - 3 * DAY, expireAt: now + 4 * DAY, points: 300 },
      { grantAt: now - 1 * DAY, expireAt: now + 6 * DAY, points: 200 },
    ], now)
    const summary = store.read('acc-1', now)
    assert.equal(summary.nextExpireAt, now + 4 * DAY)
    assert.equal(summary.expiringPoints, 500)
    // 过期那一刻之后：最近到期换成下一批
    const later = store.read('acc-1', now + 4 * DAY + 1000)
    assert.equal(later.nextExpireAt, now + 6 * DAY)
    assert.equal(later.expiringPoints, 200)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('033：余额 daily_points 不足批次总分时按到期升序 FIFO 扣减已消耗', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.parse('2026-12-23T18:00:00+08:00')
    // 6817 实例：4 批各 300，daily_points 剩 278 → 已耗 922 → 前三批扣完，第 4 批剩 278
    await store.record('acc-1', [
      { grantAt: now - 6 * DAY, expireAt: now + 1 * DAY, points: 300 },
      { grantAt: now - 5 * DAY, expireAt: now + 2 * DAY, points: 300 },
      { grantAt: now - 4 * DAY, expireAt: now + 3 * DAY, points: 300 },
      { grantAt: now - 2 * DAY, expireAt: now + 5 * DAY, points: 300 },
    ], now)
    const summary = store.read('acc-1', now, 278)
    assert.equal(summary.nextExpireAt, now + 5 * DAY)
    assert.equal(summary.expiringPoints, 278)
    assert.equal(summary.activeLots, 1)
    assert.equal(summary.lots.length, 4, 'lots 保持原始未过期批次数组，语义不变')
    // 只有第一批被扣掉一部分时，最早到期仍是第一批、在期积分按剩余计
    const partial = store.read('acc-1', now, 1000)
    assert.equal(partial.nextExpireAt, now + 1 * DAY)
    assert.equal(partial.expiringPoints, 1000)
    assert.equal(partial.activeLots, 4)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('033：remainingDaily 缺省 / 负数 / 非有限 / 大于批次总和时按现状不扣减', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.parse('2026-12-23T18:00:00+08:00')
    await store.record('acc-1', [
      { grantAt: now - 2 * DAY, expireAt: now + 1 * DAY, points: 300 },
      { grantAt: now - 1 * DAY, expireAt: now + 3 * DAY, points: 300 },
    ], now)
    for (const third of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, 99999]) {
      const summary = store.read('acc-1', now, third)
      assert.equal(summary.nextExpireAt, now + 1 * DAY, `third=${String(third)} 应不扣减`)
      assert.equal(summary.expiringPoints, 600, `third=${String(third)} 应不扣减`)
      assert.equal(summary.activeLots, 2, `third=${String(third)} 应不扣减`)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('033：daily_points 为 0 时全部扣完 → nextExpireAt null / activeLots 0', async () => {
  const dir = makeDir()
  try {
    const store = new RaccoonLedgerStore(dir)
    const now = Date.parse('2026-12-23T18:00:00+08:00')
    await store.record('acc-1', [
      { grantAt: now - 2 * DAY, expireAt: now + 1 * DAY, points: 300 },
      { grantAt: now - 1 * DAY, expireAt: now + 3 * DAY, points: 300 },
    ], now)
    const summary = store.read('acc-1', now, 0)
    assert.equal(summary.nextExpireAt, null)
    assert.equal(summary.expiringPoints, 0)
    assert.equal(summary.activeLots, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
