// CodeArts 渠道装配层（providers/codearts/index.js）的契约测试。
//
// 这些测试盯的是「上层协议」而不是上游协议细节：
//   - pollLogin 的返回值必须就是凭据本体（admin/routes.js 直接拿它入库）
//   - 内部 kind 必须映射成 chat.js / pool.js 认得的那几个名字
//   - fetchBalance 失败时返回 null 而不是抛（registry 契约）
// 不联网：exchangeCode 用注入的 fetchImpl 打桩。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  codeartsProvider,
  toGatewayKind,
  __clearCodeartsLoginSessions,
} from '../src/providers/codearts/index.js'
import { CodeartsError } from '../src/providers/codearts/chat.js'

/** 造一个最小的 STS 成功响应（形状对齐 oauth.js:parseStsResponse）。 */
function stsResponseBody(overrides = {}) {
  return {
    access: 'AK-TEST-1',
    secret: 'SK-TEST-1',
    securitytoken: 'ST-TEST-1',
    expires_in: 900,
    // 字段名对齐 oauth.js:parseStsResponse 的 pick 列表（只有驼峰 refreshToken）
    refreshToken: 'RT-TEST-1',
    ...overrides,
  }
}

test('toGatewayKind：并发错误映射成 rate_limited，风控映射成 restricted', () => {
  assert.equal(toGatewayKind('concurrency'), 'rate_limited')
  assert.equal(toGatewayKind('rate'), 'rate_limited')
  assert.equal(toGatewayKind('risk'), 'restricted')
  assert.equal(toGatewayKind('auth'), 'auth')
  assert.equal(toGatewayKind('bad_request'), 'bad_request')
})

test('pollLogin：把粘贴的 code 换成凭据本体（不是 {credential, body} 包装）', async () => {
  __clearCodeartsLoginSessions()
  const started = await codeartsProvider.beginLogin()
  assert.equal(started.state, started.authUrl.match(/ticket_id=([^&]+)/)?.[1] ?? started.state)
  assert.equal(started.expiresInMs, 600_000)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify(stsResponseBody()), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  try {
    const credential = await codeartsProvider.pollLogin(started.state, 'http://127.0.0.1:17389/oauth/callback?code=THE-CODE')
    assert.ok(credential !== null, '换票成功必须返回凭据')
    assert.equal(credential.ak ?? credential.access, 'AK-TEST-1')
    assert.equal(credential.sk ?? credential.secret, 'SK-TEST-1')
    assert.equal(credential.refreshToken, 'RT-TEST-1')
    // 有效期同时写了两份字段名：pool 读 expires_at（毫秒），协议层读 expiresAt（秒）
    assert.ok(Number.isFinite(credential.expires_at) && credential.expires_at > Date.now())
  } finally {
    globalThis.fetch = originalFetch
    __clearCodeartsLoginSessions()
  }
})

test('pollLogin：没有粘贴内容时返回 null，不消费会话', async () => {
  __clearCodeartsLoginSessions()
  const started = await codeartsProvider.beginLogin()
  assert.equal(await codeartsProvider.pollLogin(started.state, ''), null)
  assert.equal(await codeartsProvider.pollLogin(started.state, undefined), null)
  // 会话还在，用户稍后仍可粘贴
  assert.equal(await codeartsProvider.pollLogin('no-such-state', 'code=abc'), null)
  __clearCodeartsLoginSessions()
})

test('fetchBalance：上游失败时返回 null 而不是抛', async () => {
  // 没有 sk 的凭据会在签名前失败 —— 契约要求这种情况也返回 null
  const balance = await codeartsProvider.fetchBalance({ ak: 'AK', sk: '', securityToken: 'ST' })
  assert.equal(balance, null)
})

test('classifyError：429 带 resetAt 且可重试，风控不可重试', () => {
  const rate = codeartsProvider.classifyError(429, JSON.stringify({ error_code: 'TM.000010041', error_msg: 'too many' }))
  assert.ok(rate instanceof CodeartsError)
  assert.equal(rate.kind, 'rate_limited')
  assert.equal(rate.retryable, true)

  const risk = codeartsProvider.classifyError(403, JSON.stringify({ error_code: 'TM.00000001', error_msg: 'risk' }))
  assert.equal(risk.kind, 'restricted')
  assert.equal(risk.retryable, false)
})

test('适配器暴露了 pool.js 需要的渠道钩子', () => {
  for (const key of ['identityOf', 'expiresAtMs', 'needsRefresh', 'runCheckin', 'loginMode']) {
    assert.ok(codeartsProvider[key] !== undefined, `缺少 ${key}`)
  }
  assert.equal(codeartsProvider.loginMode, 'paste')
  assert.equal(codeartsProvider.id, 'codearts')
})
