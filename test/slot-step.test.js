import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Pool } from '../src/pool.js'
import { ShiftStore } from '../src/shift.js'
import { Store, toAccountEntry } from '../src/store.js'
import { classifyError } from '../src/upstream.js'
import { RaccoonLedgerStore } from '../src/raccoon-ledger.js'

/** 临时账号库：provider 可指定，id 可预测（用于断言换号结果）。 */
async function makePool({ settings = {}, accounts = [], spend = null, ledger = null, balanceOf = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slot-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = accounts.map((spec, index) => toAccountEntry(
    {
      access_token: `tok-${index}`,
      refresh_token: '',
      expires_at: String(Date.now() + 6 * 3600_000),
      nickname: spec.nickname ?? `号${index}`,
      user_id: `uid-${index}`,
    },
    { nickname: spec.nickname ?? `号${index}`, provider: spec.provider ?? 'buddy' },
  ))
  await store.mutate(state => ({ ...state, accounts: entries }))
  const config = { load: async () => ({ buddySpendStep: 100, raccoonSpendStep: 300, ...settings }) }
  const pool = new Pool({ store, config, spend, ledger, balanceOf })
  // 031：buddy 的到期键只读余额缓存，预热由调用方负责（生产是 index.js 启动预热 + 10 分钟巡检）。
  if (balanceOf !== null) await pool.warmBalances()
  const byName = new Map(entries.map(e => [e.nickname, e]))
  return {
    pool,
    store,
    byName,
    id: name => byName.get(name).id,
    async cleanup() {
      await pool.flushSlots?.()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 余额包：expireAt 用 deductionEndTime 毫秒。 */
function balanceWith(expireAt, points = 500) {
  return {
    total: points,
    expiring: points,
    permanent: 0,
    expiredTotal: 0,
    packageCount: 1,
    activePackageCount: 1,
    packages: [{ remaining: points, active: true, deductionEndTime: expireAt }],
  }
}

async function settle(pool, accountId) { pool.release(accountId) }

test('031：未达步长时槽位号粘住，即使其它号更久未用', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => balanceWith(account.nickname === 'A' ? far : far + 86400_000),
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    assert.equal(first.account.id, id('A'))
    settle(pool, first.account.id)
    const second = await pool.pick('m', new Set(), 'buddy')
    assert.equal(second.account.id, id('A'), '槽位号未达步长应继续用')
    settle(pool, second.account.id)
  } finally { await cleanup() }
})

test('031：累计消耗达步长后重评——仍可能选回同号，且 spent 归零', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }],
    balanceOf: () => balanceWith(far),
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    assert.equal(first.account.id, id('A'))
    settle(pool, first.account.id)
    pool.noteSpend(id('A'), 100)
    const holderBefore = await pool.shiftHolder('buddy')
    assert.equal(holderBefore.spent, 100)
    const second = await pool.pick('m', new Set(), 'buddy')
    assert.equal(second.account.id, id('A'))
    settle(pool, second.account.id)
    assert.equal((await pool.shiftHolder('buddy')).spent, 0, '重评后 spent 从头累计')
  } finally { await cleanup() }
})

test('031：达步长后若槽位号的包烧光则换号，原因 reorder', async () => {
  const early = Date.now() + 2 * 86400_000
  const late = Date.now() + 9 * 86400_000
  let burned = false
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => {
      if (account.nickname === 'A') return burned ? balanceWith(early, 0) : balanceWith(early)
      return balanceWith(late)
    },
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    assert.equal(first.account.id, id('A'))
    settle(pool, first.account.id)
    // A 的 100 分烧完、包归零 → 重评应换到 B（A 到期键变 Infinity，排后）。
    burned = true
    pool.invalidateBalance(id('A'))
    pool.noteSpend(id('A'), 120)
    const second = await pool.pick('m', new Set(), 'buddy')
    assert.equal(second.account.id, id('B'))
    settle(pool, second.account.id)
    assert.equal(pool.shiftReason('buddy')?.reason, 'reorder')
  } finally { await cleanup() }
})

test('031：402 记账号级额度耗尽（不写 limits[model]）并清空槽位', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, store, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => balanceWith(account.nickname === 'A' ? far : far + 86400_000),
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    assert.equal(first.account.id, id('A'))
    settle(pool, first.account.id)
    // 上游给的粗粒度时刻会被换成本渠道的结算时刻（buddy = 次日北京 0 点）。
    await pool.reportLimited(id('A'), 'm', Date.now() + 3600_000, 402)
    const state = await store.read()
    const a = state.accounts.find(entry => entry.id === id('A'))
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const expected = Date.parse(`${day}T00:00:00+08:00`) + 86400_000
    assert.equal(a.quotaExhaustedUntil, expected)
    assert.equal(a.limits?.m, undefined, '402 不该写模型级限流')
    const second = await pool.pick('m', new Set(), 'buddy')
    assert.equal(second.account.id, id('B'), '402 号应被排后')
    // 402 清槽位后仍要认得出是谁被额度踢掉，否则管理台会显示成「首次选定」。
    assert.equal(pool.shiftReason('buddy')?.reason, 'quota')
    settle(pool, second.account.id)
  } finally { await cleanup() }
})

