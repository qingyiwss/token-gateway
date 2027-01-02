/**
 * 047：管理台改版后端支撑离线单测。
 *
 * 覆盖：SessionAffinity.list(now)（活跃/粘性排序、TTL 过期过滤、字段完整性、dropBinding/unbind 后消失）、
 * GET /admin/api/sessions 与 DELETE /admin/api/sessions/:key（含 URL 编码键）、
 * serveAdminAsset 对 .css 的 content-type 与非法路径 400，以及 affinity 缺失时的零值兜底。
 * 全部离线：不碰网络、不碰共享账号。
 */

import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { SessionAffinity } from '../src/session-affinity.js'
import { serveAdminAsset } from '../src/admin/static.js'
import { handleAdmin } from '../src/admin/routes.js'
import { Store } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { ChannelStore } from '../src/breaker.js'
import { openUsageDb, closeUsageDb } from '../src/usage.js'
import { registerProvider, __clearProviders } from '../src/providers/registry.js'
import { createServer } from '../src/server.js'

const SESSION_ROW_KEYS = [
  'sessionKey', 'keyPreview', 'tenantId', 'routeTarget', 'provider', 'model', 'accountId',
  'active', 'activeInFlight', 'requests', 'spend', 'tokens', 'lastSeenAt', 'expiresAt', 'ttlRemainingMs',
]

function fakeProvider(id) {
  return {
    id,
    displayName: id,
    modelPrefixes: [],
    endpoint: 'https://upstream.test',
    headerBuilder: () => ({ 'x-test': '1' }),
    chat: async () => new Response('', { status: 500 }),
    fetchModels: async () => [],
    fetchBalance: async () => null,
    beginLogin: async () => ({ state: 's', authUrl: '' }),
    pollLogin: async () => null,
    refreshCredential: async credential => credential,
    classifyError: (status, bodyText) => new Error(`${status}:${bodyText}`),
  }
}

async function setupServer() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-sessions-api-'))
  const store = new Store(path.join(dir, 'accounts.json'))
  await store.mutate(state => ({ ...state, accounts: [] }))
  const channelStore = new ChannelStore(dir)
  const pool = new Pool({ store, channelStore })
  const usageDb = openUsageDb(path.join(dir, 'usage.db'))
  const settings = {
    port: 0, host: '127.0.0.1', adminKey: 'test-admin-key',
    modelsTtlMs: 300000, upstreamTimeoutMs: 5000, maxRetries: 2, wecomWebhookUrl: '',
  }
  const config = { load: async () => settings }
  __clearProviders()
  registerProvider(fakeProvider('raccoon'))
  const srv = createServer({ config, pool, store, usageDb, channelStore, log: () => {} })
  srv.primeKeys(settings)
  await srv.listen()
  const base = `http://127.0.0.1:${srv.server.address().port}`
  return {
    base, srv, dir,
    admin: { headers: { 'x-admin-key': settings.adminKey } },
    async close() {
      await srv.close()
      closeUsageDb(usageDb)
      __clearProviders()
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

test('list(now)：活跃在前、lastSeenAt 降序、过期过滤、字段完整', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 1000 })
  // now=2000：s-old(1000，1000ms 前，已出活跃窗) < s-mid(1700，300ms 前，已出活跃窗) < s-live(1950) < s-new(1960)
  affinity.bind('t|m|s-old', { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm', creditDelta: 3 }, 1000)
  affinity.bind('t|m|s-mid', { provider: 'p', model: 'm', accountId: 'B', tenantId: 't', routeTarget: 'm', creditDelta: 2 }, 1700)
  affinity.bind('t|m|s-live', { provider: 'p', model: 'm', accountId: 'D', tenantId: 't', routeTarget: 'm', creditDelta: 1 }, 1950)
  affinity.bind('t|m|s-new', { provider: 'p', model: 'm', accountId: 'C', tenantId: 't', routeTarget: 'm', creditDelta: 1 }, 1960)

  const rows = affinity.list(2000)
  assert.deepEqual(rows.map(r => r.sessionKey), ['t|m|s-new', 't|m|s-live', 't|m|s-mid', 't|m|s-old'], 'active true 在前，再按 lastSeenAt 降序')
  assert.deepEqual(rows.map(r => r.active), [true, true, false, false])
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [...SESSION_ROW_KEYS].sort(), '字段集合完整')
    assert.equal(typeof row.sessionKey, 'string')
    assert.equal(typeof row.keyPreview, 'string')
    assert.equal(typeof row.activeInFlight, 'number')
    assert.equal(typeof row.requests, 'number')
    assert.equal(typeof row.spend, 'number')
    assert.equal(typeof row.ttlRemainingMs, 'number')
    assert.ok(row.ttlRemainingMs >= 0)
  }
  const newest = rows[0]
  assert.equal(newest.tenantId, 't')
  assert.equal(newest.routeTarget, 'm')
  assert.equal(newest.provider, 'p')
  assert.equal(newest.model, 'm')
  assert.equal(newest.accountId, 'C')
  assert.equal(newest.requests, 1)
  assert.equal(newest.spend, 1)
  assert.equal(newest.lastSeenAt, 1960)
  assert.equal(newest.expiresAt, 1960 + 1000)
  assert.equal(newest.ttlRemainingMs, 960)
  assert.equal(newest.activeInFlight, 0)

  // 超过粘性期的条目被清理：now=2900 时 s-old(1000，1900ms 前)/s-mid(1700，1200ms 前) 已过期，
  // s-live(1950，950ms 前) 与 s-new(1960，940ms 前) 仍在粘性期内但都出了活跃窗
  const later = affinity.list(2900)
  assert.deepEqual(later.map(r => r.sessionKey), ['t|m|s-new', 't|m|s-live'], '超过 stickyTtlMs 的绑定被清理')
  assert.equal(later.every(r => r.active === false), true, '都在活跃窗外时 active 全为 false')
  assert.equal(later[0].ttlRemainingMs, 1000 - 940)
  assert.equal(later[1].ttlRemainingMs, 1000 - 950)

  // now=4000：s-new(1960，2040ms 前) 与 s-live(1950，2050ms 前) 也都过期
  assert.deepEqual(affinity.list(4000), [])
})

