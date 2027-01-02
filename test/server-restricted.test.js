/**
 * 015 服务端集成测试：账号级风控受限、会话头透传、全池受限自动暂停 1 小时。
 * 全部离线：用假 provider 替掉真实上游，不碰网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore, ACCOUNT_RESTRICTED_CODES } from '../src/breaker.js'
import { ComboStore } from '../src/combo-store.js'
import { openUsageDb, closeUsageDb, listRecent } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function restrictedError(code = 200109) {
  const error = new Error('检测到异常调用或非官方客户端访问，账号已临时限制使用')
  error.name = 'RaccoonError'
  error.status = 429
  error.code = code
  error.kind = 'restricted'
  error.retryable = true
  error.resetAtMs = Date.now() + 3 * 3600_000
  error.rawBody = JSON.stringify({ code, message: error.message })
  return error
}

function fakeProvider(id, handler) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: 'sn-test', name: 'sn-test', object: 'model' }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ accounts = 2, providerChat, combos = null, extraSettings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-restricted-'))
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
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '',
    raccoonSpendStep: 300, raccoonRestrictedPauseMs: 30 * 60_000,
    ...extraSettings,
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't015', name: 't015' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  const calls = []
  __clearProviders()
  registerProvider(fakeProvider('raccoon', async (credential, body, opts) => {
    calls.push({ credential, body, opts })
    return providerChat(credential, body, opts, calls.length)
  }))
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
  return { base, store, pool, channelStore, usageDb, key, settings, calls, close, entries }
}

test('027 R2 直连：首个 200109 即暂停 raccoon 渠道 30 分钟，本次不换号，返回 429 + reset_at', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async (credential, body, opts, n) => {
    if (n === 1) throw restrictedError(200109)
    return sseResponse(body.model, 'ok')
  } })
  try {
    const before = Date.now()
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.code, 'rate_limited')
    assert.equal(body.error.reason, 'account_restricted')
    assert.ok(body.error.reset_at, '429 带 reset_at')
    assert.equal(ctx.calls.length, 1, '首个受限即停，本次请求不换号')
    const failed = ctx.entries.find(e => e.credential.access_token === ctx.calls[0].credential.access_token)
    const state = await ctx.store.read()
    const failedAccount = state.accounts.find(a => a.id === failed.id)
    const now = Date.now()
    assert.ok(failedAccount.restrictedUntil > now + 2.9 * 3600_000, '200109 基础冷却 3 小时')
    // 027 R3：另加 0–30 分钟确定性错峰偏移（同账号可复现）
    assert.ok(failedAccount.restrictedUntil <= now + 3.5 * 3600_000 + 1000, '含错峰不超过 3.5 小时')
    assert.equal(failedAccount.restrictedErrorCode, 200109)
    assert.equal(failedAccount.restrictedCount, 1)
    const otherAccount = state.accounts.find(a => a.id !== failed.id)
    assert.equal(otherAccount.restrictedUntil, 0, '另一个账号未被尝试、不受影响')

    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1, '首个受限即暂停整条 raccoon 渠道')
    const hit = channels.find(c => c.id === 'raccoon')
    assert.equal(hit.disabled, true)
    assert.ok(hit.until > before + 29 * 60_000, '暂停约 30 分钟')
    assert.ok(hit.until < before + 31 * 60_000)
    assert.equal(hit.errorCode, 200109)

    // 暂停期间不再打上游
    const second = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(second.status, 429)
    assert.equal((await second.json()).error.reason, 'channel_tripped')
    assert.equal(ctx.calls.length, 1, '暂停期间不换号、不打上游')
  } finally {
    await ctx.close()
  }
})

test('027 R2 直连：raccoonRestrictedPauseMs=0 可关闭自动暂停，仍不换号并返回 429', async () => {
  const ctx = await setup({ accounts: 2, extraSettings: { raccoonRestrictedPauseMs: 0 }, providerChat: async () => { throw restrictedError(200109) } })
  try {
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.reason, 'account_restricted')
    assert.equal(ctx.calls.length, 1, '不换号')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 0, '关闭暂停时不写渠道暂停')
    const state = await ctx.store.read()
    assert.ok(state.accounts.some(a => a.restrictedCount === 1), '账号仍进入受限冷却')
  } finally {
    await ctx.close()
  }
})

test('015 直连：全渠道账号都在窗口内受限 → 自动暂停并返回 429', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async () => { throw restrictedError(200109) } })
  try {
    const before = Date.now()
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.code, 'rate_limited')
    assert.ok(body.error.reset_at, '429 带 reset_at')

    const state = await ctx.store.read()
    assert.equal(state.accounts.filter(a => a.restrictedUntil > Date.now()).length, 1, '027 R2：只触及值班账号，不换号')
    const channelState = await ctx.channelStore.read()
    const hit = channelState.channels['raccoon']
    assert.ok(hit, '首个受限即写入自动暂停')
    assert.equal(hit.disabled, true)
    assert.ok(hit.until > before + 29 * 60_000, '暂停约 30 分钟')
    assert.ok(hit.until < before + 31 * 60_000)
    assert.equal(hit.errorCode, 200109)

    const channelsRes = await fetch(`${ctx.base}/admin/api/channels`, {
      headers: { authorization: 'Bearer test-admin-key' },
    })
    assert.equal(channelsRes.status, 200)
    const channelsBody = await channelsRes.json()
    const raccoon = channelsBody.channels.find(c => c.id === 'raccoon')
    assert.equal(raccoon.disabled, true)
    assert.equal(raccoon.autoPaused, true)
    assert.equal(raccoon.until, hit.until)
    assert.equal(raccoon.triggeredAt, hit.triggeredAt)
    assert.equal(raccoon.lastSeenAt, hit.lastSeenAt, '管理台能拿到最近一次触发时刻（首次 triggeredAt 不刷新）')
  } finally {
    await ctx.close()
  }
})

test('027 R2 combo：首个受限即暂停渠道且本次不换号，返回 429', async () => {
  const ctx = await setup({
    accounts: 2,
    combos: [{
      name: 'c1', description: '组合', enabled: true,
      members: [{ provider: 'raccoon', model: 'sn-test', weight: 1, fallbackOnly: false, enabled: true }],
    }],
    providerChat: async (credential, body, opts, n) => {
      if (n === 1) throw restrictedError(200109)
      return sseResponse(body.model, 'combo-ok')
    },
  })
  try {
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'combo/c1', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    assert.equal(ctx.calls.length, 1, 'combo 路径也不换号')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1, '首个受限即暂停渠道')
    assert.equal(channels[0].id, 'raccoon')
  } finally {
    await ctx.close()
  }
})

test('015 breaker：200108/200109 是账号级受限码，不直接触发渠道永久熔断', () => {
  assert.equal(ACCOUNT_RESTRICTED_CODES.has(200108), true)
  assert.equal(ACCOUNT_RESTRICTED_CODES.has(200109), true)
})

test('027 R2 combo 多成员：raccoon 首个受限即整个请求停止，不再尝试后续成员', async () => {
  const ctx = await setup({
    accounts: 2,
    extraSettings: { raccoonRestrictedPauseMs: 0 },
    combos: [{
      name: 'c2', description: '组合', enabled: true,
      members: [
        { provider: 'raccoon', model: 'sn-a', weight: 1, fallbackOnly: false, enabled: true },
        { provider: 'raccoon', model: 'sn-b', weight: 1, fallbackOnly: false, enabled: true },
      ],
    }],
    providerChat: async (credential, body, opts, n) => {
      if (n === 1) throw restrictedError(200109)
      return sseResponse(body.model, 'combo-ok')
    },
  })
  try {
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'combo/c2', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    assert.equal(ctx.calls.length, 1, '首个受限后不再尝试任何成员/账号')
  } finally {
    await ctx.close()
  }
})

// ── 036：200114 账号级限制 → 该号永久停用 + 整条渠道永久熔断（需人工恢复）──────

function forbidden200114() {
  const error = new Error('当前请求无权访问模型服务')
  error.name = 'RaccoonError'
  error.status = 403
  error.code = 200114
  error.kind = 'restricted'
  error.retryable = true
  error.rawBody = JSON.stringify({ code: 200114, message: error.message })
  return error
}

test('036 直连：403 + 200114 → 该号 enabled=false + 渠道永久熔断（until=0, errorCode 200114），本次不再换号，回 429 account_restricted', async () => {
  const ctx = await setup({ accounts: 2, providerChat: async () => { throw forbidden200114() } })
  try {
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.code, 'rate_limited')
    assert.equal(body.error.reason, 'account_restricted')
    assert.equal(body.error.reset_at, undefined, '永久熔断没有恢复时间')
    assert.ok(/200114/.test(body.error.message), `message 要点明 200114：${body.error.message}`)
    assert.equal(ctx.calls.length, 1, '200114 首个即停，不再用其它号试探')

    const state = await ctx.store.read()
    const hit = state.accounts.find(a => a.credential.access_token === ctx.calls[0].credential.access_token)
    const other = state.accounts.find(a => a.id !== hit.id)
    assert.equal(hit.enabled, false, '命中的号被直接停用')
    assert.equal(other.enabled, true, '别的号不自动停用（但渠道已熔断）')

    const channelState = await ctx.channelStore.read()
    const raccoon = channelState.channels['raccoon']
    assert.ok(raccoon, '整条渠道被熔断')
    assert.equal(raccoon.disabled, true)
    assert.equal(raccoon.until, 0, 'until=0 = 永久熔断，需人工解除')
    assert.equal(raccoon.errorCode, 200114)

    // 管理台可见：已熔断、非自动暂停、无 until
    const channelsRes = await fetch(`${ctx.base}/admin/api/channels`, { headers: { authorization: 'Bearer test-admin-key' } })
    const channelsBody = await channelsRes.json()
    const info = channelsBody.channels.find(c => c.id === 'raccoon')
    assert.equal(info.disabled, true)
    assert.equal(info.autoPaused, false)
    assert.equal(info.until, null)
    assert.equal(info.errorCode, 200114)

    // 第二次请求：渠道熔断中，不打上游
    const second = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(second.status, 429)
    assert.equal((await second.json()).error.reason, 'channel_tripped')
    assert.equal(ctx.calls.length, 1, '熔断期间不再打上游')
  } finally {
    await ctx.close()
  }
})

test('036 combo：403 + 200114 → 同样停用该号 + 渠道永久熔断，回 429 account_restricted', async () => {
  const ctx = await setup({
    accounts: 2,
    combos: [{
      name: 'c3', description: '组合', enabled: true,
      members: [{ provider: 'raccoon', model: 'sn-test', weight: 1, fallbackOnly: false, enabled: true }],
    }],
    providerChat: async () => { throw forbidden200114() },
  })
  try {
    const response = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'combo/c3', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.reason, 'account_restricted')
    assert.equal(body.error.reset_at, undefined)
    assert.equal(ctx.calls.length, 1)
    const state = await ctx.store.read()
    assert.equal(state.accounts.filter(a => a.enabled === false).length, 1, '只停用命中的那一个号')
    const raccoon = (await ctx.channelStore.read()).channels['raccoon']
    assert.equal(raccoon.disabled, true)
    assert.equal(raccoon.until, 0)
    assert.equal(raccoon.errorCode, 200114)
  } finally {
    await ctx.close()
  }
})

test('036 breaker：200114 也算账号级受限码（不直接走 classifyHighRisk 的渠道熔断兜底）', () => {
  assert.equal(ACCOUNT_RESTRICTED_CODES.has(200114), true)
})

// ── 036 F1：客户端在「上游响应头之前」断开 → 仍记 client_aborted，不落 502 ──

function abortError() {
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  error.code = 20
  return error
}

/** 等 usage 表里出现指定条件的最新一行（recordUsage 是同步写，这里给一点余量）。 */
async function waitRecent(db, predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const rows = listRecent(db, { limit: 20 })
    const hit = rows.find(predicate)
    if (hit) return hit
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return null
}

