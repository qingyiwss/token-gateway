import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb, listRecent, recordUsage } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { effectiveReasoning, withDefaultReasoning } from '../src/chat/reasoning.js'

function sseResponse(model, text) {
  const chunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-test', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
    'data: [DONE]',
  ]
  return new Response(chunks.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function fakeProvider(id, handler, reasoningOf) {
  return {
    id, displayName: id, modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: 'm-1', name: 'm-1', object: 'model', supportsReasoning: true }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
    ...(reasoningOf ? { reasoningOf } : {}),
  }
}

async function setup({ providerChat, reasoningOf = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reasoning-usage-'))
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
  __clearProviders()
  registerProvider(fakeProvider('raccoon', providerChat, reasoningOf))
  const srv = createServer({ config, pool, store, usageDb, channelStore, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const close = async () => {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { base, key, usageDb, close }
}

function postChat(base, key, body) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function waitForRows(db, expected, limit = 5) {
  for (let i = 0; i < 50; i += 1) {
    const rows = listRecent(db, { limit })
    if (rows.length >= expected) return rows
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return listRecent(db, { limit })
}

test('effectiveReasoning：无渠道适配时按 buddy 透传形态读 reasoning_effort', () => {
  const provider = fakeProvider('buddy', async () => sseResponse('m', 'ok'))
  assert.equal(effectiveReasoning(provider, { reasoning_effort: 'High' }), 'high')
  assert.equal(effectiveReasoning(provider, { reasoning_effort: 'none' }), 'none')
  assert.equal(effectiveReasoning(provider, { enable_thinking: true }), 'on')
  assert.equal(effectiveReasoning(provider, { enable_thinking: false }), 'off')
  assert.equal(effectiveReasoning(provider, { thinking: { type: 'disabled' } }), 'off')
  assert.equal(effectiveReasoning(provider, { thinking: { type: 'enabled' } }), 'enabled')
  assert.equal(effectiveReasoning(provider, {}), null)
  assert.equal(effectiveReasoning(provider, null), null)
})

test('effectiveReasoning：渠道提供 reasoningOf 时以渠道为准', () => {
  const provider = fakeProvider('raccoon', async () => sseResponse('m', 'ok'), body => body?.reasoning_effort ?? 'custom')
  assert.equal(effectiveReasoning(provider, { reasoning_effort: 'low' }), 'low')
  assert.equal(effectiveReasoning(provider, {}), 'custom')
})

test('reasoning 入库：请求成功时记录真实发往上游的档位，未指定档位时记注入的 medium', async () => {
  let seenBody = null
  const ctx = await setup({
    providerChat: async (credential, body) => { seenBody = body; return sseResponse(body.model, 'ok') },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'm-1', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoning_effort: 'HIGH',
    })
    assert.equal(res.status, 200)
    await res.text()
    const rows = await waitForRows(ctx.usageDb, 1)
    assert.equal(rows[0].reasoning, 'high')

    const res2 = await postChat(ctx.base, ctx.key, {
      model: 'm-1', messages: [{ role: 'user', content: 'hi' }], stream: true,
    })
    assert.equal(res2.status, 200)
    await res2.text()
    const rows2 = await waitForRows(ctx.usageDb, 2)
    assert.equal(rows2[0].reasoning, 'medium', '未指定时应记网关默认注入的 medium')
    assert.equal(seenBody.reasoning_effort, 'medium')
  } finally {
    await ctx.close()
  }
})

test('reasoning 入库：走渠道 reasoningOf 的真实映射结果', async () => {
  const ctx = await setup({
    providerChat: async (credential, body) => sseResponse(body.model, 'ok'),
    reasoningOf: body => {
      const raw = String(body?.reasoning_effort ?? '').toLowerCase()
      if (raw === '') return null
      return raw === 'none' || raw === 'off' || raw === 'disabled' ? 'off' : 'on'
    },
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'm-1', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoning_effort: 'high',
    })
    assert.equal(res.status, 200)
    await res.text()
    const rows = await waitForRows(ctx.usageDb, 1)
    assert.equal(rows[0].reasoning, 'on')
  } finally {
    await ctx.close()
  }
})

test('reasoning 列：v5 迁移加列、默认 NULL、导出 CSV 含 reasoning 列', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reasoning-v5-'))
  const file = path.join(dir, 'usage.db')
  const db = openUsageDb(file)
  const cols = db.prepare('PRAGMA table_info(usage)').all().map(r => r.name)
  assert.ok(cols.includes('reasoning'))
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '5')
  recordUsage(db, { rid: 'r1', tenantId: 't', model: 'm', account: 'a', ok: true, status: 200, ms: 1 })
  recordUsage(db, { rid: 'r2', tenantId: 't', model: 'm', account: 'a', ok: true, status: 200, ms: 1, reasoning: 'xhigh' })
  const rows = listRecent(db, { limit: 5 })
  assert.equal(rows[0].reasoning, 'xhigh')
  assert.equal(rows[1].reasoning, null)
  assert.equal(effectiveReasoning(null, withDefaultReasoning({}, undefined)), 'medium')
  closeUsageDb(db)

  const ctx = await setup({ providerChat: async (credential, body) => sseResponse(body.model, 'ok') })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'm-1', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoning_effort: 'low',
    })
    await res.text()
    await waitForRows(ctx.usageDb, 1)
    const exp = await fetch(`${ctx.base}/admin/api/usage/export`, { headers: { authorization: 'Bearer test-admin-key' } })
    assert.equal(exp.status, 200)
    const text = await exp.text()
    const lines = text.trim().split('\n')
    assert.ok(lines[0].endsWith(',reasoning'), 'CSV 表头应有 reasoning 列')
    assert.equal(lines[1].split(',').at(-1), 'low')
  } finally {
    await ctx.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
