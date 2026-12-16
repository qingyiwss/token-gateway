import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAuthorizeUrl,
  parsePastedCode,
  parseStsResponse,
  makePkce,
  makeDpopKey,
  buildDpopProof,
  exchangeCode,
  STS_TOKEN_URL,
} from '../src/providers/codearts/oauth.js'

test('PKCE：verifier 64 hex，challenge = sha256(verifier) 的 base64url，method SHA-256', async () => {
  const { verifier, challenge, method } = makePkce()
  assert.equal(method, 'SHA-256')
  assert.match(verifier, /^[0-9a-f]{64}$/)
  const { createHash } = await import('node:crypto')
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'))
})

test('授权 URL：镜像官方 IDE 扩展的参数（client_id=codearts-agent / SHA-256 / snap_AIIDE）', () => {
  const url = new URL(buildAuthorizeUrl({ ticketId: 'tk1', codeChallenge: 'ch1' }))
  assert.equal(url.origin + url.pathname, 'https://codearts.huaweicloud.com/portal/authorize')
  assert.equal(url.searchParams.get('code_challenge'), 'ch1')
  assert.equal(url.searchParams.get('code_challenge_method'), 'SHA-256')
  assert.equal(url.searchParams.get('ticket_id'), 'tk1')
  assert.equal(url.searchParams.get('uri_scheme'), 'codearts-agent')
  assert.equal(url.searchParams.get('client_id'), 'codearts-agent')
  assert.equal(url.searchParams.get('port'), '17389')
  assert.equal(url.searchParams.get('plugin-name'), 'snap_AIIDE')
  assert.equal(url.searchParams.get('plugin-version'), '5.2.0')
  assert.equal(url.searchParams.get('theme'), '2')
  assert.equal(url.searchParams.get('locale'), 'zh-cn')
  // 官方扩展不发 redirect_uri / response_type / scope——多带参数会被授权页忽略或拒
  assert.equal(url.searchParams.get('redirect_uri'), null)
  assert.equal(url.searchParams.get('response_type'), null)
  assert.equal(url.searchParams.get('scope'), null)
})

test('授权 URL：缺 ticket / challenge 直接报错（不能发一个必然被拒的 URL）', () => {
  assert.throws(() => buildAuthorizeUrl({ codeChallenge: 'x' }), /ticketId/)
  assert.throws(() => buildAuthorizeUrl({ ticketId: 'x' }), /codeChallenge/)
})

test('粘贴串：完整回调 URL', () => {
  assert.deepEqual(
    parsePastedCode('http://127.0.0.1:17389/oauth/callback?code=abc123&ticket_id=tk9&state=zz'),
    { code: 'abc123', ticketId: 'tk9' },
  )
})

test('粘贴串：只有 query', () => {
  assert.deepEqual(parsePastedCode('?code=abc123'), { code: 'abc123', ticketId: null })
  assert.deepEqual(parsePastedCode('code=abc123&ticket_id=tk'), { code: 'abc123', ticketId: 'tk' })
})

test('粘贴串：JSON', () => {
  assert.deepEqual(
    parsePastedCode('{"code":"abc123","ticket_id":"tk"}'),
    { code: 'abc123', ticketId: 'tk' },
  )
})

test('粘贴串：`code: xxx` 形态', () => {
  assert.deepEqual(parsePastedCode('code: abc123'), { code: 'abc123', ticketId: null })
})

test('粘贴串：裸 code 与 URL 编码还原', () => {
  assert.deepEqual(parsePastedCode('abcdef0123456789'), { code: 'abcdef0123456789', ticketId: null })
  // 裸串里 `%XX` 要还原——授权码常含 `=`/`+` 的百分号编码
  assert.deepEqual(parsePastedCode('abc%2Bdef%3D'), { code: 'abc+def=', ticketId: null })
})

test('粘贴串：空 / 太长 / 认不出都报错', () => {
  assert.throws(() => parsePastedCode(''), /为空/)
  assert.throws(() => parsePastedCode('null'), /没认出/)
  assert.throws(() => parsePastedCode('x'.repeat(9000)), /过长/)
  assert.throws(() => parsePastedCode('here is a sentence'), /没认出/)
})

