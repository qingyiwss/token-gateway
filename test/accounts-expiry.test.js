/**
 * buddy 账号「最早到期」：/admin/api/accounts 的 balance.nextExpireAt 取自
 * 有效且仍有剩余的包里最早的 deductionEndTime（口径与选号 #expireKey 一致）。
 * 全部离线：假 provider + 临时目录。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Config } from '../src/config.js'
import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

function buddyProvider(balance) {
  return {
    id: 'buddy',
    displayName: 'buddy',
    modelPrefixes: [],
    endpoint: 'https://upstream.test',
    headerBuilder: () => ({ 'x-test': '1' }),
    chat: async () => new Response('', { status: 500 }),
    fetchModels: async () => [],
    fetchBalance: async () => balance,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup(balance) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-acct-expiry-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify({ port: 0, host: '127.0.0.1', adminKey: 'test-admin-key' }))
  const config = new Config(file)
  const store = new Store(path.join(dir, 'accounts.json'))
  const entry = toAccountEntry(
    { access_token: 'tok-1', refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: '甲', user_id: 'uid-1' },
    { nickname: '甲', provider: 'buddy' },
  )
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const channelStore = new ChannelStore(dir)
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  __clearProviders()
  registerProvider(buddyProvider(balance))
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
  return { base, close }
}

const admin = { headers: { 'x-admin-key': 'test-admin-key' } }

test('账号页：buddy balance.nextExpireAt 取有效且有余量包的最早 deductionEndTime', async () => {
  const now = Date.now()
  const early = now + 2 * 86400_000
  const late = now + 9 * 86400_000
  const ctx = await setup({
    total: 300, expiring: 300, permanent: 0, activePackageCount: 2, fetchedAt: now,
    packages: [
      { remaining: 100, active: false, deductionEndTime: now + 3600_000 }, // 已失效：不算
      { remaining: 0, active: true, deductionEndTime: now + 1800_000 },   // 没余量：不算
      { remaining: 100, active: true, deductionEndTime: late },
      { remaining: 200, active: true, deductionEndTime: early },
    ],
  })
  try {
    const body = await (await fetch(`${ctx.base}/admin/api/accounts`, admin)).json()
    const balance = body.accounts[0].balance
    assert.equal(balance.nextExpireAt, early, '应取有效且有剩余包的最早扣减截止')
  } finally {
    await ctx.close()
  }
})

test('账号页：没有 packages 或查不到余额时 balance.nextExpireAt 为 null', async () => {
  const ctx = await setup(null)
  try {
    const body = await (await fetch(`${ctx.base}/admin/api/accounts`, admin)).json()
    assert.equal(body.accounts[0].balance, null)
  } finally {
    await ctx.close()
  }
  const ctx2 = await setup({ total: 50, expiring: 0, permanent: 50, activePackageCount: 1, fetchedAt: Date.now(), packages: [] })
  try {
    const body = await (await fetch(`${ctx2.base}/admin/api/accounts`, admin)).json()
    assert.equal(body.accounts[0].balance.nextExpireAt, null)
  } finally {
    await ctx2.close()
  }
})

/** 把毫秒格式化成上游 CycleEndTime 那种北京墙上时间字符串。 */
function beijingWallClock(ms) {
  const d = new Date(ms + 8 * 3600_000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

test('035 账号页：体验版 dedEnd 2035 + cycleEnd 近期 → nextExpireAt 取 cycleEnd', async () => {
  const now = Date.now()
  // 周期结束 = 3 天后整秒（动态算，避免写死日期跨天后失效）
  const cycleEndMs = Math.floor((now + 3 * 86400_000) / 1000) * 1000
  const ctx = await setup({
    total: 2611.41, expiring: 411.41, permanent: 2200, activePackageCount: 2, fetchedAt: now,
    packages: [
      { remaining: 411.41, active: true, deductionEndTime: Date.parse('2035-02-09T12:16:13+08:00'), cycleEndTime: beijingWallClock(cycleEndMs) },
      { remaining: 2200, active: true, deductionEndTime: now + 20 * 86400_000 },
    ],
  })
  try {
    const body = await (await fetch(`${ctx.base}/admin/api/accounts`, admin)).json()
    assert.equal(body.accounts[0].balance.nextExpireAt, cycleEndMs, '周期包按 cycleEndTime 算到期，早于裂变包')
  } finally {
    await ctx.close()
  }
})
