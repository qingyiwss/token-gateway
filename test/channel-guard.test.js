/**
 * 034 集成测试：14003 容量原地重试 + 疑似渠道级错误「最多再试 1 个号即自动暂停」。
 * 全部离线：假 provider 替掉真实上游；只在推送告警时拦截 webhook（其余 fetch 打本机）。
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
import { classifyError } from '../src/upstream.js'
import { suspectClassOf, capacityRetryDelaysOf, CAPACITY_RETRY_DELAYS_MS, pauseChannelAfterRepeat } from '../src/chat/channel-guard.js'

function sseResponse(model, text) {
  const chunks = [
    'data: ' + JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
    'data: ' + JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function upstreamError({ status = 500, code = 0, kind = 'server', retryable = true, message = 'boom', rawBody = '' } = {}) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.kind = kind
  error.retryable = retryable
  error.rawBody = rawBody || JSON.stringify({ code, message })
  return error
}

function fakeProvider(id, handler) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: id + '-model', name: id + '-model', object: 'model' }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(status + ':' + bodyText),
  }
}

/**
 * 两个渠道各 accountsPerProvider 个账号。
 * providerChat(providerId, credential, body, opts, n) 决定每次调用的结果。
 */
async function setup({ accountsPerProvider = 2, providers = ['buddy', 'raccoon'], providerChat, combos = null, extraSettings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (const provider of providers) {
    for (let i = 0; i < accountsPerProvider; i += 1) {
      entries.push(toAccountEntry(
        { access_token: provider + '-tok-' + i, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: provider + '-' + i, user_id: provider + '-uid-' + i },
        { nickname: provider + '-' + i, provider },
      ))
    }
  }
  await store.mutate(state => ({ ...state, accounts: entries }))
  const channelStore = new ChannelStore(dir)
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 3,
    wecomWebhookUrl: 'https://wecom.invalid/hook',
    raccoonSpendStep: 300, raccoonRestrictedPauseMs: 30 * 60_000,
    buddySpendStep: 100,
    capacityRetryDelaysMs: [0, 0],
    ...extraSettings,
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't034', name: 't034' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  const calls = []
  __clearProviders()
  for (const provider of providers) {
    registerProvider(fakeProvider(provider, async (credential, body, opts) => {
      const id = provider
      calls.push({ provider: id, model: body?.model })
      return providerChat(id, credential, body, opts, calls.length)
    }))
  }
  const srv = createServer({
    config, pool, store, usageDb,
    comboStore: combos === null ? null : new ComboStore(comboFile),
    channelStore, log: () => {},
  })
  srv.primeKeys(settings)
  await srv.listen()
  const base = 'http://127.0.0.1:' + srv.server.address().port
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, store, pool, channelStore, usageDb, key, settings, calls, close, entries, dir }
}

async function chat(ctx, model) {
  const response = await fetch(ctx.base + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ctx.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, body, response }
}

test('034 R1 classifyError：code 14003 → kind capacity，retryable，不锁号（resetAtMs null）', () => {
  const error = classifyError(429, JSON.stringify({ code: 14003, message: 'too many requests' }), 'deepseek-v4.1-flash')
  assert.equal(error.kind, 'capacity')
  assert.equal(error.retryable, true)
  assert.equal(error.resetAtMs, null)
  assert.equal(error.code, 14003)
  // 普通 429 不受影响
  const plain = classifyError(429, JSON.stringify({ code: 999, message: 'too many requests' }), 'm')
  assert.equal(plain.kind, 'rate_limited')
  assert.ok(plain.resetAtMs > Date.now())
})