test('031：额度耗尽是软排后，不剔除候选（只剩 402 号时仍选它）', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }],
    balanceOf: () => balanceWith(far),
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    settle(pool, first.account.id)
    await pool.reportLimited(id('A'), 'm', Date.now() + 3600_000, 402)
    const again = await pool.pick('m', new Set(), 'buddy')
    assert.equal(again.account.id, id('A'), '软排后不能变成不可用')
    settle(pool, again.account.id)
  } finally { await cleanup() }
})

test('031：余额未知的号排在有到期信息的号之后', async () => {
  const near = Date.now() + 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => (account.nickname === 'A' ? null : balanceWith(near)),
  })
  try {
    const picked = await pool.pick('m', new Set(), 'buddy')
    assert.equal(picked.account.id, id('B'))
    settle(pool, picked.account.id)
  } finally { await cleanup() }
})

test('031：商汤按台账到期时刻排序（最近到期优先）', async () => {
  const near = Date.now() + 86400_000
  const expiry = new Map()
  const ledger = { read: id => ({ nextExpireAt: expiry.get(id) ?? Infinity, expiringPoints: 0, lots: [] }) }
  const { pool, store, cleanup } = await makePool({
    ledger,
    accounts: [{ nickname: 'near', provider: 'raccoon' }, { nickname: 'far', provider: 'raccoon' }],
  })
  try {
    const state = await store.read()
    for (const account of state.accounts) {
      expiry.set(account.id, account.nickname === 'near' ? near : near + 86400_000)
    }
    const picked = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(picked.account.nickname, 'near')
    settle(pool, picked.account.id)
  } finally { await cleanup() }
})

test('031：商汤步长用账单口径的差值（今天已用 − 上任时刻）', async () => {
  let today = 50
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'raccoon' }, { nickname: 'B', provider: 'raccoon' }],
    // 注入方签名是 (account, now)：这里断言传的是账号对象，守住「传 id 导致恒 miss」的回归。
    spend: (account) => {
      assert.equal(typeof account, 'object')
      assert.ok(account?.id)
      return today
    },
  })
  try {
    const first = await pool.pick('m', new Set(), 'raccoon')
    settle(pool, first.account.id)
    today = 120
    const second = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(second.account.id, first.account.id, '未达 300 应续用')
    settle(pool, second.account.id)
    today = 351
    const third = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(third.account.id, first.account.id)
    settle(pool, third.account.id)
    assert.equal((await pool.shiftHolder('raccoon')).spent, 0, '达 300 后 spent 归零重新累计')
  } finally { await cleanup() }
})

