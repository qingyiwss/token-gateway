/**
 * 031 渠道参数接口测试：来源判定（env > 配置文件 > 默认）、原子性（全通过才落盘）、热生效。
 * 全部离线：真 Config 写临时文件，不碰网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { Config } from '../src/config.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

function fakeProvider(id) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    chat: async () => new Response('', { status: 500 }),
    fetchModels: async () => [],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ stored = {}, env = {}, ledgerScheduler = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-channel-settings-'))
  const file = path.join(dir, 'config.json')
  // 显式 port: 0：否则 Config.load 会退回默认端口 8327，与 repair-031 共用同一端口，并行跑就 EADDRINUSE
  fs.writeFileSync(file, JSON.stringify({ port: 0, host: '127.0.0.1', adminKey: 'test-admin-key', ...stored }, null, 2))
  const savedEnv = {}
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  const config = new Config(file)
  const store = new Store(path.join(dir, 'accounts.json'))
  const channelStore = new ChannelStore(dir)
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  __clearProviders()
  registerProvider(fakeProvider('buddy'))
  registerProvider(fakeProvider('raccoon'))
  const srv = createServer({ config, pool, store, usageDb, channelStore, ledgerScheduler, log: () => {} })
  srv.primeKeys(await config.load())
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, config, file, close }
}

const auth = { headers: { 'x-admin-key': 'test-admin-key', 'content-type': 'application/json' } }

function itemOf(snapshot, channelId, key) {
  const channel = snapshot.channels.find(c => c.id === channelId)
  return channel.items.find(item => item.key === key)
}

test('031 参数页：没有任何配置时全部走默认值', async () => {
  const ctx = await setup()
  try {
    const response = await fetch(`${ctx.base}/admin/api/settings/channels`, { headers: auth.headers })
    assert.equal(response.status, 200)
    const snapshot = await response.json()
    assert.equal(snapshot.channels.length, 2, '两个渠道')
    const step = itemOf(snapshot, 'buddy', 'buddySpendStep')
    assert.equal(step.source, 'default')
    assert.equal(step.value, 100)
    assert.equal(step.default, 100)
    const ledgerTime = itemOf(snapshot, 'raccoon', 'raccoonLedgerTime')
    assert.equal(ledgerTime.value, '08:00')
  } finally {
    await ctx.close()
  }
})

test('031 参数页：配置文件写过的键来源是 config，env 优先级最高', async () => {
  const ctx = await setup({
    stored: { buddySpendStep: 120, raccoonSpendStep: 250 },
    env: { CBG_RACCOON_SPEND_STEP: '260' },
  })
  try {
    const snapshot = await (await fetch(`${ctx.base}/admin/api/settings/channels`, { headers: auth.headers })).json()
    const buddy = itemOf(snapshot, 'buddy', 'buddySpendStep')
    assert.equal(buddy.source, 'config')
    assert.equal(buddy.value, 120)
    const raccoon = itemOf(snapshot, 'raccoon', 'raccoonSpendStep')
    assert.equal(raccoon.source, 'env', 'env 盖过配置文件')
    assert.equal(raccoon.value, 260)
  } finally {
    await ctx.close()
  }
})

test('031 参数页：保存后立即落盘并对配置生效（下一次选号就用新值）', async () => {
  const ctx = await setup()
  try {
    const response = await fetch(`${ctx.base}/admin/api/settings/channels`, {
      method: 'POST',
      headers: auth.headers,
      body: JSON.stringify({ values: { buddySpendStep: 80, raccoonLedgerTime: '09:30' } }),
    })
    assert.equal(response.status, 200)
    const snapshot = await response.json()
    assert.equal(itemOf(snapshot, 'buddy', 'buddySpendStep').value, 80)
    assert.equal(itemOf(snapshot, 'buddy', 'buddySpendStep').source, 'config')
    assert.equal(itemOf(snapshot, 'raccoon', 'raccoonLedgerTime').value, '09:30')

    const stored = JSON.parse(fs.readFileSync(ctx.file, 'utf8'))
    assert.equal(stored.buddySpendStep, 80)
    assert.equal(stored.raccoonLedgerHour, 9)
    assert.equal(stored.raccoonLedgerMinute, 30)

    const settings = await ctx.config.load()
    assert.equal(settings.buddySpendStep, 80, '热生效：load() 直接返回新值')
    assert.equal(settings.raccoonLedgerHour, 9)
  } finally {
    await ctx.close()
  }
})

test('031 参数页：任一项不合法就一个键都不落盘', async () => {
  const ctx = await setup()
  try {
    const response = await fetch(`${ctx.base}/admin/api/settings/channels`, {
      method: 'POST',
      headers: auth.headers,
      body: JSON.stringify({ values: { buddySpendStep: 120, buddyMaxConcurrency: -1 } }),
    })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error, '参数不合法，未保存')
    assert.ok(body.errors.some(text => text.includes('单号并发上限')), '错误要指名哪一项')

    const settings = await ctx.config.load()
    assert.equal(settings.buddySpendStep, 100, '合法的 buddySpendStep 也没写进去')
    assert.equal(settings.buddyMaxConcurrency, 5)
  } finally {
    await ctx.close()
  }
})

test('031 参数页：未知键、非整数、坏时刻都拒绝', async () => {
  const ctx = await setup()
  try {
    const cases = [
      { values: { nope: 1 }, expect: '未知参数' },
      { values: { buddyHourlyLimit: 'abc' }, expect: '必须是整数' },
      { values: { buddyHourlyLimit: 1.5 }, expect: '必须是整数' },
      { values: { raccoonLedgerTime: '25:00' }, expect: 'HH:MM' },
      // 空串与数组过去会被 Number() 静默转成 0（并发 0 = 不限、间隔 0 = 关限速）。
      { values: { buddyMaxConcurrency: '' }, expect: '必须是整数' },
      { values: { buddyMinIntervalMs: [5] }, expect: '必须是整数' },
      { values: {}, expect: '没有要保存的参数' },
    ]
    for (const item of cases) {
      const response = await fetch(`${ctx.base}/admin/api/settings/channels`, {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify(item),
      })
      assert.equal(response.status, 400, JSON.stringify(item))
      const body = await response.json()
      assert.ok(body.errors.some(text => text.includes(item.expect)), `${item.expect} in ${body.errors}`)
    }
    const settings = await ctx.config.load()
    assert.equal(settings.buddyHourlyLimit, 0, '拒绝的请求没改任何东西')
    assert.equal(settings.raccoonLedgerHour, 8)
  } finally {
    await ctx.close()
  }
})

test('031 参数页：没有管理员密钥时不允许读写', async () => {
  const ctx = await setup()
  try {
    const get = await fetch(`${ctx.base}/admin/api/settings/channels`)
    assert.notEqual(get.status, 200)
    const post = await fetch(`${ctx.base}/admin/api/settings/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { buddySpendStep: 10 } }),
    })
    assert.notEqual(post.status, 200)
    const settings = await ctx.config.load()
    assert.equal(settings.buddySpendStep, 100)
  } finally {
    await ctx.close()
  }
})

test('031 参数页：保存台账时刻会立刻重配定时器（不是等重启）', async () => {
  const calls = []
  const ledgerScheduler = {
    configure: async options => { calls.push(options) },
  }
  const ctx = await setup({ ledgerScheduler })
  try {
    const response = await fetch(`${ctx.base}/admin/api/settings/channels`, {
      method: 'POST',
      headers: auth.headers,
      body: JSON.stringify({ values: { raccoonLedgerTime: '09:30' } }),
    })
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1, '保存后应调用一次 configure')
    assert.deepEqual(calls[0], { enabled: true, hour: 9, minute: 30 })
  } finally {
    await ctx.close()
  }
})