test('034 R7 辅助：capacityRetryDelaysOf 默认 [1500,3000]，测试缝可覆盖；suspectClassOf 分类表', () => {
  assert.deepEqual(CAPACITY_RETRY_DELAYS_MS, [1500, 3000])
  assert.deepEqual(capacityRetryDelaysOf({}), [1500, 3000])
  assert.deepEqual(capacityRetryDelaysOf({ capacityRetryDelaysMs: [1, 2] }), [1, 2])
  assert.equal(suspectClassOf(upstreamError({ status: 403, kind: 'forbidden' }), 'buddy'), 'forbidden')
  assert.equal(suspectClassOf(upstreamError({ status: 502, kind: 'server' }), 'buddy'), 'server')
  assert.equal(suspectClassOf(upstreamError({ kind: 'transport' }), 'buddy'), 'transport')
  // buddy channelPauseOnRestricted=false → restricted 计入疑似；商汤 true → null（商汤首个即暂停）
  assert.equal(suspectClassOf(upstreamError({ status: 400, code: 11140, kind: 'restricted', retryable: false }), 'buddy'), 'restricted')
  assert.equal(suspectClassOf(upstreamError({ status: 429, code: 200109, kind: 'restricted' }), 'raccoon'), null)
  assert.equal(suspectClassOf(upstreamError({ status: 429, kind: 'rate_limited' }), 'buddy'), null)
  assert.equal(suspectClassOf(upstreamError({ status: 401, kind: 'auth' }), 'buddy'), null)
  assert.equal(suspectClassOf(upstreamError({ kind: 'capacity' }), 'buddy'), null)
  assert.equal(suspectClassOf(upstreamError({ kind: 'queued' }), 'buddy'), null)
})

test('034 R2 直连：14003 原地重试后成功，不写账号限流、不换号', async () => {
  let firstAccountSeen = null
  let capacityCount = 0
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy'],
    providerChat: async (provider, credential, body) => {
      if (firstAccountSeen === null) firstAccountSeen = credential.access_token
      if (capacityCount < 2) {
        capacityCount += 1
        throw upstreamError({ status: 429, code: 14003, kind: 'capacity', retryable: true, message: 'too many requests' })
      }
      assert.equal(credential.access_token, firstAccountSeen, '原地重试用同一账号')
      return sseResponse(body.model, 'ok')
    },
  })
  try {
    const { status, body } = await chat(ctx, 'buddy-model')
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(ctx.calls.length, 3, '1 次原始 + 2 次原地重试')
    const state = await ctx.store.read()
    for (const account of state.accounts) {
      assert.equal(account.limits?.['buddy-model'], undefined, '14003 不写模型限流标记')
      assert.equal(account.quotaExhaustedUntil ?? 0, 0)
      assert.equal(account.restrictedUntil ?? 0, 0)
    }
    assert.equal((await ctx.channelStore.list()).length, 0, '不暂停渠道')
  } finally {
    await ctx.close()
  }
})

test('034 R2 直连：14003 三次用尽 → 429 upstream_capacity + Retry-After: 10，不锁号不换号', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy'],
    providerChat: async () => {
      throw upstreamError({ status: 429, code: 14003, kind: 'capacity', retryable: true, message: 'too many requests' })
    },
  })
  try {
    const { status, body, response } = await chat(ctx, 'buddy-model')
    assert.equal(status, 429, JSON.stringify(body))
    assert.equal(body.error.code, 'upstream_capacity')
    assert.equal(response.headers.get('retry-after'), '10')
    assert.match(body.error.message, /14003/)
    assert.equal(ctx.calls.length, 3, '同一账号共 3 次尝试，不换号')
    const state = await ctx.store.read()
    for (const account of state.accounts) {
      assert.equal(account.limits?.['buddy-model'], undefined, '不出现 1 小时模型锁')
    }
    assert.equal((await ctx.channelStore.list()).length, 0)
  } finally {
    await ctx.close()
  }
})

test('034 R5 直连 forbidden(403)：第 1 个号换 1 个号，第 2 个号同样 403 → 暂停渠道 + 推送 + 429 channel_tripped', async () => {
  const pushed = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('wecom.invalid')) {
      pushed.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response('{"errcode":0}', { status: 200 })
    }
    return originalFetch(url, init)
  }
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy'],
    providerChat: async () => {
      throw upstreamError({ status: 403, kind: 'forbidden', retryable: true, message: 'forbidden' })
    },
  })
  try {
    const before = Date.now()
    const { status, body } = await chat(ctx, 'buddy-model')
    assert.equal(status, 429, JSON.stringify(body))
    assert.equal(body.error.reason, 'channel_tripped')
    assert.equal(body.error.provider, 'buddy')
    assert.ok(body.error.reset_at, '带 reset_at')
    assert.equal(ctx.calls.length, 2, '只再试 1 个号（共 2 个）即停')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1)
    assert.equal(channels[0].id, 'buddy')
    assert.equal(channels[0].disabled, true)
    assert.ok(channels[0].until > before + 9 * 60_000, '10 分钟起步')
    assert.ok(channels[0].until < before + 11 * 60_000)
    // 推送（void notifyWebhook 是异步的，让一轮事件循环）
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(pushed.length, 1, '触发后必须推送消息')
    assert.match(pushed[0].markdown.content, /渠道自动暂停：buddy/)
    // 暂停期内再请求：零上游调用
    const second = await chat(ctx, 'buddy-model')
    assert.equal(second.status, 429)
    assert.equal(second.body.error.reason, 'channel_tripped')
    assert.equal(ctx.calls.length, 2, '暂停期不打上游')
  } finally {
    globalThis.fetch = originalFetch
    await ctx.close()
  }
})

