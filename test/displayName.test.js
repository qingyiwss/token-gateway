/**
 * 账号展示名规则：手机号优先。
 *
 * 这条规则被两个渠道共用（buddy 走 upstream 的 nicknameOf，raccoon 在自己的
 * 适配器里），所以要单独立测试——它决定管理台里所有账号看起来是什么样子，
 * 而"看起来对不对"没法靠别的测试间接保证。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { nicknameOf, phoneFromCredential, maskPhone, jwtPayload } from '../src/upstream.js'

/** 造一个只含 payload 的假 JWT。签名不校验。 */
function fakeJwt(payload) {
  const seg = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${seg({ alg: 'HS256', typ: 'JWT' })}.${seg(payload)}.signature-not-checked`
}

test('展示名：手机号优先于昵称', () => {
  const credential = { access_token: fakeJwt({ preferred_username: '13800000001', nickname: '用户甲' }) }
  assert.equal(nicknameOf(credential), '138****0001')
})

test('展示名：没有手机号时用昵称', () => {
  const credential = { access_token: fakeJwt({ nickname: '用户乙' }) }
  assert.equal(nicknameOf(credential), '用户乙')
})

test('展示名：preferred_username 是邮箱时不当作手机号', () => {
  const credential = { access_token: fakeJwt({ preferred_username: 'someone@example.com', nickname: '老王' }) }
  assert.equal(nicknameOf(credential), '老王')
})

test('展示名：凭据里直接给 phone 也算', () => {
  const credential = { access_token: fakeJwt({}), phone: '13800000002' }
  assert.equal(nicknameOf(credential), '138****0002')
})

test('展示名：带国家码的手机号被归一化', () => {
  assert.equal(phoneFromCredential({ access_token: fakeJwt({ preferred_username: '+8613800000003' }) }), '13800000003')
  assert.equal(phoneFromCredential({ access_token: fakeJwt({ preferred_username: '8613800000003' }) }), '13800000003')
})

test('展示名：什么都没有时返回空串，不返回 undefined', () => {
  assert.equal(nicknameOf({ access_token: fakeJwt({}) }), '')
  assert.equal(nicknameOf({}), '')
  assert.equal(nicknameOf(null), '')
})

test('展示名：token 无效时不抛异常', () => {
  assert.equal(nicknameOf({ access_token: 'not-a-jwt' }), '')
  assert.equal(nicknameOf({ access_token: '' }), '')
  assert.equal(jwtPayload('garbage') == null, true)
  // jwtPayload 对无法解析的输入返回 undefined，用 == null 覆盖两种空值
})

// ── 打码 ────────────────────────────────────────────────────

test('打码：11 位手机号保留前 3 后 4', () => {
  assert.equal(maskPhone('13800000003'), '138****0003')
  assert.equal(maskPhone('13800000001'), '138****0001')
})

test('打码：非手机号原样返回', () => {
  assert.equal(maskPhone('abc'), 'abc')
  assert.equal(maskPhone('12345'), '12345')
  assert.equal(maskPhone(''), '')
  assert.equal(maskPhone(null), '')
})

test('手机号识别：只认中国大陆号码', () => {
  const via = value => phoneFromCredential({ access_token: fakeJwt({ preferred_username: value }) })
  // 12 开头的不是手机号
  assert.equal(via('12345678901'), '')
  // 10 位不够
  assert.equal(via('1593113504'), '')
  // 12 位太多
  assert.equal(via('138000000031'), '')
  // 13-19 开头、11 位才是
  for (const [prefix, sample] of [['13', '13800000001'], ['15', '15800000001'], ['17', '17800000001'], ['18', '18800000001'], ['19', '19800000001']]) {
    assert.equal(via(sample), sample, `前缀 ${prefix} 应被接受`)
  }
})
