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
import {
  applyRaccoonThinking,
  normalizeRaccoonThinking,
  levelForEffort,
  raccoonSessionContext,
  setRaccoonCatalogThinking,
  raccoonChat,
  authHeaders,
  minimalAuthHeaders,
} from '../src/providers/raccoon.js'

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

const THINKING = normalizeRaccoonThinking({
  supported: true,
  can_disable: true,
  default_level: 'level_3',
  display_levels: [
    { value: 'level_1', label: '低' },
    { value: 'level_2' },
    { value: 'level_3' },
    { value: 'level_4' },
    { value: 'level_5', label: '最高' },
  ],
})

test('P0 推理档位：reasoning_effort 映射为 raccoon_thinking_level 并移除 reasoning_effort', () => {
  const high = applyRaccoonThinking({ model: 'sn', reasoning_effort: 'high' }, THINKING)
  assert.equal(high.raccoon_thinking_level, 'level_4')
  assert.equal('reasoning_effort' in high, false)

  const medium = applyRaccoonThinking({ model: 'sn', reasoning_effort: 'medium' }, THINKING)
  assert.equal(medium.raccoon_thinking_level, 'level_3')

  const off = applyRaccoonThinking({ model: 'sn', reasoning_effort: 'off', raccoon_thinking_level: 'level_3' }, THINKING)
  assert.equal('raccoon_thinking_level' in off, false, 'can_disable 时 off 删除字段')
  assert.equal('reasoning_effort' in off, false)

  const none = applyRaccoonThinking({ model: 'sn', reasoning_effort: 'none' }, { ...THINKING, canDisable: false })
  assert.equal(none.raccoon_thinking_level, undefined, 'can_disable=false 时不发 off')
  assert.equal('reasoning_effort' in none, false)
})

test('P0 推理档位：空档位按下一档取，没有更高档取最高档', () => {
  const sparse = normalizeRaccoonThinking({ supported: true, display_levels: [{ value: 'level_1' }, { value: 'level_3' }] })
  assert.equal(levelForEffort('low', sparse), 'level_3', 'level_2 缺档取 level_3')
  assert.equal(levelForEffort('max', sparse), 'level_3', '无更高档取最高档')
  assert.equal(levelForEffort('off', sparse), null, 'can_disable=false')
})

test('P0 推理档位：模型无档位信息时 body 原样返回，不改入参', () => {
  const input = { model: 'sn', reasoning_effort: 'low', extra_body: { a: 1 } }
  const out = applyRaccoonThinking(input, null)
  assert.equal(out, input)
  assert.equal(normalizeRaccoonThinking(null), null)
  assert.equal(normalizeRaccoonThinking({ supported: false, display_levels: [] }), null)
})

test('P0 推理档位：raccoonChat 用目录档位表发 raccoon_thinking_level，无目录时不改', async () => {
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push(JSON.parse(String(init?.body ?? '{}')))
    return sseResponse('sn-test', 'ok')
  }
  try {
    const cred = { access_token: 't', refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: 'x', user_id: 'u1' }
    await raccoonChat(cred, { model: 'sn-test', messages: [], reasoning_effort: 'high', extra_body: { keep: true } })
    setRaccoonCatalogThinking([{ id: 'sn-test', thinking: THINKING }])
    await raccoonChat(cred, { model: 'sn-test', messages: [], reasoning_effort: 'high', extra_body: { keep: true } })
    await raccoonChat(cred, { model: 'sn-test', messages: [] })
  } finally {
    setRaccoonCatalogThinking([])
    globalThis.fetch = originalFetch
  }
  assert.equal(seen.length, 3)
  assert.equal('raccoon_thinking_level' in seen[0], false, '无目录档位表不改写')
  assert.equal(seen[1].raccoon_thinking_level, 'level_4')
  assert.equal('reasoning_effort' in seen[1], false)
  assert.deepEqual(seen[1].extra_body, { keep: true })
  assert.equal('raccoon_thinking_level' in seen[2], false, '未指定档位不下发')
})

test('P0 会话头：session 由账号 + 首条用户消息派生，turn 追加用户消息数，无用户消息为空', () => {
  const cred = { user_id: 'u-42' }
  const a = raccoonSessionContext(cred, { messages: [{ role: 'system', content: 's' }, { role: 'user', content: '你好' }, { role: 'assistant', content: '嗯' }, { role: 'user', content: '再来' }] })
  const b = raccoonSessionContext(cred, { messages: [{ role: 'user', content: '你好' }] })
  assert.match(a.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(a.sessionId, b.sessionId, '同账号同首条消息 → 同 session')
  assert.equal(a.turnId, `${a.sessionId}-turn-2`)
  assert.equal(b.turnId, `${a.sessionId}-turn-1`)
  assert.notEqual(raccoonSessionContext({ user_id: 'u-other' }, { messages: [{ role: 'user', content: '你好' }] }).sessionId, a.sessionId)
  assert.deepEqual(raccoonSessionContext(cred, { messages: [] }), { sessionId: '', turnId: '' })
  assert.deepEqual(raccoonSessionContext({}, { messages: [{ role: 'user', content: 'hi' }] }), { sessionId: '', turnId: '' })
})

test('P0 请求头：对话头恒 Accept application/json、带 Call-Kind 与 session，无 X-Org-Code / Device-ID', () => {
  const headers = authHeaders({ access_token: 'tok' }, { llmContext: { sessionId: 'sess', turnId: 'turn' } })
  assert.equal(headers.Accept, 'application/json')
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers['X-Client-Version'], 'v1.3.0')
  assert.equal(headers['X-Stainless-Runtime-Version'], '3.12.13')
  assert.equal(headers['X-Stainless-Async'], 'async:asyncio')
  assert.equal(headers['x-stainless-retry-count'], '0')
  assert.equal(headers['x-stainless-read-timeout'], '1200.0')
  assert.equal(headers['X-RACCOON-Session-ID'], 'sess')
  assert.equal(headers['X-RACCOON-Turn-ID'], 'turn')
  assert.equal(headers['X-RACCOON-Call-Kind'], 'session_turn')
  assert.equal(headers['X-Org-Code'], undefined)
  assert.equal(headers['X-Client-Device-ID'], undefined)

  const minimal = minimalAuthHeaders({ access_token: 'tok' })
  assert.deepEqual(minimal, { Accept: 'application/json', Authorization: 'Bearer tok' })
})
