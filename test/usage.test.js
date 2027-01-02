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
  todayCreditsByAccount, latestQuotaSnapshot,
  todayAccountKey,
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

test('用量按渠道过滤：只统计指定 provider', () => {
  const { db } = freshDb()
  const now = Date.now()
  recordUsage(db, { ts: now, rid: 'a1', tenantId: 't', provider: 'buddy', model: 'auto', account: 'x', ok: true, status: 200, ms: 1, promptTokens: 10, completionTokens: 5 })
  recordUsage(db, { ts: now, rid: 'a2', tenantId: 't', provider: 'sensenova', model: 'deepseek-flash', account: 'y', ok: true, status: 200, ms: 1, promptTokens: 100, completionTokens: 50 })
  recordUsage(db, { ts: now, rid: 'a3', tenantId: 't', provider: 'sensenova', model: 'glm-5.3', account: 'y', ok: true, status: 200, ms: 1, promptTokens: 200, completionTokens: 100 })

  const only = queryUsage(db, { provider: 'sensenova' })
  assert.equal(only.summary.requests, 2)
  assert.equal(only.summary.promptTokens, 300)
  assert.equal(only.summary.completionTokens, 150)

  const grouped = queryUsage(db, { provider: 'sensenova', groupBy: 'model' })
  assert.equal(grouped.groups.length, 2)
  const byKey = Object.fromEntries(grouped.groups.map(g => [g.key, g]))
  assert.equal(byKey['deepseek-flash'].promptTokens, 100)
  // 分组汇总也要带 token 与缓存命中（面板 KPI/百分比直接从 summary 取）
  assert.equal(grouped.summary.promptTokens, 300)
  assert.equal(grouped.summary.completionTokens, 150)
  assert.equal(grouped.summary.cacheHitTokens, 0)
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
  // 扁平数组写入后会被归一成按渠道分组的结构（'*' 表示对所有渠道生效）。
  // 这是 v1.6 起的契约：白名单按渠道分组，旧格式在读取时仍兼容。
  assert.deepEqual(updated.allowedModels, { '*': ['auto'] })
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
// ── 双口径配额（v2）────────────────────────────────────────

test('迁移：v1 老库升级后回填 tokens，且留备份', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mig-'))
  const file = path.join(dir, 'usage.db')

  // 手工造 v1 库（没有 token 列）
  const { DatabaseSync } = await import('node:sqlite')
  const raw = new DatabaseSync(file)
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tenant (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1, daily_credit REAL, monthly_credit REAL,
      allowed_models TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER);
    CREATE TABLE usage (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, rid TEXT NOT NULL,
      tenant_id TEXT NOT NULL, client TEXT NOT NULL DEFAULT 'unknown', model TEXT NOT NULL,
      account TEXT NOT NULL, stream INTEGER NOT NULL, ok INTEGER NOT NULL, status INTEGER NOT NULL,
      ms INTEGER NOT NULL, prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0, cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0, error_kind TEXT);
    CREATE TABLE tenant_day (tenant_id TEXT NOT NULL, day TEXT NOT NULL,
      credit REAL NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, day));
    INSERT INTO meta VALUES ('schema_version','1');
  `)
  const now = Date.now()
  const ins = raw.prepare(`INSERT INTO usage
    (ts,rid,tenant_id,client,model,account,stream,ok,status,ms,prompt_tokens,completion_tokens,credit)
    VALUES (?,?,?,?,?,?,1,1,200,100,?,?,?)`)
  for (let i = 0; i < 10; i += 1) ins.run(now, `r${i}`, 'old', 'c', 'm', 'a', 1000, 500, 0)
  raw.close()

  const db = openUsageDb(file)
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '6', 'v1 应一路升到最新版')
  assert.ok(fs.existsSync(`${file}.bak-v1`), '升级前应留备份')
  // 10 条 × (1000+500) = 15000
  assert.equal(getTenantSpend(db, 'old').todayTokens, 15000, '必须回填历史 tokens')
  closeUsageDb(db)
})

test('迁移幂等：对已是最新版的库再开一次不出错', () => {
  const { db, file } = freshDb()
  closeUsageDb(db)
  const again = openUsageDb(file)
  assert.equal(again.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '6')
  closeUsageDb(again)
})

test('token 配额能拦住免费模型（credit 恒 0 也不漏）', () => {
  // 线上实测：191 条记录里 184 条 credit=0 但消耗大量 token。
  // 只按 credit 记账的话，这类用量完全不受约束。
  const { db } = freshDb()
  const created = createTenant(db, { id: 'free', dailyTokens: 5000 })
  assert.equal(checkQuota(db, created.tenant, Date.now()).ok, true)

  for (let i = 0; i < 5; i += 1) {
    recordUsage(db, {
      rid: `f${i}`, tenantId: 'free', model: 'hy4flash-free', account: 'a',
      ok: true, status: 200, ms: 100, promptTokens: 1000, completionTokens: 500, credit: 0,
    })
  }
  const result = checkQuota(db, created.tenant, Date.now())
  assert.equal(result.ok, false)
  assert.equal(result.code, 'token_quota_exceeded', '超 token 应单独报这个 code')
  assert.equal(result.metric, 'tokens')
  assert.equal(result.used, 7500)
  assert.equal(result.limit, 5000)
  assert.ok(result.resetAt > Date.now(), '必须给重置时刻')
  closeUsageDb(db)
})

test('只设 credit 时 token 不限；只设 tokens 时 credit 不限', () => {
  const { db } = freshDb()
  const creditOnly = createTenant(db, { id: 'coin', dailyCredit: 1 })
  assert.equal(creditOnly.tenant.dailyTokens, null)
  recordUsage(db, {
    rid: 'c1', tenantId: 'coin', model: 'm', account: 'a',
    ok: true, status: 200, ms: 1, promptTokens: 9_000_000, completionTokens: 1, credit: 0.1,
  })
  assert.equal(checkQuota(db, creditOnly.tenant, Date.now()).ok, true, 'token 不应生效')

  const tokenOnly = createTenant(db, { id: 'tok', dailyTokens: 100 })
  assert.equal(tokenOnly.tenant.dailyCredit, null)
  recordUsage(db, {
    rid: 't1', tenantId: 'tok', model: 'm', account: 'a',
    ok: true, status: 200, ms: 1, promptTokens: 200, completionTokens: 0, credit: 999,
  })
  assert.equal(checkQuota(db, tokenOnly.tenant, Date.now()).code, 'token_quota_exceeded')
  closeUsageDb(db)
})

test('两项都超时优先报 credit（钱比量重要）', () => {
  const { db } = freshDb()
  const created = createTenant(db, { id: 'both', dailyCredit: 1, dailyTokens: 100 })
  recordUsage(db, {
    rid: 'b1', tenantId: 'both', model: 'm', account: 'a',
    ok: true, status: 200, ms: 1, promptTokens: 500, completionTokens: 0, credit: 5,
  })
  const result = checkQuota(db, created.tenant, Date.now())
  assert.equal(result.code, 'quota_exceeded', 'credit 应优先')
  assert.equal(result.metric, 'credit')
  closeUsageDb(db)
})

test('token 口径 = prompt + completion，不含缓存命中', () => {
  const { db } = freshDb()
  createTenant(db, { id: 'metro' })
  recordUsage(db, {
    rid: 'r1', tenantId: 'metro', model: 'm', account: 'a',
    ok: true, status: 200, ms: 1,
    promptTokens: 100, completionTokens: 50, cacheHitTokens: 9999, credit: 1,
  })
  // 缓存命中的 token 已含在 prompt_tokens 里，再加会重复计
  assert.equal(getTenantSpend(db, 'metro').todayTokens, 150, '不应把 cache_hit 再加一遍')
  closeUsageDb(db)
})

test('非法配额被拒绝，不静默存 NaN', () => {
  const { db } = freshDb()
  const created = createTenant(db, { id: 'v' })
  assert.throws(() => updateTenant(db, 'v', { dailyCredit: -5 }), /非负数/)
  assert.throws(() => updateTenant(db, 'v', { dailyTokens: 'abc' }), /非负数/)
  // 合法值仍可设
  assert.equal(updateTenant(db, 'v', { dailyTokens: 1000 }).dailyTokens, 1000)
  // null 表示不限
  assert.equal(updateTenant(db, 'v', { dailyTokens: null }).dailyTokens, null)
  closeUsageDb(db)
})
// ── 额度快照与账号维度消耗（v3）────────────────────────────

test('迁移到 v3：usage 加 provider 与 quota 三列', () => {
  const { db } = freshDb()
  const cols = db.prepare('PRAGMA table_info(usage)').all().map(r => r.name)
  for (const col of ['provider', 'quota_model', 'quota_percent', 'quota_reset_at']) {
    assert.ok(cols.includes(col), `usage 应有 ${col} 列`)
  }
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '6')
  closeUsageDb(db)
})

test('provider 默认 buddy，可为未来渠道指定', () => {
  const { db } = freshDb()
  recordUsage(db, { rid: 'r1', tenantId: 't', model: 'm', account: 'a', ok: true, status: 200, ms: 1 })
  recordUsage(db, { rid: 'r2', tenantId: 't', model: 'm', account: 'a', provider: 'sensenova', ok: true, status: 200, ms: 1 })
  const rows = listRecent(db, { limit: 5 })
  assert.equal(rows[0].provider, 'sensenova')
  assert.equal(rows[1].provider, 'buddy', '未指定时应默认 buddy')
  closeUsageDb(db)
})

test('quota 快照入库但不影响配额计算', () => {
  const { db } = freshDb()
  const now = Date.now()
  recordUsage(db, {
    rid: 'r1', tenantId: 't', model: 'hy4flash-free', account: 'a',
    ok: true, status: 200, ms: 1, promptTokens: 100, completionTokens: 50, credit: 0,
    quotaModel: 'hy4flash-free', quotaPercent: 58, quotaResetAt: now + 3600000,
  })
  const snap = latestQuotaSnapshot(db, 'a')
  assert.equal(snap.model, 'hy4flash-free')
  assert.equal(snap.percent, 58)
  assert.ok(snap.resetAt > now)
  // 快照不参与配额：credit 仍为 0
  assert.equal(getTenantSpend(db, 't').todayCredit, 0)
  closeUsageDb(db)
})

test('今日按账号聚合：区分 credit 与 token 消耗', () => {
  const { db } = freshDb()
  const now = Date.now()
  // 账号 A 花 credit，账号 B 只花 token（免费模型）
  recordUsage(db, {
    rid: 'r1', tenantId: 't', model: 'paid', account: 'A',
    ok: true, status: 200, ms: 1, promptTokens: 100, completionTokens: 50, credit: 0.42,
  })
  recordUsage(db, {
    rid: 'r2', tenantId: 't', model: 'free', account: 'B',
    ok: true, status: 200, ms: 1, promptTokens: 1000, completionTokens: 500, credit: 0,
  })
  const { byAccount } = todayCreditsByAccount(db, now)
  const keyA = todayAccountKey('buddy', 'A')
  const keyB = todayAccountKey('buddy', 'B')
  assert.equal(byAccount.get(keyA).credit, 0.42)
  assert.equal(byAccount.get(keyA).tokens, 150)
  assert.equal(byAccount.get(keyB).credit, 0)
  assert.equal(byAccount.get(keyB).tokens, 1500, '免费模型的 token 也要记')
  closeUsageDb(db)
})

test('今日按账号聚合：同昵称不同渠道必须分开', () => {
  const { db } = freshDb()
  const now = Date.now()
  const a = todayAccountKey('buddy', 'same')
  const b = todayAccountKey('raccoon', 'same')
  recordUsage(db, {
    rid: 'r1', tenantId: 't', model: 'm', account: 'same', provider: 'buddy',
    ok: true, status: 200, ms: 1, credit: 2,
  })
  recordUsage(db, {
    rid: 'r2', tenantId: 't', model: 'm', account: 'same', provider: 'raccoon',
    ok: true, status: 200, ms: 1, credit: 5,
  })
  const { byAccount } = todayCreditsByAccount(db, now)
  assert.equal(byAccount.get(a).credit, 2)
  assert.equal(byAccount.get(b).credit, 5)
  assert.notEqual(a, b)
  closeUsageDb(db)
})

test('额度快照只取非空记录，全空时返回 null', () => {
  const { db } = freshDb()
  recordUsage(db, { rid: 'r1', tenantId: 't', model: 'm', account: 'x', ok: true, status: 200, ms: 1, credit: 1 })
  assert.equal(latestQuotaSnapshot(db, 'x'), null, '没有 quota 时应返回 null')
  closeUsageDb(db)
})
