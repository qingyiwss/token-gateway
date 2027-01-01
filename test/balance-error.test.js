import test from 'node:test'
import assert from 'node:assert/strict'

import { fetchCreditBalance } from '../src/upstream.js'
import { Pool } from '../src/pool.js'
import { buddyProvider } from '../src/providers/buddy.js'

/** 更换 globalThis.fetch，跑完恢复原样。 */
async function withFetch(impl, run) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

/** 失败详情收集器。 */
function collector() {
  const details = []
  return { details, onError: detail => details.push(detail) }
}

const account = { id: 'buddy-a', provider: 'buddy', credential: { access_token: 'tok' } }

test('fetchCreditBalance：401 HTML 响应从 WWW-Authenticate 取原因，不搬 HTML 原文', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response('<!doctype html><html><body>401 Authorization Required</body></html>', {
    status: 401,
    headers: {
      'content-type': 'text/html',
      'www-authenticate': 'Bearer realm="copilot", error="invalid_token", error_description="Session has been revoked, please login again"',
    },
  }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details.length, 1)
    assert.equal(details[0].status, 401)
    assert.equal(details[0].message, 'Session has been revoked, please login again')
    assert.doesNotMatch(details[0].message, /html|doctype/i)
  })
})

test('fetchCreditBalance：401 无响应头时给出可读兜底，不返回空消息', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response('<!doctype html><html>401</html>', { status: 401 }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details.length, 1)
    assert.equal(details[0].status, 401)
    assert.ok(typeof details[0].message === 'string' && details[0].message.length > 0)
    assert.doesNotMatch(details[0].message, /html/i)
  })
})

test('fetchCreditBalance：429 JSON 错误取 msg 作为原因', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response(JSON.stringify({ code: 429, msg: '模型配额已用尽，请稍后再试' }), {
    status: 429,
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.deepEqual(details[0], { status: 429, code: 429, message: '模型配额已用尽，请稍后再试' })
  })
})

test('fetchCreditBalance：200 但业务 code 非 0 时报告 code 与 message', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response(JSON.stringify({ code: 6004, message: '登录态校验失败' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details[0].code, 6004)
    assert.equal(details[0].message, '登录态校验失败')
    assert.equal(details[0].status, undefined)
  })
})

test('fetchCreditBalance：200 但缺少 Accounts 时报告结构不符', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response(JSON.stringify({ code: 0, data: { Response: { Data: {} } } }), { status: 200 }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details[0].message, '响应缺少 Accounts 字段')
  })
})

test('fetchCreditBalance：网络异常报告原因且不抛；onError 自己抛错也不破坏 null 约定', async () => {
  const { details, onError } = collector()
  await withFetch(async () => {
    throw new TypeError('fetch failed')
  }, async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details[0].message, 'fetch failed')
  })
  await withFetch(async () => new Response('nope', { status: 401 }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError: () => { throw new Error('boom') } })
    assert.equal(value, null)
  })
})

test('fetchCreditBalance：成功照常解析，不触发 onError', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response(JSON.stringify({
    code: 0,
    data: { Response: { Data: { Accounts: [{
      PackageName: 'pkg', PackageType: 1, Status: 0,
      CycleCapacitySizePrecise: '100', CycleCapacityUsedPrecise: '20', CycleCapacityRemainPrecise: '80',
      ExpiredTime: '2027-01-10 00:00:00',
    }] } } },
  }), { status: 200 }), async () => {
    const value = await fetchCreditBalance({ access_token: 'tok' }, { onError })
    assert.ok(value)
    assert.equal(value.total, 80)
    assert.equal(details.length, 0)
  })
})

test('buddy provider 把 onError 透传给余额查询', async () => {
  const { details, onError } = collector()
  await withFetch(async () => new Response('<!doctype html>', {
    status: 401,
    headers: { 'www-authenticate': 'Bearer error="invalid_token", error_description="token expired"' },
  }), async () => {
    const value = await buddyProvider.fetchBalance({ access_token: 'tok' }, { onError })
    assert.equal(value, null)
    assert.equal(details[0].message, 'token expired')
  })
})

/** Pool 只用到 store/config 的极少字段；余额查询路径不读账号库。 */
function makePool(balanceOf) {
  return new Pool({
    store: { read: async () => ({ accounts: [] }) },
    config: { load: async () => ({}) },
    balanceOf,
  })
}

test('Pool：保留失败原因并随失败结果缓存；成功查询会清掉错误', async () => {
  let calls = 0
  let mode = 'fail'
  const pool = makePool(async (acc, opts) => {
    calls++
    if (mode === 'fail') {
      opts?.onError?.({ status: 401, message: 'Session has been revoked, please login again' })
      return null
    }
    return { total: 10, expiring: 10, permanent: 0, activePackageCount: 1 }
  })

  const balances = await pool.balances([account])
  assert.equal(balances.get(account.id), null)
  assert.deepEqual(pool.balanceError(account.id), { status: 401, message: 'Session has been revoked, please login again' })

  // 失败结果在短 TTL 内命中缓存：不重复打上游，原因也还在。
  await pool.balances([account])
  assert.equal(calls, 1)
  assert.equal(pool.balanceError(account.id).status, 401)

  pool.invalidateBalance(account.id)
  mode = 'ok'
  const ok = await pool.balances([account])
  assert.equal(ok.get(account.id).total, 10)
  assert.equal(pool.balanceError(account.id), null)
})

test('Pool：余额查询抛异常不拖垮列表，记录异常原因；未知渠道同样记录', async () => {
  const pool = makePool(async () => { throw new Error('socket hang up') })
  const balances = await pool.balances([account])
  assert.equal(balances.get(account.id), null)
  assert.equal(pool.balanceError(account.id).message, '余额查询异常：socket hang up')

  const viaTest = makePool(null)
  viaTest.__testSetBalance('buddy-z', { total: 1, expiring: 1, permanent: 0, activePackageCount: 1 })
  assert.equal(viaTest.balanceError('buddy-z'), null)
  assert.equal(viaTest.balanceError('never-queried'), null)
})

test('Pool：未注册渠道也会记录失败原因', async () => {
  const pool = makePool(null)
  const ghost = { id: 'ghost-1', provider: 'no-such-provider', credential: {} }
  const balances = await pool.balances([ghost])
  assert.equal(balances.get('ghost-1'), null)
  assert.equal(pool.balanceError('ghost-1').message, '渠道 no-such-provider 未注册')
})
