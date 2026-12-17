import test from 'node:test'
import assert from 'node:assert/strict'

import {
  refreshCredential,
  needsRefresh,
  usableNow,
  expiresAtMs,
  CodeartsReloginError,
  REFRESH_LEAD_MS,
} from '../src/providers/codearts/credential.js'
import { STS_TOKEN_URL } from '../src/providers/codearts/oauth.js'

const nowSec = () => Math.floor(Date.now() / 1000)

function cred(over = {}) {
  return {
    source: 'oauth',
    ak: 'AK_OLD',
    sk: 'SK_OLD',
    securityToken: 'ST_OLD',
    expiresAt: nowSec() + 600, // 10 分钟后，落在 30 分钟提前窗口内
    refreshToken: 'RT_OLD',
    ...over,
  }
}

/** 测试里统一塞一个 verifier（真实凭据一定有；缺它的用例单独写） */
function credWithVerifier(over = {}) {
  return cred({ codeVerifier: 'VERIFIER_OLD', ...over })
}

test('needsRefresh：30 分钟窗口内且带 refresh_token 才续期', () => {
  assert.equal(REFRESH_LEAD_MS, 30 * 60 * 1000)
  assert.equal(needsRefresh(cred()), true)
  assert.equal(needsRefresh(cred({ expiresAt: nowSec() + 3600 })), false)
  assert.equal(needsRefresh(cred({ refreshToken: '' })), false)
  assert.equal(needsRefresh(cred({ expiresAt: 0 })), false)
  assert.equal(needsRefresh(null), false)
})

test('needsRefresh：已过期（expiresAt 在过去）也算需要续期', () => {
  assert.equal(needsRefresh(cred({ expiresAt: nowSec() - 10 })), true)
})

test('usableNow / expiresAtMs：0 = 未知有效期，视为可用', () => {
  assert.equal(expiresAtMs(cred({ expiresAt: 0 })), 0)
  assert.equal(usableNow(cred({ expiresAt: 0 })), true)
  assert.equal(usableNow(cred({ expiresAt: nowSec() - 1 })), false)
  assert.equal(usableNow(cred({ expiresAt: nowSec() + 60 })), true)
})

test('不在续期窗口：直接返回原凭据，一次请求都不发', async () => {
  let calls = 0
  const far = cred({ expiresAt: nowSec() + 3 * 3600 })
  const out = await refreshCredential(far, { fetchImpl: async () => { calls += 1; throw new Error('不该被调用') } })
  assert.equal(out, far)
  assert.equal(calls, 0)
})

test('缺 refresh_token：抛 CodeartsReloginError（不是普通 Error）', async () => {
  await assert.rejects(
    () => refreshCredential(cred({ refreshToken: undefined })),
    error => error instanceof CodeartsReloginError && error.kind === 'relogin' && error.retryable === false,
  )
})

test('续期成功：换 AK/SK/ST 与轮换 refresh_token，绝不发 Authorization', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return new Response(JSON.stringify({
      access: 'AK_NEW', secret: 'SK_NEW', securitytoken: 'ST_NEW',
      expires_in: 3600, refresh_token: 'RT_NEW',
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const out = await refreshCredential(credWithVerifier(), { fetchImpl })
  assert.equal(seen.url, STS_TOKEN_URL)
  assert.equal(seen.init.headers.DPoP, undefined) // 凭据里没有 dpopKeyPem 就不带
  assert.equal(seen.init.headers.Authorization, undefined)
  assert.equal(seen.init.headers.authorization, undefined)
  assert.match(seen.init.body, /grant_type=refresh_token/)
  assert.match(seen.init.body, /refresh_token=RT_OLD/)
  // STS 要求与首次登录同一个 verifier
  assert.match(seen.init.body, /code_verifier=VERIFIER_OLD/)
  assert.equal(out.ak, 'AK_NEW')
  assert.equal(out.sk, 'SK_NEW')
  assert.equal(out.securityToken, 'ST_NEW')
  assert.equal(out.refreshToken, 'RT_NEW')
  assert.equal(out.codeVerifier, 'VERIFIER_OLD')
  assert.ok(out.expiresAt > nowSec())
})

test('缺 code_verifier：本地就判 relogin，不发必然失败的续期请求', async () => {
  let calls = 0
  await assert.rejects(
    () => refreshCredential(cred(), { fetchImpl: async () => { calls += 1; throw new Error('不该被调用') } }),
    error => error instanceof CodeartsReloginError && /code_verifier/.test(error.message),
  )
  assert.equal(calls, 0)
})

test('续期响应没有 expires_in：不沿用旧期限（0 = 未知，交给 usableNow 放行）', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ access: 'AK_NEW', secret: 'SK_NEW' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
  const out = await refreshCredential(credWithVerifier({ expiresAt: nowSec() + 60 }), { fetchImpl })
  assert.equal(out.expiresAt, 0)
  assert.equal(usableNow(out), true)
})

test('续期成功：响应不带新 refresh_token 时保留旧的（不能把续期材料弄丢）', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ access: 'AK_NEW', secret: 'SK_NEW', expires_in: 3600 }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
  const out = await refreshCredential(credWithVerifier(), { fetchImpl })
  assert.equal(out.refreshToken, 'RT_OLD')
  assert.equal(out.securityToken, undefined) // 上游没给 ST，不能沿用旧的（它随旧 AK 绑定）
})