test('031：商汤跨日后 spent 继续累计（昨天的账单一分不丢）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slot-day-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const entries = [
      toAccountEntry({ access_token: 'tok-a', refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: 'A' }, { nickname: 'A', provider: 'raccoon' }),
      toAccountEntry({ access_token: 'tok-b', refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: 'B' }, { nickname: 'B', provider: 'raccoon' }),
    ]
    await store.mutate(state => ({ ...state, accounts: entries }))
    const shiftStore = new ShiftStore(path.join(dir, 'raccoon-shift.json'))
    // 昨天的状态：本步已消耗 250、基线 0、spendDay 是旧日期。今天账单从 10 起算。
    await shiftStore.write('raccoon', {
      holderId: entries[0].id, since: Date.now() - 3_600_000, spent: 250, spendBase: 0, spendDay: '2000-01-01', lastHolderId: null,
    })
    const today = { value: 10 }
    const pool = new Pool({
      store, shiftStore,
      config: { load: async () => ({ raccoonSpendStep: 300 }) },
      spend: () => today.value,
    })
    const first = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(first.account.id, entries[0].id, '250 < 300，跨日后仍续用原槽位号')
    assert.equal((await pool.shiftHolder('raccoon')).spent, 250, '昨天的 250 不能被今天的小账单差值吞掉')
    pool.release(first.account.id)
    today.value = 60
    const second = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(second.account.id, entries[0].id)
    pool.release(second.account.id)
    assert.equal((await pool.shiftHolder('raccoon')).spent, 0, '250 + 今天 50 = 300，达步长后重评并归零')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('031：商汤账单基线（spendBase/spendDay）落盘，重启后跨日累计不丢', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slot-reload-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const entries = [
      toAccountEntry({ access_token: 'tok-a', refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: 'A' }, { nickname: 'A', provider: 'raccoon' }),
    ]
    await store.mutate(state => ({ ...state, accounts: entries }))
    const shiftFile = path.join(dir, 'raccoon-shift.json')
    const today = { value: 10 }
    const make = () => new Pool({
      store,
      shiftStore: new ShiftStore(dir),
      config: { load: async () => ({ raccoonSpendStep: 300 }) },
      spend: () => today.value,
    })
    const firstPool = make()
    const first = await firstPool.pick('m', new Set(), 'raccoon')
    firstPool.release(first.account.id)
    assert.equal((await firstPool.shiftHolder('raccoon')).spent, 0)
    // 槽位已建立（spendBase=10、spendDay=今天），此刻「重启」：新池只从磁盘读。
    // 落盘是异步的（#writeSlot 不 await），等文件出现 spanDay 再模拟重启。
    for (let i = 0; i < 100; i += 1) {
      if (fs.existsSync(shiftFile) && fs.readFileSync(shiftFile, 'utf8').includes('spendDay')) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const secondPool = make()
    today.value = 60
    const second = await secondPool.pick('m', new Set(), 'raccoon')
    secondPool.release(second.account.id)
    assert.equal((await secondPool.shiftHolder('raccoon')).spent, 50, '重启后基线仍有效：今天 60 − 基线 10 = 50')
    today.value = 320
    const third = await secondPool.pick('m', new Set(), 'raccoon')
    secondPool.release(third.account.id)
    assert.equal((await secondPool.shiftHolder('raccoon')).spent, 0, '10 + 300 达步长后重评并归零')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('031：noteSpend 只累计当前槽位号', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: () => balanceWith(far),
  })
  try {
    const first = await pool.pick('m', new Set(), 'buddy')
    settle(pool, first.account.id)
    const other = first.account.id === id('A') ? id('B') : id('A')
    pool.noteSpend(other, 80)
    assert.equal((await pool.shiftHolder('buddy')).spent, 0)
  } finally { await cleanup() }
})

test('031：402 分类为可重试的 rate_limited，重置时刻不早于次日 0 点', () => {
  const err = classifyError(402, JSON.stringify({ code: 0, msg: '积分不足' }))
  assert.equal(err.kind, 'rate_limited')
  assert.equal(err.retryable, true)
  assert.equal(err.status, 402)
  const midnight = nextMidnight()
  assert.ok(err.resetAtMs >= midnight - 1000)
})

test('031：5xx 文案里出现 insufficient 不算额度耗尽', () => {
  const err = classifyError(500, JSON.stringify({ code: 500, msg: 'insufficient memory' }))
  assert.equal(err.status, 500)
  assert.equal(err.kind, 'server')
})

test('031：11140 分类为 restricted 且不可重试', () => {
  const err = classifyError(400, JSON.stringify({ code: 11140, msg: 'request illegal' }))
  assert.equal(err.kind, 'restricted')
  assert.equal(err.retryable, false)
})

test('031：list() 与 shiftHolder() 两渠道都给出槽位信息', async () => {
  const far = Date.now() + 9 * 86400_000
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'R', provider: 'raccoon' }],
    balanceOf: () => balanceWith(far),
  })
  try {
    const picked = await pool.pick('m', new Set(), 'buddy')
    settle(pool, picked.account.id)
    const list = await pool.list()
    const a = list.find(entry => entry.id === id('A'))
    assert.equal(a.shift, 'holder')
    assert.equal(a.slotStep, 100)
    const holder = await pool.shiftHolder('buddy')
    assert.equal(holder.holderId, id('A'))
    assert.equal(holder.step, 100)
  } finally { await cleanup() }
})

function nextMidnight(now = Date.now()) {
  const offset = 8 * 3600_000
  return Math.floor((now + offset) / 86400_000) * 86400_000 + 86400_000 - offset
}

test('031：未覆盖的渠道（codearts）不启用槽位，仍按请求轮换', async () => {
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'C1', provider: 'codearts' }, { nickname: 'C2', provider: 'codearts' }],
  })
  try {
    const first = await pool.pick('m', new Set(), 'codearts')
    settle(pool, first.account.id)
    assert.equal(await pool.shiftHolder('codearts'), null, 'codearts 没有槽位')
    const second = await pool.pick('m', new Set(), 'codearts')
    assert.ok(second !== null, '仍能正常选号')
    settle(pool, second.account.id)
    assert.equal(id('C1') !== undefined, true)
  } finally { await cleanup() }
})