test('036 F1 直连：provider.chat 阶段（响应头之前）客户端 abort → 记 client_aborted(ok=1,499)，不是 502 upstream_error', async () => {
  let entered = false
  const ctx = await setup({ accounts: 1, providerChat: async (credential, body, opts) => {
    entered = true
    await new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) { reject(abortError()); return }
      opts?.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
    })
  } })
  try {
    const controller = new AbortController()
    const pending = fetch(ctx.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ctx.key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sn-test', messages: [{ role: 'user', content: 'hi' }] }),
      signal: controller.signal,
    }).catch(() => null)
    const startedAt = Date.now()
    while (!entered && Date.now() - startedAt < 2000) await new Promise(r => setTimeout(r, 10))
    assert.equal(entered, true, 'provider.chat 已被调用（请求确实进了上游等待阶段）')
    controller.abort()
    await pending

    const row = await waitRecent(ctx.usageDb, r => r.errorKind === 'client_aborted' || r.status === 502)
    assert.ok(row, '应写一条 usage 记录')
    assert.equal(row.errorKind, 'client_aborted', '不该记成 upstream_error')
    assert.equal(row.ok, true)
    assert.equal(Number(row.status), 499)
    assert.equal(row.errorCode, 'client_aborted')

    const state = await ctx.store.read()
    assert.notEqual(state.accounts[0].enabled, false, '客户端断开不能动账号状态')
    const channelState = await ctx.channelStore.read()
    assert.equal(channelState.channels?.raccoon, undefined, '客户端断开不能熔断渠道')
  } finally {
    await ctx.close()
  }
})

