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
import { mapRaccoonReasoning, raccoonChat } from '../src/providers/raccoon.js'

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

test('019 推理映射：off/none→disabled，low/medium/high→enabled，保留 extra_body 其他字段并移除顶层 reasoning_effort', () => {
  const off = mapRaccoonReasoning({ model: 'sn', reasoning_effort: 'off', messages: [] })
  assert.deepEqual(off.extra_body, { thinking: { type: 'disabled' } })
  assert.equal('reasoning_effort' in off, false)

  const none = mapRaccoonReasoning({ model: 'sn', reasoning_effort: 'none', extra_body: { foo: 1 } })
  assert.deepEqual(none.extra_body, { foo: 1, thinking: { type: 'disabled' } })

  for (const effort of ['low', 'medium', 'high']) {
    const mapped = mapRaccoonReasoning({ model: 'sn', reasoning_effort: effort })
    assert.deepEqual(mapped.extra_body, { thinking: { type: 'enabled' } })
    assert.equal('reasoning_effort' in mapped, false)
  }
})

test('019 推理映射：未传 reasoning_effort 时不下发 thinking', () => {
  const plain = mapRaccoonReasoning({ model: 'sn', messages: [] })
  assert.equal('extra_body' in plain, false)
  assert.equal('reasoning_effort' in plain, false)
  const withExtra = mapRaccoonReasoning({ model: 'sn', extra_body: { a: 1 } })
  assert.deepEqual(withExtra.extra_body, { a: 1 })
})

test('019 推理映射：raccoonChat 发往上游的 body 已映射且移除顶层 reasoning_effort', async () => {
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(String(init?.body ?? '{}')))
    return sseResponse('sn-test', 'ok')
  }
  try {
    const cred = { access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: 'x' }
    await raccoonChat(cred, { model: 'sn-test', messages: [], reasoning_effort: 'high', extra_body: { keep: true } })
    await raccoonChat(cred, { model: 'sn-test', messages: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0].extra_body, { keep: true, thinking: { type: 'enabled' } })
  assert.equal('reasoning_effort' in seen[0], false)
  assert.equal('extra_body' in seen[1], false)
  assert.equal('reasoning_effort' in seen[1], false)
})

test('019 推理映射：mapRaccoonReasoning 纯函数返回新对象，不改入参', () => {
  const input = { model: 'sn', reasoning_effort: 'low' }
  const out = mapRaccoonReasoning(input)
  assert.equal(input.reasoning_effort, 'low')
  assert.equal(out.reasoning_effort, undefined)
})