test('034 R4 续：连续第 2 次触发暂停 → 时长翻倍（20 分钟）；上次暂停结束超 24h 重新计；永久熔断不覆盖', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-bk-'))
  try {
    const channelStore = new ChannelStore(dir)
    const ctx = {
      channelStore,
      pool: { refreshTripped: async () => null },
      config: { load: async () => ({ wecomWebhookUrl: '' }) },
      log: () => {},
    }
    const t0 = Date.now()
    const until1 = await pauseChannelAfterRepeat(ctx, 'buddy', { reason: 'r1', errorCode: 403, sample: '', cls: 'forbidden' })
    const d1 = until1 - t0
    assert.ok(d1 <= 10 * 60_000 + 1500 && d1 > 9 * 60_000, '首次 10 分钟，实际 ' + Math.round(d1 / 60000) + ' 分')

    // 模拟第一次暂停已到期：直接改 channels.json 的 until 为过去 time（新实例读盘，避开缓存）
    const file = path.join(dir, 'channels.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.channels.buddy.until = Date.now() - 1000
    fs.writeFileSync(file, JSON.stringify(raw))
    const store2 = new ChannelStore(dir)
    const ctx2 = { ...ctx, channelStore: store2 }
    const t1 = Date.now()
    const until2 = await pauseChannelAfterRepeat(ctx2, 'buddy', { reason: 'r2', errorCode: 403, sample: '', cls: 'forbidden' })
    const d2 = until2 - t1
    assert.ok(d2 <= 20 * 60_000 + 1500 && d2 > 19 * 60_000, '第 2 次 20 分钟，实际 ' + Math.round(d2 / 60000) + ' 分')
    const after2 = JSON.parse(fs.readFileSync(file, 'utf8')).channels.buddy
    assert.equal(after2.occurrences, 2)

    // 已有永久熔断（until === 0）→ 不覆盖，返回 0
    const store3 = new ChannelStore(dir)
    await store3.trip('buddy', { reason: 'manual', errorCode: 0, sample: '', until: null })
    const ctx3 = { ...ctx, channelStore: store3 }
    const until3 = await pauseChannelAfterRepeat(ctx3, 'buddy', { reason: 'r3', errorCode: 403, sample: '', cls: 'forbidden' })
    assert.equal(until3, 0)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).channels.buddy.until, 0, '永久熔断不被自动暂停覆盖')

    // 上次暂停结束超 24h → 连续次数从 1 重新计（10 分钟）
    const raw4 = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw4.channels.buddy = { ...raw4.channels.buddy, occurrences: 5, until: Date.now() - 25 * 3600_000 }
    fs.writeFileSync(file, JSON.stringify(raw4))
    const store4 = new ChannelStore(dir)
    const ctx4 = { ...ctx, channelStore: store4 }
    const t4 = Date.now()
    const until4 = await pauseChannelAfterRepeat(ctx4, 'buddy', { reason: 'r4', errorCode: 403, sample: '', cls: 'forbidden' })
    const d4 = until4 - t4
    assert.ok(d4 <= 10 * 60_000 + 1500 && d4 > 9 * 60_000, '超 24h 重新计为 10 分钟，实际 ' + Math.round(d4 / 60000) + ' 分')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('034 R5 直连 server(5xx) 两号同错暂停；transport 同理', async () => {
  for (const [kind, status] of [['server', 500], ['transport', 0]]) {
    const ctx = await setup({
      accountsPerProvider: 2,
      providers: ['buddy'],
      extraSettings: { wecomWebhookUrl: '' },
      providerChat: async () => {
        throw upstreamError({ status, kind, retryable: true, message: kind + ' down' })
      },
    })
    try {
      const { status: httpStatus, body, response } = await chat(ctx, 'buddy-model')
      assert.equal(httpStatus, 429, kind + ': ' + JSON.stringify(body))
      assert.equal(body.error.reason, 'channel_tripped', kind)
      assert.equal(ctx.calls.length, 2, kind + '：只再试 1 个号')
      const channels = await ctx.channelStore.list()
      assert.equal(channels.length, 1, kind)
      assert.equal(channels[0].disabled, true, kind)
    } finally {
      await ctx.close()
    }
  }
})

test('034 R5 直连 buddy 11140 restricted：第 1 个号记账号冷却再试 1 个号，第 2 个号同样 → 暂停渠道 2 小时（buddyRestrictedPauseMs）', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy'],
    extraSettings: { wecomWebhookUrl: '' },
    providerChat: async () => {
      throw upstreamError({ status: 400, code: 11140, kind: 'restricted', retryable: false, message: 'request illegal' })
    },
  })
  try {
    const before = Date.now()
    const { status, body } = await chat(ctx, 'buddy-model')
    assert.equal(status, 429, JSON.stringify(body))
    assert.equal(body.error.reason, 'channel_tripped')
    assert.equal(ctx.calls.length, 2, '第 1 个号后还试了第 2 个号')
    const state = await ctx.store.read()
    const restricted = state.accounts.filter(a => Number(a.restrictedUntil ?? 0) > Date.now())
    assert.equal(restricted.length, 2, '两个号都记了账号级受限冷却')
    for (const account of restricted) {
      assert.ok(account.restrictedUntil > before + 110 * 60_000, 'buddyRestrictedPauseMs 默认 2 小时')
    }
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1)
    assert.equal(channels[0].id, 'buddy')
    const duration = channels[0].until - Date.now()
    assert.ok(duration <= 10 * 60_000 + 1000 && duration > 9 * 60_000, '自动暂停 10 分钟起步')
  } finally {
    await ctx.close()
  }
})

