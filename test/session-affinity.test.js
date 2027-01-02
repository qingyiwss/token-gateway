/**
 * 044：会话级粘性路由 + 活跃会话错峰占槽。
 *
 * 离线覆盖：会话键派生、TTL/计数、直连与 combo 的错峰与粘性、
 * 超限解绑、失败改绑、并发排队、免费/最快过期主通道排序，以及配置接口。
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
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { createSessionTracker } from '../src/chat/session-lifecycle.js'
import { SessionAffinity, deriveSessionKey, memberKeyOf } from '../src/session-affinity.js'
import { orderPrimaryMembers } from '../src/chat/combo.js'
import { planComboAttempts } from '../src/combo.js'
import { readSessionSettings } from '../src/settings/session-schema.js'

function sseResponse(model, text = 'ok', credit = 0) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, credit } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function brokenSseResponse() {
  return new Response(`data: ${JSON.stringify({ error: { message: 'stream interrupted' } })}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function fakeProvider(providerId, providerChat, getModels) {
  return {
    id: providerId, displayName: `fake-${providerId}`, modelPrefixes: [],
    chat: providerChat,
    fetchModels: async () => getModels().map(m => ({ ...m })),
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

const DEFAULT_MODELS = [
  { id: 'flash', name: 'flash', object: 'model', free: true, supportsReasoning: false },
  { id: 'pro', name: 'pro', object: 'model', free: false, supportsReasoning: false },
]

async function setup({ accounts = 3, providerId = 'raccoon', extraSettings = {}, combos = null, models = DEFAULT_MODELS, providerChat = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const letters = 'ABCDEFGH'
  const entries = []
  for (let i = 0; i < accounts; i += 1) {
    entries.push(toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: letters[i], user_id: `uid-${i}` },
      { nickname: letters[i], provider: providerId },
    ))
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const channelStore = new ChannelStore(dir)
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key', modelsTtlMs: 300000,
    upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '', raccoonSpendStep: 300,
    raccoonRestrictedPauseMs: 30 * 60_000, ...extraSettings,
  }
  const config = {
    load: async () => settings,
    stored: async () => settings,
    async patch(patch) { Object.assign(settings, patch) },
  }
  const pool = new Pool({ store, channelStore, config })
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't044', name: 't044' })
  let comboStore = null
  if (combos !== null) {
    const comboFile = path.join(dir, 'combos.json')
    fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
    comboStore = new ComboStore(comboFile)
  }
  const calls = []
  const chat = providerChat ?? (async (credential, body) => {
    calls.push({ token: credential.access_token, model: body.model })
    return sseResponse(body.model, 'ok')
  })
  __clearProviders()
  registerProvider(fakeProvider(providerId, async (credential, body, opts) => chat(credential, body, opts), () => models))
  const srv = createServer({ config, pool, store, usageDb, comboStore, channelStore, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const tokenToName = new Map(entries.map(e => [e.credential.access_token, e.nickname]))
  return {
    base, srv, key, calls, entries, tokenToName, channelStore, comboStore,
    async close() {
      await srv.close()
      closeUsageDb(usageDb)
      __clearProviders()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function chat(ctx, { model = 'flash', session = null, text = 'hi', stream = false } = {}) {
  const headers = { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' }
  if (session !== null) headers['x-session-id'] = session
  return fetch(`${ctx.base}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }], ...(stream ? { stream: true } : {}) }),
  })
}

function keyOf(session, model = 'flash') {
  return deriveSessionKey({ headers: { 'x-session-id': session }, body: null, tenantId: 't044', routeTarget: model })
}

test('044 会话键：x-session-id > prompt_cache_key > 首条 user 文本哈希，并带租户与路由', () => {
  assert.equal(deriveSessionKey({
    headers: { 'x-session-id': ' h ' }, body: { prompt_cache_key: 'p', messages: [{ role: 'user', content: 'x' }] },
    tenantId: 't', routeTarget: 'm',
  }), 't|m|h')
  assert.equal(deriveSessionKey({
    headers: {}, body: { prompt_cache_key: ' p ' }, tenantId: 't', routeTarget: 'combo/c',
  }), 't|combo/c|p')
  const a = deriveSessionKey({ body: { messages: [{ role: 'system', content: 's' }, { role: 'user', content: ' hello ' }] }, tenantId: 't', routeTarget: 'm' })
  const b = deriveSessionKey({ body: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }, tenantId: 't', routeTarget: 'm' })
  assert.equal(a, b)
  assert.equal(deriveSessionKey({ body: { messages: [{ role: 'system', content: 's' }] }, tenantId: 't', routeTarget: 'm' }), null)
  const longKey = deriveSessionKey({ headers: { 'x-session-id': 'x'.repeat(300) }, tenantId: 't', routeTarget: 'm' })
  assert.equal(longKey.length, 't|m|'.length + 64, '超长会话标识改为定长哈希')
})

test('044 Responses：转换前读取 prompt_cache_key，原文相同的两个会话错峰到不同账号', async () => {
  const ctx = await setup({ accounts: 3 })
  try {
    const post = cacheKey => fetch(`${ctx.base}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'flash', input: '同一段用户文本', stream: false, prompt_cache_key: cacheKey }),
    })
    const first = await post('cache-a')
    assert.equal(first.status, 200)
    assert.equal((await first.json()).output_text, 'ok')
    const second = await post('cache-b')
    assert.equal(second.status, 200)
    assert.equal((await second.json()).output_text, 'ok')
    assert.equal(ctx.calls.length, 2)
    assert.notEqual(ctx.calls[0].token, ctx.calls[1].token, '不同 prompt_cache_key 必须被当成不同会话')
  } finally {
    await ctx.close()
  }
})

test('044 粘性表：TTL、累计计数、超限、成员占用与解绑', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 300, maxRequests: 2, maxSpend: 10 })
  const k = 't|m|s1'
  affinity.bind(k, { provider: 'p', model: 'm', accountId: 'A', creditDelta: 5, tenantId: 't', routeTarget: 'm' }, 1000)
  assert.equal(affinity.get(k, 1299).requests, 1)
  assert.equal(affinity.isOverLimit(affinity.get(k, 1100)), false)
  affinity.bind(k, { provider: 'p', model: 'm', accountId: 'A', creditDelta: 5, tenantId: 't', routeTarget: 'm' }, 1100)
  assert.equal(affinity.get(k, 1100).requests, 2)
  assert.equal(affinity.isOverLimit(affinity.get(k, 1100)), true)
  assert.equal(affinity.get(k, 1401), null, '超过 stickyTtlMs 自动清理')
  affinity.unbind(k)
  affinity.bind('t|combo/c|s2', { provider: 'p', model: 'm', accountId: 'B', tenantId: 't', routeTarget: 'combo/c' }, 2000)
  assert.equal(affinity.activeAccountCounts('p', 2050, null).get('B'), 1)
  assert.equal(affinity.activeMemberCounts('c', 2050, null).get(memberKeyOf('p', 'm')), 1)
  assert.equal(affinity.activeAccountCounts('p', 2050, 't|combo/c|s2').get('B'), undefined)
  assert.equal(affinity.activeAccountCounts('p', 2200, null).get('B'), undefined, '超过活跃窗不再占槽')
})

test('044 直连并发：3 个新会话错峰占 A/B/C，多轮锁定 且旧会话过活跃窗后新会话收敛回最快到期 A', async () => {
  const ctx = await setup({
    accounts: 6,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      await new Promise(resolve => setTimeout(resolve, 50))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const responses = await Promise.all([chat(ctx, { session: 's1' }), chat(ctx, { session: 's2' }), chat(ctx, { session: 's3' })])
    for (const response of responses) assert.equal(response.status, 200)
    const firstRound = ctx.calls.slice(0, 3).map(c => c.token)
    assert.equal(new Set(firstRound).size, 3, '3 个会话应分到 3 个不同账号')
    const bindings = ['s1', 's2', 's3'].map(s => ctx.srv.affinity.get(keyOf(s)))
    assert.equal(new Set(bindings.map(b => b.accountId)).size, 3)
    ctx.calls.length = 0
    for (const session of ['s1', 's2', 's3']) assert.equal((await chat(ctx, { session })).status, 200)
    assert.deepEqual(ctx.calls.map(c => c.token), bindings.map(b => entriesToken(ctx, b.accountId)), '各自后续轮次锁定原账号')
    const health = await (await fetch(`${ctx.base}/health`)).json()
    assert.equal(health.sessions.activeSessions, 3)
    assert.equal(health.sessions.stickySessions, 3)
  } finally { await ctx.close() }
})

test('044 并发首轮：同一新会话同时发起两条请求也锁到同一账号', async () => {
  const ctx = await setup({
    accounts: 3,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      await new Promise(resolve => setTimeout(resolve, 50))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const responses = await Promise.all([chat(ctx, { session: 'race' }), chat(ctx, { session: 'race' })])
    for (const response of responses) {
      assert.equal(response.status, 200)
      await response.text()
    }
    assert.equal(ctx.calls.length, 2)
    assert.equal(ctx.calls[0].token, ctx.calls[1].token, '同会话并发首轮不能因 tracker 旧快照分落两个账号')
    const entry = ctx.srv.affinity.get(keyOf('race'))
    assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === ctx.calls[0].token).id)
    assert.equal(entry.requests, 2)
  } finally { await ctx.close() }
})

function entriesToken(ctx, accountId) {
  const entry = ctx.entries.find(e => e.id === accountId)
  return entry.credential.access_token
}

test('044 活跃窗：单会话并发只排队不跳号', async () => {
  const ctx = await setup({
    accounts: 3,
    extraSettings: { raccoonMaxConcurrency: 1 },
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      await new Promise(resolve => setTimeout(resolve, 60))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    const bound = ctx.srv.affinity.get(keyOf('s1'))
    ctx.calls.length = 0
    const responses = await Promise.all([chat(ctx, { session: 's1' }), chat(ctx, { session: 's1' })])
    for (const response of responses) assert.equal(response.status, 200)
    assert.equal(ctx.calls.length, 2)
    assert.ok(ctx.calls.every(c => c.token === entriesToken(ctx, bound.accountId)), '同会话并发应等待原账号而不是跳号')
  } finally { await ctx.close() }
})

test('044 商汤粘性首选最小间隔边界：分类与取 nowMs 之间跨过 resetAt 仍能等到原账号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-race-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = [0, 1, 2].map(i => toAccountEntry(
    { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: String.fromCharCode(65 + i), user_id: `uid-${i}` },
    { nickname: String.fromCharCode(65 + i), provider: 'raccoon' },
  ))
  await store.mutate(state => ({ ...state, accounts: entries }))
  const settings = { raccoonMaxConcurrency: 3, raccoonMinIntervalMs: 150, raccoonQueueTimeoutMs: 300 }
  const pool = new Pool({ store, config: { load: async () => settings } })
  const affinityOpts = {
    get preferredAccountId() { return entries[0].id },
    get avoidAccountId() { return null },
    activeAccountCounts: () => new Map(),
    onReserve: () => 'lease',
    onCancel: () => {},
  }
  const realNow = Date.now
  try {
    const first = await pool.pick('flash', new Set(), 'raccoon', { sessionAffinity: affinityOpts })
    pool.release(first.account.id)
    // 复现 CI 慢机时钟抖动：判定「被节流」的 now 在 resetAt 之前一毫秒，
    // 随后计算 wakeAt 的 nowMs 已越过 resetAt。旧实现按 wakeAt > nowMs 过滤，
    // 会丢掉有限唤醒退化成睡满 remaining 并误报超时。
    const pickAt = Math.floor(realNow())
    let hash = 0
    for (const ch of String(first.account.id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    const jitter = ((hash % 1000) / 1000) * 0.25
    const resetCeil = Math.ceil(pickAt + 150 * (1 + jitter))
    // 第一次读时钟（分类节流）落在 resetAt 前一毫秒，之后立即越过 resetAt。
    let firstRead = true
    Date.now = () => {
      if (firstRead) { firstRead = false; return resetCeil - 1 }
      return resetCeil + 1
    }
    const second = await pool.pick('flash', new Set(), 'raccoon', { sessionAffinity: affinityOpts })
    Date.now = realNow
    assert.ok(second !== null, '跨过 resetAt 的那一毫秒不应睡满预算后误报超时')
    assert.equal(second.account.id, entries[0].id, '等到最小间隔后仍打原账号')
    pool.release(second.account.id)
  } finally {
    Date.now = realNow
    await pool.flushSlots?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('044 商汤粘性首选遇最小间隔：等待原账号，超时 429 不跳号', async () => {
  const ctx = await setup({
    accounts: 3,
    extraSettings: { raccoonMaxConcurrency: 3, raccoonMinIntervalMs: 150, raccoonQueueTimeoutMs: 2000 },
  })
  try {
    const first = await chat(ctx, { session: 's1' })
    assert.equal(first.status, 200)
    await first.text()
    const bound = ctx.srv.affinity.get(keyOf('s1'))
    const waited = await chat(ctx, { session: 's1' })
    const waitedText = await waited.text()
    assert.equal(waited.status, 200, waitedText)
    assert.equal(ctx.calls.length, 2)
    assert.equal(ctx.calls[1].token, entriesToken(ctx, bound.accountId), '等待最小间隔后仍打原账号')
  } finally { await ctx.close() }

  const timeout = await setup({
    accounts: 3,
    extraSettings: { raccoonMaxConcurrency: 3, raccoonMinIntervalMs: 1000, raccoonQueueTimeoutMs: 25 },
  })
  try {
    const first = await chat(timeout, { session: 's1' })
    assert.equal(first.status, 200)
    await first.text()
    const bound = timeout.srv.affinity.get(keyOf('s1'))
    const rejected = await chat(timeout, { session: 's1' })
    assert.equal(rejected.status, 429)
    await rejected.text()
    assert.equal(timeout.calls.length, 1, '等待超时不能换到其它账号')
    assert.equal(timeout.srv.affinity.get(keyOf('s1')).accountId, bound.accountId)
  } finally { await timeout.close() }
})

test('044 超限解绑：同一会话达到最大轮数后换新号并清零计数', async () => {
  const ctx = await setup({ accounts: 3, extraSettings: { sessionMaxRequests: 2 } })
  try {
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.equal(ctx.calls[0].token, ctx.calls[1].token)
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.notEqual(ctx.calls[2].token, ctx.calls[0].token, '超限后应换到其它账号')
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.equal(entry.requests, 1)
    assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === ctx.calls[2].token).id)
  } finally { await ctx.close() }
})

test('044 超限解绑：仅按最大积分达到上限时也换新号并清零计数', async () => {
  const ctx = await setup({
    accounts: 3,
    extraSettings: { sessionMaxSpend: 10 },
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      return sseResponse(body.model, 'ok', 5)
    },
  })
  try {
    const first = await chat(ctx, { session: 's1' })
    assert.equal(first.status, 200)
    await first.text()
    const second = await chat(ctx, { session: 's1' })
    assert.equal(second.status, 200)
    await second.text()
    assert.equal(ctx.calls[0].token, ctx.calls[1].token)
    for (let i = 0; i < 50 && (ctx.srv.affinity.get(keyOf('s1'))?.spent ?? 0) !== 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(ctx.srv.affinity.get(keyOf('s1')).spent, 10)
    const third = await chat(ctx, { session: 's1' })
    assert.equal(third.status, 200)
    await third.text()
    assert.notEqual(ctx.calls[2].token, ctx.calls[0].token, '达到最大积分后应换到其它账号')
    for (let i = 0; i < 50 && (ctx.srv.affinity.get(keyOf('s1'))?.spent ?? 0) !== 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.equal(entry.requests, 1)
    assert.equal(entry.spent, 5, '新账号的积分从零开始累计')
    assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === ctx.calls[2].token).id)
  } finally { await ctx.close() }
})

test('044 失败改绑：绑定账号 429 后立刻换号并把新账号写回绑定', async () => {
  const ctx = await setup({
    accounts: 3,
    providerChat: async (credential, body) => {
      const n = ctx.calls.length
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (n === 1) {
        const error = new Error('rate limited, please retry in 1 minute')
        error.kind = 'rate_limited'
        error.retryable = true
        error.resetAtMs = Date.now() + 3600_000
        error.status = 429
        throw error
      }
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.equal(ctx.calls.length, 3)
    assert.equal(ctx.calls[0].token, ctx.calls[1].token, '第二次先尝试原绑定账号')
    assert.notEqual(ctx.calls[0].token, ctx.calls[2].token, '失败后换号')
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === ctx.calls[2].token).id)
  } finally { await ctx.close() }
})

test('044 失败改绑：402 额度耗尽与 buddy 风控受限后都换号并写回绑定', async () => {
  for (const failure of ['quota', 'restricted']) {
    const ctx = await setup({
      accounts: 3,
      providerId: failure === 'restricted' ? 'buddy' : 'raccoon',
      providerChat: async (credential, body) => {
        const n = ctx.calls.length
        ctx.calls.push({ token: credential.access_token, model: body.model })
        if (n === 1) {
          const error = new Error(failure === 'quota' ? 'insufficient credit' : 'restricted account')
          if (failure === 'quota') {
            error.kind = 'rate_limited'
            error.status = 402
            error.retryable = true
            error.quota = true
            error.resetAtMs = Date.now() + 24 * 3600_000
          } else {
            error.kind = 'restricted'
            error.status = 403
            error.retryable = false
            error.code = 11140
          }
          throw error
        }
        return sseResponse(body.model, 'ok')
      },
    })
    try {
      assert.equal((await chat(ctx, { session: 's1' })).status, 200, `${failure}：首轮落在账号 A`)
      assert.equal((await chat(ctx, { session: 's1' })).status, 200, `${failure}：失败后换号成功`)
      assert.equal(ctx.calls.length, 3)
      assert.equal(ctx.calls[0].token, ctx.calls[1].token, `${failure}：第二轮先尝试原绑定账号`)
      assert.notEqual(ctx.calls[0].token, ctx.calls[2].token, `${failure}：失败后换号`)
      const entry = ctx.srv.affinity.get(keyOf('s1'))
      assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === ctx.calls[2].token).id)
    } finally { await ctx.close() }
  }
})

test('044 模型切换：同一会话切到另一模型立即启用新绑定，不被旧模型锁死', async () => {
  const ctx = await setup({ accounts: 3 })
  try {
    assert.equal((await chat(ctx, { session: 's1', model: 'flash' })).status, 200)
    const flashBinding = ctx.srv.affinity.get(keyOf('s1', 'flash'))
    assert.equal(flashBinding.model, 'flash')
    assert.equal((await chat(ctx, { session: 's1', model: 'pro' })).status, 200)
    assert.equal(ctx.calls[1].model, 'pro')
    const proBinding = ctx.srv.affinity.get(keyOf('s1', 'pro'))
    assert.ok(proBinding, '新模型立刻建立独立绑定')
    assert.equal(proBinding.model, 'pro')
    assert.equal(ctx.srv.affinity.get(keyOf('s1', 'flash')).accountId, flashBinding.accountId, '旧模型绑定不被覆盖')
  } finally { await ctx.close() }
})

test('044 Combo：3 个新会话都留在免费主通道并分落 A/B/C；老会话留在原成员', async () => {
  const combos = [{
    name: 'mix', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: true, enabled: true },
    ],
  }]
  const ctx = await setup({
    accounts: 6, combos,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      await new Promise(resolve => setTimeout(resolve, 50))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const responses = await Promise.all(['s1', 's2', 's3'].map(session => chat(ctx, { session, model: 'combo/mix' })))
    for (const response of responses) {
      assert.equal(response.status, 200)
      await response.text()
    }
    assert.ok(ctx.calls.slice(0, 3).every(c => c.model === 'flash'), '3 个新会话都留在免费主成员')
    const tokens = ctx.calls.slice(0, 3).map(c => c.token)
    assert.equal(new Set(tokens).size, 3, '主成员内 3 个会话分落不同账号')
    const s1Binding = ctx.srv.affinity.get(keyOf('s1', 'combo/mix'))
    const s1Token = ctx.entries.find(entry => entry.id === s1Binding.accountId)?.credential.access_token
    assert.ok(s1Token, 's1 绑定账号可对应到实际 token')
    ctx.calls.length = 0
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls[0].model, 'flash', '老会话不横跳到备用')
    assert.equal(ctx.calls[0].token, s1Token)
  } finally { await ctx.close() }
})

test('044 Combo 并发首轮：并列免费主成员时同一新会话也锁到同一个成员与账号', async () => {
  const combos = [{
    name: 'twofree', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: false, enabled: true },
    ],
  }]
  const bothFree = [
    { id: 'flash', name: 'flash', object: 'model', free: true, supportsReasoning: false },
    { id: 'pro', name: 'pro', object: 'model', free: true, supportsReasoning: false },
  ]
  const ctx = await setup({
    accounts: 3, combos, models: bothFree,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      await new Promise(resolve => setTimeout(resolve, 20))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, () =>
      chat(ctx, { session: 'race', model: 'combo/twofree' })))
    for (const response of responses) {
      assert.equal(response.status, 200)
      await response.text()
    }
    assert.equal(new Set(ctx.calls.map(c => c.model)).size, 1, '并列主成员的并发首轮不能各自随机到不同成员')
    assert.equal(new Set(ctx.calls.map(c => c.token)).size, 1, '同一新会话的并发首轮必须落同一账号')
    const entry = ctx.srv.affinity.get(keyOf('race', 'combo/twofree'))
    assert.ok(entry)
    assert.equal(entry.model, ctx.calls[0].model)
    assert.equal(entry.requests, 8)
  } finally { await ctx.close() }
})

test('044 Combo 并发首轮：主成员首试失败时所有兄弟仍走同一份回退计划', async () => {
  const combos = [{
    name: 'three', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'alt', weight: 1, fallbackOnly: false, enabled: true },
    ],
  }]
  const threeFree = [
    { id: 'flash', name: 'flash', object: 'model', free: true, supportsReasoning: false },
    { id: 'pro', name: 'pro', object: 'model', free: true, supportsReasoning: false },
    { id: 'alt', name: 'alt', object: 'model', free: true, supportsReasoning: false },
  ]
  let firstModel = null
  const ctx = await setup({
    accounts: 3, combos, models: threeFree,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (firstModel === null) firstModel = body.model
      if (body.model === firstModel) {
        const error = new Error('temporary failure, please retry in 1 minute')
        error.kind = 'rate_limited'
        error.retryable = true
        error.resetAtMs = Date.now() + 3600_000
        error.status = 429
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, 20))
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, () =>
      chat(ctx, { session: 'race-failure', model: 'combo/three' })))
    for (const response of responses) {
      assert.equal(response.status, 200)
      await response.text()
    }
    const entry = ctx.srv.affinity.get(keyOf('race-failure', 'combo/three'))
    const successes = ctx.calls.filter(c => c.model === entry.model)
    assert.equal(entry.requests, 8)
    assert.equal(new Set(successes.map(c => c.token)).size, 1, '回退成员上的账号必须一致')
  } finally { await ctx.close() }
})

test('044 超限保留旧绑定且两个并发新请求：应锁定同一新账号', async () => {
  const ctx = await setup({ accounts: 3, extraSettings: { sessionMaxRequests: 2 } })
  try {
    assert.equal((await chat(ctx, { session: 'limit-race' })).status, 200)
    const slow = chat(ctx, { session: 'limit-race' })
    await new Promise(resolve => setTimeout(resolve, 30))
    const originalChat = ctx.srv.pool
    // 第一轮+在途长流锁住 A 并达到上限；随后两个新请求竞态。
    const [r1, r2, r3] = await Promise.all([
      slow,
      chat(ctx, { session: 'limit-race' }),
      new Promise(resolve => setTimeout(() => resolve(chat(ctx, { session: 'limit-race' })), 10)),
    ])
    for (const response of [r1, r2, r3]) {
      assert.equal(response.status, 200)
      await response.text()
    }
    const newCalls = ctx.calls.slice(2)
    assert.equal(newCalls.length, 2)
    assert.equal(newCalls[0].token, newCalls[1].token, '超限后并发新请求应共用同一新账号')
    const entry = ctx.srv.affinity.get(keyOf('limit-race'))
    assert.equal(entry.accountId, ctx.entries.find(e => e.credential.access_token === newCalls[0].token).id)
    assert.equal(entry.requests, 2)
  } finally { await ctx.close() }
})

test('044 Combo 主成员：免费优先 → 最快过期优先 → 兜底计划仍把备用排最后', () => {
  const now = 1_800_000_000_000
  const combo = {
    name: 'c', enabled: true,
    members: [
      { provider: 'p7', model: 'm7', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'pfree', model: 'mf', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'p2', model: 'm2', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'pback', model: 'mb', weight: 100, fallbackOnly: true, enabled: true },
    ],
  }
  const catalog = [
    { id: 'mf', provider: 'pfree', free: true },
    { id: 'm7', provider: 'p7', free: false },
    { id: 'm2', provider: 'p2', free: false },
    { id: 'mb', provider: 'pback', free: true },
  ]
  let freeUsable = true
  const pool = {
    hasUsableAccount: provider => provider !== 'pfree' || freeUsable,
    earliestExpireAt: provider => {
      if (provider === 'pfree' && !freeUsable) return Infinity
      return provider === 'p7' ? now + 7 * 86400_000 : provider === 'p2' ? now + 2 * 86400_000 : now + 30 * 86400_000
    },
  }
  const order = orderPrimaryMembers(combo, catalog, pool, { now, activeCounts: new Map(), random: () => 0 })
  assert.deepEqual(order.map(m => m.provider), ['pfree', 'p2', 'p7'], '免费可用时最优先，其余最快过期优先；不包含备用')
  const plan = planComboAttempts(combo, () => 0, { primaryOrder: order })
  assert.equal(plan[0].provider, 'pfree')
  assert.equal(plan.at(-1).provider, 'pback', '备用仍排在所有主成员之后')
  freeUsable = false
  const noFree = orderPrimaryMembers(combo, catalog, pool, { now, activeCounts: new Map(), random: () => 0 })
  assert.equal(noFree[0].provider, 'p2', '免费无可用账号时先选 2 天后过期的渠道')
  assert.deepEqual(noFree.map(m => m.provider), ['p2', 'p7', 'pfree'])
})

test('044 Combo 降级：免费主成员失败后落到备用并改绑，之后老会话不再横跳', async () => {
  const combos = [{
    name: 'mix', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: true, enabled: true },
    ],
  }]
  let freeDown = false
  const ctx = await setup({
    accounts: 3, combos,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (freeDown && body.model === 'flash') {
        const error = new Error('free rate limited, please retry in 1 minute')
        error.kind = 'rate_limited'
        error.retryable = true
        error.resetAtMs = Date.now() + 3600_000
        error.status = 429
        throw error
      }
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls.at(-1).model, 'flash')
    freeDown = true
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls.at(-1).model, 'pro', '免费主通道全不可用时降级到备用')
    assert.equal(ctx.srv.affinity.get(keyOf('s1', 'combo/mix')).model, 'pro', '成功降级后改绑成员')
    freeDown = false
    const before = ctx.calls.length
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls[before].model, 'pro', '已绑定备用成员的老会话留在原成员，不因免费恢复而横跳')
  } finally { await ctx.close() }
})

test('044 Combo 改绑缓存失效：限流恢复后老会话仍留在已绑定的备用成员，不被旧计划拉回主成员', async () => {
  const combos = [{
    name: 'mix', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: true, enabled: true },
    ],
  }]
  let freeDown = false
  const ctx = await setup({
    accounts: 3, combos,
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (freeDown && body.model === 'flash') {
        const error = new Error('free rate limited, please retry in 1 minute')
        error.kind = 'rate_limited'
        error.retryable = true
        error.resetAtMs = Date.now() + 50
        error.status = 429
        throw error
      }
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls.at(-1).model, 'flash')
    freeDown = true
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls.at(-1).model, 'pro')
    await new Promise(resolve => setTimeout(resolve, 80))
    freeDown = false
    const before = ctx.calls.length
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls[before].model, 'pro', '已改绑的老会话不因主成员恢复而回跳旧计划')
  } finally { await ctx.close() }
})

test('044 Combo 禁用缓存失效：管理员禁用已绑定成员后，下一轮立即离开该成员', async () => {
  const combos = [{
    name: 'mix', enabled: true,
    members: [
      { provider: 'raccoon', model: 'flash', weight: 1, fallbackOnly: false, enabled: true },
      { provider: 'raccoon', model: 'pro', weight: 1, fallbackOnly: true, enabled: true },
    ],
  }]
  const ctx = await setup({ accounts: 3, combos })
  try {
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls.at(-1).model, 'flash')
    await ctx.comboStore.mutate(draft => {
      draft.combos[0].members[0].enabled = false
      return draft
    })
    const before = ctx.calls.length
    assert.equal((await chat(ctx, { session: 's1', model: 'combo/mix' })).status, 200)
    assert.equal(ctx.calls[before].model, 'pro', '已禁用成员不能被旧计划继续调用')
  } finally { await ctx.close() }
})

test('044 会话参数：管理接口读写、校验、环境变量只读与恢复默认', async () => {
  const ctx = await setup({ accounts: 1 })
  try {
    const headers = { 'x-admin-key': 'test-admin-key', 'content-type': 'application/json' }
    const read = await (await fetch(`${ctx.base}/admin/api/settings/session`, { headers })).json()
    assert.equal(read.id, 'session')
    assert.deepEqual(read.items.map(i => i.key), ['sessionActiveMs', 'sessionTtlMs', 'sessionMaxSpend', 'sessionMaxRequests'])
    assert.equal(read.items[0].value, 300000)
    const saved = await fetch(`${ctx.base}/admin/api/settings/session`, {
      method: 'POST', headers, body: JSON.stringify({ values: { sessionActiveMs: '600000', sessionMaxRequests: '5' } }),
    })
    assert.equal(saved.status, 200)
    const snapshot = await saved.json()
    assert.equal(snapshot.items.find(i => i.key === 'sessionActiveMs').value, 600000)
    assert.equal(snapshot.items.find(i => i.key === 'sessionMaxRequests').value, 5)
    const invalid = await fetch(`${ctx.base}/admin/api/settings/session`, {
      method: 'POST', headers, body: JSON.stringify({ values: { sessionActiveMs: 'abc' } }),
    })
    assert.equal(invalid.status, 400)
    assert.ok((await invalid.json()).errors.length > 0)
  } finally { await ctx.close() }
})

test('044 会话参数来源：非法环境变量不冒充 env，按实际生效的 stored/default 显示', async () => {
  const previous = process.env.CBG_SESSION_ACTIVE_MS
  process.env.CBG_SESSION_ACTIVE_MS = 'abc'
  try {
    const snapshot = await readSessionSettings({
      load: async () => ({ sessionActiveMs: 300000 }),
      stored: async () => ({}),
    })
    assert.equal(snapshot.items.find(item => item.key === 'sessionActiveMs').source, 'default')
    process.env.CBG_SESSION_ACTIVE_MS = '600000'
    const fromEnv = await readSessionSettings({
      load: async () => ({ sessionActiveMs: 600000 }),
      stored: async () => ({}),
    })
    assert.equal(fromEnv.items.find(item => item.key === 'sessionActiveMs').source, 'env')
  } finally {
    if (previous === undefined) delete process.env.CBG_SESSION_ACTIVE_MS
    else process.env.CBG_SESSION_ACTIVE_MS = previous
  }
})

test('044 请求级租约：同会话并发只释放自己的 token，兄弟请求的绑定、计数与占用保留', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 1000, stickyTtlMs: 5000 })
  const key = 't|m|s'
  const target = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const t1 = affinity.reserve(key, target, 1000)
  const t2 = affinity.reserve(key, target, 1001)
  assert.notEqual(t1, t2)
  assert.equal(affinity.get(key, 1002).accountId, 'A')
  assert.equal(affinity.activeAccountCounts('p', 1002, key).get('A'), undefined)
  assert.equal(affinity.activeAccountCounts('p', 1002, null).get('A'), 1, '同一会话两个并发只占一个活跃槽')
  affinity.bind(key, { ...target, creditDelta: 0, token: t1 }, 1100)
  affinity.bind(key, { ...target, creditDelta: 0, token: t2 }, 1110)
  assert.equal(affinity.addSpend(key, 3, 1120, t2).spent, 3)
  affinity.fail(key, t1)
  const kept = affinity.get(key, 1130)
  assert.equal(kept.accountId, 'A', '兄弟在途时一条失败不清绑定')
  assert.equal(kept.requests, 2)
  assert.equal(kept.spent, 3)
  affinity.release(key, t2)
  assert.equal(affinity.get(key, 1140).accountId, 'A', '成功请求结束只释放租约，绑定保留')

  const singleKey = 't|m|single'
  const t3 = affinity.reserve(singleKey, target, 1200)
  affinity.bind(singleKey, { ...target, token: t3 }, 1210)
  affinity.fail(singleKey, t3)
  assert.equal(affinity.get(singleKey, 1220), null, '唯一在途请求失败才清绑定')

  const firstKey = 't|m|first'
  const u1 = affinity.reserve(firstKey, target, 1300)
  const u2 = affinity.reserve(firstKey, target, 1301)
  affinity.release(firstKey, u1)
  assert.equal(affinity.get(firstKey, 1302).accountId, 'A', '绑定前失败只释放自己的 pending 租约')
  affinity.release(firstKey, u2)
  assert.equal(affinity.get(firstKey, 1303), null)
})

test('044 请求级租约：旧请求的消耗不记到兄弟超限改绑后的新账号', () => {
  const affinity = new SessionAffinity({ stickyTtlMs: 5000 })
  const key = 't|m|s'
  const a = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const b = { provider: 'p', model: 'm', accountId: 'B', tenantId: 't', routeTarget: 'm' }
  const t1 = affinity.reserve(key, a, 1000)
  const t2 = affinity.reserve(key, b, 1001)
  affinity.bind(key, { ...a, token: t1 }, 1010)
  affinity.bind(key, { ...b, token: t2 }, 1020)
  const stale = affinity.addSpend(key, 42, 1030, t1)
  assert.equal(stale.accountId, 'B')
  assert.equal(stale.spent, 0, 'A 的在途请求完成不能把消耗记到新绑定的 B')
  assert.equal(affinity.addSpend(key, 5, 1040, t2).spent, 5, 'B 自己的消耗照常记')
  assert.equal(affinity.addSpend(key, 7, 1050, 'unknown-token').spent, 5, '已释放的旧 token 不再记账')
})

test('044 请求级租约：成功兄弟已结束，后失败的请求不清掉它的绑定与真实消耗', () => {
  const affinity = new SessionAffinity({ stickyTtlMs: 5000 })
  const key = 't|m|siblings'
  const a = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const t1 = affinity.reserve(key, a, 1000)
  const t2 = affinity.reserve(key, a, 1001)
  affinity.bind(key, { ...a, token: t1 }, 1010)
  affinity.bind(key, { ...a, token: t2 }, 1020)
  assert.equal(affinity.addSpend(key, 42, 1030, t1).spent, 42)
  affinity.release(key, t1)
  affinity.fail(key, t2)
  const kept = affinity.get(key, 1040)
  assert.equal(kept.accountId, 'A')
  assert.equal(kept.requests, 2)
  assert.equal(kept.spent, 42, '失败请求只释放自己的租约，不抹掉成功兄弟已记下的消耗')
})

test('044 请求级租约：失败的新绑定不被异目标旧租约保护，也不会留下错误粘性', () => {
  const affinity = new SessionAffinity({ stickyTtlMs: 5000 })
  const key = 't|m|rebind'
  const a = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const b = { provider: 'p', model: 'm', accountId: 'B', tenantId: 't', routeTarget: 'm' }
  const t1 = affinity.reserve(key, a, 1000)
  affinity.bind(key, { ...a, token: t1 }, 1010)
  const t2 = affinity.reserve(key, b, 1020)
  affinity.bind(key, { ...b, token: t2 }, 1030)
  affinity.fail(key, t2)
  const onlyLease = affinity.get(key, 1040)
  assert.equal(onlyLease.accountId, 'A', '失败的 B 绑定被清掉，只剩 A 的 pending 租约视图')
  assert.equal(onlyLease.requests, 0)
  affinity.release(key, t1)
  assert.equal(affinity.get(key, 1050), null)
})

test('044 上限后的同号重绑：计数重置到新代，旧代在途消耗不污染新代', () => {
  const now = Date.now()
  const affinity = new SessionAffinity({ stickyTtlMs: 5000, maxRequests: 1 })
  const key = 't|m|single-account'
  const a = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const initial = affinity.reserve(key, a, now)
  affinity.bind(key, { ...a, token: initial }, now)
  affinity.addSpend(key, 0, now, initial)
  affinity.release(key, initial)
  const first = createSessionTracker(affinity, { sessionKey: key, tenantId: 't', routeTarget: 'm' })
  assert.equal(first.avoidAccountId, 'A', '上一轮达到上限后避开旧号')
  const opts1 = first.pickOptions({ provider: 'p' })
  first.adopt({ sessionToken: opts1.onReserve(a) })
  first.bind(a)
  const second = createSessionTracker(affinity, { sessionKey: key, tenantId: 't', routeTarget: 'm' })
  assert.equal(second.avoidAccountId, 'A')
  const opts2 = second.pickOptions({ provider: 'p' })
  second.adopt({ sessionToken: opts2.onReserve(a) })
  second.bind(a)
  const rebound = affinity.get(key, now + 10)
  assert.equal(rebound.requests, 1, '只有旧号可用时，新请求重绑同号也开启新一代并重置 requests')
  assert.equal(rebound.spent, 0)
  second.succeed(0)
  second.finish()
  first.succeed(42)
  first.finish()
  const end = affinity.get(key, now + 20)
  assert.equal(end.accountId, 'A')
  assert.equal(end.requests, 1)
  assert.equal(end.spent, 0, '旧代成功请求的消耗不能记到同号的新一代绑定')
})

test('044 请求级租约：并发首轮都在 reserve 前建 tracker，选号时仍动态锁定先到租约/绑定', () => {
  const affinity = new SessionAffinity({ stickyTtlMs: 5000 })
  const key = 't|m|concurrent-first'
  const a = { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }
  const first = createSessionTracker(affinity, { sessionKey: key, tenantId: 't', routeTarget: 'm' })
  const second = createSessionTracker(affinity, { sessionKey: key, tenantId: 't', routeTarget: 'm' })
  const opts1 = first.pickOptions({ provider: 'p', tried: new Set() })
  assert.equal(opts1.preferredAccountId, null)
  first.adopt({ sessionToken: opts1.onReserve(a) })
  const opts2 = second.pickOptions({ provider: 'p', tried: new Set() })
  assert.equal(opts2.preferredAccountId, 'A', '后选号者在首个请求尚未 bind 时也应看到它的 pending 租约')
  assert.equal(opts2.avoidAccountId, null)
  first.bind(a)
  assert.equal(opts2.preferredAccountId, 'A', '首个请求 bind 后动态首选同一账号')
  const triedOpts = second.pickOptions({ provider: 'p', tried: new Set(['A']) })
  assert.equal(triedOpts.preferredAccountId, null, '当前绑定已被本请求试过时不再首选')
  second.adopt({ sessionToken: opts2.onReserve(a) })
  second.bind(a)
  assert.equal(affinity.get(key).requests, 2, '并发首轮落到同一绑定代')
  second.succeed(0)
  second.finish()
  first.succeed(0)
  first.finish()
  const done = affinity.get(key)
  assert.equal(done.accountId, 'A')
  assert.equal(done.requests, 2)
})

test('044 并发同会话：旧流完成后不会把消耗记到超限改绑的新账号', async () => {
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  let firstChunkSent
  const firstStarted = new Promise(resolve => { firstChunkSent = resolve })
  const ctx = await setup({
    accounts: 3,
    extraSettings: { sessionMaxRequests: 1 },
    providerChat: async (credential, body) => {
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (ctx.calls.length !== 1) return sseResponse(body.model, 'ok', 0)
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        async start(controller) {
          const send = payload => controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
          send({ id: 'chatcmpl-test', model: body.model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })
          firstChunkSent()
          await firstGate
          send({ id: 'chatcmpl-test', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, credit: 42 } })
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  try {
    const first = await chat(ctx, { session: 's1', stream: true })
    assert.equal(first.status, 200)
    const firstDone = first.text()
    await firstStarted
    const second = await chat(ctx, { session: 's1' })
    const secondText = await second.text()
    assert.equal(second.status, 200, secondText)
    assert.equal(ctx.calls.length, 2)
    const tokenA = ctx.calls[0].token
    const tokenB = ctx.calls[1].token
    assert.notEqual(tokenB, tokenA, '达到上限后新请求避开旧账号')
    const idA = ctx.entries.find(item => item.credential.access_token === tokenA).id
    const idB = ctx.entries.find(item => item.credential.access_token === tokenB).id
    for (let i = 0; i < 100; i += 1) {
      if (ctx.srv.affinity.get(keyOf('s1'))?.accountId === idB) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    releaseFirst()
    const firstText = await firstDone
    assert.match(firstText, /"ok"/)
    await new Promise(resolve => setTimeout(resolve, 80))
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.equal(entry.accountId, idB)
    assert.equal(entry.requests, 1)
    assert.equal(entry.spent, 0, 'A 的旧流完成后的 42 积分不能记到改绑后的 B')
  } finally {
    releaseFirst()
    await ctx.close()
  }
})

test('044 并发同会话：一条流中断不清掉另一条在途请求的绑定与真实消耗', async () => {
  let openGate
  const gate = new Promise(resolve => { openGate = resolve })
  let arrivals = 0
  const ctx = await setup({
    accounts: 3,
    providerChat: async (credential, body) => {
      const callNo = ctx.calls.length + 1
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (callNo === 1) return sseResponse(body.model, 'ok', 0)
      arrivals += 1
      if (arrivals === 2) openGate()
      await gate
      return callNo === 2 ? brokenSseResponse() : sseResponse(body.model, 'ok', 5)
    },
  })
  try {
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    const boundToken = ctx.calls[0].token
    const [failed, succeeded] = await Promise.all([
      chat(ctx, { session: 's1', stream: true }),
      chat(ctx, { session: 's1', stream: true }),
    ])
    const failedText = await failed.text()
    const succeededText = await succeeded.text()
    assert.equal(failed.status, 200, failedText)
    assert.equal(succeeded.status, 200, succeededText)
    assert.match(failedText, /"error"/)
    assert.match(succeededText, /"ok"/)
    for (let i = 0; i < 50 && (ctx.srv.affinity.get(keyOf('s1'))?.spent ?? 0) !== 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.ok(entry, '兄弟请求成功后绑定仍在')
    assert.equal(entry.accountId, ctx.entries.find(item => item.credential.access_token === boundToken).id)
    assert.equal(entry.requests, 3, '首轮 + 两条并发各计一次请求，中断不抹计数')
    assert.equal(entry.spent, 5, '成功兄弟的真实消耗不丢失')
    assert.equal((await chat(ctx, { session: 's1' })).status, 200)
    assert.equal(ctx.calls.at(-1).token, boundToken, '后续轮次继续粘原账号')
  } finally { await ctx.close() }
})

test('044 并发同会话：一条绑定前失败不清兄弟 pending，后续请求继续等待并粘同号', async () => {
  let openGate
  const gate = new Promise(resolve => { openGate = resolve })
  let releaseSecond
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  let arrivals = 0
  const ctx = await setup({
    accounts: 3,
    providerChat: async (credential, body) => {
      const callNo = ctx.calls.length + 1
      ctx.calls.push({ token: credential.access_token, model: body.model })
      if (callNo === 1) {
        arrivals += 1
        if (arrivals === 2) openGate()
        await gate
        const error = new Error('bad request before bind')
        error.kind = 'invalid'
        error.status = 400
        error.retryable = false
        throw error
      }
      if (callNo === 2) {
        arrivals += 1
        if (arrivals === 2) openGate()
        await gate
        await secondGate
        return sseResponse(body.model, 'ok')
      }
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const first = chat(ctx, { session: 's1' })
    const second = chat(ctx, { session: 's1' })
    const firstResponse = await first
    await firstResponse.text()
    const third = chat(ctx, { session: 's1' })
    await new Promise(resolve => setTimeout(resolve, 80))
    releaseSecond()
    const [secondResponse, thirdResponse] = await Promise.all([second, third])
    assert.equal(secondResponse.status, 200)
    assert.equal(thirdResponse.status, 200)
    await secondResponse.text()
    await thirdResponse.text()
    assert.equal(ctx.calls.length, 3)
    assert.equal(ctx.calls[1].token, ctx.calls[2].token, '兄弟与后续请求都粘同一账号，不因首次失败散开')
    const entry = ctx.srv.affinity.get(keyOf('s1'))
    assert.ok(entry)
    assert.equal(entry.requests, 2)
  } finally {
    releaseSecond()
    await ctx.close()
  }
})

test('044 单槽位回归：单会话优先最快到期；全部会话过活跃窗后新会话回到最快到期账号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-affinity-pool-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (let i = 0; i < 2; i += 1) {
    entries.push(toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: i === 0 ? 'A' : 'B', user_id: `uid-${i}` },
      { nickname: i === 0 ? 'A' : 'B', provider: 'buddy' },
    ))
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const early = Date.now() + 2 * 86400_000
  const late = Date.now() + 9 * 86400_000
  const balanceWith = expireAt => ({
    total: 500, expiring: 500, permanent: 0, expiredTotal: 0, packageCount: 1, activePackageCount: 1,
    packages: [{ remaining: 500, active: true, deductionEndTime: expireAt }],
  })
  const pool = new Pool({
    store, config: { load: async () => ({ buddySpendStep: 100, sessionActiveMs: 25, sessionTtlMs: 120000 }) },
    balanceOf: account => balanceWith(account.nickname === 'A' ? early : late),
  })
  await pool.warmBalances()
  await pool.prepareExpiryCache(['buddy'])
  try {
    const idA = entries[0].id
    const idB = entries[1].id
    assert.equal(pool.earliestExpireAt('buddy', 'flash', Date.now()), early)
    const affinity = new SessionAffinity({ activeWindowMs: 25, stickyTtlMs: 120000 })
    const pick = async (session, preferred = null) => {
      const picked = await pool.pick('flash', new Set(), 'buddy', {
        sessionAffinity: { preferredAccountId: preferred, avoidAccountId: null, activeAccountCounts: affinity.activeAccountCounts(null, Date.now(), session) },
      })
      return picked
    }
    const p1 = await pick('s1')
    assert.equal(p1.account.id, idA, '单会话新请求优先最快到期 A')
    pool.release(idA)
    affinity.bind('s1', { provider: 'buddy', model: 'flash', accountId: idA, routeTarget: 'flash' })
    const p2 = await pick('s2')
    assert.equal(p2.account.id, idB, '第二活跃会话避开 A 去 B')
    pool.release(idB)
    affinity.bind('s2', { provider: 'buddy', model: 'flash', accountId: idB, routeTarget: 'flash' })
    await new Promise(resolve => setTimeout(resolve, 35))
    const p3 = await pick('s3')
    assert.equal(p3.account.id, idA, '旧会话都过活跃窗后新会话收敛回最快到期 A')
    pool.release(idA)
    assert.equal(affinity.activeAccountCounts(null, Date.now(), null).size, 0)
  } finally {
    await pool.flushSlots?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('044 实时占位：并发新会话预建选号参数后，后选者仍看到先选者刚登记的活跃占用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-affinity-live-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (let i = 0; i < 2; i += 1) {
    entries.push(toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 6 * 3600_000), nickname: i === 0 ? 'A' : 'B', user_id: `uid-${i}` },
      { nickname: i === 0 ? 'A' : 'B', provider: 'buddy' },
    ))
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const early = Date.now() + 2 * 86400_000
  const late = Date.now() + 9 * 86400_000
  const balanceWith = expireAt => ({
    total: 500, expiring: 500, permanent: 0, expiredTotal: 0, packageCount: 1, activePackageCount: 1,
    packages: [{ remaining: 500, active: true, deductionEndTime: expireAt }],
  })
  const pool = new Pool({
    store,
    config: {
      load: async () => ({
        buddySpendStep: 100, buddyMaxConcurrency: 3, buddyMinIntervalMs: 0,
        sessionActiveMs: 60000, sessionTtlMs: 120000,
      }),
    },
    balanceOf: account => balanceWith(account.nickname === 'A' ? early : late),
  })
  await pool.warmBalances()
  await pool.prepareExpiryCache(['buddy'])
  const affinity = new SessionAffinity({ activeWindowMs: 60000, stickyTtlMs: 120000 })
  const first = createSessionTracker(affinity, { sessionKey: 't|buddy|s1', routeTarget: 'buddy' })
  const second = createSessionTracker(affinity, { sessionKey: 't|buddy|s2', routeTarget: 'buddy' })
  try {
    const options1 = first.pickOptions({ provider: 'buddy' })
    const options2 = second.pickOptions({ provider: 'buddy' })
    const [p1, p2] = await Promise.all([
      pool.pick('flash', new Set(), 'buddy', { sessionAffinity: options1 }),
      pool.pick('flash', new Set(), 'buddy', { sessionAffinity: options2 }),
    ])
    assert.ok(p1 !== null && p2 !== null)
    assert.equal(p1.account.id, entries[0].id, '先选者优先最快到期 A')
    assert.equal(p2.account.id, entries[1].id, '后选者看到 A 已被占槽，错峰到 B')
  } finally {
    pool.release(entries[0].id)
    pool.release(entries[1].id)
    await pool.flushSlots?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
