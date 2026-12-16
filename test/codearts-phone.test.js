// CodeArts 展示名手机号优先：IAM 读取、打码、缓存、best-effort。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  __clearCodeartsPhoneCache,
  fetchAccountPhone,
  maskPhone,
  principalIdFromRefreshToken,
} from '../src/providers/codearts/phone.js'
import { displayNameOf } from '../src/providers/codearts/identity.js'
import { codeartsProvider, __clearCodeartsLoginSessions } from '../src/providers/codearts/index.js'

const jwt = payload => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`

function credWithProfile(profile) {
  return {
    ak: 'AK-1',
    sk: 'SK-1',
    securityToken: 'ST-1',
    refreshToken: jwt({ user_profile: Buffer.from(JSON.stringify(profile)).toString('base64url') }),
  }
}

test('maskPhone：去国家码并打码，短号码返回空', () => {
  assert.equal(maskPhone('0086-13800138000'), '138****8000')
  assert.equal(maskPhone('+86 13800138000'), '138****8000')
  assert.equal(maskPhone('13800138000'), '138****8000')
  assert.equal(maskPhone(''), '')
  assert.equal(maskPhone('12345'), '')
  assert.equal(maskPhone(undefined), '')
})

test('principalIdFromRefreshToken：base64url 的 user_profile，principal_id 优先于 user_id', () => {
  assert.equal(principalIdFromRefreshToken(credWithProfile({ principal_id: 'pid-1', user_id: 'u-1' }).refreshToken), 'pid-1')
  assert.equal(principalIdFromRefreshToken(credWithProfile({ user_id: 'u-1' }).refreshToken), 'u-1')
  assert.equal(principalIdFromRefreshToken(jwt({ user_profile: { principal_id: 'pid-2' } })), 'pid-2')
  assert.equal(principalIdFromRefreshToken('not-a-jwt'), '')
})

test('fetchAccountPhone：签名 GET IAM，取 user.phone 打码；同一用户命中缓存', async () => {
  __clearCodeartsPhoneCache()
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ user: { phone: '0086-13800138000' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const credential = credWithProfile({ principal_id: 'pid-cache' })
  assert.equal(await fetchAccountPhone(credential, { fetchImpl: fakeFetch }), '138****8000')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://iam.cn-north-4.myhuaweicloud.com/v3.0/OS-USER/users/pid-cache')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.ok(String(calls[0].init.headers.authorization).startsWith('SDK-HMAC-SHA256'))
  assert.equal(calls[0].init.headers['x-security-token'], 'ST-1')
  assert.equal(calls[0].init.headers.host, undefined)

  assert.equal(await fetchAccountPhone(credential, { fetchImpl: fakeFetch }), '138****8000')
  assert.equal(calls.length, 1, '缓存命中不应二次请求')
})

test('fetchAccountPhone：失败返回空串且不抛，失败也缓存', async () => {
  __clearCodeartsPhoneCache()
  let count = 0
  const failing = async () => {
    count += 1
    throw new Error('network down')
  }
  const credential = credWithProfile({ principal_id: 'pid-fail' })
  assert.equal(await fetchAccountPhone(credential, { fetchImpl: failing }), '')
  assert.equal(await fetchAccountPhone(credential, { fetchImpl: failing }), '')
  assert.equal(count, 1)
  assert.equal(await fetchAccountPhone({ ak: 'A' }, { fetchImpl: failing }), '')
  assert.equal(await fetchAccountPhone(null, { fetchImpl: failing }), '')
})

test('displayNameOf：手机号优先于昵称', () => {
  assert.equal(displayNameOf({ user_phone: '138****8000', nickname: 'alice' }), '138****8000')
  assert.equal(displayNameOf({ nickname: 'alice' }), 'alice')
})

test('pollLogin：登录后读到手机号则写入 user_phone 且昵称改为手机号', async () => {
  __clearCodeartsPhoneCache()
  __clearCodeartsLoginSessions()
  const started = await codeartsProvider.beginLogin()
  const originalFetch = globalThis.fetch
  const profile = { principal_id: 'pid-login', account_name: 'acct', principal_is_root_user: true }
  const refreshToken = jwt({ user_profile: Buffer.from(JSON.stringify(profile)).toString('base64url') })
  globalThis.fetch = async url => {
    if (String(url).includes('/v3.0/OS-USER/users/')) {
      return new Response(JSON.stringify({ user: { phone: '0086-13800138000' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ credentials: { access_key_id: 'AK-T', secret_access_key: 'SK-T', security_token: 'ST-T', expiration: Math.floor(Date.now() / 1000) + 900 }, refresh_token: refreshToken }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const credential = await codeartsProvider.pollLogin(started.state, 'http://127.0.0.1:17389/oauth/callback?code=CODE')
    assert.equal(credential.user_phone, '138****8000')
    assert.equal(credential.nickname, '138****8000')
  } finally {
    globalThis.fetch = originalFetch
    __clearCodeartsLoginSessions()
    __clearCodeartsPhoneCache()
  }
})

test('fetchUserInfo：优先返回手机号；IAM 不可用时退回原昵称', async () => {
  __clearCodeartsPhoneCache()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ user: { phone: '0086-13800138000' } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  try {
    const credential = credWithProfile({ principal_id: 'pid-info' })
    credential.nickname = 'old-name'
    const info = await codeartsProvider.fetchUserInfo(credential)
    assert.equal(info.nickname, '138****8000')
    assert.equal(info.phone, '138****8000')
  } finally {
    globalThis.fetch = originalFetch
    __clearCodeartsPhoneCache()
  }

  globalThis.fetch = async () => { throw new Error('down') }
  try {
    const credential = credWithProfile({ principal_id: 'pid-info-fail' })
    credential.nickname = 'fallback-name'
    const info = await codeartsProvider.fetchUserInfo(credential)
    assert.equal(info.nickname, 'fallback-name')
    assert.equal(info.phone, '')
  } finally {
    globalThis.fetch = originalFetch
    __clearCodeartsPhoneCache()
  }
})