test('034 非目标：商汤 200109 仍首个即暂停 30 分钟、不换号', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['raccoon'],
    extraSettings: { wecomWebhookUrl: '' },
    providerChat: async () => {
      throw upstreamError({ status: 429, code: 200109, kind: 'restricted', retryable: true, message: '账号已临时限制使用' })
    },
  })
  try {
    const before = Date.now()
    const { status, body } = await chat(ctx, 'raccoon-model')
    assert.equal(status, 429, JSON.stringify(body))
    assert.equal(body.error.reason, 'account_restricted')
    assert.equal(ctx.calls.length, 1, '商汤首个即停')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1)
    assert.ok(channels[0].until > before + 29 * 60_000 && channels[0].until < before + 31 * 60_000, '30 分钟')
  } finally {
    await ctx.close()
  }
})

test('034 R3 combo：14003 原地重试用尽后转下一个成员成功', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy', 'raccoon'],
    combos: [{
      name: 'c34', description: '组合', enabled: true,
      // 顺序确定：buddy 主成员，raccoon 备用（避免加权随机的随机性）
      members: [
        { provider: 'buddy', model: 'buddy-model', weight: 1, fallbackOnly: false, enabled: true },
        { provider: 'raccoon', model: 'raccoon-model', weight: 1, fallbackOnly: true, enabled: true },
      ],
    }],
    providerChat: async (provider, credential, body) => {
      if (provider === 'buddy') {
        throw upstreamError({ status: 429, code: 14003, kind: 'capacity', retryable: true, message: 'too many requests' })
      }
      return sseResponse(body.model, 'raccoon-ok')
    },
  })
  try {
    const { status, body } = await chat(ctx, 'combo/c34')
    assert.equal(status, 200, JSON.stringify(body))
    const buddyCalls = ctx.calls.filter(c => c.provider === 'buddy')
    assert.equal(buddyCalls.length, 3, 'buddy 成员原地 3 次尝试；14003 不在同渠道换号')
    const raccoonCalls = ctx.calls.filter(c => c.provider === 'raccoon')
    assert.equal(raccoonCalls.length, 1)
    const state = await ctx.store.read()
    for (const account of state.accounts) assert.equal(account.limits?.['buddy-model'], undefined, '14003 不写限流')
  } finally {
    await ctx.close()
  }
})