test('续期 4xx：判终态 relogin', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ error: 'invalid_grant', error_description: 'refresh_token 已失效' }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
  await assert.rejects(
    () => refreshCredential(credWithVerifier(), { fetchImpl }),
    error => error instanceof CodeartsReloginError && /refresh_token 已失效/.test(error.message),
  )
})

test('续期 4xx（STS 错误体 error_code/error_msg）：错误信息不能只剩空冒号', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ error_code: 'STS5.1806', error_msg: "invalid refresh token: 'the refresh token has been used'" }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
  await assert.rejects(
    () => refreshCredential(credWithVerifier(), { fetchImpl }),
    error => error instanceof CodeartsReloginError
      && /续期被拒 HTTP 400：invalid refresh token/.test(error.message),
  )
})

test('续期 429 / 5xx 且旧凭据仍有效：返回旧凭据并标记 stale（不能判账号死亡）', async () => {
  for (const status of [429, 503]) {
    const fetchImpl = async () => new Response('busy', { status })
    const out = await refreshCredential(credWithVerifier(), { fetchImpl })
    assert.equal(out.ak, 'AK_OLD')
    assert.equal(out.stale, true)
    assert.ok(typeof out.refreshError === 'string' && out.refreshError.includes(String(status)))
  }
})

test('续期网络失败且旧凭据已过期：才判 relogin', async () => {
  const fetchImpl = async () => { throw new Error('ECONNRESET') }
  await assert.rejects(
    () => refreshCredential(credWithVerifier({ expiresAt: nowSec() - 5 }), { fetchImpl }),
    error => error instanceof CodeartsReloginError && /已过期/.test(error.message),
  )
})

test('续期网络失败但旧凭据仍有效：返回旧凭据 stale', async () => {
  const fetchImpl = async () => { throw new Error('ECONNRESET') }
  const out = await refreshCredential(credWithVerifier(), { fetchImpl })
  assert.equal(out.ak, 'AK_OLD')
  assert.equal(out.stale, true)
})

test('续期响应缺 AK/SK 且已过期：判 relogin', async () => {
  const fetchImpl = async () => new Response('{"oops":1}', { status: 200 })
  await assert.rejects(
    () => refreshCredential(credWithVerifier({ expiresAt: nowSec() - 5 }), { fetchImpl }),
    error => error instanceof CodeartsReloginError,
  )
})

test('DPoP：凭据带 dpopKeyPem 时续期请求要带 DPoP 头', async () => {
  const { makeDpopKey } = await import('../src/providers/codearts/oauth.js')
  const key = makeDpopKey()
  let seenHeaders = null
  const fetchImpl = async (_url, init) => {
    seenHeaders = init.headers
    return new Response(
      JSON.stringify({ access: 'AK_NEW', secret: 'SK_NEW', expires_in: 3600 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  await refreshCredential(credWithVerifier({ dpopKeyPem: key.pem }), { fetchImpl })
  assert.ok(typeof seenHeaders.DPoP === 'string' && seenHeaders.DPoP.split('.').length === 3)
  assert.equal(seenHeaders.Authorization, undefined)
})
