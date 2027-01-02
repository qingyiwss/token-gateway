/**
 * 日日新（SenseNova）Token Plan 渠道的离线测试。
 *
 * 不碰网络：fetch 全部打桩。真实接口的 429 文案分级参考 sensenova-429-analysis
 * 的 314 条样本与 st-rotator 的实现，但这里只断言分类语义，不发请求。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_MODELS,
  SensenovaError,
  classifySensenovaError,
  sensenovaChat,
  sensenovaFetchModels,
  sensenovaIdentity,
  sensenovaProvider,
} from '../src/providers/sensenova.js'
import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { __clearProviders, registerProvider } from '../src/providers/registry.js'

function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => { globalThis.fetch = original }
}

// ── 错误分类 ────────────────────────────────────────────────

test('429 rps：账号级冷却，1 秒，同组共享', () => {
  const error = classifySensenovaError(429, JSON.stringify({ error: { message: 'rps exhausted: requests per second limit exceeded' } }))
  assert.ok(error instanceof SensenovaError)
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.scope, 'group')
  assert.equal(error.accountRateLimited, true)
  assert.equal(error.softRate, true, '041：滚动窗口软限流，不参与渠道永久熔断')
  assert.ok(error.resetAtMs - Date.now() <= 1_100)
  assert.equal(error.retryable, true)
})

test('429 tpm：只锁当前模型，5 秒起', () => {
  const error = classifySensenovaError(429, JSON.stringify({ error: { message: 'inference exceeds tpm limit' } }))
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.scope, 'group')
  assert.equal(error.modelRateLimited, true)
  assert.equal(error.accountRateLimited, undefined)
  assert.equal(error.softRate, true, '041：滚动窗口软限流，不参与渠道永久熔断')
  assert.ok(error.resetAtMs - Date.now() <= 5_100)
})

test('429 额度墙：标 quota，按结算时刻恢复', () => {
  const error = classifySensenovaError(429, JSON.stringify({ error: { message: '额度不足，请充值后再试' } }))
  assert.equal(error.quota, true)
  assert.equal(error.softRate, undefined, '额度墙走 quota 语义，不是软限流')
  assert.equal(error.scope, 'group')
  assert.equal(error.kind, 'rate_limited')
})

test('429 未识别：30 秒冷却 + 换号', () => {
  const error = classifySensenovaError(429, 'too many requests')
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.scope, 'group')
  assert.equal(error.softRate, true)
  assert.ok(error.resetAtMs - Date.now() <= 30_100)
})

test('041 真实 429 文案：resource pool tpm exhausted 是软限流，不是额度墙', () => {
  // 2026-12-29 线上/本地实测：type 里带 quota_exceeded_error，但语义是滚动窗口 TPM。
  const error = classifySensenovaError(429, JSON.stringify({
    error: { message: 'resource pool tpm exhausted', type: 'quota_exceeded_error', code: '8' },
  }))
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.softRate, true)
  assert.equal(error.quota, undefined, '不能被当成额度墙')
  assert.equal(error.modelRateLimited, true)
  assert.ok(error.resetAtMs - Date.now() <= 5_100)
})

test('401/403 归为 auth（可换号并记失败）；4xx 不重试；5xx 可重试', () => {
  assert.equal(classifySensenovaError(401, '{}').kind, 'auth')
  assert.equal(classifySensenovaError(403, '{}').kind, 'auth')
  const bad = classifySensenovaError(400, JSON.stringify({ error: { message: 'bad request' } }))
  assert.equal(bad.kind, 'request')
  assert.equal(bad.retryable, false)
  const server = classifySensenovaError(503, 'oops')
  assert.equal(server.kind, 'server')
  assert.equal(server.retryable, true)
})

// ── 请求构造 ────────────────────────────────────────────────

test('chat：Bearer + OpenAI 兼容直传；强制 stream + include_usage', async () => {
  const seen = {}
  const restore = stubFetch(async (url, init) => {
    seen.url = String(url)
    seen.headers = init.headers
    seen.body = JSON.parse(init.body)
    return new Response('data: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    const response = await sensenovaChat({ api_key: 'sk-test' }, { model: 'deepseek-flash', messages: [], stream: true })
    assert.equal(response.status, 200)
    assert.equal(seen.url, 'https://token.sensenova.cn/v1/chat/completions')
    assert.equal(seen.headers.Authorization, 'Bearer sk-test')
    assert.deepEqual(seen.body, {
      model: 'deepseek-flash',
      messages: [],
      stream: true,
      stream_options: { include_usage: true },
    })
  } finally { restore() }
})

test('chat：客户端非流式也强制流式，stream_options 已有键不丢', async () => {
  const seen = {}
  const restore = stubFetch(async (url, init) => {
    seen.body = JSON.parse(init.body)
    return new Response('data: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    await sensenovaChat(
      { api_key: 'sk-test' },
      { model: 'glm-5.3', messages: [], stream: false, stream_options: { foo: 1, include_usage: false } },
    )
    // 用量是网关自己的账本：客户端关掉 include_usage 也必须是 true，否则统计不到。
    assert.equal(seen.body.stream, true)
    assert.deepEqual(seen.body.stream_options, { foo: 1, include_usage: true })
  } finally { restore() }
})

test('chat：上游 429 抛分类后的错误（不把响应交给 relay）', async () => {
  const restore = stubFetch(async () => new Response(
    JSON.stringify({ error: { message: 'rps exhausted' } }),
    { status: 429 },
  ))
  try {
    await assert.rejects(
      () => sensenovaChat({ api_key: 'sk-test' }, { model: 'deepseek-flash' }),
      error => error instanceof SensenovaError && error.kind === 'rate_limited',
    )
  } finally { restore() }
})

test('fetchModels：/models 不可用时退回兜底白名单', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('network down') }
  try {
    const models = await sensenovaFetchModels({ api_key: 'sk-test' })
    assert.equal(models.length, DEFAULT_MODELS.length)
    assert.deepEqual(models.map(m => m.id).sort(), DEFAULT_MODELS.map(m => m.id).sort())
  } finally { globalThis.fetch = original }
})

test('fetchModels：优先用 /models 的返回，归一化字段', async () => {
  const restore = stubFetch(async () => new Response(JSON.stringify({
    data: [{
      id: 'deepseek-flash',
      name: 'DeepSeek Flash',
      context_window: 131072,
      max_output_tokens: 8192,
      supports_tool_call: true,
    }],
  }), { status: 200 }))
  try {
    const models = await sensenovaFetchModels({ api_key: 'sk-test' })
    assert.equal(models.length, 1)
    assert.equal(models[0].id, 'deepseek-flash')
    assert.equal(models[0].contextWindow, 131072)
    assert.equal(models[0].maxOutputTokens, 8192)
    assert.equal(models[0].supportsToolCall, true)
  } finally { restore() }
})

// ── 身份 ────────────────────────────────────────────────────

test('identity：同一把 key 去重，不同 key 区分，空 key 返回空串', () => {
  assert.equal(sensenovaIdentity({ api_key: 'sk-a' }), sensenovaIdentity({ api_key: ' sk-a ' }))
  assert.notEqual(sensenovaIdentity({ api_key: 'sk-a' }), sensenovaIdentity({ api_key: 'sk-b' }))
  assert.equal(sensenovaIdentity({}), '')
  assert.ok(sensenovaIdentity({ api_key: 'sk-a' }).startsWith('sensenova|key:'))
})

// ── 组级冷却 ────────────────────────────────────────────────

test('池：RPS 冷却写到同组所有 key，其它渠道/组不受影响', async () => {
  __clearProviders()
  registerProvider(sensenovaProvider)
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-038-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const pool = new Pool({ store, config: { load: async () => ({}) } })
    const group = 'acct-A'
    const a1 = toAccountEntry({ api_key: 'sk-1' }, { provider: 'sensenova', groupId: group, nickname: 'A1' })
    const a2 = toAccountEntry({ api_key: 'sk-2' }, { provider: 'sensenova', groupId: group, nickname: 'A2' })
    const a3 = toAccountEntry({ api_key: 'sk-3' }, { provider: 'sensenova', groupId: group, nickname: 'A3' })
    const other = toAccountEntry({ api_key: 'sk-9' }, { provider: 'sensenova', groupId: 'acct-B', nickname: 'B1' })
    for (const entry of [a1, a2, a3, other]) await pool.add(entry)

    await pool.reportGroupLimited(a1.id, '', Date.now() + 5_000, 429, false)
    const state = await store.read()
    const settled = new Map(state.accounts.map(account => [account.nickname, Number(account.rateLimitedUntil ?? 0)]))
    assert.ok(settled.get('A1') > 0)
    assert.ok(settled.get('A2') > 0, '同组第二把 key 也要被冷却')
    assert.ok(settled.get('A3') > 0)
    assert.equal(settled.get('B1'), 0, '其它组不受影响')

    // 整组都在 RPS 冷却中 → 选不到这个组；其它组仍可选。
    const picked = await pool.pick('', new Set(), 'sensenova', { queueTimeoutMs: 0 })
    assert.equal(picked?.account?.nickname, 'B1')
    pool.release(picked.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
    __clearProviders()
  }
})

test('池：模型级冷却只锁该模型，同组其它模型仍可用', async () => {
  __clearProviders()
  registerProvider(sensenovaProvider)
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-038-model-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const pool = new Pool({ store, config: { load: async () => ({}) } })
    const a1 = toAccountEntry({ api_key: 'sk-1' }, { provider: 'sensenova', groupId: 'g', nickname: 'A1' })
    const a2 = toAccountEntry({ api_key: 'sk-2' }, { provider: 'sensenova', groupId: 'g', nickname: 'A2' })
    for (const entry of [a1, a2]) await pool.add(entry)

    await pool.reportGroupLimited(a1.id, 'deepseek-flash', Date.now() + 30_000, 429, false)
    const state = await store.read()
    for (const account of state.accounts) {
      assert.ok(Number(account.limits?.['deepseek-flash'] ?? 0) > 0, `${account.nickname} 该模型应被锁`)
      assert.equal(Number(account.limits?.['kimi-k3'] ?? 0), 0, `${account.nickname} 其它模型不应被锁`)
    }
    const picked = await pool.pick('kimi-k3', new Set(), 'sensenova', { queueTimeoutMs: 0 })
    assert.equal(picked?.account?.nickname, 'A1')
    pool.release(picked.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
    __clearProviders()
  }
})
