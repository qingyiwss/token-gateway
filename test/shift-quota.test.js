/**
 * 030：台账排序 + 额度驱动交班。全部离线。
 * R3 最早到期优先（无台账置后）/ R4 额度烧完换人 / R5 允许续任与全超额兜底 / 402 记交班原因
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ShiftStore } from '../src/shift.js'

const DAY = 24 * 3600 * 1000

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-030q-'))
}

function makeAccounts() {
  return Array.from({ length: 3 }, (_, i) => toAccountEntry(
    { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: `号${i}`, user_id: `uid-${i}` },
    { nickname: `号${i}`, provider: 'raccoon' },
  ))
}

/**
 * 造一个池：台账与「今日已用」都用内存桩注入。
 * 账号只生成一次（`entries` 由测试持有），否则两次调用会拿到不同 id。
 */
async function makePool(dir, { entries = makeAccounts(), settings = {}, expiries = {}, spend = {} } = {}) {
  const store = new Store(path.join(dir, 'accounts.json'))
  await store.mutate(state => ({ ...state, accounts: entries }))
  const ledger = {
    read: accountId => ({ lots: [], nextExpireAt: expiries[accountId] ?? null, expiringPoints: 0 }),
  }
  const pool = new Pool({
    store,
    config: { load: async () => ({ ...settings }) },
    shiftStore: new ShiftStore(dir),
    ledger,
    spend: account => spend[account.id] ?? null,
  })
  return { pool, entries }
}

const SHIFT_ON = { raccoonShiftMs: 12 * 3600_000, raccoonMaxConcurrency: 2 }
const QUOTA_ON = { ...SHIFT_ON, raccoonDailyQuota: 300 }

test('030 R3：最近到期优先；无台账账号排在已知之后', async () => {
  const dir = makeDir()
  try {
    const now = Date.now()
    const entries = makeAccounts()
    const [a0, a1, a2] = entries
    const { pool } = await makePool(dir, {
      entries,
      settings: QUOTA_ON,
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
    })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(picked.account.id, a1.id, '到期最早的号先上')
    assert.notEqual(picked.account.id, a2.id, '无台账的号不当第一')
    pool.release(picked.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R4：值班号今日额度烧完 → 交班，原因记 quota', async () => {
  const dir = makeDir()
  try {
    const now = Date.now()
    const entries = makeAccounts()
    const [a0, a1] = entries
    const { pool } = await makePool(dir, {
      entries,
      settings: QUOTA_ON,
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
    })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(first.account.id, a1.id)
    pool.release(first.account.id)

    // 号1 烧满 300 → 下一次选号交班给次优的号0
    const spend = { [a1.id]: 300 }
    const { pool: next } = await makePool(dir, {
      entries: (await new Store(path.join(dir, 'accounts.json')).read()).accounts,
      settings: QUOTA_ON,
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
      spend,
    })
    const second = await next.pick('sn-test', new Set(), 'raccoon')
    assert.equal(second.account.id, a0.id, '超额账号被后置')
    next.release(second.account.id)
    assert.equal(next.shiftReason('raccoon')?.reason, 'quota')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R5：交班后原值班号仍最优则续任（不再硬排除上一任）', async () => {
  const dir = makeDir()
  try {
    const now = Date.now()
    const entries = makeAccounts()
    const [a0, a1] = entries
    const { pool } = await makePool(dir, {
      entries,
      // shiftMs=1ms：让轮值在两次选号之间自然到期，不碰 ShiftStore（第二实例并发写会撞 tmp 名）
      settings: { ...QUOTA_ON, raccoonShiftMs: 1 },
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
    })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(first.account.id, a1.id)
    pool.release(first.account.id)

    await new Promise(resolve => setTimeout(resolve, 10))
    const reasonBeforeRenew = pool.shiftReason('raccoon')
    const again = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(again.account.id, a1.id, '到期后重评，原值班号仍是最早到期 → 续任')
    assert.deepEqual(pool.shiftReason('raccoon'), reasonBeforeRenew, '续任不是换号，不该记一条假交班')
    pool.release(again.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R5：全部账号都超额时仍能选出号（不退化成无可用）', async () => {
  const dir = makeDir()
  try {
    const now = Date.now()
    const entries = makeAccounts()
    const [a0, a1, a2] = entries
    const spend = { [a0.id]: 999, [a1.id]: 999, [a2.id]: 999 }
    const { pool } = await makePool(dir, {
      entries,
      settings: QUOTA_ON,
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
      spend,
    })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(picked !== null, '全超额也要有人接活')
    assert.equal(picked.account.id, a1.id, '全超额时仍按到期顺序取第一')
    pool.release(picked.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R4：显式配 dailyQuota=0 时消耗再高也不交班', async () => {
  const dir = makeDir()
  try {
    const now = Date.now()
    const entries = makeAccounts()
    const [a0, a1] = entries
    const { pool } = await makePool(dir, {
      entries,
      settings: { ...SHIFT_ON, raccoonDailyQuota: 0 },
      expiries: { [a1.id]: now + DAY, [a0.id]: now + 3 * DAY },
      spend: { [a1.id]: 99999 },
    })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(picked.account.id, a1.id, '额度开关关闭 → 只按到期排序')
    pool.release(picked.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R4②：上游 402 记 quota；普通 429 只记 rate_limited', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, { settings: QUOTA_ON })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    await pool.reportLimited(first.account.id, 'sn-test', Date.now() + 24 * 3600_000, 429)
    assert.equal(pool.shiftReason('raccoon')?.reason, 'rate_limited', '普通 429 不是额度耗尽')
    await pool.reportLimited(first.account.id, 'sn-test', Date.now() + 24 * 3600_000, 402)
    const reason = pool.shiftReason('raccoon')
    assert.equal(reason?.reason, 'quota')
    assert.equal(reason?.previous, first.account.id)

    // 换号重算不能让 402 的 quota 被改写成 reorder（账单缓存此时仍是旧值）。
    const next = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.notEqual(next.account.id, first.account.id, '402 之后应当换号')
    assert.equal(pool.shiftReason('raccoon')?.reason, 'quota', '换号后原因仍是额度耗尽')
    pool.release(next.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('030 R7：ledgerSummary / shiftReason 只读接口可用；无台账模块时 ledgerSummary=null', async () => {
  const dir = makeDir()
  try {
    const entries = makeAccounts()
    const { pool } = await makePool(dir, { entries, settings: QUOTA_ON })
    assert.equal(pool.shiftReason('raccoon'), null)
    assert.deepEqual(pool.ledgerSummary(entries[0].id), { nextExpireAt: null, expiringPoints: 0, lots: 0 })
    const bare = new Pool({ store: new Store(path.join(dir, 'accounts.json')) })
    assert.equal(bare.ledgerSummary(entries[0].id), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