test('036 F1 combo：provider.chat 阶段客户端 abort → 记 client_aborted(ok=1,499)，不是 502 combo_exhausted', async () => {
  let entered = false
  const ctx = await setup({
    accounts: 1,
    combos: [{
      name: 'c4', description: '组合', enabled: true,
      members: [{ provider: 'raccoon', model: 'sn-test', weight: 1, fallbackOnly: false, enabled: true }],
    }],
    providerChat: async (credential, body, opts) => {
      entered = true
      await new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) { reject(abortError()); return }
        opts?.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      })
    },
  })
  try {
    const controller = new AbortController()
    const pending = fetch(ctx.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ctx.key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'combo/c4', messages: [{ role: 'user', content: 'hi' }] }),
      signal: controller.signal,
    }).catch(() => null)
    const startedAt = Date.now()
    while (!entered && Date.now() - startedAt < 2000) await new Promise(r => setTimeout(r, 10))
    assert.equal(entered, true, 'combo 成员的上游调用已开始')
    controller.abort()
    await pending

    const row = await waitRecent(ctx.usageDb, r => r.errorKind === 'client_aborted' || r.status === 502)
    assert.ok(row, '应写一条 usage 记录')
    assert.equal(row.errorKind, 'client_aborted')
    assert.equal(row.ok, true)
    assert.equal(Number(row.status), 499)
    const channelState = await ctx.channelStore.read()
    assert.equal(channelState.channels?.raccoon, undefined, '客户端断开不能熔断渠道')
  } finally {
    await ctx.close()
  }
})
