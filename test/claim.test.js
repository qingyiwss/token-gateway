/**
 * 每日签到的离线测试。
 *
 * 不碰网络——只测错误码语义与返回结构映射。
 * 真实接口的行为已用真实账号人工验证过（连续 32 天、每日 100 credit）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { claimBuddyCheckin, claimRaccoonPoints } from '../src/claim.js'

/** 伪造一个 fetch，返回指定的 JSON 与状态码。 */
function stubFetch(body, status = 200) {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  return () => { globalThis.fetch = original }
}

const product = {
  endpoint: 'https://example.invalid',
  apiDomain: 'example.invalid',
  productCode: 'codebuddy',
  deploymentType: 'SaaS',
  userAgent: 'test',
}

const credential = { access_token: 'tok' }

// ── codebuddy 签到 ──────────────────────────────────────────

test('签到：code 0 表示领到了，带回 credit 与连续天数', async () => {
  const restore = stubFetch({ code: 0, data: { credit: 100, streak_days: 33, is_streak_day: false } })
  try {
    const r = await claimBuddyCheckin(credential, product)
    assert.equal(r.kind, 'claimed')
    assert.equal(r.credit, 100)
    assert.equal(r.streakDays, 33)
  } finally { restore() }
})

test('签到：10001 与 1001 都表示今天已领（上游用过两个码）', async () => {
  for (const code of [10001, 1001]) {
    const restore = stubFetch({ code, msg: '今天已签到，请明天再来' })
    try {
      const r = await claimBuddyCheckin(credential, product)
      assert.equal(r.kind, 'already-claimed', `code ${code} 应识别为已领`)
    } finally { restore() }
  }
})

test('签到：1002 / 1003 表示无资格或活动结束', async () => {
  for (const code of [1002, 1003]) {
    const restore = stubFetch({ code, msg: '无资格' })
    try {
      const r = await claimBuddyCheckin(credential, product)
      assert.equal(r.kind, 'inactive', `code ${code} 应识别为无资格`)
    } finally { restore() }
  }
})

test('签到：其它错误码归类为 failed 并保留原始码', async () => {
  const restore = stubFetch({ code: 9999, msg: '未知错误' })
  try {
    const r = await claimBuddyCheckin(credential, product)
    assert.equal(r.kind, 'failed')
    assert.equal(r.code, 9999)
    assert.ok(r.message.includes('未知错误'))
  } finally { restore() }
})

test('签到：响应不是 JSON 时不抛，返回 failed', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 500,
    ok: false,
    json: async () => { throw new Error('bad json') },
    text: async () => '<html>502</html>',
  })
  try {
    const r = await claimBuddyCheckin(credential, product)
    assert.equal(r.kind, 'failed')
    assert.ok(r.message.includes('500'))
  } finally { globalThis.fetch = original }
})

// ── 商汤领取 ────────────────────────────────────────────────

test('商汤领取：缺 captcha_param 时直接拒绝，不发请求', async () => {
  let called = false
  const original = globalThis.fetch
  globalThis.fetch = async () => { called = true; throw new Error('不该被调用') }
  try {
    const r = await claimRaccoonPoints(credential, product, { claimToken: 'x', captchaParam: '' })
    assert.equal(r.kind, 'failed')
    assert.ok(r.message.includes('captcha_param'))
    assert.equal(called, false, '参数不全时不应该发出请求')
  } finally { globalThis.fetch = original }
})

test('商汤领取：1000201 是滑块验证失败', async () => {
  const restore = stubFetch({ code: 1000201, message: 'captcha_invalid', details: '验证失败，请重新验证' })
  try {
    const r = await claimRaccoonPoints(credential, product, { claimToken: 'x', captchaParam: 'y' })
    assert.equal(r.kind, 'captcha-invalid')
  } finally { restore() }
})

test('商汤领取：1000204 是今天已领', async () => {
  const restore = stubFetch({ code: 1000204 })
  try {
    const r = await claimRaccoonPoints(credential, product, { claimToken: 'x', captchaParam: 'y' })
    assert.equal(r.kind, 'already-claimed')
  } finally { restore() }
})

test('商汤领取：1000203 / 1000207 是令牌过期', async () => {
  for (const code of [1000203, 1000207]) {
    const restore = stubFetch({ code })
    try {
      const r = await claimRaccoonPoints(credential, product, { claimToken: 'x', captchaParam: 'y' })
      assert.equal(r.kind, 'expired', `code ${code} 应识别为过期`)
    } finally { restore() }
  }
})
