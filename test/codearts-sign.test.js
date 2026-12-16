import test from 'node:test'
import assert from 'node:assert/strict'

import { signRequest, canonicalQuery, canonicalPath, fmtSdkDate, sha256Hex } from '../src/providers/codearts/sign.js'

// 四组向量取自参考实现 codearts_sign.rs 的单元测试——那是抓包对齐过的
// 唯一可信依据。任何一处 canonical 拼装改动都会让这四条同时变红。
const TS = '20261117T120000Z'
const HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const AK = 'AK_TEST123'
const SK = 'SK_TEST456'
const ST = 'ST_TEST789'

test('签名向量①：POST chat，无 security token', () => {
  const signed = signRequest({
    ak: AK, sk: SK, method: 'POST', sdkDate: TS,
    url: `${HOST}/api/v2/chat/completions`,
    body: '{"model":"glm-5.3","messages":[]}',
  })
  assert.equal(
    signed.authorization,
    'SDK-HMAC-SHA256 Access=AK_TEST123, SignedHeaders=content-type;host;x-sdk-date, Signature=2fa6b555ef59f2d9e3cdd981dfb92a62b8f57b40b1842902e42b3582c223dab3',
  )
})

test('签名向量②：POST chat，OAuth security token', () => {
  const signed = signRequest({
    ak: AK, sk: SK, securityToken: ST, method: 'POST', sdkDate: TS,
    url: `${HOST}/api/v2/chat/completions`,
    body: '{"model":"glm-5.3","messages":[]}',
  })
  assert.equal(
    signed.authorization,
    'SDK-HMAC-SHA256 Access=AK_TEST123, SignedHeaders=content-type;host;x-sdk-content-sha256;x-sdk-date;x-security-token, Signature=f542fbba5492bb845e37779ab2f72d4876c3f0c230f64cc760efe37840a85404',
  )
})

test('签名向量③：GET 活动列表，extra 头 agent-type 参与签名', () => {
  const signed = signRequest({
    ak: AK, sk: SK, method: 'GET', sdkDate: TS,
    url: `${HOST}/v1/ops/delivery?channel=IDE`,
    body: '',
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  assert.equal(
    signed.authorization,
    'SDK-HMAC-SHA256 Access=AK_TEST123, SignedHeaders=agent-type;content-type;host;x-sdk-date, Signature=09cdffd4f60e6b2e266c508924dc5eb3cb00ada240ea6c5d2a6f292bdd3c7f7d',
  )
})

test('签名向量④：POST claim', () => {
  const signed = signRequest({
    ak: AK, sk: SK, method: 'POST', sdkDate: TS,
    url: `${HOST}/v1/ops/claim`,
    body: '{"campaignId":1,"channel":"IDE","idempotentKey":"k1"}',
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  assert.equal(
    signed.authorization,
    'SDK-HMAC-SHA256 Access=AK_TEST123, SignedHeaders=agent-type;content-type;host;x-sdk-date, Signature=eca12570c5e542d28e884258247e3915b62b446716c49f242bec773831ad0283',
  )
})

test('规范化查询串：编码后按 key/value 排序', () => {
  assert.equal(canonicalQuery('?channel=IDE'), 'channel=IDE')
  assert.equal(canonicalQuery('b=2&a=1'), 'a=1&b=2')
  assert.equal(canonicalQuery('a=2&a=1'), 'a=1&a=2')
  assert.equal(canonicalQuery('k=a b'), 'k=a%20b')
  assert.equal(canonicalQuery('flag'), 'flag=')
  assert.equal(canonicalQuery(''), '')
})

test('规范化路径：不以 / 结尾时补 /', () => {
  assert.equal(canonicalPath('/v1/ops/claim'), '/v1/ops/claim/')
  assert.equal(canonicalPath('/v1/ops/claim/'), '/v1/ops/claim/')
  assert.equal(canonicalPath(''), '/')
})

test('sdkDate 与 sha256 基本形', () => {
  assert.equal(fmtSdkDate(new Date('2026-11-17T12:00:00.000Z')), '20261117T120000Z')
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('签名的头里带 host 与 x-sdk-date，且不含 Authorization 之外的客户端头', () => {
  const signed = signRequest({
    ak: AK, sk: SK, method: 'GET', sdkDate: TS,
    url: `${HOST}/v1/model/builtin`,
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  assert.equal(signed.headers.host, 'snap-access.cn-north-4.myhuaweicloud.com')
  assert.equal(signed.headers['x-sdk-date'], TS)
  assert.equal(signed.headers['user-agent'], undefined)
  assert.match(signed.headers.authorization, /^SDK-HMAC-SHA256 Access=/)
})
