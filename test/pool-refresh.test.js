// 续期路径的回归测试：no-op 续期不能被当成成功，forceRefresh 必须让渠道真的看到「已过期」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { expiresAtMs as codeartsExpiresAtMs } from '../src/providers/codearts/credential.js'
import { completeCredential } from '../src/providers/codearts/index.js'

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cbg-refresh-'))
  return { store: new Store(path.join(dir, 'accounts.json')), dir }
}

function fakeProvider(id, { refresh, needsRefresh } = {}) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    chat: async () => new Response(''),
    fetchModels: async () => [],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: refresh ?? (async credential => credential),
    classifyError: () => new Error('x'),
    ...(needsRefresh ? { needsRefresh } : {}),
  }
}

function codeartsLikeCredential(over = {}) {
  return {
    ak: 'AK_OLD',
    sk: 'SK_OLD',
    securityToken: 'ST_OLD',
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    expires_at: Date.now() + 60_000,
    refreshToken: 'RT_OLD',
    codeVerifier: 'VER',
    ...over,
  }
}

test('CodeArts expiresAtMs：expiresAt 缺失/为 0 时兜底读 expires_at（毫秒或秒）', () => {
  const now = Date.now()
  assert.equal(codeartsExpiresAtMs({ expiresAt: 0, expires_at: now + 60_000 }), now + 60_000)
  assert.equal(codeartsExpiresAtMs({ expires_at: Math.floor((now + 60_000) / 1000) }), Math.floor((now + 60_000) / 1000) * 1000)
  assert.equal(codeartsExpiresAtMs({ expiresAt: 0 }), 0)
})

test('completeCredential：有 expiresAt 时同时写 expires_at 与 expiresAt', () => {
  const sec = Math.floor(Date.now() / 1000) + 600
  const out = completeCredential({ ak: 'A', sk: 'B', expiresAt: sec })
  assert.equal(out.expiresAt, sec)
  assert.equal(out.expires_at, sec * 1000)
  // 只有 expires_at（毫秒）时补出秒级 expiresAt
  const ms = Date.now() + 600_000
  const out2 = completeCredential({ ak: 'A', sk: 'B', expires_at: ms })
  assert.equal(out2.expires_at, ms)
  assert.equal(out2.expiresAt, Math.floor(ms / 1000))
})

