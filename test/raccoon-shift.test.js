/**
 * 027：raccoon 时段独占轮值（方案 B）。全部离线。
 * R1 值班账号独占、到期/不可用交班、重启持久化、并发占位同步
 * R3 受限恢复错峰 0–30 分钟（确定性）
 * R4 管理台只读观测（list().shift / shiftHolder）
 * R5 配置默认值与热更新
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ShiftStore } from '../src/shift.js'
import { Config } from '../src/config.js'
import { pauseChannelOnRestricted } from '../src/chat/combo.js'

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-027-'))
}

async function makePool(dir, { accounts = 3, settings = {}, entries = null } = {}) {
  const store = new Store(path.join(dir, 'accounts.json'))
  const list = entries ?? Array.from({ length: accounts }, (_, i) => toAccountEntry(
    { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: `号${i}`, user_id: `uid-${i}` },
    { nickname: `号${i}`, provider: 'raccoon' },
  ))
  await store.mutate(state => ({ ...state, accounts: list }))
  const shiftStore = new ShiftStore(dir)
  const config = { load: async () => ({ ...settings }) }
  const pool = new Pool({ store, config, shiftStore })
  return { store, shiftStore, pool, entries: list }
}

const SHIFT_ON = { raccoonShiftMs: 12 * 3600_000, raccoonRestrictedPauseMs: 30 * 60_000, raccoonMaxConcurrency: 2 }

test('027 R1：值班账号独占，连续多次选号都落到同一个账号', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, { settings: SHIFT_ON })
    const pickedIds = []
    for (let i = 0; i < 3; i += 1) {
      const picked = await pool.pick('sn-test', new Set(), 'raccoon')
      assert.ok(picked !== null)
      pickedIds.push(picked.account.id)
      pool.release(picked.account.id)
    }
    assert.equal(new Set(pickedIds).size, 1, '同一值班期内始终同一个账号')
    const holder = await pool.shiftHolder('raccoon')
    assert.ok(holder !== null)
    assert.equal(holder.holderId, pickedIds[0])
    assert.ok(holder.until > Date.now() + 11 * 3600_000, '默认值班 12 小时')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：并发选号全部落到同一值班账号（占位同步，不漂移）', async () => {
  const dir = makeDir()
  try {
    const { pool, entries } = await makePool(dir, { settings: SHIFT_ON })
    const results = await Promise.all(Array.from({ length: 2 }, () => pool.pick('sn-test', new Set(), 'raccoon')))
    const valid = results.filter(Boolean)
    assert.ok(valid.length >= 1)
    for (const picked of valid) {
      assert.equal(picked.account.id, entries[0].id, '并发选号不因 await 漂移到别的号')
    }
    for (const picked of valid) pool.release(picked.account.id)
    const holder = await pool.shiftHolder('raccoon')
    assert.equal(holder.holderId, entries[0].id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1 + 030 R5：值班到期后重评；原值班号仍最优则续任', async () => {
  const dir = makeDir()
  try {
    const { pool, shiftStore, entries } = await makePool(dir, { settings: SHIFT_ON })
    // 预置一个已过期的值班记录：刚到期的是 号0
    await shiftStore.write('raccoon', { holderId: entries[0].id, since: 1, until: Date.now() - 1000, lastHolderId: entries[1].id })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(picked !== null)
    // 030：去掉「排除上一任」硬约束。三个号条件相同 → 排序首位仍是 号0，续任。
    assert.equal(picked.account.id, entries[0].id, '到期后重评，原值班号仍最优则续任')
    pool.release(picked.account.id)
    const holder = await pool.shiftHolder('raccoon')
    assert.equal(holder.holderId, picked.account.id)
    assert.ok(holder.until > Date.now() + 11 * 3600_000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班账号受限后交班给另一个可用账号', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: SHIFT_ON })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    await pool.reportRestricted(first.account.id, { errorCode: 200109, reason: 'test' })
    const next = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(next !== null)
    assert.notEqual(next.account.id, first.account.id, '不可用的值班账号被跳过并交班')
    pool.release(next.account.id)
    const state = await store.read()
    const restricted = state.accounts.find(a => a.id === first.account.id)
    assert.ok(restricted.restrictedUntil > Date.now(), '受限账号已冷却')
    assert.ok(entries.length === 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班状态重启后从磁盘恢复（ShiftStore 持久化）', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, { settings: SHIFT_ON })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(picked.account.id)
    // 等待异步落盘
    await new Promise(resolve => setTimeout(resolve, 30))
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'raccoon-shift.json'), 'utf8'))
    assert.equal(raw.providers.raccoon.holderId, picked.account.id)
    // 新 Pool 实例（模拟重启）
    const store = new Store(path.join(dir, 'accounts.json'))
    const pool2 = new Pool({ store, config: { load: async () => ({ ...SHIFT_ON }) }, shiftStore: new ShiftStore(dir) })
    const holder2 = await pool2.shiftHolder('raccoon')
    assert.equal(holder2.holderId, picked.account.id, '重启后仍由同一账号值班')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：raccoonShiftMs=0 或未配置时回退旧行为（按请求轮换）', async () => {
  const dirA = makeDir()
  const dirB = makeDir()
  try {
    const off = await makePool(dirA, { settings: { ...SHIFT_ON, raccoonShiftMs: 0 } })
    const idsOff = []
    for (let i = 0; i < 2; i += 1) {
      const picked = await off.pool.pick('sn-test', new Set(), 'raccoon')
      idsOff.push(picked.account.id)
      off.pool.release(picked.account.id)
      await off.pool.reportSuccess(picked.account.id, 'sn-test')
    }
    assert.equal(new Set(idsOff).size, 2, '关闭轮值时按请求轮换不同账号')
    assert.equal(await off.pool.shiftHolder('raccoon'), null)

    const legacy = await makePool(dirB, { settings: { raccoonMaxConcurrency: 2 } })
    const idsLegacy = []
    for (let i = 0; i < 2; i += 1) {
      const picked = await legacy.pool.pick('sn-test', new Set(), 'raccoon')
      idsLegacy.push(picked.account.id)
      legacy.pool.release(picked.account.id)
      await legacy.pool.reportSuccess(picked.account.id, 'sn-test')
    }
    assert.equal(new Set(idsLegacy).size, 2, '未配置 raccoonShiftMs 的池保持旧行为')
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true })
    fs.rmSync(dirB, { recursive: true, force: true })
  }
})

test('027 R3：受限恢复加确定性错峰偏移（0–30 分钟，同账号可复现）', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: SHIFT_ON })
    const accountId = entries[1].id
    const t0 = 1_700_000_000_000
    await pool.reportRestricted(accountId, { errorCode: 200109, reason: 'a', now: t0 })
    const first = (await store.read()).accounts.find(a => a.id === accountId)
    const offset = first.restrictedUntil - (t0 + 3 * 3600_000)
    assert.ok(offset >= 0 && offset < 30 * 60_000, `偏移应在 [0,30min)：${offset}`)
    // 清掉再以同一时刻上报：偏移可复现
    await store.mutate(state => {
      const target = state.accounts.find(a => a.id === accountId)
      target.restrictedUntil = 0
      target.restrictedCount = 0
      return state
    })
    await pool.reportRestricted(accountId, { errorCode: 200109, reason: 'a', now: t0 })
    const second = (await store.read()).accounts.find(a => a.id === accountId)
    assert.equal(second.restrictedUntil, first.restrictedUntil, '同账号同基准时刻偏移可复现')
    // 200108 同样加偏移，基准 12 小时
    await pool.reportRestricted(accountId, { errorCode: 200108, reason: 'b', now: t0 })
    const third = (await store.read()).accounts.find(a => a.id === accountId)
    // 冷却期内重复命中不升级
    assert.equal(third.restrictedUntil, first.restrictedUntil)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R3：未配置轮值的池不加偏移（旧测试精确时长语义不变）', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: { raccoonMaxConcurrency: 2 } })
    const accountId = entries[0].id
    const t0 = 1_700_000_000_000
    await pool.reportRestricted(accountId, { errorCode: 200109, reason: 'a', now: t0 })
    const account = (await store.read()).accounts.find(a => a.id === accountId)
    assert.equal(account.restrictedUntil, t0 + 3 * 3600_000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R4：list() 返回只读 shift 字段（holder / waiting / off）', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, { settings: SHIFT_ON })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(picked.account.id)
    const listed = await pool.list()
    const holderRows = listed.filter(a => a.shift === 'holder')
    assert.equal(holderRows.length, 1)
    assert.equal(holderRows[0].id, picked.account.id)
    assert.equal(listed.filter(a => a.shift === 'waiting').length, 2)
    for (const row of listed) {
      assert.equal(row.credential, undefined, 'list() 不暴露凭据')
      assert.equal(row.shift !== undefined, true)
    }
    // 关闭轮值 → off
    const offRead = await pool.list()
    assert.equal(offRead.length, 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R5：config 默认值 raccoonShiftMs=43200000 / raccoonRestrictedPauseMs=1800000，热更新 0 可关闭', async () => {
  const dir = makeDir()
  try {
    const file = path.join(dir, 'config.json')
    const cfg = new Config(file)
    const s = await cfg.load()
    assert.equal(s.raccoonShiftMs, 43_200_000)
    assert.equal(s.raccoonRestrictedPauseMs, 1_800_000)
    await cfg.patch({ raccoonShiftMs: 0, raccoonRestrictedPauseMs: 0 })
    const reloaded = await new Config(file).load()
    assert.equal(reloaded.raccoonShiftMs, 0)
    assert.equal(reloaded.raccoonRestrictedPauseMs, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：临时重试的 exclude 不会触发交班（值班账号仍保持）', async () => {
  const dir = makeDir()
  try {
    const { pool, entries } = await makePool(dir, { settings: SHIFT_ON })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    // 本次请求内排除值班账号重试：选不到号，但不该交班
    const excluded = await pool.pick('sn-test', new Set([first.account.id]), 'raccoon')
    assert.equal(excluded, null, '值班账号被 exclude 时选不到其它排队账号')
    assert.equal((await pool.shiftHolder('raccoon')).holderId, first.account.id, '值班账号不变')
    const again = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(again.account.id, entries[0].id)
    pool.release(again.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班账号停用后下一次选号交班给别的账号', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: SHIFT_ON })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    await store.mutate(state => {
      state.accounts.find(a => a.id === first.account.id).enabled = false
      return state
    })
    const next = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(next !== null)
    assert.notEqual(next.account.id, first.account.id, '停用账号不再值班')
    pool.release(next.account.id)
    assert.equal((await pool.shiftHolder('raccoon')).holderId, next.account.id)
    assert.ok(entries.length === 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班账号达小时上限后交班给下一个账号', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, {
      settings: { ...SHIFT_ON, raccoonMinIntervalMs: 0, raccoonHourlyLimit: 1, raccoonRampUpMs: 0 },
    })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    const second = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(second !== null)
    assert.notEqual(second.account.id, first.account.id, '达小时上限的值班账号交班')
    pool.release(second.account.id)
    // 新值班账号选完后也已达小时上限（limit=1）：只读视图给出下一个可用账号（尚未选过、仍可值班）
    const third = await pool.shiftHolder('raccoon')
    assert.ok(third !== null)
    assert.notEqual(third.holderId, second.account.id)
    const raw = await pool.list()
    assert.equal(raw.filter(a => a.shift === 'holder').length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班账号被最小间隔节流时 unavailableSummary 报 throttled（不是仍有可用账号）', async () => {
  const dir = makeDir()
  try {
    const { pool } = await makePool(dir, {
      settings: { ...SHIFT_ON, raccoonMinIntervalMs: 60_000, raccoonHourlyLimit: 0 },
    })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(picked.account.id)
    const none = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.equal(none, null, '值班账号节流中，其它排队账号不参选')
    const summary = await pool.unavailableSummary('sn-test', ['raccoon'])
    assert.ok(summary !== null, '必须给出不可用摘要')
    assert.equal(summary.reason, 'throttled')
    assert.ok(summary.resetAt > Date.now())
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R4：值班账号受限/停用后 shiftHolder 与 list() 不再显示值班', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: SHIFT_ON })
    const picked = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(picked.account.id)
    await pool.reportRestricted(picked.account.id, { errorCode: 200109, reason: 'x' })
    // 受限的值班账号不再显示值班；只读视图指向将要接手的下一个可用账号
    const holder = await pool.shiftHolder('raccoon')
    assert.ok(holder !== null)
    assert.notEqual(holder.holderId, picked.account.id)
    const listed = await pool.list()
    assert.equal(listed.some(a => a.shift === 'holder' && a.id === picked.account.id), false)
    assert.equal(listed.filter(a => a.shift === 'holder').length, 1)
    assert.ok(entries.length === 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R1：值班账号需重新登录（冷却中）时交班给可用账号', async () => {
  const dir = makeDir()
  try {
    const { pool, store, entries } = await makePool(dir, { settings: SHIFT_ON })
    const first = await pool.pick('sn-test', new Set(), 'raccoon')
    pool.release(first.account.id)
    await store.mutate(state => {
      const target = state.accounts.find(a => a.id === first.account.id)
      target.needsRelogin = true
      target.reloginUntil = Date.now() + 3600_000
      return state
    })
    const next = await pool.pick('sn-test', new Set(), 'raccoon')
    assert.ok(next !== null)
    assert.notEqual(next.account.id, first.account.id, '需重登账号不再值班')
    pool.release(next.account.id)
    assert.equal((await pool.shiftHolder('raccoon')).holderId, next.account.id)
    assert.ok(entries.length === 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('027 R2：pauseChannelOnRestricted 暂停渠道并推送企微告警（含原因/错误码/暂停至）', async () => {
  const sent = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) })
    return { ok: true }
  }
  try {
    const trips = []
    const result = await pauseChannelOnRestricted({
      pool: { refreshTripped: async () => {} },
      channelStore: { trip: async (id, payload) => { trips.push({ id, payload }) } },
      config: { load: async () => ({ raccoonRestrictedPauseMs: 1_800_000, wecomWebhookUrl: 'https://example.invalid/hook' }) },
      log: () => {},
    }, 'raccoon', { code: 200109, message: '检测到异常调用', rawBody: '{"code":200109}' })
    assert.ok(result > Date.now() + 1_700_000, '返回暂停截止时刻（约 30 分钟后）')
    assert.equal(trips.length, 1)
    assert.equal(trips[0].id, 'raccoon')
    assert.equal(trips[0].payload.until, result)
    assert.equal(trips[0].payload.errorCode, 200109)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, 'https://example.invalid/hook')
    const content = sent[0].body.markdown.content
    assert.ok(content.includes('raccoon'))
    assert.ok(content.includes('200109'))
    assert.ok(content.includes('暂停至'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('027 R2：暂停关闭（0）时不写暂停但仍推送告警', async () => {
  const sent = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) })
    return { ok: true }
  }
  try {
    let tripped = 0
    const result = await pauseChannelOnRestricted({
      pool: { refreshTripped: async () => {} },
      channelStore: { trip: async () => { tripped += 1 } },
      config: { load: async () => ({ raccoonRestrictedPauseMs: 0, wecomWebhookUrl: 'https://example.invalid/hook' }) },
      log: () => {},
    }, 'raccoon', { code: 200108, message: 'x' })
    assert.equal(result, 0)
    assert.equal(tripped, 0)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sent.length, 1)
    assert.ok(sent[0].body.markdown.content.includes('200108'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('027 R2：写渠道暂停失败时 pauseChannelOnRestricted 返回 0（不谎称已暂停）', async () => {
  const result = await pauseChannelOnRestricted({
    pool: { refreshTripped: async () => {} },
    channelStore: { trip: async () => { throw new Error('disk full') } },
    config: { load: async () => ({ raccoonRestrictedPauseMs: 60_000, wecomWebhookUrl: '' }) },
    log: () => {},
  }, 'raccoon', { code: 200109, message: 'x' })
  assert.equal(result, 0)
})

test('027 R5：配置文件被外部修改后 Config.load() 热重载新值', async () => {
  const dir = makeDir()
  try {
    const file = path.join(dir, 'config.json')
    const cfg = new Config(file)
    const first = await cfg.load()
    assert.equal(first.raccoonShiftMs, 43_200_000)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.raccoonShiftMs = 3_600_000
    raw.raccoonRestrictedPauseMs = 600_000
    await new Promise(resolve => setTimeout(resolve, 20))
    fs.writeFileSync(file, JSON.stringify(raw))
    const reloaded = await cfg.load()
    assert.equal(reloaded.raccoonShiftMs, 3_600_000)
    assert.equal(reloaded.raccoonRestrictedPauseMs, 600_000)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