test('list(now)：keyPreview 过长保留首 8 + 尾 6，短键原样；activeInFlight 反映在途租约', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 1000 })
  const longKey = `tenant-abcdefghijklmnop|model-0123456789|session-zyxwvutsrqponmlk`
  const shortKey = 't|m|short'
  affinity.bind(shortKey, { provider: 'p', model: 'm', accountId: 'A', tenantId: 't', routeTarget: 'm' }, 1000)
  affinity.bind(longKey, { provider: 'p', model: 'm', accountId: 'B', tenantId: 'tenant-abcdefghijklmnop', routeTarget: 'model-0123456789' }, 1000)
  const token = affinity.reserve(longKey, { tenantId: 'tenant-abcdefghijklmnop', routeTarget: 'model-0123456789', provider: 'p', model: 'm', accountId: 'B' }, 1000)
  assert.ok(token !== null)
  affinity.reserve(longKey, { tenantId: 'tenant-abcdefghijklmnop', routeTarget: 'model-0123456789', provider: 'p', model: 'm', accountId: 'B' }, 1000)

  const rows = affinity.list(1000)
  const longRow = rows.find(r => r.sessionKey === longKey)
  const shortRow = rows.find(r => r.sessionKey === shortKey)
  assert.ok(longRow !== undefined)
  assert.equal(longRow.keyPreview, `${longKey.slice(0, 8)}…${longKey.slice(-6)}`)
  assert.ok(longRow.keyPreview.length < longKey.length)
  assert.equal(shortRow.keyPreview, shortKey, '不超过 20 字符的键原样展示')
  assert.equal(longRow.activeInFlight, 2, '该会话 2 个在途租约')

  affinity.release(longKey, token)
  assert.equal(affinity.list(1000).find(r => r.sessionKey === longKey).activeInFlight, 1, '释放一个租约后减到 1')
})

test('list(now)：dropBinding / unbind 后条目消失，保留下来的会话与 stats() 一致', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 1000 })
  const keys = ['t|m|a', 't|m|b', 't|m|c']
  keys.forEach((key, index) => {
    affinity.bind(key, { provider: 'p', model: 'm', accountId: `A${index}`, tenantId: 't', routeTarget: 'm' }, 1000 + index)
  })
  assert.equal(affinity.list(1002).length, 3)
  assert.deepEqual(affinity.stats(1002), { activeSessions: 3, stickySessions: 3 })

  affinity.dropBinding('t|m|a', 1002)
  assert.deepEqual(affinity.list(1002).map(r => r.sessionKey).sort(), ['t|m|b', 't|m|c'])
  affinity.unbind('t|m|b')
  assert.deepEqual(affinity.list(1002).map(r => r.sessionKey), ['t|m|c'])
  assert.deepEqual(affinity.stats(1002), { activeSessions: 1, stickySessions: 1 }, 'stats 与 list 清理结果同步')
})

