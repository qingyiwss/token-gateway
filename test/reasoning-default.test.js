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
import { DEFAULT_REASONING_EFFORT, withDefaultReasoning } from '../src/chat/reasoning.js'

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function fakeProvider(id, handler, models = [{ id: 'm-1', name: 'm-1', object: 'model', supportsReasoning: true }]) {
  return {
    id, displayName: id, modelPrefixes: [],
    chat: handler,
    fetchModels: async () => models,
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup({ providerChat, combos = null, models = undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reasoning-default-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entry = toAccountEntry(
    { access_token: 'tok-0', refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: '号0', user_id: 'uid-0' },
    { nickname: '号0', provider: 'raccoon' },
  )
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const channelStore = new ChannelStore(dir)
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 0, wecomWebhookUrl: '',
  }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't-r', name: 't-r' })
  const comboFile = path.join(dir, 'combos.json')
  if (combos !== null) fs.writeFileSync(comboFile, JSON.stringify({ combos, version: 1 }))
  __clearProviders()
  registerProvider(fakeProvider('raccoon', providerChat, models))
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
  return { base, key, close }
}

function postChat(base, key, body) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('推理默认值：未指定档位时补 medium，且不改入参', () => {
  const input = { model: 'm', messages: [] }
  const out = withDefaultReasoning(input, { id: 'm', supportsReasoning: true })
  assert.equal(DEFAULT_REASONING_EFFORT, 'medium')
  assert.equal(out.reasoning_effort, 'medium')
  assert.equal('reasoning_effort' in input, false)
})

test('推理默认值：调用方显式指定档位或关闭思考时以调用方为准', () => {
  assert.equal(withDefaultReasoning({ reasoning_effort: 'low' }, {}).reasoning_effort, 'low')
  assert.equal(withDefaultReasoning({ reasoning_effort: 'none' }, {}).reasoning_effort, 'none')
  const withThinking = withDefaultReasoning({ thinking: { type: 'disabled' } }, {})
  assert.equal('reasoning_effort' in withThinking, false)
  const withEnable = withDefaultReasoning({ enable_thinking: false }, {})
  assert.equal('reasoning_effort' in withEnable, false)
  const withExtra = withDefaultReasoning({ extra_body: { thinking: { type: 'enabled' } } }, {})
  assert.equal('reasoning_effort' in withExtra, false)
})

test('推理默认值：模型目录明确声明不支持推理时不注入', () => {
  const out = withDefaultReasoning({ model: 'm', messages: [] }, { id: 'm', supportsReasoning: false })
  assert.equal('reasoning_effort' in out, false)
})

test('网关层默认注入：普通请求未传档位时上游收到 medium', async () => {
  const seen = []
  const ctx = await setup({
    providerChat: async (cred, body) => { seen.push(body); return sseResponse(body.model, 'ok') },
  })
  try {
    await postChat(ctx.base, ctx.key, { model: 'm-1', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    await postChat(ctx.base, ctx.key, { model: 'm-1', stream: false, reasoning_effort: 'low', messages: [{ role: 'user', content: 'hi' }] })
    await postChat(ctx.base, ctx.key, { model: 'm-1', stream: false, reasoning_effort: 'none', messages: [{ role: 'user', content: 'hi' }] })
  } finally {
    await ctx.close()
  }
  assert.equal(seen.length, 3)
  assert.equal(seen[0].reasoning_effort, 'medium')
  assert.equal(seen[1].reasoning_effort, 'low')
  assert.equal(seen[2].reasoning_effort, 'none')
})

test('网关层默认注入：combo 成员请求未传档位时上游收到 medium', async () => {
  const seen = []
  const ctx = await setup({
    providerChat: async (cred, body) => { seen.push(body); return sseResponse(body.model, 'ok') },
    combos: [{ name: 'c1', members: [{ provider: 'raccoon', model: 'm-1', weight: 1 }] }],
  })
  try {
    await postChat(ctx.base, ctx.key, { model: 'combo/c1', stream: false, messages: [{ role: 'user', content: 'hi' }] })
  } finally {
    await ctx.close()
  }
  assert.equal(seen.length, 1)
  assert.equal(seen[0].reasoning_effort, 'medium')
})

test('/v1/models 的 reasoning.default 为中档', async () => {
  const ctx = await setup({ providerChat: async (cred, body) => sseResponse(body.model, 'ok') })
  try {
    const res = await fetch(`${ctx.base}/v1/models`, { headers: { authorization: `Bearer ${ctx.key}` } })
    const payload = await res.json()
    const model = payload.data.find(m => m.id === 'm-1')
    assert.ok(model, '应列出模型')
    assert.equal(model.reasoning.default, 'medium')
  } finally {
    await ctx.close()
  }
})