test('STS 响应：驼峰与下划线两套字段都能取', () => {
  const a = parseStsResponse({ access: 'AK', secret: 'SK', securitytoken: 'ST', expires_in: 3600 })
  assert.equal(a.ak, 'AK')
  assert.equal(a.sk, 'SK')
  assert.equal(a.securityToken, 'ST')
  assert.ok(a.expiresAt > Math.floor(Date.now() / 1000))

  const b = parseStsResponse({ access_key: 'AK2', secret_key: 'SK2', security_token: 'ST2' })
  assert.equal(b.ak, 'AK2')
  assert.equal(b.expiresAt, 0)
})

test('STS 响应：缺 AK/SK 报错', () => {
  assert.throws(() => parseStsResponse({ access: 'AK' }), /缺少 AK\/SK/)
  assert.throws(() => parseStsResponse(null), /不是对象/)
})

test('STS 响应：参考实现的嵌套 credentials 形态（华为云 STS v1/oauth2/tokens）', () => {
  const c = parseStsResponse({
    credentials: {
      access_key_id: 'AK3',
      secret_access_key: 'SK3',
      security_token: 'ST3',
      expiration: '2030-01-01T00:00:00Z',
    },
    refresh_token: 'RT3',
  })
  assert.equal(c.ak, 'AK3')
  assert.equal(c.sk, 'SK3')
  assert.equal(c.securityToken, 'ST3')
  assert.equal(c.refreshToken, 'RT3')
  assert.equal(c.expiresAt, Math.floor(Date.parse('2030-01-01T00:00:00Z') / 1000))
  // expiration 毫秒时间戳也能解析
  const d = parseStsResponse({ credentials: { access_key_id: 'a', secret_access_key: 'b', expiration: 947217600000 } })
  assert.equal(d.expiresAt, 947217600)
})

test('DPoP proof：三段 base64url，头部声明 ES256 与公钥', () => {
  const key = makeDpopKey()
  const proof = buildDpopProof(key, { method: 'POST', url: STS_TOKEN_URL })
  const [header, payload, sig] = proof.split('.')
  assert.equal(proof.split('.').length, 3)
  const h = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))
  assert.equal(h.typ, 'dpop+jwt')
  assert.equal(h.alg, 'ES256')
  assert.equal(h.jwk.kty, 'EC')
  assert.equal(h.jwk.crv, 'P-256')
  const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  assert.equal(p.htm, 'POST')
  assert.equal(p.htu, STS_TOKEN_URL)
  assert.ok(typeof p.jti === 'string' && p.jti.length > 0)
  assert.ok(sig.length > 0)
})

test('换票：只发 DPoP，绝不发 Authorization（会被当 AK/SK 解析 → 401）', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return new Response(JSON.stringify({ access: 'AK', secret: 'SK', securitytoken: 'ST', expires_in: 60 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const { credential } = await exchangeCode({
    code: 'c0de',
    codeVerifier: 'verifier',
    dpopKey: makeDpopKey(),
    fetchImpl,
  })
  assert.equal(seen.url, STS_TOKEN_URL)
  assert.equal(seen.init.headers.Authorization, undefined)
  assert.equal(seen.init.headers.authorization, undefined)
  assert.ok(typeof seen.init.headers.DPoP === 'string' && seen.init.headers.DPoP !== '')
  assert.match(seen.init.body, /grant_type=authorization_code/)
  assert.match(seen.init.body, /code=c0de/)
  assert.equal(credential.ak, 'AK')
  assert.equal(credential.source, 'oauth')
  assert.ok(credential.dpopKeyPem.includes('PRIVATE KEY'))
  assert.ok(credential.nickname.startsWith('codearts-'))
})

test('换票：上游 4xx 抛带 status 的错误，不吞报文', async () => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ error: 'invalid_grant', error_description: 'code 已使用' }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
  await assert.rejects(
    () => exchangeCode({ code: 'c', codeVerifier: 'v', fetchImpl }),
    error => error.status === 400 && /code 已使用/.test(error.message) && error.code === 'invalid_grant',
  )
})