test('034 R3 combo：全部成员 14003 用尽 → 429 upstream_capacity', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['buddy'],
    combos: [{
      name: 'c34b', description: '组合', enabled: true,
      members: [{ provider: 'buddy', model: 'buddy-model', weight: 1, fallbackOnly: false, enabled: true }],
    }],
    providerChat: async () => {
      throw upstreamError({ status: 429, code: 14003, kind: 'capacity', retryable: true, message: 'too many requests' })
    },
  })
  try {
    const { status, body, response } = await chat(ctx, 'combo/c34b')
    assert.equal(status, 429, JSON.stringify(body))
    assert.equal(body.error.code, 'upstream_capacity')
    assert.equal(response.headers.get('retry-after'), '10')
    assert.equal(ctx.calls.length, 3)
  } finally {
    await ctx.close()
  }
})

test('034 R5 combo：raccoon 403 第 2 个号暂停渠道，回落 buddy 成员成功；暂停写盘', async () => {
  const ctx = await setup({
    accountsPerProvider: 3,
    providers: ['buddy', 'raccoon'],
    extraSettings: { wecomWebhookUrl: '' },
    combos: [{
      name: 'c34c', description: '组合', enabled: true,
      // 顺序确定：raccoon 主成员，buddy 备用
      members: [
        { provider: 'raccoon', model: 'raccoon-model', weight: 1, fallbackOnly: false, enabled: true },
        { provider: 'buddy', model: 'buddy-model', weight: 1, fallbackOnly: true, enabled: true },
      ],
    }],
    providerChat: async (provider, credential, body) => {
      if (provider === 'raccoon') {
        throw upstreamError({ status: 403, kind: 'forbidden', retryable: true, message: 'HTTP 403' })
      }
      return sseResponse(body.model, 'buddy-ok')
    },
  })
  try {
    const { status, body } = await chat(ctx, 'combo/c34c')
    assert.equal(status, 200, JSON.stringify(body))
    const raccoonCalls = ctx.calls.filter(c => c.provider === 'raccoon')
    assert.equal(raccoonCalls.length, 2, 'raccoon 只再试 1 个号')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1)
    assert.equal(channels[0].id, 'raccoon')
    assert.equal(channels[0].disabled, true)
  } finally {
    await ctx.close()
  }
})

test('041 软限流：适配器标 softRate 的 429 只冷账号/模型，不熔渠道', async () => {
  const ctx = await setup({
    accountsPerProvider: 2,
    providers: ['sensenova'],
    providerChat: async () => {
      const error = upstreamError({
        status: 429,
        kind: 'rate_limited',
        retryable: true,
        message: 'resource pool tpm exhausted',
        rawBody: JSON.stringify({ error: { message: 'resource pool tpm exhausted', type: 'quota_exceeded_error', code: '8' } }),
      })
      error.softRate = true
      error.resetAtMs = Date.now() + 5_000
      error.scope = 'group'
      throw error
    },
  })
  try {
    const { status, body } = await chat(ctx, 'sensenova-model')
    assert.equal(status, 429, JSON.stringify(body))
    assert.notEqual(body.error.code, 'channel_tripped', '软限流不能熔渠道')
    assert.equal((await ctx.channelStore.list()).length, 0, '不写渠道熔断状态')
    const state = await ctx.store.read()
    for (const account of state.accounts) {
      assert.ok((account.limits?.['sensenova-model'] ?? 0) > Date.now(), '账号模型冷却已写')
    }
  } finally {
    await ctx.close()
  }
})

test('041 对照组：同样 429 但未标 softRate → 仍按无重置时间高危兜底熔断渠道', async () => {
  const ctx = await setup({
    accountsPerProvider: 1,
    providers: ['sensenova'],
    providerChat: async () => {
      throw upstreamError({ status: 429, kind: 'rate_limited', retryable: true, message: 'resource pool tpm exhausted' })
    },
  })
  try {
    const { status, body } = await chat(ctx, 'sensenova-model')
    assert.equal(status, 502, JSON.stringify(body))
    assert.equal(body.error.code, 'channel_tripped')
    const channels = await ctx.channelStore.list()
    assert.equal(channels.length, 1)
    assert.equal(channels[0].id, 'sensenova')
  } finally {
    await ctx.close()
  }
})
