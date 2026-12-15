import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { ComboStore } from '../src/combo-store.js'
import { openUsageDb, closeUsageDb, listRecent, latencyPercentiles } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function delayedSseResponse(model, delays, text = 'ok') {
  const encoder = new TextEncoder()
  const frames = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`,
    'data: [DONE]\n\n',
  ]
  let i = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= frames.length) { controller.close(); return }
      const delay = delays[Math.min(i, delays.length - 1)] ?? 0
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      controller.enqueue(encoder.encode(frames[i]))
      i += 1
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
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

async function setup({ accounts = 1, providerChat, providerId = 'raccoon', combos = null, extraSettings = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-019-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entries = []
  for (let i = 0; i < accounts; i += 1) {
    entries.push(toAccountEntry(
      { access_token: `tok-${i}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: `号${i}`, user_id: `uid-${i}` },
      { nickname: `号${i}`, provider: providerId },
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
  const { key } = createTenant(usageDb, { id: 't019', name: 't019' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  __clearProviders()
  registerProvider(fakeProvider(providerId, providerChat))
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
  return { base, store, pool, key, close, usageDb, dir }
}

function postChat(base, key, body) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

import { parseQueuedError, queuedDelayMs, classifyRaccoonError, QUEUE_MAX_DELAY_MS } from '../src/providers/raccoon.js'

test('019 queued 识别：业务码 10605 与 isQueued/serviceAvailable 字段', () => {
  const byCode = parseQueuedError(JSON.stringify({ code: 10605, message: 'busy' }))
  assert.ok(byCode !== null)
  const byCodeNested = parseQueuedError(JSON.stringify({ error: { code: 10605 } }))
  assert.ok(byCodeNested !== null)
  const byField = parseQueuedError(JSON.stringify({ data: { isQueued: true, retry_after_ms: 2500 } }))
  assert.ok(byField !== null)
  assert.equal(queuedDelayMs(byField), 2500)
  const byAvailable = parseQueuedError(JSON.stringify({ data: { serviceAvailable: false, retryAfterSeconds: 3 } }))
  assert.ok(byAvailable !== null)
  assert.equal(queuedDelayMs(byAvailable), 3000)
  assert.equal(parseQueuedError(JSON.stringify({ code: 200109, message: '风控' })), null)
  assert.equal(parseQueuedError('not json'), null)
  assert.equal(parseQueuedError(null), null)
})

test('019 queued 等待时长：缺省 1000ms，上限 10000ms', () => {
  assert.equal(queuedDelayMs({ info: {} }), 1000)
  assert.equal(queuedDelayMs({ info: { retryAfterMs: 99999 } }), QUEUE_MAX_DELAY_MS)
  assert.equal(queuedDelayMs({ info: { retry_after_ms: 1200 } }), 1200)
})

test('019 classifyRaccoonError：queued 错误 kind=queued retryable 且优先于普通错误分类', () => {
  const err = classifyRaccoonError(200, JSON.stringify({ code: 10605, msg: '模型排队中', retry_after_ms: 1500 }))
  assert.equal(err.kind, 'queued')
  assert.equal(err.retryable, true)
  assert.equal(err.queued, true)
  assert.equal(err.retryAfterMs, 1500)
})

function queuedError(retryAfterMs = 10) {
  const error = new Error('上游排队中')
  error.kind = 'queued'
  error.retryable = true
  error.queued = true
  error.retryAfterMs = retryAfterMs
  return error
}

test('019 server 排队重试：等待后重试成功，不占 maxRetries 预算（maxRetries=0 也能重试 3 次）', async () => {
  let calls = 0
  const ctx = await setup({
    extraSettings: { maxRetries: 0, raccoonQueueTimeoutMs: 30000 },
    providerChat: async (credential, body) => {
      calls += 1
      if (calls <= 3) throw queuedError(15)
      return sseResponse(body.model, 'queued-ok')
    },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, 'queued-ok')
  } finally {
    await ctx.close()
  }
  assert.equal(calls, 4, '3 次排队重试后第 4 次成功')
})

test('019 server 排队重试耗尽：返回 429 rate_limited + Retry-After，usage errorKind 记 queued', async () => {
  let calls = 0
  const ctx = await setup({
    extraSettings: { maxRetries: 0, raccoonQueueTimeoutMs: 30000 },
    providerChat: async () => {
      calls += 1
      throw queuedError(10)
    },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '1')
    const body = await res.json()
    assert.equal(body.error.code, 'rate_limited')
    assert.equal(body.error.type, 'rate_limit_error')
    const rows = listRecent(ctx.usageDb, { limit: 1 })
    assert.equal(rows[0].errorKind, 'queued')
    assert.equal(rows[0].status, 429)
  } finally {
    await ctx.close()
  }
  assert.equal(calls, 4, '1 次原始 + 3 次排队重试')
})

test('019 server 排队超过 raccoonQueueTimeoutMs：不再等待直接 429', async () => {
  let calls = 0
  const ctx = await setup({
    extraSettings: { maxRetries: 0, raccoonQueueTimeoutMs: 20 },
    providerChat: async () => {
      calls += 1
      throw queuedError(500)
    },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 429)
    assert.equal(calls, 1, '单次等待 500ms 超过 20ms 预算，不重试')
  } finally {
    await ctx.close()
  }
})
