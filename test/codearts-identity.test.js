import test from 'node:test'
import assert from 'node:assert/strict'

import { clientHeaders, deriveFingerprint, userAgentOf, IDE_VERSION, PLUGIN_VERSION } from '../src/providers/codearts/fingerprint.js'
import {
  accountIdOf, oauthAccountIdOf, accountIdFor, nicknameFromRefreshToken,
  identityFromSecurityToken, displayNameOf, identityKeyOf,
} from '../src/providers/codearts/identity.js'

// ── 指纹 ─────────────────────────────────────────────────────────────

test('指纹按种子稳定，不同种子不同', () => {
  assert.equal(deriveFingerprint('ca-abc'), deriveFingerprint('ca-abc'))
  assert.notEqual(deriveFingerprint('ca-abc'), deriveFingerprint('ca-abd'))
  assert.match(deriveFingerprint('x'), /^[0-9a-f]{8}$/)
})

test('UA 与参考实现同形，且不含 deepseek-harness（会触发 WAF 403）', () => {
  const ua = userAgentOf('deadbeef')
  assert.match(ua, new RegExp(`^Mozilla/5\\.0 \\(Windows NT 10\\.0; Win64; x64\\) AppleWebKit/537\\.36 \\(KHTML, like Gecko\\) CodeArts Agent/${IDE_VERSION} `))
  assert.ok(ua.endsWith('device/deadbeef'))
  assert.ok(!ua.includes('deepseek'))
})

test('客户端头齐全且每个请求 traceid 不同', () => {
  const a = clientHeaders('ca-1')
  const b = clientHeaders('ca-1')
  assert.equal(a['ide-name'], 'CodeArts Agent')
  assert.equal(a['plugin-name'], 'snap_vscode')
  assert.equal(a['plugin-version'], PLUGIN_VERSION)
  assert.match(a['x-snap-traceid'], /^[0-9a-f]{32}$/)
  assert.notEqual(a['x-snap-traceid'], b['x-snap-traceid'])
})

// ── 身份 ─────────────────────────────────────────────────────────────

const jwt = payload => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`

test('AK/SK 账号 id 与 OAuth 账号 id 前缀不同', () => {
  assert.match(accountIdOf('AK', 'SK'), /^ca-[0-9a-f]{12}$/)
  assert.match(oauthAccountIdOf('u1', 'd1'), /^ca-o-[0-9a-f]{12}$/)
  assert.match(oauthAccountIdOf('', 'd1'), /^ca-o-[0-9a-f]{12}$/)
  assert.notEqual(oauthAccountIdOf('u1', 'd1'), oauthAccountIdOf('', 'd1'))
})

test('OAuth 凭据换 AK 不改账号 id（AK 每次续期都变）', () => {
  const before = accountIdFor({ source: 'oauth', ak: 'A1', sk: 'S1', securityToken: 'st', userId: 'u1' })
  const after = accountIdFor({ source: 'oauth', ak: 'A2', sk: 'S2', securityToken: 'st2', userId: 'u1' })
  assert.equal(before, after)
  assert.match(before, /^ca-o-/)
})

test('手动 AK/SK 凭据按 AK/SK 派生 id', () => {
  assert.equal(accountIdFor({ ak: 'A', sk: 'S' }), accountIdOf('A', 'S'))
})

test('昵称：root 裸名，子用户拼 子名@账号名，urn 优先于 account_name', () => {
  assert.equal(nicknameFromRefreshToken(jwt({
    user_profile: { account_id: 'a', account_name: 'corp', principal_is_root_user: true, principal_urn: 'iam::corp:user/corp' },
  })), 'corp')
  assert.equal(nicknameFromRefreshToken(jwt({
    user_profile: { account_name: 'corp', principal_is_root_user: false, principal_urn: 'iam::corp:user/alice' },
  })), 'alice@corp')
  assert.equal(nicknameFromRefreshToken(jwt({ user_profile: { account_name: 'corp', principal_is_root_user: true } })), 'corp')
  assert.equal(nicknameFromRefreshToken(jwt({ user_profile: {} })), '')
  assert.equal(nicknameFromRefreshToken('not-a-jwt'), '')
  assert.equal(nicknameFromRefreshToken(undefined), '')
})

/** 造一个 a-p 编码的 security_token：3B 头 + policy + project + domain + user + 时间戳。 */
function makeApToken({ policy = 'pol', project = '0'.repeat(32), domain, user }) {
  const head = Buffer.from([1, (policy.length >> 8) & 0xff, policy.length & 0xff])
  const body = Buffer.from(`${policy}${project}${domain}${user}${'0'.repeat(16)}`, 'latin1')
  const raw = Buffer.concat([head, body])
  let out = ''
  for (const byte of raw) {
    out += String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0x0f))
  }
  return out
}

test('security_token（a-p 编码）能解出 user/domain', () => {
  const domain = 'a'.repeat(30) + 'b2'
  const user = 'c'.repeat(32)
  const decoded = identityFromSecurityToken(makeApToken({ domain, user }))
  assert.equal(decoded.domainId, domain)
  assert.equal(decoded.userId, user)
})

test('security_token 非法输入返回空，不抛', () => {
  assert.deepEqual(identityFromSecurityToken('zzzz'), { userId: '', domainId: '' })
  assert.deepEqual(identityFromSecurityToken('abcd'), { userId: '', domainId: '' })
  assert.deepEqual(identityFromSecurityToken(''), { userId: '', domainId: '' })
  assert.deepEqual(identityFromSecurityToken('!!!'), { userId: '', domainId: '' })
})

test('展示名与去重键', () => {
  const credential = { ak: 'A', sk: 'S', nickname: '测试号' }
  assert.equal(displayNameOf(credential), '测试号')
  assert.equal(displayNameOf({ ak: 'A', sk: 'S' }), accountIdOf('A', 'S'))
  assert.equal(identityKeyOf(credential), `codearts|uid:${accountIdOf('A', 'S')}`)
})
