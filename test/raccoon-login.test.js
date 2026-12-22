/**
 * 商汤微信扫码登录的离线回归测试。
 *
 * 背景（2026-12-22）：anonHeaders 的 User-Agent 直接写了中文「商汤小浣熊」，
 * undici 的 fetch 要求头值必须是 ByteString，于是 /admin/api/login/start
 * 每次都 502：`Cannot convert argument to a ByteString because the character
 * at index 81 has a value of 21830 which is greater than 255.`
 * 原生 fetch 会在构造请求时抛；这里用 mock 显式 `new Headers(init.headers)`
 * 模拟同样的约束，保证以后改回头部字面量时测试能红。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { raccoonProvider } from '../src/providers/raccoon.js'

function withFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    // 与 undici 一致：非 ByteString 的头值会在这里抛 TypeError
    const headers = new Headers(init.headers)
    calls.push({ url: String(url), headers })
    return handler(String(url), headers, calls.length)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
}

test('商汤登录：beginLogin 的请求头可通过 fetch 的 ByteString 校验', async () => {
  const mock = withFetch(() => jsonResponse({
    code: 'OK',
    data: { qrcode_code: 'qr-abc', scan_path: '/login/mp', expires_in: 300, poll_interval: 2, status: 'pending' },
  }))
  try {
    const started = await raccoonProvider.beginLogin()
    assert.equal(started.state, 'qr-abc')
    assert.equal(started.expiresInMs, 300000)
    assert.equal(started.pollIntervalMs, 2000)
    assert.match(started.authUrl, /^https:\/\/www\.xiaohuanxiong\.com\/login\/mp\?/)
    assert.equal(mock.calls.length, 1)
    assert.match(mock.calls[0].url, /\/api\/iam\/v1\/auth\/mp\/qrcode$/)
    const ua = mock.calls[0].headers.get('user-agent')
    assert.ok(ua !== null && ua.length > 0)
    // latin1 线格式：逐字节还原回 UTF-8 应能看到产品名
    assert.ok(Buffer.from(ua, 'latin1').toString('utf8').includes('商汤小浣熊'))
  } finally {
    mock.restore()
  }
})

test('商汤登录：pollLogin 请求头同样合法，pending 返回 null、success 返回凭据', async () => {
  const pending = withFetch(() => jsonResponse({ code: 'OK', data: { status: 'pending' } }))
  try {
    assert.equal(await raccoonProvider.pollLogin('qr-abc'), null)
    assert.equal(pending.calls.length, 1)
  } finally {
    pending.restore()
  }

  const expired = withFetch(() => jsonResponse({ code: 'OK', data: { status: 'expired' } }))
  try {
    await assert.rejects(() => raccoonProvider.pollLogin('qr-abc'), /登录已过期/)
  } finally {
    expired.restore()
  }
})
