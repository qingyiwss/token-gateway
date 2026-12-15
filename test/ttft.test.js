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

async function waitForRows(db, expected, limit = 5) {
  for (let i = 0; i < 50; i += 1) {
    const rows = listRecent(db, { limit })
    if (rows.length >= expected) return rows
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return listRecent(db, { limit })
}

function postChat(base, key, body) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('019 TTFT：流式成功请求入库为非负整数，listRecent 返回 ttftMs，分位统计含 ttft', async () => {
  const ctx = await setup({
    providerChat: async (credential, body) => delayedSseResponse(body.model, [15, 0, 0], 'ttft-ok'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: true,
    })
    assert.equal(res.status, 200)
    await res.text()
    const rows = await waitForRows(ctx.usageDb, 1)
    assert.equal(rows.length, 1)
    assert.equal(Number.isInteger(rows[0].ttftMs), true)
    assert.ok(rows[0].ttftMs >= 0)
    const pct = latencyPercentiles(ctx.usageDb, {})
    assert.equal(pct.ttft.count, 1)
    assert.equal(typeof pct.ttft.p50, 'number')
  } finally {
    await ctx.close()
  }
})

test('019 TTFT：非流式成功请求也记录 ttftMs', async () => {
  const ctx = await setup({
    providerChat: async (credential, body) => delayedSseResponse(body.model, [10, 0, 0], 'nonstream-ok'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 200)
    await res.text()
    const rows = await waitForRows(ctx.usageDb, 1)
    assert.equal(rows.length, 1)
    assert.equal(Number.isInteger(rows[0].ttftMs), true)
    assert.ok(rows[0].ttftMs >= 0)
  } finally {
    await ctx.close()
  }
})

test('019 TTFT：失败请求 ttftMs 为 null', async () => {
  const ctx = await setup({
    extraSettings: { maxRetries: 0 },
    providerChat: async () => { throw new Error('boom') },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 502)
    const rows = await waitForRows(ctx.usageDb, 1)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].ok, false)
    assert.equal(rows[0].ttftMs, null)
  } finally {
    await ctx.close()
  }
})

test('019 TTFT：无成功样本时 latencyPercentiles.ttft.count=0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbg-019-ttft-'))
  const db = openUsageDb(path.join(dir, 'usage.db'))
  try {
    const pct = latencyPercentiles(db, {})
    assert.equal(pct.ttft.count, 0)
  } finally {
    closeUsageDb(db)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
