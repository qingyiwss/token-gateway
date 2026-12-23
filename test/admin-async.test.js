/**
 * 020 管理台异步化离线测试：settleWithin、/accounts billsPending、
 * /claims/status 缓存与 force、vendor ETag/304 与缓存头、/admin no-cache。
 * 全部离线：假 provider + 替换 globalThis.fetch，不碰网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { settleWithin } from '../src/spend.js'

function fakeProvider(id, handler) {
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
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ accounts = 1, settings: extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-admin-async-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (let i = 0; i < accounts; i += 1) {
    const entry = toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: `号${i}`, user_id: `uid-${i}` },
      { nickname: `号${i}`, provider: 'raccoon' },
    )
    entries.push(entry)
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const channelStore = new ChannelStore(dir)
  const pool = new Pool({ store, channelStore })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '',
    ...extra,
  }
  const config = { load: async () => settings }
  __clearProviders()
  registerProvider(fakeProvider('raccoon'))
  const srv = createServer({ config, pool, store, usageDb, channelStore, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const port = srv.server.address().port
  const base = `http://127.0.0.1:${port}`
  const admin = { headers: { 'x-admin-key': settings.adminKey } }
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, admin, dir, settings, close }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('settleWithin：预算内完成的返回值，未完成的标为 PENDING 且后台继续', async () => {
  const slow = sleep(60).then(() => 'slow')
  const result = await settleWithin([Promise.resolve('fast'), slow], 10)
  assert.equal(result[0], 'fast')
  assert.ok(result[1] !== 'fast')
  assert.equal(await slow, 'slow')
})

test('/accounts：账单未在预算内返回时先给列表并标记 billsPending，后台完成后下次命中缓存', async () => {
  const ctx = await setup({ settings: { raccoonBillsBudgetMs: 30 } })
  const realFetch = globalThis.fetch
  let billCalls = 0
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.startsWith('https://upstream.test/api/web/points/v1/bills')) {
      billCalls += 1
      await sleep(120)
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return realFetch(url, init)
  }
  try {
    const first = await (await fetch(`${ctx.base}/admin/api/accounts`, ctx.admin)).json()
    assert.equal(first.accounts.length, 1)
    assert.equal(first.billsPending, true)
    await sleep(200)
    const second = await (await fetch(`${ctx.base}/admin/api/accounts`, ctx.admin)).json()
    assert.equal(second.billsPending, false)
    assert.equal(second.accounts[0].todayCredit, 0)
    assert.equal(billCalls, 1, '后台查询应在第一次请求就发出且只发一次')
  } finally {
    globalThis.fetch = realFetch
    await ctx.close()
  }
})

test('/claims/status：TTL 内复用缓存不再打上游，force=1 绕过缓存', async () => {
  const ctx = await setup({ accounts: 1 })
  const realFetch = globalThis.fetch
  let settingCalls = 0
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes('/api/web/office/v3/setting_info')) {
      settingCalls += 1
      return new Response(JSON.stringify({ data: { daily_point_claim: { status: 'claimed', points: 300, enabled: true } } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return realFetch(url, init)
  }
  try {
    const a = await (await fetch(`${ctx.base}/admin/api/claims/status`, ctx.admin)).json()
    const b = await (await fetch(`${ctx.base}/admin/api/claims/status`, ctx.admin)).json()
    assert.equal(settingCalls, 1)
    assert.deepEqual(a.results, b.results)
    assert.equal(a.results[0].claimable, false)
    const forced = await (await fetch(`${ctx.base}/admin/api/claims/status?force=1`, ctx.admin)).json()
    assert.equal(settingCalls, 2)
    assert.equal(forced.results[0].claimedPoints, 300)
  } finally {
    globalThis.fetch = realFetch
    await ctx.close()
  }
})

test('/admin/vendor/*.js 与 assets 都用 no-cache + ETag（部署后不跑旧脚本），If-None-Match 命中返回 304；/admin 为 no-cache', async () => {
  const ctx = await setup({ accounts: 0 })
  try {
    const page = await fetch(`${ctx.base}/admin`)
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('cache-control'), 'no-cache')
    const asset = await fetch(`${ctx.base}/admin/vendor/works-flow-wall.js`)
    assert.equal(asset.status, 200)
    assert.equal(asset.headers.get('cache-control'), 'no-cache')
    const etag = asset.headers.get('etag')
    assert.ok(etag && etag.length > 4)
    const again = await fetch(`${ctx.base}/admin/vendor/works-flow-wall.js`, { headers: { 'if-none-match': etag } })
    assert.equal(again.status, 304)
    const miss = await fetch(`${ctx.base}/admin/vendor/works-flow-wall.js`, { headers: { 'if-none-match': '"nope"' } })
    assert.equal(miss.status, 200)
  } finally {
    await ctx.close()
  }
})

test('/admin/assets/*.js：白名单 + ETag，路径穿越与非法名被拒', async () => {
  const ctx = await setup({ accounts: 0 })
  try {
    const page = await (await fetch(`${ctx.base}/admin`)).text()
    assert.ok(page.includes('<script src="/admin/assets/core.js"></script>'), '页面应引用 src/ui 脚本')
    assert.ok(!/<script>/.test(page), '页面不应再有内联脚本')
    const core = await fetch(`${ctx.base}/admin/assets/core.js`)
    assert.equal(core.status, 200)
    assert.equal(core.headers.get('cache-control'), 'no-cache')
    const etag = core.headers.get('etag')
    assert.ok(etag && etag.length > 4)
    const again = await fetch(`${ctx.base}/admin/assets/core.js`, { headers: { 'if-none-match': etag } })
    assert.equal(again.status, 304)
    const bad = await fetch(`${ctx.base}/admin/assets/..%2Fserver.js`)
    assert.equal(bad.status, 400)
    const missing = await fetch(`${ctx.base}/admin/assets/nope.js`)
    assert.equal(missing.status, 404)
  } finally {
    await ctx.close()
  }
})
