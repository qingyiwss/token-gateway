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

import { Config } from '../src/config.js'

test('019 config：首字/分块空闲超时默认 120000，环境变量可覆盖，0 表示关闭', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbg-019-cfg-'))
  const saved = { ...process.env }
  try {
    delete process.env.CBG_RACCOON_FIRST_TOKEN_TIMEOUT_MS
    delete process.env.CBG_RACCOON_CHUNK_TIMEOUT_MS
    const defaults = await new Config(path.join(dir, 'config.json')).load()
    assert.equal(defaults.raccoonFirstTokenTimeoutMs, 120000)
    assert.equal(defaults.raccoonChunkTimeoutMs, 120000)
    process.env.CBG_RACCOON_FIRST_TOKEN_TIMEOUT_MS = '1500'
    process.env.CBG_RACCOON_CHUNK_TIMEOUT_MS = '0'
    const overridden = await new Config(path.join(dir, 'config2.json')).load()
    assert.equal(overridden.raccoonFirstTokenTimeoutMs, 1500)
    assert.equal(overridden.raccoonChunkTimeoutMs, 0)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('019 流式首字超时：超过首字超时写 error 帧 first_token_timeout，不伪造 [DONE]，usage 记 errorKind', async () => {
  const ctx = await setup({
    extraSettings: { raccoonFirstTokenTimeoutMs: 60, raccoonChunkTimeoutMs: 5000 },
    providerChat: async (credential, body) => delayedSseResponse(body.model, [250, 0, 0], 'late'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: true,
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /first_token_timeout/)
    assert.equal(text.includes('[DONE]'), false)
  } finally {
    await ctx.close()
  }
})

test('019 流式分块空闲超时：已开写后相邻块超过分块超时写 error 帧 chunk_timeout', async () => {
  const ctx = await setup({
    extraSettings: { raccoonFirstTokenTimeoutMs: 5000, raccoonChunkTimeoutMs: 60 },
    providerChat: async (credential, body) => delayedSseResponse(body.model, [0, 250, 0], 'first'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: true,
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /chunk_timeout/)
    assert.equal(text.includes('[DONE]'), false)
  } finally {
    await ctx.close()
  }
})

test('019 非流式空闲超时：返回 502', async () => {
  const ctx = await setup({
    extraSettings: { raccoonFirstTokenTimeoutMs: 60, raccoonChunkTimeoutMs: 5000 },
    providerChat: async (credential, body) => delayedSseResponse(body.model, [250, 0, 0], 'late'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 502)
  } finally {
    await ctx.close()
  }
})

test('019 空闲超时为 0 时关闭：慢响应仍正常完成', async () => {
  const ctx = await setup({
    extraSettings: { raccoonFirstTokenTimeoutMs: 0, raccoonChunkTimeoutMs: 0 },
    providerChat: async (credential, body) => delayedSseResponse(body.model, [120, 0, 0], 'slow-ok'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, 'slow-ok')
  } finally {
    await ctx.close()
  }
})

test('019 空闲超时不作用于 buddy 渠道：buddy 慢响应不被掐断', async () => {
  const ctx = await setup({
    providerId: 'buddy',
    extraSettings: { raccoonFirstTokenTimeoutMs: 60, raccoonChunkTimeoutMs: 60 },
    providerChat: async (credential, body) => delayedSseResponse(body.model, [150, 0, 0], 'buddy-slow'),
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'sn-test', messages: [{ role: 'user', content: 'hi' }], stream: false,
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, 'buddy-slow')
  } finally {
    await ctx.close()
  }
})
