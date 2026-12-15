/**
 * 024：商汤风控加固。全部离线：假 provider 替掉真实上游，不碰网络。
 * R1 全受限/熔断出口（429 + reason + reset_at + track 真实 provider）
 * R2 模型目录按渠道保留（byProvider）
 * R3 每账号节流（最小间隔/小时上限/恢复降速期，0 关闭）
 * R4 会话头：每请求随机 sessionId、每尝试随机 turnId，无 Call-Kind / Title
 * R5 配置默认值
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { ComboStore } from '../src/combo-store.js'
import { openUsageDb, closeUsageDb, listRecent } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { Config } from '../src/config.js'
import { authHeaders as authHeadersForTest } from '../src/providers/raccoon.js'

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function restrictedError(code = 200109) {
  const error = new Error('检测到异常调用或非官方客户端访问，账号已临时限制使用')
  error.name = 'RaccoonError'
  error.status = 429
  error.code = code
  error.kind = 'restricted'
  error.retryable = true
  error.rawBody = JSON.stringify({ code, message: error.message })
  return error
}

function fakeProvider(id, handler, fetchModels = async () => [{ id: 'sn-test', name: 'sn-test', object: 'model' }]) {
  return {
    id, displayName: id, modelPrefixes: [],
    chat: handler,
    fetchModels,
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ accounts = 2, providerChat, combos = null, extraSettings = {}, fetchModels = undefined, providers = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024-'))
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
    modelsTtlMs: 0, upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '',
    raccoonMaxConcurrency: 2, raccoonQueueTimeoutMs: 30_000,
    ...extraSettings,
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't024', name: 't024' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  __clearProviders()
  const calls = []
  const handler = async (credential, body, opts) => {
    calls.push({ credential, body, opts })
    return providerChat(credential, body, opts, calls.length)
  }
  if (providers !== null) {
    for (const p of providers) registerProvider(p)
  } else {
    registerProvider(fakeProvider('raccoon', handler, fetchModels))
  }
  const srv = createServer({ config, pool, store, usageDb, comboStore: combos === null ? null : new ComboStore(comboFile), channelStore, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, store, pool, channelStore, key, settings, calls, entries, close, usageDb, dir }
}

function postChat(base, key, body) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// ── R1：全受限 / 熔断出口 ──────────────────────────────────────

test('024 R1：渠道熔断（无账号可尝试）→ 429 rate_limited + reason=channel_tripped + reset_at + Retry-After，track 记真实渠道', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async (cred, body) => sseResponse(body.model, 'ok') })
  try {
    await ctx.channelStore.trip('raccoon', { reason: '风控', errorCode: 200109, until: Date.now() + 3600_000 })
    await ctx.pool.refreshTripped()
    const res = await postChat(ctx.base, ctx.key, { model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get('retry-after')) >= 1, '429 带 Retry-After')
    const body = await res.json()
    assert.equal(body.error.type, 'rate_limit_error')
    assert.equal(body.error.code, 'rate_limited')
    assert.equal(body.error.reason, 'channel_tripped')
    assert.equal(body.error.provider, 'raccoon')
    assert.ok(body.error.reset_at, '429 带 reset_at')
    assert.equal(ctx.calls.length, 0, '熔断期间不打上游')
    const row = listRecent(ctx.usageDb, { limit: 1 })[0]
    assert.equal(row.status, 429)
    assert.equal(row.provider, 'raccoon', 'track 必须记真实渠道而不是默认 buddy')
  } finally { await ctx.close() }
})

test('024 R1：全部账号风控受限 → 429 reason=account_restricted，reset_at 取最早恢复时刻', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async () => { throw restrictedError(200109) } })
  try {
    const before = Date.now()
    const res = await postChat(ctx.base, ctx.key, { model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(body.error.type, 'rate_limit_error')
    assert.ok(body.error.reset_at)
    assert.ok(body.error.reason === 'account_restricted' || body.error.reason === 'channel_tripped', `reason=${body.error.reason}`)
    const firstAfter = listRecent(ctx.usageDb, { limit: 2 })[0]
    assert.equal(firstAfter.status, 429)
    assert.equal(firstAfter.provider, 'raccoon')
    assert.equal(firstAfter.account, '号1')
    const resetMs = Date.parse(body.error.reset_at)
    assert.ok(resetMs > before, 'reset_at 在未来')
  } finally { await ctx.close() }
})

test('024 R1：pool.unavailableSummary 区分 throttled / rate_limited / no_account', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024s-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const a = toAccountEntry({ access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), user_id: 'u' }, { nickname: 'a', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const settings = { raccoonMinIntervalMs: 60_000, raccoonHourlyLimit: 40, raccoonRampUpMs: 1000 }
    const pool = new Pool({ store, config: { load: async () => settings } })
    const picked = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(picked !== null)
    pool.release(picked.account.id)
    let s = await pool.unavailableSummary('m')
    assert.equal(s.reason, 'throttled')
    assert.ok(s.resetAt > Date.now())
    // 限流优先于节流
    await pool.reportLimited(a.id, 'm', Date.now() + 120_000)
    s = await pool.unavailableSummary('m')
    assert.equal(s.reason, 'rate_limited')
    const empty = new Pool({ store: new Store(path.join(dir, 'empty.json')) })
    const s2 = await empty.unavailableSummary('m')
    assert.equal(s2.reason, 'no_account')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ── R2：模型目录按渠道保留 ─────────────────────────────────────

test('024 R2：raccoon 渠道熔断时保留上次模型目录，不把 sn-* 抹掉；channelsForModel 为空时不退回全渠道', async () => {
  let fetchCount = 0
  const ctx = await setup({
    accounts: 1,
    fetchModels: async () => { fetchCount += 1; return [{ id: 'sn-test', name: 'sn-test', object: 'model' }] },
    providerChat: async (cred, body) => sseResponse(body.model, 'ok'),
  })
  try {
    const first = await (await fetch(`${ctx.base}/v1/models`, { headers: { authorization: `Bearer ${ctx.key}` } })).json()
    assert.ok(first.data.some(m => m.id === 'sn-test'), '首次目录包含 sn-test')
    assert.equal(fetchCount, 1)
    // 让 TTL 立即过期并熔断 raccoon → 本次拉不到号，但应保留上次结果
    ctx.settings.modelsTtlMs = 0
    await ctx.channelStore.trip('raccoon', { reason: '风控', errorCode: 200109, until: Date.now() + 3600_000 })
    await ctx.pool.refreshTripped()
    const second = await (await fetch(`${ctx.base}/v1/models`, { headers: { authorization: `Bearer ${ctx.key}` } })).json()
    assert.ok(second.data.some(m => m.id === 'sn-test'), '熔断期间仍保留 sn-test')
    // 请求该模型：应 429（渠道熔断）而不是 404 model_not_found
    const res = await postChat(ctx.base, ctx.key, { model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(body.error.reason, 'channel_tripped')
  } finally { await ctx.close() }
})

test('024 R2：模型目录里找不到模型（目录非空）→ 404 model_not_found，不退回全渠道', async () => {
  const ctx = await setup({ accounts: 1, providerChat: async (cred, body) => sseResponse(body.model, 'ok') })
  try {
    const res = await postChat(ctx.base, ctx.key, { model: 'other-model', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, 'model_not_found')
    assert.equal(ctx.calls.length, 0, '不退回全渠道尝试其它模型')
  } finally { await ctx.close() }
})

// ── R3：每账号节流 ─────────────────────────────────────────────

test('024 R3：最小间隔带抖动——间隔内再次 pick 返回 null，到期后可选；0 关闭', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024m-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const a = toAccountEntry({ access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), user_id: 'u' }, { nickname: 'a', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const settings = { raccoonMinIntervalMs: 80, raccoonHourlyLimit: 0, raccoonRampUpMs: 0 }
    const pool = new Pool({ store, config: { load: async () => settings } })
    const p1 = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(p1 !== null)
    pool.release(p1.account.id)
    const p2 = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(p2, null, '间隔内被节流')
    await new Promise(resolve => setTimeout(resolve, 120))
    const p3 = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(p3 !== null, '间隔到期后可再次选号')
    pool.release(p3.account.id)
    // 0 关闭节流
    const off = new Pool({ store, config: { load: async () => ({ raccoonMinIntervalMs: 0, raccoonHourlyLimit: 0 }) } })
    const o1 = await off.pick('m', new Set(), 'raccoon')
    off.release(o1.account.id)
    const o2 = await off.pick('m', new Set(), 'raccoon')
    assert.ok(o2 !== null, '0 关闭节流')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('024 R3：每小时上限——窗口内达到上限后节流，reset_at 为最早解禁时刻', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024h-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const a = toAccountEntry({ access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), user_id: 'u' }, { nickname: 'a', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const settings = { raccoonMinIntervalMs: 0, raccoonHourlyLimit: 3, raccoonRampUpMs: 0 }
    const pool = new Pool({ store, config: { load: async () => settings } })
    for (let i = 0; i < 3; i += 1) {
      const p = await pool.pick('m', new Set(), 'raccoon')
      assert.ok(p !== null, `第 ${i + 1} 次可选`)
      pool.release(p.account.id)
    }
    const blocked = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(blocked, null, '达到每小时上限后被节流')
    const summary = await pool.unavailableSummary('m')
    assert.equal(summary.reason, 'throttled')
    assert.ok(summary.resetAt > Date.now())
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('024 R3：风控恢复后进入降速期（间隔×2、上限÷2），到期恢复正常', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024r-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const a = toAccountEntry({ access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), user_id: 'u' }, { nickname: 'a', provider: 'raccoon' })
    await store.mutate(state => ({ ...state, accounts: [a] }))
    const settings = { raccoonMinIntervalMs: 1000, raccoonHourlyLimit: 4, raccoonRampUpMs: 120 }
    const pool = new Pool({ store, config: { load: async () => settings } })
    await pool.reportRestricted(a.id, { errorCode: 200109, reason: 'x', now: Date.now() - 10 })
    // reportSuccess 检测到 wasRestricted → 进入降速期
    await pool.reportSuccess(a.id, 'm')
    const first = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(first !== null)
    pool.release(first.account.id)
    // 降速期：间隔 2×1000ms（+抖动）> 300ms，仍然被节流
    await new Promise(resolve => setTimeout(resolve, 300))
    const during = await pool.pick('m', new Set(), 'raccoon')
    assert.equal(during, null, '降速期内间隔翻倍')
    // 降速期结束 + 间隔到期后可再选
    await new Promise(resolve => setTimeout(resolve, 1000))
    const after = await pool.pick('m', new Set(), 'raccoon')
    assert.ok(after !== null, '降速期与间隔都结束后恢复')
    pool.release(after.account.id)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ── R4：会话头 ─────────────────────────────────────────────────

test('024 R3：模型目录拉取（internal）不占节流预算，随后的对话请求仍可选号', async () => {
  const ctx = await setup({
    accounts: 1,
    extraSettings: { raccoonMinIntervalMs: 60_000, raccoonHourlyLimit: 0 },
    providerChat: async (cred, body) => sseResponse(body.model, 'ok'),
  })
  try {
    const list = await fetch(`${ctx.base}/v1/models`, { headers: { authorization: `Bearer ${ctx.key}` } })
    assert.equal(list.status, 200)
    const res = await postChat(ctx.base, ctx.key, { model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 200, '拉过一次模型目录后，真实对话不应被最小间隔节流')
  } finally { await ctx.close() }
})

test('024 R1：combo 全部渠道不可用 → 429 unavailable 且 track 记真实渠道', async () => {
  const ctx = await setup({
    accounts: 1,
    combos: [{ name: 'c1', description: '组合', enabled: true, members: [{ provider: 'raccoon', model: 'sn-test', weight: 1, fallbackOnly: false, enabled: true }] }],
    providerChat: async () => { throw restrictedError(200109) },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, { model: 'combo/c1', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(body.error.type, 'rate_limit_error')
    assert.ok(['account_restricted', 'channel_tripped'].includes(body.error.reason), `reason=${body.error.reason}`)
    assert.ok(body.error.reset_at)
    const row = listRecent(ctx.usageDb, { limit: 1 })[0]
    assert.equal(row.provider, 'raccoon')
  } finally { await ctx.close() }
})

test('024 R4：authHeaders 发 X-RACCOON-Session-ID / Turn-ID，不发 Title / Call-Kind', () => {
  const headers = authHeadersForTest({ access_token: 'tok', office_identity: '' }, {
    stream: true,
    llmContext: { sessionId: 's1', turnId: 't1', title: 'x', callKind: 'combo' },
  })
  assert.equal(headers['X-RACCOON-Session-ID'], 's1')
  assert.equal(headers['X-RACCOON-Turn-ID'], 't1')
  assert.equal(headers['X-RACCOON-Title'], undefined)
  assert.equal(headers['X-RACCOON-Call-Kind'], undefined)
})

test('024 R4：直连每请求/每尝试 sessionId 与 turnId 均为独立 UUID，不再是网关 requestId', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async (cred, body) => sseResponse(body.model, 'ok') })
  try {
    const res = await postChat(ctx.base, ctx.key, { model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 200)
    const requestId = res.headers.get('x-request-id')
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    assert.ok(ctx.calls.length >= 1)
    assert.match(ctx.calls[0].opts.llmContext.sessionId, uuid)
    assert.match(ctx.calls[0].opts.llmContext.turnId, uuid)
    assert.notEqual(ctx.calls[0].opts.llmContext.sessionId, requestId)
    assert.equal(ctx.calls[0].opts.llmContext.callKind, undefined)
    assert.equal(ctx.calls[0].opts.llmContext.title, undefined)
  } finally { await ctx.close() }
})

// ── R5：配置默认值 ─────────────────────────────────────────────

test('024 R5：config 默认 raccoonMinIntervalMs=10000 / raccoonHourlyLimit=40 / raccoonRampUpMs=1800000，0 可关闭', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-024c-'))
  try {
    const cfg = new Config(path.join(dir, 'config.json'))
    const s = await cfg.load()
    assert.equal(s.raccoonMinIntervalMs, 10_000)
    assert.equal(s.raccoonHourlyLimit, 40)
    assert.equal(s.raccoonRampUpMs, 1_800_000)
    await cfg.patch({ raccoonMinIntervalMs: 0, raccoonHourlyLimit: 0, raccoonRampUpMs: 0 })
    const off = await new Config(path.join(dir, 'config.json')).load()
    assert.equal(off.raccoonMinIntervalMs, 0)
    assert.equal(off.raccoonHourlyLimit, 0)
    assert.equal(off.raccoonRampUpMs, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