test('033：选号按余额 breakdown.daily 扣减台账——已扣完的最早到期号不再排第一', async () => {
  const DAY = 86400_000
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-033-'))
  const ledger = new RaccoonLedgerStore(dir)
  const now = Date.now()
  const accounts = [{ nickname: 'A', provider: 'raccoon' }, { nickname: 'B', provider: 'raccoon' }]
  // 两个号各一个「最早到期」批次；A 的这批已经被消耗完（daily_points 只剩 278，批次 300）
  const balanceOf = async account => ({
    total: 278, expiring: 278, permanent: 0, packages: [],
    breakdown: { daily: account.nickname === 'A' ? 278 : 300 },
  })
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const entries = accounts.map((spec, index) => toAccountEntry(
      { access_token: `tok-${index}`, refresh_token: '', expires_at: String(now + 6 * 3600_000), nickname: spec.nickname, user_id: `uid-${index}` },
      { nickname: spec.nickname, provider: 'raccoon' },
    ))
    await store.mutate(state => ({ ...state, accounts: entries }))
    await ledger.record(entries[0].id, [{ grantAt: now - 6 * DAY, expireAt: now + 1 * DAY, points: 300 }, { grantAt: now - 2 * DAY, expireAt: now + 5 * DAY, points: 300 }], now)
    await ledger.record(entries[1].id, [{ grantAt: now - 1 * DAY, expireAt: now + 2 * DAY, points: 300 }], now)
    const config = { load: async () => ({ buddySpendStep: 100, raccoonSpendStep: 300 }) }
    const pool = new Pool({ store, config, ledger, balanceOf })
    await pool.warmBalances()
    const picked = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(picked.account.nickname, 'B', 'A 的最早批次已扣完 → 排序键应是 12-28，B 的 12-25 在先')
    pool.release(picked.account.id)
    const summaryA = pool.ledgerSummary(entries[0].id, now)
    assert.equal(summaryA.nextExpireAt, now + 5 * DAY)
    assert.equal(summaryA.expiringPoints, 278)
    assert.equal(summaryA.lots, 1, '在期批次只数还有剩余的')
    // 余额缓存缺失时不扣减 → 退回原排序（A 的 12-24 在先）
    pool.invalidateBalance()
    const fallbackPool = new Pool({ store, config, ledger, balanceOf: null })
    const pickedNoBalance = await fallbackPool.pick('m', new Set(), 'raccoon')
    assert.equal(pickedNoBalance.account.nickname, 'A', '没有余额缓存 → 按原始批次 points 排序')
    fallbackPool.release(pickedNoBalance.account.id)
    await pool.flushSlots?.()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

/** 035：带周期结束时间的余额包（体验版：deductionEndTime 很晚，cycleEndTime 按 +08 墙上时间）。 */
function cycleBalanceWith(cycleEndTime, points = 411.41) {
  return {
    total: points,
    expiring: 0,
    permanent: points,
    expiredTotal: 0,
    packageCount: 1,
    activePackageCount: 1,
    packages: [{ remaining: points, active: true, deductionEndTime: Date.now() + 8 * 365 * 86400_000, cycleEndTime }],
  }
}

test('035：A 的到期来自体验版 cycleEnd（更早）< B 的裂变包 → 选 A', async () => {
  // A 的周期结束 3 天后（北京墙上时间字符串），B 的裂变包 9 天后 → A 的到期键更小
  const cycleEndMs = Math.floor((Date.now() + 3 * 86400_000) / 1000) * 1000
  const d = new Date(cycleEndMs + 8 * 3600_000)
  const p = n => String(n).padStart(2, '0')
  const cycleEnd = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => account.nickname === 'A'
      ? cycleBalanceWith(cycleEnd)
      : balanceWith(Date.now() + 9 * 86400_000, 2500),
  })
  try {
    const picked = await pool.pick('m', new Set(), 'buddy')
    assert.equal(picked.account.id, id('A'), '体验版 cycleEnd 早于裂变包 → A 到期键更小')
    settle(pool, picked.account.id)
  } finally { await cleanup() }
})

test('035：A 的体验版 cycleEnd 已过（作废）< B 的裂变包未来 → 选 B（评审 B1）', async () => {
  const cycleEndMs = Math.floor((Date.now() - 2 * 86400_000) / 1000) * 1000
  const d = new Date(cycleEndMs + 8 * 3600_000)
  const p = n => String(n).padStart(2, '0')
  const pastCycleEnd = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  const { pool, id, cleanup } = await makePool({
    accounts: [{ nickname: 'A', provider: 'buddy' }, { nickname: 'B', provider: 'buddy' }],
    balanceOf: account => account.nickname === 'A'
      ? cycleBalanceWith(pastCycleEnd)
      : balanceWith(Date.now() + 9 * 86400_000, 2500),
  })
  try {
    const picked = await pool.pick('m', new Set(), 'buddy')
    assert.equal(picked.account.id, id('B'), '已过的 cycleEnd 不能当排序键，A 的余额已作废')
    settle(pool, picked.account.id)
  } finally { await cleanup() }
})
