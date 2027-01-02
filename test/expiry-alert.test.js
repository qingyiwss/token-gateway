/**
 * T-2 天到期企微提醒的离线单测。
 *
 * 不碰网络、不碰上游：余额/台账都来自注入的缓存读取函数，
 * 企微推送用假 notify 收集调用。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  EXPIRY_ALERT_WINDOW_MS,
  beijingDayKey,
  formatBeijingTime,
  collectExpiringAccounts,
  createExpiryAlertRunner,
} from '../src/expiry-alert.js'

const DAY_MS = 86400 * 1000

// 固定基准：北京时间 2026-12-10 10:00:00
const NOW = Date.parse('2026-12-10T10:00:00+08:00')

test('常量：T-2 天提醒窗口为 2 天', () => {
  assert.equal(EXPIRY_ALERT_WINDOW_MS, 2 * 86400 * 1000)
})

test('collect：T-2 天内命中 buddy 余额包与商汤台账，并按到期时间升序', () => {
  const buddyAt = NOW + 1 * DAY_MS
  const raccoonAt = NOW + 12 * 3600 * 1000
  const items = collectExpiringAccounts({
    accounts: [
      { id: 'b1', nickname: 'Buddy 甲', provider: 'buddy', enabled: true },
      { id: 'r1', nickname: '商汤乙', provider: 'raccoon', enabled: true },
    ],
    getBalance: id => (id === 'b1' ? { nextExpireAt: buddyAt, expiring: 120 } : null),
    getLedger: id => (id === 'r1' ? { nextExpireAt: raccoonAt, expiringPoints: 300 } : null),
    now: NOW,
  })
  assert.equal(items.length, 2)
  assert.deepEqual(items.map(item => item.id), ['r1', 'b1'], '按 expireAt 升序')
  assert.deepEqual(items[0], {
    id: 'r1', nickname: '商汤乙', provider: 'raccoon', expireAt: raccoonAt, points: 300,
  })
  assert.deepEqual(items[1], {
    id: 'b1', nickname: 'Buddy 甲', provider: 'buddy', expireAt: buddyAt, points: 120,
  })
})

test('collect：商汤有台账时优先取台账口径（expiringPoints），不看余额包', () => {
  const items = collectExpiringAccounts({
    accounts: [{ id: 'r1', nickname: '商汤', provider: 'raccoon', enabled: true }],
    getBalance: () => ({ nextExpireAt: NOW + DAY_MS, expiring: 999 }),
    getLedger: () => ({ nextExpireAt: NOW + 6 * 3600 * 1000, expiringPoints: 50 }),
    now: NOW,
  })
  assert.equal(items.length, 1)
  assert.equal(items[0].expireAt, NOW + 6 * 3600 * 1000)
  assert.equal(items[0].points, 50)
})

test('collect：超过 2 天不命中', () => {
  const items = collectExpiringAccounts({
    accounts: [{ id: 'b1', nickname: '远期', provider: 'buddy', enabled: true }],
    getBalance: () => ({ nextExpireAt: NOW + 2 * DAY_MS + 1, expiring: 10 }),
    now: NOW,
  })
  assert.deepEqual(items, [])
})

test('collect：恰好 T-2 边界命中，已过期不命中', () => {
  const hit = collectExpiringAccounts({
    accounts: [{ id: 'b1', nickname: '边界', provider: 'buddy', enabled: true }],
    getBalance: () => ({ nextExpireAt: NOW + EXPIRY_ALERT_WINDOW_MS, expiring: 10 }),
    now: NOW,
  })
  assert.equal(hit.length, 1)

  const expired = collectExpiringAccounts({
    accounts: [{ id: 'b2', nickname: '过期', provider: 'buddy', enabled: true }],
    getBalance: () => ({ nextExpireAt: NOW - 1000, expiring: 10 }),
    now: NOW,
  })
  assert.deepEqual(expired, [])
})

test('collect：停用账号忽略', () => {
  const items = collectExpiringAccounts({
    accounts: [{ id: 'b1', nickname: '停用', provider: 'buddy', enabled: false }],
    getBalance: () => ({ nextExpireAt: NOW + DAY_MS, expiring: 10 }),
    now: NOW,
  })
  assert.deepEqual(items, [])
})

test('collect：换一个 now 时刻也能正确筛选', () => {
  const expireAt = NOW + DAY_MS
  const earlier = collectExpiringAccounts({
    accounts: [{ id: 'b1', nickname: '甲', provider: 'buddy', enabled: true }],
    getBalance: () => ({ nextExpireAt: expireAt, expiring: 10 }),
    now: expireAt - 2 * DAY_MS,
    windowMs: DAY_MS,
  })
  assert.deepEqual(earlier, [], '窗口外不命中')
})

function makeRunnerFixture({ accounts, balances = {}, ledgers = {}, webhook = 'https://hook.test/x', notify, now }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-expiry-alert-'))
  const file = path.join(dir, 'expiry-alert.json')
  const calls = []
  const fakeNotify = notify ?? (async (url, payload) => {
    calls.push({ url, payload })
    return true
  })
  const runner = createExpiryAlertRunner({
    store: { read: async () => ({ accounts }) },
    pool: { cachedBalance: id => balances[id] ?? null },
    ledger: { summary: id => ledgers[id] ?? null },
    config: { load: async () => ({ wecomWebhookUrl: webhook }) },
    file,
    notify: fakeNotify,
    log: () => {},
  })
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true })
  return { runner, file, calls, dir, cleanup }
}

const expiringAccounts = [
  { id: 'b1', nickname: 'Buddy 甲', provider: 'buddy', enabled: true },
  { id: 'r1', nickname: '商汤乙', provider: 'raccoon', enabled: true },
]
const expiringBalances = { b1: { nextExpireAt: NOW + DAY_MS, expiring: 120 } }
const expiringLedgers = { r1: { nextExpireAt: NOW + 12 * 3600 * 1000, expiringPoints: 300 } }

test('runner：无 webhook 跳过且不写去重文件', async () => {
  const fx = makeRunnerFixture({
    accounts: expiringAccounts, balances: expiringBalances, ledgers: expiringLedgers, webhook: '',
  })
  try {
    const result = await fx.runner.run(NOW)
    assert.deepEqual(result, { skipped: 'no-webhook', count: 2 })
    assert.equal(fx.calls.length, 0)
    assert.equal(fs.existsSync(fx.file), false)
  } finally {
    fx.cleanup()
  }
})

test('runner：没有临期账号返回 skipped none', async () => {
  const fx = makeRunnerFixture({ accounts: expiringAccounts, balances: {}, ledgers: {} })
  try {
    const result = await fx.runner.run(NOW)
    assert.deepEqual(result, { skipped: 'none', count: 0 })
    assert.equal(fx.calls.length, 0)
  } finally {
    fx.cleanup()
  }
})

test('runner：单条消息汇总发送，成功后写去重文件', async () => {
  const fx = makeRunnerFixture({
    accounts: expiringAccounts, balances: expiringBalances, ledgers: expiringLedgers,
  })
  try {
    const result = await fx.runner.run(NOW)
    assert.equal(result.skipped, null)
    assert.equal(result.count, 2)
    assert.equal(fx.calls.length, 1, '只发一条汇总消息')
    const { url, payload } = fx.calls[0]
    assert.equal(url, 'https://hook.test/x')
    assert.equal(payload.title, '积分包即将到期（2 天内）')
    const text = payload.lines.join('\n')
    assert.ok(text.includes('商汤乙') && text.includes('商汤'), '包含账号名与渠道')
    assert.ok(text.includes('Buddy 甲') && text.includes('buddy'), '包含 buddy 账号')
    assert.ok(text.includes('300') && text.includes('120'), '包含剩余积分')
    assert.ok(text.includes('2026-12-11 10:00:00'), '按北京时间显示到期时间：' + text)
    assert.ok(text.includes('2026-12-10 22:00:00'), '商汤台账到期时间按北京时间：' + text)
    assert.ok(text.includes('打开管理台') && text.includes('总览') && text.includes('账号池'))

    const state = JSON.parse(fs.readFileSync(fx.file, 'utf8'))
    assert.deepEqual(state, { lastSentDay: '2026-12-10', lastSentAt: NOW, count: 2 })
  } finally {
    fx.cleanup()
  }
})

test('runner：同日重复调用只推送一次（去重），重启后读文件也跳过', async () => {
  const fx = makeRunnerFixture({
    accounts: expiringAccounts, balances: expiringBalances, ledgers: expiringLedgers,
  })
  try {
    await fx.runner.run(NOW)
    await fx.runner.run(NOW + 3600 * 1000)
    assert.equal(fx.calls.length, 1, '同日只推一次')

    // 模拟重启：新建 runner，指向同一个去重文件
    const restarted = createExpiryAlertRunner({
      store: { read: async () => ({ accounts: expiringAccounts }) },
      pool: { cachedBalance: id => expiringBalances[id] ?? null },
      ledger: { summary: id => expiringLedgers[id] ?? null },
      config: { load: async () => ({ wecomWebhookUrl: 'https://hook.test/x' }) },
      file: fx.file,
      notify: async (...args) => { fx.calls.push(args); return true },
    })
    const again = await restarted.run(NOW + 2 * 3600 * 1000)
    assert.deepEqual(again, { skipped: 'already-sent', count: 0 })
    assert.equal(fx.calls.length, 1, '重启当天已发过也跳过')
  } finally {
    fx.cleanup()
  }
})

test('runner：跨北京日重新推送', async () => {
  const fx = makeRunnerFixture({
    accounts: expiringAccounts, balances: expiringBalances, ledgers: expiringLedgers,
  })
  try {
    await fx.runner.run(NOW)
    // 北京时间 2026-12-11 00:30（UTC 仍是 12-10 16:30）——应按北京时间算新的一天
    const nextDay = Date.parse('2026-12-11T00:30:00+08:00')
    assert.notEqual(beijingDayKey(nextDay), beijingDayKey(NOW))
    const result = await fx.runner.run(nextDay)
    assert.equal(result.skipped, null)
    assert.equal(fx.calls.length, 2, '跨北京日重新推送')
    const state = JSON.parse(fs.readFileSync(fx.file, 'utf8'))
    assert.equal(state.lastSentDay, '2026-12-11')
  } finally {
    fx.cleanup()
  }
})

test('时间格式化：显式按 Asia/Shanghai 输出，不受进程时区影响', () => {
  // 2026-12-10T02:00:00Z = 北京时间 2026-12-10 10:00:00
  const ms = Date.UTC(2026, 11, 10, 2, 0, 0)
  assert.equal(formatBeijingTime(ms), '2026-12-10 10:00:00')
  assert.notEqual(formatBeijingTime(ms), '2026-12-10 02:00:00', '不能是 UTC 时间')
  // 确认实现里显式带了 Asia/Shanghai 选项
  const source = fs.readFileSync(new URL('../src/expiry-alert.js', import.meta.url), 'utf8')
  assert.ok(source.includes("timeZone: BEIJING_TIME_ZONE"))
  assert.ok(source.includes("const BEIJING_TIME_ZONE = 'Asia/Shanghai'"))
})
test('Pool.cachedBalance：只读余额缓存并补 nextExpireAt，能与 runner 端到端触发提醒', async () => {
  const { Store } = await import('../src/store.js')
  const { Pool } = await import('../src/pool.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-expiry-pool-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    await store.mutate(state => ({
      ...state,
      accounts: [{ id: 'b1', nickname: 'Buddy 甲', provider: 'buddy', enabled: true, credential: { access_token: 't' } }],
    }))
    let fetches = 0
    const pool = new Pool({
      store,
      balanceOf: async () => {
        fetches += 1
        return {
          total: 120, expiring: 120, permanent: 0, activePackageCount: 2, fetchedAt: NOW,
          packages: [
            { remaining: 100, active: false, deductionEndTime: NOW + 3600 * 1000 },
            { remaining: 20, active: true, deductionEndTime: NOW + DAY_MS },
            { remaining: 100, active: true, deductionEndTime: NOW + 9 * DAY_MS },
          ],
        }
      },
    })
    assert.equal(pool.cachedBalance('b1'), null, '未预热时返回 null，且不发请求')
    assert.equal(fetches, 0)

    await pool.warmBalances()
    assert.equal(fetches, 1)

    const cached = pool.cachedBalance('b1', NOW)
    assert.equal(cached.nextExpireAt, NOW + DAY_MS, '应取有效且有余量包的最早到期时刻')
    assert.equal(cached.expiring, 120)
    assert.equal(pool.cachedBalance('missing'), null)

    const calls = []
    const runner = createExpiryAlertRunner({
      store,
      pool,
      ledger: { summary: () => null },
      config: { load: async () => ({ wecomWebhookUrl: 'https://hook.test/x' }) },
      file: path.join(dir, 'expiry-alert.json'),
      notify: async (url, payload) => { calls.push({ url, payload }); return true },
      log: () => {},
    })
    const result = await runner.run(NOW)
    assert.equal(result.count, 1)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].payload.lines.join('\n').includes('Buddy 甲'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})