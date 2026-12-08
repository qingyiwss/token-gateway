/**
 * 多租户与用量的离线单测。
 *
 * 不碰网络、不需要真实账号——只测「准入判断」与「记账」这两件容易被改坏的事。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  openUsageDb, closeUsageDb, recordUsage, getTenantSpend, queryUsage,
  latencyPercentiles, listRecent, pruneUsage, maybePrune, usageStats,
  shanghaiDay, nextDayStartMs, nextMonthStartMs, hashKey, generateKey,
} from '../src/usage.js'
import {
  ensureDefaultTenant, createTenant, getTenant, listTenants, rotateKey, deleteTenant,
  resolveByKey, checkModelAllowed, checkQuota, setTenantEnabled, updateTenant,
  TenantError, DEFAULT_TENANT_ID,
} from '../src/tenant.js'

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-usage-'))
  const file = path.join(dir, 'usage.db')
  return { db: openUsageDb(file), dir, file }
}

test('上海时区的日与月按业务日切分，不是 UTC', () => {
  // 北京时间 2026-12-09 00:30 → UTC 还是 12-08 16:30。
  // 若用 UTC 分日，这次调用会被记到前一天，配额就会晚 8 小时才重置。
  const beijingEarlyMorning = new Date('2026-12-08T16:30:00.000Z')
  assert.equal(shanghaiDay(beijingEarlyMorning), '2026-12-09')
  assert.equal(shanghaiDay(new Date('2026-12-08T15:59:00.000Z')), '2026-12-08')
})

test('配额重置时刻是次日/次月零点（+08:00）', () => {
  const now = Date.parse('2026-12-08T10:00:00+08:00')
  assert.equal(new Date(nextDayStartMs(now)).toISOString(), '2026-12-08T16:00:00.000Z')
  // 12 月 → 次年 1 月
  assert.equal(new Date(nextMonthStartMs(now)).toISOString(), '2026-12-31T16:00:00.000Z')
})

test('生成的 key 与现有 accessKey 同形：43 字符 base64url', () => {
  for (let i = 0; i < 20; i += 1) {
    const key = generateKey()
    assert.equal(key.length, 43)
    assert.match(key, /^[A-Za-z0-9_-]+$/)
  }
})

test('key 只存 hash，租户视图不含明文也不含 hash', () => {
  const { db } = freshDb()
  const created = createTenant(db, { id: 'a', name: 'A' })
  const view = JSON.stringify(listTenants(db))
  assert.equal(view.includes(created.key), false, '不得含明文 key')
  assert.equal(view.includes(hashKey(created.key)), false, '不得含 key hash')
  closeUsageDb(db)
})

test('默认租户用现有 accessKey，旧 key 继续可用', () => {
  const { db } = freshDb()
  const OLD = 'legacy-access-key-abc'
  const seeded = ensureDefaultTenant(db, OLD)
  assert.equal(seeded.created, true)
  assert.equal(resolveByKey(db, OLD)?.id, DEFAULT_TENANT_ID)

  // 重复调用不应再建一次
  assert.equal(ensureDefaultTenant(db, 'other').created, false)
  closeUsageDb(db)
})

test('默认租户不可删除（删了旧 key 立刻失效）', () => {
  const { db } = freshDb()
  ensureDefaultTenant(db, 'k')
  assert.throws(() => deleteTenant(db, DEFAULT_TENANT_ID), /不能删除/)
  closeUsageDb(db)
})

test('白名单：空表示不限，非空则严格匹配', () => {
  const { db } = freshDb()
  ensureDefaultTenant(db, 'k')
  const open = getTenant(db, DEFAULT_TENANT_ID)
  assert.equal(checkModelAllowed(open, '任意模型'), true, '白名单 null 应放行')

  const created = createTenant(db, { id: 'r', allowedModels: ['auto', 'glm-5.4'] })
  assert.equal(checkModelAllowed(created.tenant, 'auto'), true)
  assert.equal(checkModelAllowed(created.tenant, 'kimi-k3-1'), false)
  closeUsageDb(db)
})

test('配额：日配额用尽返回 quota_exceeded 且带 resetAt', () => {
  const { db } = freshDb()
  const created = createTenant(db, { id: 'q', dailyCredit: 1 })
  const now = Date.now()
  recordUsage(db, {
    ts: now, rid: 'r1', tenantId: 'q', model: 'auto', account: 'a',
    ok: true, status: 200, ms: 10, credit: 1.5,
  })
  const result = checkQuota(db, getTenant(db, 'q'), now)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'quota_exceeded')
  assert.equal(result.scope, 'daily')
  assert.ok(result.resetAt > now, '必须给未来的重置时刻')
  closeUsageDb(db)
})

test('配额：被拒的请求不计入 credit（不消耗额度）', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'x' })
  const now = Date.now()
  // 白名单/配额拒绝：ok=false 且 credit=0
  recordUsage(db, {
    ts: now, rid: 'r1', tenantId: 'x', model: 'm', account: '-',
    ok: false, status: 403, ms: 1, credit: 0, errorKind: 'model_not_allowed',
  })
  const spend = getTenantSpend(db, 'x', now)
  assert.equal(spend.todayCredit, 0, '被拒请求不该消耗额度')
  assert.equal(spend.todayRequests, 1, '但仍应计入请求数（便于发现越权尝试）')
  closeUsageDb(db)
})

test('停用租户单独一类，不与配额混用', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'd' })
  setTenantEnabled(db, 'd', false)
  const result = checkQuota(db, getTenant(db, 'd'), Date.now())
  assert.equal(result.ok, false)
  assert.equal(result.code, 'tenant_disabled')
  closeUsageDb(db)
})

test('轮换 key 后旧 key 立刻失效', () => {
  const { db } = freshDb()
  const created = createTenant(db, { id: 'r' })
  assert.equal(resolveByKey(db, created.key)?.id, 'r')
  const rotated = rotateKey(db, 'r')
  assert.equal(resolveByKey(db, created.key), null, '旧 key 应失效')
  assert.equal(resolveByKey(db, rotated.key)?.id, 'r')
  closeUsageDb(db)
})

test('未知 key 返回 null（调用方据此回 401，且不记 usage）', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'k' })
  assert.equal(resolveByKey(db, 'nope'), null)
  assert.equal(resolveByKey(db, ''), null)
  assert.equal(resolveByKey(db, null), null)
  closeUsageDb(db)
})

test('聚合查询：按租户分组统计正确', () => {
  const { db } = freshDb()
  const now = Date.now()
  for (let i = 0; i < 6; i += 1) {
    recordUsage(db, {
      ts: now, rid: `r${i}`, tenantId: i < 4 ? 'a' : 'b', model: 'auto',
      account: 'acc', ok: i % 2 === 0, status: i % 2 === 0 ? 200 : 429,
      ms: 100 + i, credit: 0.1, errorKind: i % 2 === 0 ? null : 'rate_limited',
    })
  }
  const result = queryUsage(db, { groupBy: 'tenant' })
  assert.equal(result.summary.requests, 6)
  assert.equal(result.summary.failed, 3)
  const byKey = Object.fromEntries(result.groups.map(g => [g.key, g]))
  assert.equal(byKey.a.requests, 4)
  assert.equal(byKey.b.requests, 2)
  closeUsageDb(db)
})

test('聚合：不接受调用方直接传列名（防注入）', () => {
  const { db } = freshDb()
  recordUsage(db, { rid: 'r', tenantId: 'a', model: 'm', account: 'acc', ok: true, status: 200, ms: 1 })
  // 未知 groupBy 退化为「只给汇总，不分组」，而不是把字符串拼进 SQL
  const result = queryUsage(db, { groupBy: 'id; DROP TABLE usage; --' })
  assert.deepEqual(result.groups, [])
  assert.equal(result.summary.requests, 1, '表还在，数据还在')
  closeUsageDb(db)
})

test('延迟分位只统计成功请求', () => {
  const { db } = freshDb()
  const now = Date.now()
  for (let i = 1; i <= 100; i += 1) {
    recordUsage(db, {
      ts: now, rid: `r${i}`, tenantId: 'a', model: 'm', account: 'acc',
      ok: true, status: 200, ms: i,
    })
  }
  const p = latencyPercentiles(db, {})
  assert.equal(p.count, 100)
  assert.equal(p.p50, 51)
  assert.equal(p.p95, 96)
  assert.ok(p.p99 >= 99)
  closeUsageDb(db)
})

test('淘汰：超过上限删最旧的，留 10% 余量摊薄清理开销', () => {
  const { db } = freshDb()
  const now = Date.now()
  for (let i = 0; i < 100; i += 1) {
    recordUsage(db, { ts: now + i, rid: `r${i}`, tenantId: 'a', model: 'm', account: 'acc', ok: true, status: 200, ms: 1 })
  }
  const result = pruneUsage(db, 50)
  assert.ok(result.pruned > 0)
  assert.ok(result.remaining <= 50, `应删到上限内，实际 ${result.remaining}`)
  assert.ok(result.remaining >= 45, '应留约 10% 余量，不是精确删到上限')
  closeUsageDb(db)
})

test('最近明细按 id 倒序，游标可翻页', () => {
  const { db } = freshDb()
  const now = Date.now()
  for (let i = 0; i < 10; i += 1) {
    recordUsage(db, { ts: now, rid: `r${i}`, tenantId: 'a', model: 'm', account: 'acc', ok: true, status: 200, ms: 1 })
  }
  const page1 = listRecent(db, { limit: 4 })
  assert.equal(page1.length, 4)
  assert.equal(page1[0].rid, 'r9', '最新在前')
  const page2 = listRecent(db, { limit: 4, beforeId: page1[3].id })
  assert.equal(page2[0].rid, 'r5')
  assert.equal(page1.filter(r => page2.some(x => x.id === r.id)).length, 0, '两页不应重叠')
  closeUsageDb(db)
})

test('租户 id 校验：只允许小写字母数字下划线连字符', () => {
  const { db } = freshDb()
  assert.throws(() => createTenant(db, { id: 'Bad ID' }), TenantError)
  assert.throws(() => createTenant(db, { id: '' }), TenantError)
  assert.throws(() => createTenant(db, { id: 'a'.repeat(65) }), TenantError)
  assert.doesNotThrow(() => createTenant(db, { id: 'ok-id_1' }))
  closeUsageDb(db)
})

test('重复创建租户被拒（409）', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'dup' })
  assert.throws(() => createTenant(db, { id: 'dup' }), /已存在/)
  closeUsageDb(db)
})

test('updateTenant 可改配额与白名单', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'u' })
  const updated = updateTenant(db, 'u', { dailyCredit: 10, allowedModels: ['auto'] })
  assert.equal(updated.dailyCredit, 10)
  assert.deepEqual(updated.allowedModels, ['auto'])
  // 置空表示不限
  const cleared = updateTenant(db, 'u', { allowedModels: [] })
  assert.equal(cleared.allowedModels, null)
  closeUsageDb(db)
})

test('usage 统计包含行数与时间范围', () => {
  const { db } = freshDb()
  const now = Date.now()
  recordUsage(db, { ts: now, rid: 'a', tenantId: 't', model: 'm', account: 'x', ok: true, status: 200, ms: 1 })
  recordUsage(db, { ts: now + 1000, rid: 'b', tenantId: 't', model: 'm', account: 'x', ok: true, status: 200, ms: 1 })
  const stats = usageStats(db)
  assert.equal(stats.rows, 2)
  assert.equal(stats.oldestAt, now)
  assert.equal(stats.newestAt, now + 1000)
  closeUsageDb(db)
})

test('淘汰不得挂在每个请求上：maybePrune 每 500 次才 COUNT 一次', () => {
  // 实测缺陷：500 万行下 COUNT(*) 平均 58.8ms，且是同步执行。
  // 若每请求都调，等于每个请求白付 58.8ms 的事件循环阻塞。
  const { db } = freshDb()
  let counts = 0
  for (let i = 0; i < 1200; i += 1) {
    recordUsage(db, { rid: `r${i}`, tenantId: 't', model: 'm', account: 'a', ok: true, status: 200, ms: 1 })
    const result = maybePrune(db, 5_000_000)
    if (!result.skipped) counts += 1
  }
  assert.ok(counts <= 3, `1200 次写入应只检查约 2 次，实际 ${counts} 次`)
  assert.ok(counts >= 1, '也不能完全不检查，否则永不淘汰')
  closeUsageDb(db)
})

test('删除租户必须清掉它的用量，否则重建会继承旧额度', () => {
  // 实测缺陷：删掉用过 0.8 credit 的租户，同 id 重建后立刻显示已用 0.8。
  const { db } = freshDb()
  createTenant(db, { id: 'gone', dailyCredit: 1 })
  recordUsage(db, {
    rid: 'r1', tenantId: 'gone', model: 'm', account: 'a', ok: true, status: 200, ms: 1, credit: 0.8,
  })
  assert.equal(getTenantSpend(db, 'gone').todayCredit, 0.8)

  deleteTenant(db, 'gone')
  const recreated = createTenant(db, { id: 'gone', dailyCredit: 1 })

  const spend = getTenantSpend(db, 'gone')
  assert.equal(spend.todayCredit, 0, '新租户不应继承旧用量')
  assert.equal(spend.monthCredit, 0)
  assert.equal(checkQuota(db, recreated.tenant, Date.now()).ok, true, '配额应从头开始')
  closeUsageDb(db)
})

test('导出的时间范围过滤生效（不能静默忽略 from/to）', () => {
  const { db } = freshDb()
  const base = Date.parse('2026-12-01T00:00:00+08:00')
  for (let i = 0; i < 5; i += 1) {
    recordUsage(db, {
      ts: base + i * 86400000, rid: `r${i}`, tenantId: 't', model: 'm', account: 'a',
      ok: true, status: 200, ms: 1,
    })
  }
  const narrow = listRecent(db, { limit: 100, filter: { from: base + 86400000, to: base + 2 * 86400000 } })
  assert.ok(narrow.length <= 2, `范围过滤应生效，实际 ${narrow.length} 行`)
  closeUsageDb(db)
})