test('pool：#ensureFresh 收到 no-op 续期不写盘、不报「已续期」，按失败记冷却', async () => {
  const { store } = await tempStore()
  __clearProviders()
  let refreshCalls = 0
  registerProvider(fakeProvider('testnoop', {
    needsRefresh: () => true,
    refresh: async credential => {
      refreshCalls += 1
      return { ...credential } // 不是新凭据
    },
  }))
  const entry = toAccountEntry(codeartsLikeCredential(), { nickname: '号', provider: 'testnoop' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const logs = []
  const pool = new Pool({ store, log: line => logs.push(String(line)) })

  try {
    const picked = await pool.pick('m')
    assert.notEqual(picked, null, '旧凭据仍在有效期，应该能用')
    assert.equal(refreshCalls, 1)
    assert.ok(!logs.some(line => line.includes('已续期')), `no-op 不能报已续期：${logs.join('\n')}`)
    const state = await store.read()
    assert.equal(state.accounts[0].credential.ak, 'AK_OLD')
    assert.ok(typeof state.accounts[0].refreshFailedAt === 'number', 'no-op 应记续期失败冷却')
  } finally {
    __clearProviders()
  }
})

test('pool：#ensureFresh 收到新凭据才写盘并报已续期', async () => {
  const { store } = await tempStore()
  __clearProviders()
  registerProvider(fakeProvider('testreal', {
    needsRefresh: () => true,
    refresh: async credential => ({ ...credential, ak: 'AK_NEW', securityToken: 'ST_NEW' }),
  }))
  const entry = toAccountEntry(codeartsLikeCredential(), { nickname: '号', provider: 'testreal' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const logs = []
  const pool = new Pool({ store, log: line => logs.push(String(line)) })

  try {
    const picked = await pool.pick('m')
    assert.notEqual(picked, null)
    assert.equal(picked.credential.ak, 'AK_NEW')
    assert.ok(logs.some(line => line.includes('已续期')))
    const state = await store.read()
    assert.equal(state.accounts[0].credential.ak, 'AK_NEW')
    assert.equal(state.accounts[0].refreshFailedAt, undefined)
  } finally {
    __clearProviders()
  }
})

test('pool：forceRefresh 把有效期推到过去（不是 0），渠道 needsRefresh 才会真返回 true', async () => {
  const { store } = await tempStore()
  __clearProviders()
  let seenNeedsRefresh = null
  // 真实 CodeArts needsRefresh：expiresAt=0 时返回 false，过去时间戳才返回 true
  const needsRefresh = credential => {
    seenNeedsRefresh = { ...credential }
    const at = Number(credential?.expiresAt)
    return Number.isFinite(at) && at > 0 && at * 1000 - Date.now() <= 30 * 60 * 1000
  }
  registerProvider(fakeProvider('testforce', {
    needsRefresh,
    refresh: async credential => {
      if (!needsRefresh(credential)) return credential
      return { ...credential, ak: 'AK_FORCED', securityToken: 'ST_FORCED' }
    },
  }))
  const entry = toAccountEntry(codeartsLikeCredential({ expiresAt: Math.floor(Date.now() / 1000) + 7200 }), { nickname: '号', provider: 'testforce' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const pool = new Pool({ store })

  try {
    const refreshed = await pool.forceRefresh(entry.id)
    assert.notEqual(refreshed, null, 'forceRefresh 应该真的续期成功')
    assert.equal(refreshed.ak, 'AK_FORCED')
    assert.ok(Number(seenNeedsRefresh.expiresAt) > 0 && Number(seenNeedsRefresh.expiresAt) < 10, '推到过去而非 0')
    const state = await store.read()
    assert.equal(state.accounts[0].credential.ak, 'AK_FORCED')
  } finally {
    __clearProviders()
  }
})
test('pool.list：CodeArts 账号（refreshToken 驼峰字段）必须显示为可续期', async () => {
  const { store } = await tempStore()
  __clearProviders()
  registerProvider({ ...fakeProvider('testlist', { needsRefresh: () => false }) })
  const entry = toAccountEntry(codeartsLikeCredential({ expiresAt: Math.floor(Date.now() / 1000) + 7200 }), { nickname: '号', provider: 'testlist' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const pool = new Pool({ store })
  try {
    const listed = (await pool.list()).find(item => item.id === entry.id)
    assert.equal(listed.refreshable, true)
  } finally {
    __clearProviders()
  }
})

function buddyLikeCredential(over = {}) {
  return {
    access_token: 'AT_OLD',
    refresh_token: 'RT_OLD',
    expires_at: String(Date.now() + 3600_000),
    ...over,
  }
}

test('pool：报告成功后清除已到期的 needsRelogin 冷却标记', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(buddyLikeCredential(), { nickname: '甲' })
  a.needsRelogin = true
  a.reloginUntil = Date.now() - 1000
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  const picked = await pool.pick('m')
  assert.notEqual(picked, null, '冷却到期后应能重新参选')
  await pool.reportSuccess(a.id, 'm')

  const after = (await store.read()).accounts[0]
  assert.equal(after.needsRelogin, false)
  assert.equal(after.reloginUntil, undefined)
})

test('pool：续期返回 relogin 但 access_token 未过期时只告警，不标记掉线', async () => {
  const { store } = await tempStore()
  __clearProviders()
  let refreshCalls = 0
  registerProvider(fakeProvider('testwarn', {
    needsRefresh: () => true,
    refresh: async () => {
      refreshCalls += 1
      throw Object.assign(new Error('Session has been revoked'), { kind: 'relogin', status: 401, retryable: false })
    },
  }))
  const entry = toAccountEntry(buddyLikeCredential(), { nickname: '甲', provider: 'testwarn' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const logs = []
  const pool = new Pool({ store, log: line => logs.push(String(line)) })

  try {
    const picked = await pool.pick('m')
    assert.equal(refreshCalls, 1)
    assert.notEqual(picked, null, '旧 access_token 未过期时应继续可用')
    assert.equal(picked.credential.access_token, 'AT_OLD')
    const after = (await store.read()).accounts[0]
    assert.notEqual(after.needsRelogin, true, '不能因 refresh_token 失败就立刻判掉线')
    assert.equal(after.reloginUntil, undefined)
    assert.ok(typeof after.refreshFailedAt === 'number')
    assert.match(after.lastError, /Session has been revoked/)
    assert.ok(logs.some(line => line.includes('暂不标记掉线')))
  } finally {
    __clearProviders()
  }
})

test('pool：续期返回 relogin 且 access_token 已过期时仍标记掉线并写冷却时刻', async () => {
  const { store } = await tempStore()
  __clearProviders()
  registerProvider(fakeProvider('testexpired', {
    needsRefresh: () => true,
    refresh: async () => {
      throw Object.assign(new Error('Session has been revoked'), { kind: 'relogin', status: 401, retryable: false })
    },
  }))
  const entry = toAccountEntry(buddyLikeCredential({ expires_at: String(Date.now() - 1000) }), { nickname: '甲', provider: 'testexpired' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const pool = new Pool({ store })

  try {
    assert.equal(await pool.pick('m'), null)
    const after = (await store.read()).accounts[0]
    assert.equal(after.needsRelogin, true)
    assert.ok(after.reloginUntil > Date.now(), '标记掉线时必须带冷却时刻')
  } finally {
    __clearProviders()
  }
})

test('pool：CBG_AUTO_REFRESH=0 时请求路径不自动续期，手动 forceRefresh 仍可用', async () => {
  const { store } = await tempStore()
  __clearProviders()
  const previous = process.env.CBG_AUTO_REFRESH
  process.env.CBG_AUTO_REFRESH = '0'
  let refreshCalls = 0
  registerProvider(fakeProvider('testoff', {
    needsRefresh: () => true,
    refresh: async credential => {
      refreshCalls += 1
      return { ...credential, access_token: 'AT_NEW' }
    },
  }))
  const entry = toAccountEntry(buddyLikeCredential(), { nickname: '甲', provider: 'testoff' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const pool = new Pool({ store })

  try {
    const picked = await pool.pick('m')
    assert.notEqual(picked, null)
    assert.equal(picked.credential.access_token, 'AT_OLD')
    assert.equal(refreshCalls, 0, '关闭自动续期后请求路径不能调续期接口')
    assert.equal((await store.read()).accounts[0].refreshFailedAt, undefined)

    const fresh = await pool.forceRefresh(entry.id)
    assert.notEqual(fresh, null, '人工触发的续期应保留')
    assert.equal(refreshCalls, 1)
    assert.equal(fresh.access_token, 'AT_NEW')
  } finally {
    if (previous === undefined) delete process.env.CBG_AUTO_REFRESH
    else process.env.CBG_AUTO_REFRESH = previous
    __clearProviders()
  }
})

test('pool：CBG_AUTO_REFRESH=0 且 token 已过期时不自动续期也不标记掉线', async () => {
  const { store } = await tempStore()
  __clearProviders()
  const previous = process.env.CBG_AUTO_REFRESH
  process.env.CBG_AUTO_REFRESH = '0'
  let refreshCalls = 0
  registerProvider(fakeProvider('testoffexpired', {
    needsRefresh: () => true,
    refresh: async credential => {
      refreshCalls += 1
      return { ...credential, access_token: 'AT_NEW' }
    },
  }))
  const entry = toAccountEntry(buddyLikeCredential({ expires_at: String(Date.now() - 1000) }), { nickname: '甲', provider: 'testoffexpired' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))
  const pool = new Pool({ store })

  try {
    assert.equal(await pool.pick('m'), null)
    assert.equal(refreshCalls, 0)
    const after = (await store.read()).accounts[0]
    assert.notEqual(after.needsRelogin, true)
  } finally {
    if (previous === undefined) delete process.env.CBG_AUTO_REFRESH
    else process.env.CBG_AUTO_REFRESH = previous
    __clearProviders()
  }
})