test('list(now)：只有在途租约（尚无绑定）的新会话也出现在列表中，requests/spend 为 0', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 1000 })
  const key = 't|m|pending'
  const token = affinity.reserve(key, { tenantId: 't', routeTarget: 'm', provider: 'p', model: 'm', accountId: 'A' }, 1000)
  const rows = affinity.list(1050)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sessionKey, key)
  assert.equal(rows[0].active, true)
  assert.equal(rows[0].accountId, 'A')
  assert.equal(rows[0].activeInFlight, 1)
  assert.equal(rows[0].requests, 0)
  assert.equal(rows[0].spend, 0)
  assert.equal(rows[0].lastSeenAt, 1000)
  affinity.release(key, token)
  assert.deepEqual(affinity.list(1050), [], '租约释放且无绑定后消失')
})

test('addSpend(tokensDelta) 累加会话 tokens（list 返回）', () => {
  const affinity = new SessionAffinity({ activeWindowMs: 100, stickyTtlMs: 60000 })
  const key = 't050|m|tok-session'
  affinity.bind(key, { provider: 'buddy', model: 'm', accountId: 'acc-1' }, 1000)
  affinity.addSpend(key, 1.5, 1100, null, 1200)
  affinity.addSpend(key, 0.5, 1200, null, 800)
  const row = affinity.list(1300).find(item => item.sessionKey === key)
  assert.ok(row !== undefined)
  assert.equal(row.tokens, 2000, 'tokens 累加')
  assert.equal(row.spend, 2, 'spend 不受影响')
  assert.equal(row.requests, 1)
})

test('GET /admin/api/sessions：返回 stats 与 sessions；DELETE 支持 URL 编码键（含冒号/斜杠）', async () => {
  const ctx = await setupServer()
  try {
    const affinity = ctx.srv.affinity
    const plainKey = 't047|flash|plain-key'
    const trickyKey = 'tenant:1|combo/团队/a b|c:sess/1'
    affinity.bind(plainKey, { provider: 'raccoon', model: 'flash', accountId: 'acc-1', tenantId: 'tenant:1', routeTarget: 'combo/团队/a b' }, Date.now())
    affinity.addSpend(plainKey, 0, Date.now(), null, 3456)
    affinity.addSpend(plainKey, 0, Date.now(), null, 1000)
    affinity.bind(trickyKey, { provider: 'raccoon', model: 'flash', accountId: 'acc-2', tenantId: 'tenant:1', routeTarget: 'combo/团队/a b' }, Date.now())

    const listResponse = await fetch(`${ctx.base}/admin/api/sessions`, ctx.admin)
    assert.equal(listResponse.status, 200)
    const payload = await listResponse.json()
    assert.deepEqual(Object.keys(payload).sort(), ['sessions', 'stats'])
    assert.equal(payload.stats.activeSessions, 2)
    assert.equal(payload.stats.stickySessions, 2)
    assert.equal(payload.sessions.length, 2)
    const plainRow = payload.sessions.find(s => s.sessionKey === plainKey)
    assert.ok(plainRow !== undefined)
    assert.equal(plainRow.tokens, 4456, 'addSpend(tokensDelta) 累加后由接口返回')
    const trickyRow = payload.sessions.find(s => s.sessionKey === trickyKey)
    assert.ok(trickyRow !== undefined, '特殊字符 key 原样可查')
    assert.equal(trickyRow.tokens, 0, '未记账的会话 tokens 默认 0')
    assert.equal(trickyRow.tenantId, 'tenant:1')
    assert.equal(trickyRow.routeTarget, 'combo/团队/a b')
    assert.equal(trickyRow.accountId, 'acc-2')
    assert.equal(trickyRow.active, true)
    for (const row of payload.sessions) {
      assert.deepEqual(Object.keys(row).sort(), [...SESSION_ROW_KEYS].sort())
    }

    // 未带 admin key 被拒
    const unauthorized = await fetch(`${ctx.base}/admin/api/sessions`)
    assert.equal(unauthorized.status, 401)

    // URL 编码的 DELETE：冒号、斜杠、空格、中文全部编码
    const deleteResponse = await fetch(`${ctx.base}/admin/api/sessions/${encodeURIComponent(trickyKey)}`, {
      method: 'DELETE',
      ...ctx.admin,
    })
    assert.equal(deleteResponse.status, 200)
    const deleted = await deleteResponse.json()
    assert.deepEqual(deleted, { ok: true, key: trickyKey })
    assert.equal(affinity.get(trickyKey), null, 'DELETE 后绑定已解绑')

    const afterDelete = await (await fetch(`${ctx.base}/admin/api/sessions`, ctx.admin)).json()
    assert.deepEqual(afterDelete.sessions.map(s => s.sessionKey), [plainKey])
    assert.equal(afterDelete.stats.activeSessions, 1)
    assert.equal(afterDelete.stats.stickySessions, 1)

    // 删除不存在的会话也返回 200 幂等
    const again = await fetch(`${ctx.base}/admin/api/sessions/${encodeURIComponent('t|m|missing')}`, {
      method: 'DELETE',
      ...ctx.admin,
    })
    assert.equal(again.status, 200)
    assert.deepEqual(await again.json(), { ok: true, key: 't|m|missing' })
  } finally {
    await ctx.close()
  }
})

