/**
 * 018：raccoon 单账号并发上限、满载排队/超时、半开单探测、429 模型级限流。
 * 全部离线：假 provider 替掉真实上游，不碰网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { Config } from '../src/config.js'
import { ChannelStore } from '../src/breaker.js'
import { ComboStore } from '../src/combo-store.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { classifyRaccoonError, MODEL_RATE_LIMIT_MS } from '../src/providers/raccoon.js'

async function tempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-018-'))
  return { store: new Store(path.join(dir, 'accounts.json')), dir }
}

function cred(nickname) {
  return { access_token: `tok-${nickname}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('018 config：默认值 3 / 30000 / 1500000，环境变量可覆盖', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-018-cfg-'))
  const saved = { ...process.env }
  try {
    delete process.env.CBG_RACCOON_MAX_CONCURRENCY
    delete process.env.CBG_RACCOON_QUEUE_TIMEOUT_MS
    delete process.env.CBG_RACCOON_MODEL_RATE_LIMIT_MS
    const defaults = await new Config(path.join(dir, 'config.json')).load()
    assert.equal(defaults.raccoonMaxConcurrency, 3)
    assert.equal(defaults.raccoonQueueTimeoutMs, 30000)
    assert.equal(defaults.raccoonModelRateLimitMs, 1_500_000)

    process.env.CBG_RACCOON_MAX_CONCURRENCY = '4'
    process.env.CBG_RACCOON_QUEUE_TIMEOUT_MS = '1234'
    process.env.CBG_RACCOON_MODEL_RATE_LIMIT_MS = '60000'
    const overridden = await new Config(path.join(dir, 'config2.json')).load()
    assert.equal(overridden.raccoonMaxConcurrency, 4)
    assert.equal(overridden.raccoonQueueTimeoutMs, 1234)
    assert.equal(overridden.raccoonModelRateLimitMs, 60000)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 pool：raccoon 单账号并发上限 3，占位在 await 前同步完成，超时返回 null 并标记 capacityTimedOut', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const logLines = []
    const pool = new Pool({ store, log: line => logLines.push(String(line)) })
    const p1 = await pool.pick('m', new Set(), 'raccoon')
    const p2 = await pool.pick('m', new Set(), 'raccoon')
    const p3 = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(p1 && p2 && p3, '前三个请求应拿到账号')
    const opts = { queueTimeoutMs: 30 }
    const p4 = await pool.pick('m', new Set(), 'raccoon', opts)
    assert.equal(p4, null, '第四个请求超过并发上限，等待超时返回 null')
    assert.equal(opts.capacityTimedOut, true)
    assert.ok(logLines.some(l => l.includes('满载等待')), '应记录进入等待')
    assert.ok(logLines.some(l => l.includes('超时')), '应记录超时')
    pool.release(p1.account.id)
    const p5 = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(p5, '释放后应能再选到')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 pool：满载时第二个请求等待 release 后被唤醒并选中', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const config = { load: async () => ({ raccoonMaxConcurrency: 1, raccoonQueueTimeoutMs: 2000 }) }
    const pool = new Pool({ store, config })
    const first = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(first)
    let second = null
    const pending = pool.pick('m', new Set(), 'raccoon').then(value => { second = value })
    await sleep(30)
    assert.equal(second, null, '未释放前第二个请求仍在等待')
    pool.release(first.account.id)
    await pending
    assert.ok(second, '释放后等待者应被唤醒并拿到账号')
    pool.release(second.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 pool：等待期间 abort 信号尽快退出', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const config = { load: async () => ({ raccoonMaxConcurrency: 1, raccoonQueueTimeoutMs: 5000 }) }
    const pool = new Pool({ store, config })
    const first = await pool.pick('m', new Set(), 'raccoon')
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = pool.pick('m', new Set(), 'raccoon', { signal: controller.signal })
    await sleep(20)
    controller.abort()
    const result = await pending
    assert.equal(result, null)
    assert.ok(Date.now() - startedAt < 1000, 'abort 后应尽快退出而不是等满超时')
    pool.release(first.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('031 pool：buddy 并发上限 + 500ms 间隔并存（间隔排队，不把并发压成 1）', async () => {
  const { store, dir } = await tempStore()
  try {
    // 生产形态：buddyMinIntervalMs 恒有值（config.js:82 默认 500ms）。间隔是「每号节奏」，
    // 必须排队等到能发；过去直接 429，同一账号的 5 并发会被压成 1（评审 #1 的回归锚）。
    const a = toAccountEntry(cred('甲'), { nickname: '甲' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const config = {
      load: async () => ({
        raccoonMaxConcurrency: 1, raccoonQueueTimeoutMs: 10,
        buddyMinIntervalMs: 500, buddyQueueTimeoutMs: 3000,
      }),
    }
    const pool = new Pool({ store, config })
    const picked = await Promise.all(Array.from({ length: 6 }, () => pool.pick('m', new Set(), 'buddy')))
    assert.equal(picked.filter(Boolean).length, 5, '默认 5 并发，第 6 个排队超时')
    for (const one of picked.filter(Boolean)) pool.release(one.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('031 pool：槽位渠道以外的渠道（codearts）不继承任何节流参数', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'codearts' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    // 商汤参数有值也不该影响 codearts（030 对它是无节流、无并发上限）。
    const config = {
      load: async () => ({
        raccoonMaxConcurrency: 1, raccoonMinIntervalMs: 1000, raccoonHourlyLimit: 1,
        buddyMinIntervalMs: 1000, buddyMaxConcurrency: 1,
      }),
    }
    const pool = new Pool({ store, config })
    const startedAt = Date.now()
    const picked = await Promise.all(Array.from({ length: 3 }, () => pool.pick('m', new Set(), 'codearts')))
    assert.equal(picked.filter(Boolean).length, 3)
    assert.ok(Date.now() - startedAt < 500, 'codearts 不该被 1000ms 间隔或并发 1 挡住')
    for (const one of picked) pool.release(one.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('031 pool：buddyMaxConcurrency=0 表示不限并发', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const config = { load: async () => ({ buddyMaxConcurrency: 0, raccoonQueueTimeoutMs: 10 }) }
    const pool = new Pool({ store, config })
    const picked = await Promise.all(Array.from({ length: 6 }, () => pool.pick('m', new Set(), 'buddy')))
    assert.equal(picked.filter(Boolean).length, 6)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 pool：半开态只允许一个在途探测，成功后清零并记录恢复日志', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'raccoon' })
    const past = Date.now() - 1000
    a.restrictedUntil = past
    a.restrictedCount = 1
    a.restrictedErrorCode = 200109
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const logLines = []
    const config = { load: async () => ({ raccoonMaxConcurrency: 2, raccoonQueueTimeoutMs: 20 }) }
    const pool = new Pool({ store, config, log: line => logLines.push(String(line)) })
    const first = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(first, '半开到期账号应允许单探测')
    assert.ok(logLines.some(l => l.includes('半开探测')), '应记录半开探测日志')
    const second = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(second, null, '已有在途探测时不得并发再探测')
    pool.release(first.account.id)
    await pool.reportSuccess(first.account.id, 'm')
    const st = (await store.read()).accounts[0]
    assert.equal(st.restrictedUntil, 0)
    assert.equal(st.restrictedCount, 0)
    assert.ok(logLines.some(l => l.includes('风控恢复')), '应记录恢复日志')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 pool：半开探测再次受限按 015 规则翻倍（3h→6h）', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'raccoon' })
    const now = Date.now()
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const pool = new Pool({ store })
    await pool.reportRestricted(a.id, { errorCode: 200109, reason: '首次', now: now - 4 * 3600_000 })
    const before = (await store.read()).accounts[0]
    assert.equal(before.restrictedCount, 1)
    assert.ok(before.restrictedUntil < now, '已到期进入半开态')
    const picked = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(picked, '半开态可选')
    pool.release(picked.account.id)
    await pool.reportRestricted(a.id, { errorCode: 200109, reason: '再次', now })
    const after = (await store.read()).accounts[0]
    assert.equal(after.restrictedCount, 2)
    assert.equal(after.restrictedUntil, now + 6 * 3600_000)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('018 分类：429 user_model_rate_limited 归 rate_limited，默认 25min；风控码优先；其他 429 仍 60s', () => {
  const before = Date.now()
  const modelLimited = classifyRaccoonError(429, JSON.stringify({ code: 'user_model_rate_limited', message: 'user_model_rate_limited' }))
  assert.equal(modelLimited.kind, 'rate_limited')
  assert.equal(modelLimited.retryable, true)
  assert.ok(modelLimited.resetAtMs >= before + MODEL_RATE_LIMIT_MS - 1000)
  assert.ok(modelLimited.resetAtMs <= Date.now() + MODEL_RATE_LIMIT_MS + 1000)
  assert.equal(MODEL_RATE_LIMIT_MS, 25 * 60 * 1000)

  // 仅文案带标记也识别
  const byMessage = classifyRaccoonError(429, JSON.stringify({ error: { message: 'Rate limit: user_model_rate_limited' } }))
  assert.equal(byMessage.kind, 'rate_limited')
  assert.ok(byMessage.resetAtMs >= before + MODEL_RATE_LIMIT_MS - 1000)

  // 风控优先于 429 模型级标记
  const risk = classifyRaccoonError(429, JSON.stringify({ code: 200109, message: 'user_model_rate_limited 异常调用' }))
  assert.equal(risk.kind, 'restricted')
  assert.equal(risk.code, 200109)

  // 普通 429 仍 60 秒
  const normal = classifyRaccoonError(429, JSON.stringify({ message: 'too many requests' }))
  assert.equal(normal.kind, 'rate_limited')
  assert.ok(normal.resetAtMs <= Date.now() + 60_000 + 1000)
  assert.ok(normal.resetAtMs < before + 120_000)
})

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function fakeProvider(id, handler) {
  return {
    id, displayName: id, modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: 'sn-test', name: 'sn-test', object: 'model' }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ accounts = 1, providerChat, combos = null, extraSettings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-018-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (let i = 0; i < accounts; i += 1) {
    entries.push(toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: `号${i}`, user_id: `uid-${i}` },
      { nickname: `号${i}`, provider: 'raccoon' },
    ))
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const channelStore = new ChannelStore(dir)
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '',
    ...extraSettings,
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't018', name: 't018' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  __clearProviders()
  registerProvider(fakeProvider('raccoon', providerChat))
  const srv = createServer({
    config, pool, store, usageDb,
    comboStore: combos === null ? null : new ComboStore(comboFile),
    channelStore, log: () => {},
  })
  srv.primeKeys(settings)
  await srv.listen()
  const port = srv.server.address().port
  const base = `http://127.0.0.1:${port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, store, pool, key, close }
}

test('018 server 直连：满载超时回 429 rate_limited + Retry-After，不是 no_account', async () => {
  let releaseFirst = null
  const gate = new Promise(resolve => { releaseFirst = resolve })
  const ctx = await setup({
    accounts: 1,
    extraSettings: { raccoonMaxConcurrency: 1, raccoonQueueTimeoutMs: 80 },
    providerChat: async (credential, body) => {
      await gate
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const send = () => fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    const firstPromise = send()
    await sleep(60)
    const second = await send()
    assert.equal(second.status, 429)
    assert.equal(second.headers.get('retry-after'), '1')
    const body = await second.json()
    assert.equal(body.error.code, 'rate_limited')
    assert.equal(body.error.type, 'rate_limit_error')
    releaseFirst()
    const first = await firstPromise
    assert.equal(first.status, 200)
  } finally {
    releaseFirst()
    await ctx.close()
  }
})

test('018 server combo：满载超时同样回 429 + Retry-After', async () => {
  let releaseFirst = null
  const gate = new Promise(resolve => { releaseFirst = resolve })
  const ctx = await setup({
    accounts: 1,
    extraSettings: { raccoonMaxConcurrency: 1, raccoonQueueTimeoutMs: 80 },
    combos: [{
      name: 'c1', description: '组合', enabled: true,
      members: [{ provider: 'raccoon', model: 'sn-test', weight: 1, fallbackOnly: false, enabled: true }],
    }],
    providerChat: async (credential, body) => {
      await gate
      return sseResponse(body.model, 'combo-ok')
    },
  })
  try {
    const send = () => fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'combo/c1', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    const firstPromise = send()
    await sleep(60)
    const second = await send()
    assert.equal(second.status, 429)
    assert.equal(second.headers.get('retry-after'), '1')
    const body = await second.json()
    assert.equal(body.error.code, 'rate_limited')
    releaseFirst()
    const first = await firstPromise
    assert.equal(first.status, 200)
  } finally {
    releaseFirst()
    await ctx.close()
  }
})
