/**
 * 031 第二轮评审修复的回归测试。
 *
 * 覆盖：error.quota 标记、reportLimited quotaHint、quota 进 limitedSummary/
 * allLimitedFor/unavailableSummary、账单拉取失败不算 0 消耗、Config.patch 并发、
 * 管理台三个「串行打共享账号」接口的并发锁、/usage/export 公式注入与截断、
 * pick 对过期无 refresh_token 账号不死循环、槽位读失败不当成空、enabled 接口非法 JSON。
 * 全部离线：临时文件 + 假 provider + 替换 globalThis.fetch。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Config } from '../src/config.js'
import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ShiftStore } from '../src/shift.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb, recordUsage } from '../src/usage.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { classifyError } from '../src/upstream.js'
import { classifyRaccoonError, raccoonProvider } from '../src/providers/raccoon.js'
import { createBillingContext } from '../src/billing.js'
import { beijingDayKey } from '../src/claim/raccoon.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const future = () => String(Date.now() + 6 * 3600_000)

function fakeProvider(id, { handler, refresh } = {}) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    endpoint: 'https://upstream.test',
    headerBuilder: () => ({ 'x-test': '1' }),
    chat: handler ?? (async () => new Response('', { status: 500 })),
    fetchModels: async () => [],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: refresh ?? (async credential => credential),
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

function accountEntry(provider, { nickname = '号', credential = {} } = {}) {
  return toAccountEntry(
    {
      access_token: `tok-${nickname}`,
      refresh_token: '',
      expires_at: future(),
      nickname,
      user_id: `uid-${nickname}`,
      ...credential,
    },
    { nickname, provider },
  )
}

async function tempStore(accounts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-031-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  if (accounts.length > 0) await store.mutate(state => ({ ...state, accounts }))
  return { dir, store }
}

async function setupHttp({ accounts = [], stored = {}, providers = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-031-http-'))
  const file = path.join(dir, 'config.json')
  // 显式 port: 0：否则退回默认 8327，与 channel-settings 并行跑会 EADDRINUSE
  fs.writeFileSync(file, JSON.stringify({ port: 0, host: '127.0.0.1', adminKey: 'test-admin-key', ...stored }, null, 2))
  const config = new Config(file)
  const store = new Store(path.join(dir, 'accounts.json'))
  await store.mutate(state => ({ ...state, accounts }))
  const channelStore = new ChannelStore(dir)
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  __clearProviders()
  for (const provider of (providers ?? [fakeProvider('buddy'), fakeProvider('raccoon')])) {
    registerProvider(provider)
  }
  const srv = createServer({ config, pool, store, usageDb, channelStore, log: () => {} })
  srv.primeKeys(await config.load())
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, dir, file, config, store, pool, usageDb, close }
}

const adminHeaders = { 'x-admin-key': 'test-admin-key' }

test('修复：402 与额度文案命中时 error.quota=true（两渠道），普通限流不带', () => {
  const buddy402 = classifyError(402, JSON.stringify({ code: 0, msg: 'x' }))
  assert.equal(buddy402.quota, true)
  assert.equal(buddy402.kind, 'rate_limited')
  const buddyText = classifyError(400, JSON.stringify({ code: 0, msg: '积分不足' }))
  assert.equal(buddyText.quota, true)
  assert.equal(classifyError(429, JSON.stringify({ code: 6004, msg: 'rate limit' })).quota, undefined)

  // 商汤：HTTP 400 但业务码 402 —— status 保留 400，靠 quota 标记让上层识别
  const raccoonQuota = classifyRaccoonError(400, JSON.stringify({ code: 402, message: '积分不足' }))
  assert.equal(raccoonQuota.quota, true)
  assert.equal(raccoonQuota.status, 400)
  assert.equal(raccoonQuota.kind, 'rate_limited')
  assert.equal(raccoonQuota.retryable, true)
  assert.equal(classifyRaccoonError(400, JSON.stringify({ code: 100004, message: 'bad' })).quota, undefined)
})

test('修复：reportLimited 的 quotaHint 识别额度耗尽——写 quotaExhaustedUntil、不写 limits、清槽位', async () => {
  const entry = accountEntry('buddy', { nickname: 'A' })
  const { store } = await tempStore([entry])
  const pool = new Pool({ store, config: { load: async () => ({ buddySpendStep: 100 }) } })
  const picked = await pool.pick('m', new Set(), 'buddy')
  assert.equal(picked.account.id, entry.id)
  pool.release(entry.id)
  assert.notEqual(await pool.shiftHolder('buddy'), null, '先占住槽位')

  // HTTP 400 + quota 标记（商汤业务码 402 的形态）
  await pool.reportLimited(entry.id, 'm', null, 400, true)
  const state = await store.read()
  const account = state.accounts[0]
  assert.ok(Number(account.quotaExhaustedUntil) > Date.now(), '额度耗尽锁到恢复时刻')
  assert.equal(account.limits?.m, undefined, '额度耗尽不写模型级限流')
  assert.equal(pool.shiftReason('buddy').reason, 'quota')
  assert.equal(await pool.shiftHolder('buddy'), null, '额度耗尽后槽位清空')

  const limited = await pool.limitedSummary('m')
  assert.equal(limited.empty, false)
  assert.ok(limited.resetAt >= Number(account.quotaExhaustedUntil) - 1, 'limitedSummary 认 quota')
  const all = await pool.allLimitedFor('m')
  assert.notEqual(all, null, '全员额度耗尽算 allLimited')
  assert.ok(all.resetAt >= Number(account.quotaExhaustedUntil) - 1)
  const summary = await pool.unavailableSummary('m', ['buddy'])
  assert.equal(summary?.reason, 'quota', '不可用原因报 quota')
  assert.equal(summary?.provider, 'buddy')
})

test('修复：reportLimited 普通 429 仍写 limits[model]，不动 quotaExhaustedUntil', async () => {
  const entry = accountEntry('buddy', { nickname: 'A' })
  const { store } = await tempStore([entry])
  const pool = new Pool({ store, config: { load: async () => ({ buddySpendStep: 100 }) } })
  await pool.reportLimited(entry.id, 'm', Date.now() + 60_000, 429, false)
  const account = (await store.read()).accounts[0]
  assert.ok(Number(account.limits.m) > Date.now())
  assert.equal(account.quotaExhaustedUntil, undefined)
  assert.equal(pool.shiftReason('buddy').reason, 'rate_limited')
})

test('修复：账单拉取失败时 todaySpendOf 返回 null（不知道），不是 0', async () => {
  __clearProviders()
  registerProvider(raccoonProvider)
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  try {
    const billing = createBillingContext()
    const account = { id: 'raccoon-bill-fail', credential: { access_token: 'tok' } }
    const now = Date.now()
    const day = beijingDayKey(new Date(now))
    await billing.raccoonTodaySpend(account, day, now)
    assert.equal(billing.todaySpendOf(account, now), null)
  } finally {
    globalThis.fetch = original
    __clearProviders()
  }
})

test('修复：Config.patch 并发保存不互相覆盖', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-031-config-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({ adminKey: 'test-admin-key' }, null, 2))
  const config = new Config(file)
  try {
    await Promise.all([
      config.patch({ buddySpendStep: 111 }),
      config.patch({ raccoonSpendStep: 222 }),
    ])
    const loaded = await config.load()
    assert.equal(loaded.buddySpendStep, 111)
    assert.equal(loaded.raccoonSpendStep, 222)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(raw.buddySpendStep, 111)
    assert.equal(raw.raccoonSpendStep, 222)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('修复：/claims/run 并发只允许一个在跑（第二个 409）', async () => {
  const ctx = await setupHttp({ accounts: [accountEntry('raccoon', { nickname: 'R' })] })
  const original = globalThis.fetch
  // 只拦上游 setting_info；打本机管理接口的请求仍走原 fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(ctx.base)) return original(url, init)
    await sleep(150)
    return {
      status: 200,
      text: async () => JSON.stringify({ code: 0, data: { daily_point_claim: { status: 'claimed', enabled: true, points: 300 } } }),
    }
  }
  try {
    const first = original(`${ctx.base}/admin/api/claims/run`, { method: 'POST', headers: adminHeaders })
    await sleep(50)
    const second = await original(`${ctx.base}/admin/api/claims/run`, { method: 'POST', headers: adminHeaders })
    assert.equal(second.status, 409)
    assert.equal((await second.json()).error, '签到正在进行中，请稍后再试')
    const firstRes = await first
    assert.equal(firstRes.status, 200)
    const payload = await firstRes.json()
    assert.equal(payload.results[0].kind, 'already')
    // 锁在 finally 里复位：跑完后再请求应放行
    const third = await original(`${ctx.base}/admin/api/claims/run`, { method: 'POST', headers: adminHeaders })
    assert.equal(third.status, 200)
  } finally {
    globalThis.fetch = original
    await ctx.close()
  }
})

test('修复：/accounts/refresh-all 走 pool.forceRefresh 并写回新凭据；不可续期的给出原因', async () => {
  const refreshable = accountEntry('raccoon', {
    nickname: '可续期',
    credential: { refresh_token: 'rt-live', expires_at: future() },
  })
  const notRefreshable = accountEntry('buddy', { nickname: '不可续期' })
  const ctx = await setupHttp({
    accounts: [refreshable, notRefreshable],
    providers: [
      fakeProvider('buddy'),
      fakeProvider('raccoon', { refresh: async credential => ({ ...credential, access_token: 'tok-new' }) }),
    ],
  })
  try {
    const res = await fetch(`${ctx.base}/admin/api/accounts/refresh-all`, { method: 'POST', headers: adminHeaders })
    assert.equal(res.status, 200)
    const payload = await res.json()
    assert.equal(payload.okCount, 1)
    assert.equal(payload.total, 2)
    const ok = payload.results.find(r => r.ok === true)
    assert.equal(ok.id, refreshable.id)
    const failed = payload.results.find(r => r.ok === false)
    assert.equal(failed.id, notRefreshable.id)
    assert.equal(failed.reason, '没有 refresh_token，需要重新登录')
    const state = await ctx.store.read()
    assert.equal(state.accounts.find(a => a.id === refreshable.id).credential.access_token, 'tok-new')
  } finally {
    await ctx.close()
  }
})

test('修复：/usage/export CSV 公式注入加单引号前缀，并在 ≤10000 行时 truncated=0', async () => {
  const ctx = await setupHttp({})
  try {
    recordUsage(ctx.usageDb, { rid: 'r1', tenantId: 't', model: '=1+1', account: '+acct', ok: true, status: 200, ms: 1 })
    const res = await fetch(`${ctx.base}/admin/api/usage/export`, { headers: adminHeaders })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-export-rows'), '1')
    assert.equal(res.headers.get('x-export-truncated'), '0')
    const lines = (await res.text()).trim().split('\n')
    const fields = lines[1].split(',')
    assert.equal(fields[5], "'=1+1", '= 开头加单引号')
    assert.equal(fields[6], "'+acct", '+ 开头加单引号')
  } finally {
    await ctx.close()
  }
})

test('修复：/usage/export 超过 10000 行标 truncated=1；恰好 10000 行不标截断', async () => {
  const ctx = await setupHttp({})
  try {
    const insert = ctx.usageDb.prepare(
      'INSERT INTO usage (ts, rid, tenant_id, client, model, account, stream, ok, status, ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
    )
    const now = Date.now()
    ctx.usageDb.exec('BEGIN')
    for (let i = 0; i < 10001; i += 1) {
      insert.run(now + i, `r${i}`, 't', 'cli', 'm', 'acct', 1, 1, 200, 1)
    }
    ctx.usageDb.exec('COMMIT')
    const first = await fetch(`${ctx.base}/admin/api/usage/export`, { headers: adminHeaders })
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-export-rows'), '10000')
    assert.equal(first.headers.get('x-export-truncated'), '1')
    await first.text()

    ctx.usageDb.exec('DELETE FROM usage WHERE id = (SELECT MAX(id) FROM usage)')
    const second = await fetch(`${ctx.base}/admin/api/usage/export`, { headers: adminHeaders })
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('x-export-rows'), '10000')
    assert.equal(second.headers.get('x-export-truncated'), '0', '恰好取满 20 页且无更多行不算截断')
    await second.text()
  } finally {
    await ctx.close()
  }
})

test('修复：pick 遇到过期且无 refresh_token 的账号返回 null（不死循环），并标记需重登', async () => {
  const entry = toAccountEntry(
    { access_token: 'old', refresh_token: '', expires_at: String(Date.now() - 60_000), nickname: '过期号', user_id: 'u-old' },
    { nickname: '过期号', provider: 'buddy' },
  )
  const { store, dir } = await tempStore([entry])
  __clearProviders()
  const pool = new Pool({ store, config: { load: async () => ({}) } })
  try {
    const result = await Promise.race([pool.pick('m', new Set(), 'buddy'), sleep(1500).then(() => 'TIMEOUT')])
    assert.notEqual(result, 'TIMEOUT', 'pick 不能卡在重读循环里')
    assert.equal(result, null)
    const state = await store.read()
    assert.equal(state.accounts[0].needsRelogin, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('修复：槽位文件损坏（非 ENOENT）记日志且不当成空状态悄悄覆盖', async () => {
  const entry = accountEntry('buddy', { nickname: 'A' })
  const { store, dir } = await tempStore([entry])
  fs.writeFileSync(path.join(dir, 'raccoon-shift.json'), '{broken')
  const logs = []
  const pool = new Pool({
    store,
    config: { load: async () => ({ buddySpendStep: 100 }) },
    shiftStore: new ShiftStore(dir),
    log: line => logs.push(String(line)),
  })
  try {
    const picked = await pool.pick('m', new Set(), 'buddy')
    assert.notEqual(picked, null, '读槽位失败不应让选号直接崩')
    assert.ok(logs.some(line => line.includes('[pool] 读槽位状态失败（buddy）')), '应打印读槽位失败日志')
    pool.release(entry.id)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('修复：账号 enabled 接口非法 JSON 返回 400 而不是静默禁用', async () => {
  const entry = accountEntry('buddy', { nickname: 'A' })
  const ctx = await setupHttp({ accounts: [entry] })
  try {
    const res = await fetch(`${ctx.base}/admin/api/accounts/${entry.id}/enabled`, {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: 'not-json',
    })
    assert.equal(res.status, 400)
    assert.equal((await ctx.store.read()).accounts[0].enabled, true, '账号不应被改成停用')
  } finally {
    await ctx.close()
  }
})