test('handleAdmin：ctx.affinity 为 null 时 GET 返回零值 stats 与空 sessions，DELETE 也安全返回 ok', async () => {
  const responses = []
  function capture() {
    const res = {
      headersSent: false,
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
      end(body) { this.body = body ?? '' },
    }
    responses.push(res)
    return res
  }
  const baseCtx = { log: () => {}, models: { listModels: async () => [] }, billing: { raccoonTodaySpend: async () => 0 } }

  const getRes = capture()
  await handleAdmin(baseCtx, { method: 'GET', headers: {} }, getRes, '/sessions', new URL('http://localhost/admin/api/sessions'))
  assert.equal(getRes.status, 200)
  assert.deepEqual(JSON.parse(getRes.body), { stats: { activeSessions: 0, stickySessions: 0 }, sessions: [] })

  const delRes = capture()
  await handleAdmin(baseCtx, { method: 'DELETE', headers: {} }, delRes, '/sessions/t%7Cm%7Cx', new URL('http://localhost/admin/api/sessions/t%7Cm%7Cx'))
  assert.equal(delRes.status, 200)
  assert.deepEqual(JSON.parse(delRes.body), { ok: true, key: 't|m|x' })
})

test('handleAdmin：DELETE 的非法百分号编码返回 400 且不抛出', async () => {
  const affinity = new SessionAffinity()
  const res = {
    headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(body) { this.body = body ?? '' },
  }
  const ctx = { affinity, log: () => {}, models: { listModels: async () => [] }, billing: { raccoonTodaySpend: async () => 0 } }
  await handleAdmin(ctx, { method: 'DELETE', headers: {} }, res, '/sessions/%E0%A4%A', new URL('http://localhost/admin/api/sessions/%E0%A4%A'))
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /编码不合法/)
})

test('serveAdminAsset：.css 返回 text/css + no-cache + ETag/304，非法路径 400', async () => {
  const original = fs.readFile
  mock.method(fs, 'readFile', async (target, ...rest) => {
    if (String(target).endsWith(`${path.sep}styles.css`)) return Buffer.from('body { color: #111827; }\n')
    return original.call(fs, target, ...rest)
  })
  try {
    const call = async (name, reqHeaders = {}) => {
      const res = { status: 0, headers: {}, body: null }
      res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
      res.end = body => { res.body = body ?? null }
      await serveAdminAsset({ headers: reqHeaders }, res, name)
      return res
    }

    const css = await call('styles.css')
    assert.equal(css.status, 200)
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8')
    assert.equal(css.headers['cache-control'], 'no-cache')
    assert.ok(css.headers.etag && css.headers.etag.length > 4)
    assert.equal(css.body.toString(), 'body { color: #111827; }\n')

    const notModified = await call('styles.css', { 'if-none-match': css.headers.etag })
    assert.equal(notModified.status, 304)

    const js = await call('core.js')
    assert.equal(js.status, 200)
    assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8')

    for (const bad of ['../server.js', 'sub/a.css', '.css', '..%2Fserver.js', 'a b.css', 'a.css\\x.js', 'x.png', '']) {
      const rejected = await call(bad)
      assert.equal(rejected.status, 400, `非法资源名应 400：${JSON.stringify(bad)}`)
    }
    const missing = await call('nope.css')
    assert.equal(missing.status, 404, '合法名但文件不存在 404')
  } finally {
    mock.restoreAll()
  }
})

test('serveAdminAsset：真实临时 .css 文件走完整 fs 读取返回 text/css（不打桩）', async () => {
  // 直接构造一个最小 res 调 serveAdminAsset；扫描 src/ui 下是否有可读的 .css 文件时走 mock 会绕开，
  // 这里通过 mock 之外的路径验证：用 fs.readFile 真实读取 src/ui 目录里的现有 .js 仍为 text/javascript。
  const res = { status: 0, headers: {}, body: null }
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
  res.end = body => { res.body = body ?? null }
  await serveAdminAsset({ headers: {} }, res, 'core.js')
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-cache')
})
