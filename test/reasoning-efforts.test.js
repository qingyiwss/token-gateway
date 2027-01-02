/**
 * 045：各渠道与 Combo 的推理思考维度（efforts / supportsReasoning / 极端档位归一化）。
 *
 * 全部离线：fetch 一律打桩，不发任何线上请求。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_MODELS as SENSENOVA_DEFAULT_MODELS,
  SENSENOVA_REASONING_EFFORTS,
  sensenovaFetchModels,
} from '../src/providers/sensenova.js'
import {
  CODEBUDDY_REASONING_EFFORTS,
  normalizeCodebuddyReasoningEffort,
  parseCodebuddyReasoningEfforts,
  fetchModels as codebuddyFetchModels,
} from '../src/upstream.js'
import { buddyProvider } from '../src/providers/buddy.js'
import {
  effortsForRaccoonThinking,
  normalizeRaccoonThinking,
  raccoonFetchModels,
} from '../src/providers/raccoon.js'
import { buildChatBody } from '../src/providers/codearts/chat.js'
import { createModelCatalog } from '../src/chat/models.js'
import { effectiveReasoning, displayReasoningEffort } from '../src/chat/reasoning.js'
import { relayResponses } from '../src/chat/responses.js'
import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => { globalThis.fetch = original }
}

// ── 1. Raccoon efforts 推导 ──────────────────────────────────────────

const RACCOON_THINKING_RAW = {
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
}

test('045 Raccoon：可关闭思考的模型 efforts 包含 off，并按 level 升序映射标准档位名', () => {
  const thinking = normalizeRaccoonThinking(RACCOON_THINKING_RAW)
  assert.deepEqual(effortsForRaccoonThinking(thinking), ['off', 'minimal', 'low', 'medium', 'high', 'max'])
  // 不可关闭时不带 off
  assert.deepEqual(
    effortsForRaccoonThinking({ ...thinking, canDisable: false }),
    ['minimal', 'low', 'medium', 'high', 'max'],
  )
  // 只有子集时按升序映射
  const sparse = normalizeRaccoonThinking({
    supported: true,
    display_levels: [{ value: 'level_2' }, { value: 'level_4' }],
  })
  assert.deepEqual(effortsForRaccoonThinking(sparse), ['low', 'high'])
  // 不支持或缺失时不输出
  assert.equal(effortsForRaccoonThinking({ ...thinking, supported: false }), undefined)
  assert.equal(effortsForRaccoonThinking(null), undefined)
})

test('045 Raccoon：fetchModels 为声明的模型挂 efforts，未声明或不支持的模型不挂', async () => {
  const restore = stubFetch(async () => new Response(JSON.stringify({
    code: 0,
    data: {
      categories: [{
        type: 'chat',
        models: [
          {
            name: 'sn-reasoner',
            description: 'Reasoner',
            params: { context_window: 131072, max_tokens: 8192, raccoon_thinking: RACCOON_THINKING_RAW },
          },
          {
            name: 'sn-nothink',
            description: 'No thinking',
            params: { raccoon_thinking: { supported: false, display_levels: [] } },
          },
          { name: 'sn-plain', description: 'Plain', params: {} },
        ],
      }],
    },
  }), { status: 200 }))
  try {
    const models = await raccoonFetchModels({ access_token: 'tok', user_id: 'u' })
    const byId = Object.fromEntries(models.map(m => [m.id, m]))
    assert.equal(byId['sn-reasoner'].supportsReasoning, true)
    assert.deepEqual(byId['sn-reasoner'].efforts, ['off', 'minimal', 'low', 'medium', 'high', 'max'])
    assert.equal(byId['sn-nothink'].supportsReasoning, false)
    assert.equal(byId['sn-nothink'].efforts, undefined)
    // 未声明 thinking 时保持旧行为（声称支持推理），不硬给 efforts
    assert.equal(byId['sn-plain'].supportsReasoning, true)
    assert.equal(byId['sn-plain'].efforts, undefined)
  } finally { restore() }
})

// ── 2. SenseNova 推理标记 ────────────────────────────────────────────

test('045 SenseNova：DEFAULT_MODELS 正确标注推理模型并带三档 efforts', () => {
  assert.deepEqual([...SENSENOVA_REASONING_EFFORTS], ['low', 'medium', 'high'])
  for (const model of SENSENOVA_DEFAULT_MODELS) {
    if (model.id === 'sensenova-u1.6-lite') {
      assert.equal(model.supportsReasoning, false, 'U1.6 Lite 不是推理模型')
      assert.equal(model.efforts, undefined)
    } else {
      assert.equal(model.supportsReasoning, true, `${model.id} 应为推理模型`)
      assert.deepEqual(model.efforts, ['low', 'medium', 'high'])
    }
  }
})

test('045 SenseNova：/models 缺 supports_reasoning 时按兜底清单标注；显式布尔优先', async () => {
  const restore = stubFetch(async () => new Response(JSON.stringify({
    data: [
      { id: 'sensenova-6.9-flash', name: 'SenseNova 6.9 Flash' },
      { id: 'glm-5.3' },
      { id: 'sensenova-u1.6-lite' },
      { id: 'explicit-false', supports_reasoning: false },
      { id: 'explicit-true', supports_reasoning: true },
    ],
  }), { status: 200 }))
  try {
    const models = await sensenovaFetchModels({ api_key: 'sk-test' })
    const byId = Object.fromEntries(models.map(m => [m.id, m]))
    assert.equal(byId['sensenova-6.9-flash'].supportsReasoning, true)
    assert.deepEqual(byId['sensenova-6.9-flash'].efforts, ['low', 'medium', 'high'])
    assert.equal(byId['glm-5.3'].supportsReasoning, true)
    assert.equal(byId['sensenova-u1.6-lite'].supportsReasoning, false)
    assert.equal(byId['sensenova-u1.6-lite'].efforts, undefined)
    assert.equal(byId['explicit-false'].supportsReasoning, false, '上游显式 false 覆盖兜底')
    assert.equal(byId['explicit-false'].efforts, undefined)
    assert.equal(byId['explicit-true'].supportsReasoning, true, '上游显式 true 覆盖兜底')
    assert.deepEqual(byId['explicit-true'].efforts, ['low', 'medium', 'high'])
  } finally { restore() }
})

// ── 3. CodeBuddy 档位与归一化 ──────────────────────────────────────────

test('045 CodeBuddy：/v3/config 未下发档位字段时对推理模型给实测四档，非推理模型不给', async () => {
  const restore = stubFetch(async () => new Response(JSON.stringify({
    data: {
      models: [
        { id: 'm-reason', name: 'Reason', supportsReasoning: true },
        { id: 'm-plain', name: 'Plain', supportsReasoning: false },
        { id: 'codewise-rewrite', name: 'Internal', supportsReasoning: true },
      ],
    },
  }), { status: 200 }))
  try {
    const models = await codebuddyFetchModels({ access_token: 'tok' })
    const byId = Object.fromEntries(models.map(m => [m.id, m]))
    assert.equal(models.length, 2, '内部别名照旧被滤掉')
    assert.deepEqual(byId['m-reason'].efforts, [...CODEBUDDY_REASONING_EFFORTS])
    assert.deepEqual(byId['m-reason'].efforts, ['low', 'medium', 'high', 'max'])
    assert.equal(byId['m-plain'].supportsReasoning, false)
    assert.equal(byId['m-plain'].efforts, undefined)
  } finally { restore() }
})

test('045 CodeBuddy：/v3/config 若下发档位字段则动态解析（字符串数组与对象数组）', async () => {
  assert.deepEqual(parseCodebuddyReasoningEfforts({ efforts: ['HIGH', 'low', 'high'] }), ['low', 'high'])
  assert.deepEqual(parseCodebuddyReasoningEfforts({ reasoningEfforts: [{ id: 'xhigh' }, { value: 'low' }] }), ['low', 'xhigh'])
  assert.deepEqual(parseCodebuddyReasoningEfforts({ efforts: ['ultra', 'high', 'low'] }), ['low', 'high', 'ultra'])
  assert.deepEqual(parseCodebuddyReasoningEfforts({ supported_reasoning_efforts: [{ canonical: 'medium' }] }), ['medium'])
  assert.equal(parseCodebuddyReasoningEfforts({}), undefined)

  const restore = stubFetch(async () => new Response(JSON.stringify({
    data: {
      models: [
        { id: 'm-dynamic', name: 'Dynamic', supportsReasoning: true, reasoningEfforts: ['low', 'hIGH'] },
        { id: 'm-default', name: 'Default', supportsReasoning: true },
      ],
    },
  }), { status: 200 }))
  try {
    const models = await codebuddyFetchModels({ access_token: 'tok' })
    const byId = Object.fromEntries(models.map(m => [m.id, m]))
    assert.deepEqual(byId['m-dynamic'].efforts, ['low', 'high'])
    assert.deepEqual(byId['m-default'].efforts, ['low', 'medium', 'high', 'max'])
  } finally { restore() }
})

test('045 CodeBuddy：minimal→low、xhigh→max 归一，其它原样', () => {
  assert.equal(normalizeCodebuddyReasoningEffort('minimal'), 'low')
  assert.equal(normalizeCodebuddyReasoningEffort(' XHigh '), 'max')
  assert.equal(normalizeCodebuddyReasoningEffort('high'), 'high')
  assert.equal(normalizeCodebuddyReasoningEffort(' High '), 'high')
  assert.equal(normalizeCodebuddyReasoningEffort(undefined), undefined)
})

test('045 CodeBuddy：chat() 下发前归一 wire.reasoning_effort', async () => {
  const seen = []
  const restore = stubFetch(async (url, init) => {
    seen.push(JSON.parse(String(init?.body ?? '{}')))
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    const cred = { access_token: 'tok', user_id: 'u' }
    const { chat } = await import('../src/upstream.js')
    await chat(cred, { model: 'm-reason', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'minimal' })
    await chat(cred, { model: 'm-reason', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'xhigh' })
    await chat(cred, { model: 'm-reason', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'medium' })
  } finally { restore() }
  assert.equal(seen[0].reasoning_effort, 'low')
  assert.equal(seen[1].reasoning_effort, 'max')
  assert.equal(seen[2].reasoning_effort, 'medium')
})

test('045 CodeBuddy：buddyProvider.reasoningOf 记录归一后的实际档位', () => {
  assert.equal(buddyProvider.reasoningOf({ reasoning_effort: 'minimal' }), 'low')
  assert.equal(buddyProvider.reasoningOf({ reasoning_effort: 'xhigh' }), 'max')
  assert.equal(buddyProvider.reasoningOf({ reasoning_effort: 'High' }), 'high')
  assert.equal(buddyProvider.reasoningOf({}), null)
  assert.equal(effectiveReasoning(buddyProvider, { reasoning_effort: 'minimal' }), 'low')
})

test('045 CodeBuddy：没有档位时按 thinking / enable_thinking 开关态记录（不丢成 null）', () => {
  assert.equal(buddyProvider.reasoningOf({ thinking: { type: 'disabled' } }), 'off')
  assert.equal(buddyProvider.reasoningOf({ thinking: { type: 'enabled' } }), 'enabled')
  assert.equal(buddyProvider.reasoningOf({ enable_thinking: false }), 'off')
  assert.equal(buddyProvider.reasoningOf({ enable_thinking: true }), 'on')
  assert.equal(effectiveReasoning(buddyProvider, { thinking: { type: 'disabled' } }), 'off')
  assert.equal(effectiveReasoning(buddyProvider, { enable_thinking: false }), 'off')
})

test('045 对外回显：渠道私有值折算成标准档位名，无法折算返回 null', () => {
  const raccoon = {
    reasoningOf: body => {
      const map = { low: 'level_2', medium: 'level_3', high: 'level_4', max: 'level_5', off: 'off' }
      return map[body?.reasoning_effort] ?? null
    },
  }
  assert.equal(displayReasoningEffort(raccoon, { reasoning_effort: 'low' }), 'low')
  assert.equal(displayReasoningEffort(raccoon, { reasoning_effort: 'high' }), 'high')
  assert.equal(displayReasoningEffort(raccoon, { reasoning_effort: 'max' }), 'max')
  assert.equal(displayReasoningEffort(raccoon, { reasoning_effort: 'off' }), 'off')
  assert.equal(displayReasoningEffort(raccoon, { reasoning_effort: 'minimal' }), null)

  // CodeArts 表外档位只开思考（'on'）不是标准档位名
  assert.equal(displayReasoningEffort({ reasoningOf: () => 'on' }, {}), null)
  assert.equal(displayReasoningEffort(buddyProvider, { reasoning_effort: 'minimal' }), 'low')
  assert.equal(displayReasoningEffort(buddyProvider, { enable_thinking: false }), 'off')
  assert.equal(displayReasoningEffort(buddyProvider, {}), null)
  // 空白/私有值不落到响应里
  assert.equal(displayReasoningEffort({ reasoningOf: () => '  ' }, {}), null)
})

// ── 4. CodeArts minimal→low ───────────────────────────────────────────

test('045 CodeArts：minimal 归一为 low 再查白名单，none 仍走 thinking disabled', () => {
  const minimal = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: 'minimal' })
  assert.equal(minimal.reasoning_effort, 'low')
  assert.equal(minimal.enable_thinking, true)

  const minimalUpper = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: ' Minimal ' })
  assert.equal(minimalUpper.reasoning_effort, 'low')

  const none = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: 'none' })
  assert.equal('reasoning_effort' in none, false)
  assert.deepEqual(none.thinking, { type: 'disabled' })

  const xhigh = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: 'xhigh' })
  assert.equal(xhigh.reasoning_effort, 'xhigh')
})

// ── 5. Combo efforts 聚合 ─────────────────────────────────────────────

function fakeCatalogCtx(combos) {
  const modelsCache = { at: 0, value: null, byProvider: {} }
  const comboStore = {
    read: async () => ({ combos, version: 1 }),
  }
  const config = { load: async () => ({ modelsTtlMs: 60_000 }) }
  const models = createModelCatalog({
    pool: { pick: async () => null },
    store: { read: async () => ({ accounts: [] }) },
    config,
    comboStore,
    log: () => {},
    modelsCache,
  })
  return models
}

test('045 Combo：efforts 取全部启用主成员的交集并按规范顺序输出', async () => {
  const models = fakeCatalogCtx([
    {
      name: 'mix',
      enabled: true,
      members: [
        { provider: 'buddy', model: 'a', enabled: true },
        { provider: 'raccoon', model: 'b', enabled: true },
        { provider: 'buddy', model: 'backup', fallbackOnly: true },
        { provider: 'buddy', model: 'disabled', enabled: false },
      ],
    },
  ])
  const entry = await models.withCombos([
    { id: 'a', provider: 'buddy', supportsReasoning: true, efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'b', provider: 'raccoon', supportsReasoning: true, efforts: ['off', 'minimal', 'low', 'medium', 'high', 'max'] },
    { id: 'backup', provider: 'buddy', supportsReasoning: true, efforts: ['low'] },
    { id: 'disabled', provider: 'buddy', supportsReasoning: true, efforts: ['low'] },
  ])
  const combo = entry.find(m => m.id === 'combo/mix')
  assert.equal(combo.supportsReasoning, true)
  assert.deepEqual(combo.efforts, ['low', 'medium', 'high', 'max'])
})

test('045 Combo：交集同时含规范档位与自定义档位时，规范档位在前、自定义档位保留在后', async () => {
  const models = fakeCatalogCtx([
    {
      name: 'custom',
      enabled: true,
      members: [
        { provider: 'buddy', model: 'a', enabled: true },
        { provider: 'buddy', model: 'b', enabled: true },
      ],
    },
  ])
  const entries = await models.withCombos([
    { id: 'a', provider: 'buddy', supportsReasoning: true, efforts: ['ultra', 'high', 'low'] },
    { id: 'b', provider: 'buddy', supportsReasoning: true, efforts: ['low', 'ultra', 'high'] },
  ])
  assert.deepEqual(entries.find(m => m.id === 'combo/custom').efforts, ['low', 'high', 'ultra'])
})

test('045 Combo：成员未声明 efforts 时按默认三档参与交集；交集为空退回默认三档', async () => {
  const members = [
    { provider: 'buddy', model: 'a', enabled: true },
    { provider: 'raccoon', model: 'b', enabled: true },
  ]
  // 成员 a 显式四档，b 未声明 efforts → b 按默认三档参与，交集 = low/medium/high
  const models = fakeCatalogCtx([{ name: 'defaulted', enabled: true, members }])
  const entries = await models.withCombos([
    { id: 'a', provider: 'buddy', supportsReasoning: true, efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'b', provider: 'raccoon', supportsReasoning: true },
  ])
  assert.deepEqual(entries.find(m => m.id === 'combo/defaulted').efforts, ['low', 'medium', 'high'])

  // 两个成员的努力档位不重叠 → 交集为空退回默认三档
  const models2 = fakeCatalogCtx([{ name: 'empty', enabled: true, members }])
  const entries2 = await models2.withCombos([
    { id: 'a', provider: 'buddy', supportsReasoning: true, efforts: ['low'] },
    { id: 'b', provider: 'raccoon', supportsReasoning: true, efforts: ['high'] },
  ])
  assert.deepEqual(entries2.find(m => m.id === 'combo/empty').efforts, ['low', 'medium', 'high'])

  // 含不支持推理的主成员时 combo 不标支持推理，也不挂 efforts
  const models3 = fakeCatalogCtx([{ name: 'nothink', enabled: true, members }])
  const entries3 = await models3.withCombos([
    { id: 'a', provider: 'buddy', supportsReasoning: true, efforts: ['low', 'medium', 'high'] },
    { id: 'b', provider: 'raccoon', supportsReasoning: false },
  ])
  const nothink = entries3.find(m => m.id === 'combo/nothink')
  assert.equal(nothink.supportsReasoning, false)
  assert.equal(nothink.efforts, undefined)
})

// ── 6. Responses 实际档位回显 ─────────────────────────────────────────

const encoder = new TextEncoder()

function sse(frames) {
  let i = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (i >= frames.length) { controller.close(); return }
      controller.enqueue(encoder.encode(frames[i] + '\n\n'))
      i += 1
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function textFrames(model, text) {
  const f = obj => 'data: ' + JSON.stringify(obj)
  return [
    f({ id: 'c1', model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
    f({ id: 'c1', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    'data: [DONE]',
  ]
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    chunks: [],
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers ?? {}; this.headersSent = true },
    write(chunk) { this.chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); this.writableEnded = true },
    body() { return this.chunks.join('') },
  }
}

function parseSse(text) {
  return text.split('\n\n').filter(Boolean).map(block => {
    const event = block.match(/^event: (.+)$/m)?.[1]
    const dataLine = block.split('\n').find(line => line.startsWith('data:'))
    return { event, data: JSON.parse(dataLine.slice(5).trim()) }
  })
}

test('045 Responses：response.reasoning.effort 回显本次实际生效档位', async () => {
  const res = fakeRes()
  await relayResponses(sse(textFrames('m', 'hi')), res, false, 'm', { reasoningEffort: 'low' })
  const payload = JSON.parse(res.body())
  assert.deepEqual(payload.reasoning, { effort: 'low', summary: null })

  const streamRes = fakeRes()
  await relayResponses(sse(textFrames('m', 'hi')), streamRes, true, 'm', { reasoningEffort: 'high' })
  const events = parseSse(streamRes.body())
  assert.equal(events[0].data.response.reasoning.effort, 'high')
  assert.equal(events.at(-1).data.response.reasoning.effort, 'high')
})

test('045 Responses：模型不支持思考（实际档位为 null）时不硬填 medium', async () => {
  const res = fakeRes()
  await relayResponses(sse(textFrames('m', 'hi')), res, false, 'm', { reasoningEffort: null })
  const payload = JSON.parse(res.body())
  assert.deepEqual(payload.reasoning, { effort: null, summary: null })
})

test('045 Responses 端到端：路由把 effectiveReasoning 作为实际档位传进响应', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-045-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  const entry = toAccountEntry(
    { access_token: 'tok-0', refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname: '号0', user_id: 'uid-0' },
    { nickname: '号0', provider: 'raccoon' },
  )
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const channelStore = new ChannelStore(dir)
  const settings = { port: 0, host: '127.0.0.1', adminKey: 'test-admin-key', modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 0, wecomWebhookUrl: '' }
  const config = { load: async () => settings }
  const pool = new Pool({ store, channelStore, config })
  await pool.refreshTripped()
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const { key } = createTenant(usageDb, { id: 't045', name: 't045' })
  __clearProviders()
  registerProvider({
    id: 'raccoon', displayName: 'raccoon', modelPrefixes: [],
    chat: async (cred, body) => {
      return sse(textFrames(body.model, 'ok'))
    },
    fetchModels: async () => [{ id: 'm-1', name: 'm-1', object: 'model', supportsReasoning: true, efforts: ['low', 'high'] }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
    // 模拟渠道把 minimal 归一成 low 后真实下发
    reasoningOf: body => (body?.reasoning_effort === 'minimal' ? 'low' : (body?.reasoning_effort ?? null)),
  })
  const srv = createServer({ config, pool, store, usageDb, channelStore, comboStore: null, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  try {
    const response = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-1', input: 'hi', stream: false, reasoning: { effort: 'minimal' } }),
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    // 回显的是渠道 reasoningOf 给出的实际生效档位（low），而不是请求里的 minimal 或硬填的 medium
    assert.equal(payload.reasoning.effort, 'low')
  } finally {
    await srv.close()
    closeUsageDb(usageDb)
    __clearProviders()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
