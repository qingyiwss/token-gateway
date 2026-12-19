import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import {
  ERROR_MESSAGE_LIMIT,
  closeUsageDb,
  flowEvents,
  listRecent,
  openUsageDb,
  recordUsage,
  sanitizeErrorCode,
  sanitizeErrorMessage,
} from '../src/usage.js'
import { createTenant } from '../src/tenant.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'
import { UpstreamError } from '../src/upstream.js'

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-usage-obs-'))
  const db = openUsageDb(path.join(dir, 'usage.db'))
  return { db, dir, cleanup: () => { closeUsageDb(db); fs.rmSync(dir, { recursive: true, force: true }) } }
}

// ── 存储层 ────────────────────────────────────────────────

test('v6 迁移：usage 加 error_code / error_message 两列，旧行为 NULL', () => {
  const { db, cleanup } = tempDb()
  const cols = db.prepare('PRAGMA table_info(usage)').all().map(row => row.name)
  assert.ok(cols.includes('error_code'), 'usage 应有 error_code 列')
  assert.ok(cols.includes('error_message'), 'usage 应有 error_message 列')
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '6')

  recordUsage(db, { rid: 'ok', tenantId: 't', model: 'm', account: 'a', ok: true, status: 200, ms: 1 })
  const [row] = listRecent(db, { limit: 1 })
  assert.equal(row.errorCode, null, '成功记录不应有错误码')
  assert.equal(row.errorMessage, null)
  cleanup()
})

test('失败记录把 errorCode / errorMessage 落到 usage 与 flowEvents', () => {
  const { db, cleanup } = tempDb()
  recordUsage(db, {
    rid: 'bad', tenantId: 't', model: 'm', account: 'a', ok: false, status: 502, ms: 12,
    errorKind: 'upstream_error', errorCode: 200109, errorMessage: '上游额度不足',
  })
  const [row] = listRecent(db, { limit: 1 })
  assert.equal(row.errorCode, '200109', '数字码应转成文本存')
  assert.equal(row.errorMessage, '上游额度不足')

  const flow = flowEvents(db, { cursor: 0, limit: 5 })
  assert.equal(flow.rows[0].errorCode, '200109')
  assert.equal(flow.rows[0].errorMessage, '上游额度不足')
  cleanup()
})

test('sanitizeErrorMessage：压成单行、手机号与 token 打码、截断到上限', () => {
  // 换行 → 空格
  assert.equal(sanitizeErrorMessage('上游报错\n详情：a\t b'), '上游报错 详情：a b')
  // 手机号与已打码手机号（后者不再处理）
  assert.equal(sanitizeErrorMessage('账号 13812345678 受限'), '账号 138****5678 受限')
  assert.equal(sanitizeErrorMessage('账号 177****6817 受限'), '账号 177****6817 受限')
  // Bearer 与长 base64url 串
  assert.equal(sanitizeErrorMessage('Authorization: Bearer abcdefghijk'), 'Authorization: Bearer ***')
  assert.equal(
    sanitizeErrorMessage(`token=${'a'.repeat(40)}`),
    'token=***',
  )
  // 截断：长度不超过上限 + 一个省略号
  const long = '错'.repeat(ERROR_MESSAGE_LIMIT + 50)
  const clipped = sanitizeErrorMessage(long)
  assert.equal(clipped.length, ERROR_MESSAGE_LIMIT + 1)
  assert.ok(clipped.endsWith('…'))
  // 空值一律 null，不写空串
  assert.equal(sanitizeErrorMessage(null), null)
  assert.equal(sanitizeErrorMessage('   '), null)
})

test('sanitizeErrorCode：去空白、限长 64、空值 null', () => {
  assert.equal(sanitizeErrorCode(' 200109 '), '200109')
  assert.equal(sanitizeErrorCode(4021), '4021')
  assert.equal(sanitizeErrorCode(null), null)
  assert.equal(sanitizeErrorCode(''), null)
  assert.equal(sanitizeErrorCode('c'.repeat(80)).length, 64)
})

// ── 请求路径：错误真的入库 ────────────────────────────────

function fakeProvider(id, handler) {
  return {
    id, displayName: id, modelPrefixes: [],
    chat: handler,
    fetchModels: async () => [{ id: 'm-1', name: 'm-1', object: 'model' }],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setup(providerChat) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-usage-obs-srv-'))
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
  const { key } = createTenant(usageDb, { id: 't-obs', name: 't-obs' })
  __clearProviders()
  registerProvider(fakeProvider('raccoon', providerChat))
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

test('502 出口：不可重试的上游错误把 code 与 message 落库（消息已打码）', async () => {
  const ctx = await setup(async () => {
    throw new UpstreamError('账号 13812345678 额度不足（token=' + 'a'.repeat(40) + '）', {
      status: 502, code: 200109, kind: 'upstream', retryable: false,
    })
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'm-1', stream: false, messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(res.status, 502)

    const [row] = listRecent(ctx.usageDb, { limit: 1 })
    assert.equal(row.ok, false)
    assert.equal(row.errorKind, 'upstream_error')
    assert.equal(row.errorCode, '200109', '上游业务码应优先于 HTTP status')
    assert.match(row.errorMessage, /额度不足/)
    assert.match(row.errorMessage, /138\*\*\*\*5678/, '手机号必须打码')
    assert.doesNotMatch(row.errorMessage, /a{40}/, '长 token 必须打码')
  } finally {
    await ctx.close()
  }
})

test('429 出口：网关侧全限流也带 error_code 与 error_message', async () => {
  const ctx = await setup(async () => {
    // 文案必须带「稍后重试」这类短时线索，否则会被 classifyHighRisk 判成渠道熔断
    // （那条路径走 502 channel_tripped，不经过 429 出口）。
    throw new UpstreamError('上游限流，请稍后重试', {
      status: 429, code: 6004, kind: 'rate_limited', retryable: true, resetAtMs: Date.now() + 60_000,
    })
  })
  try {
    const res = await postChat(ctx.base, ctx.key, {
      model: 'm-1', stream: false, messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(res.status, 429)

    const [row] = listRecent(ctx.usageDb, { limit: 1 })
    assert.equal(row.ok, false)
    assert.equal(row.errorCode, 'rate_limited')
    assert.match(row.errorMessage, /无可用账号/)
  } finally {
    await ctx.close()
  }
})
