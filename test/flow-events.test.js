/**
 * 流转大屏事件端点的离线单测：id 游标、limit 夹取、truncated、失败计数、lag。
 * 不碰网络、不需要真实账号。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openUsageDb, closeUsageDb, recordUsage, flowEvents } from '../src/usage.js'

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-flow-'))
  const file = path.join(dir, 'usage.db')
  return { db: openUsageDb(file), dir, file }
}

function seed(db, now) {
  recordUsage(db, {
    ts: now - 600_000, rid: 'r1', tenantId: 't', client: 'codex', provider: 'buddy',
    model: 'm1', account: 'a1', ok: true, status: 200, ms: 12,
  })
  recordUsage(db, {
    ts: now - 120_000, rid: 'r2', tenantId: 't', client: 'claude', provider: 'raccoon',
    model: 'm2', account: 'a2', ok: false, status: 429, ms: 30, errorKind: 'rate_limit',
  })
  recordUsage(db, {
    ts: now - 1_000, rid: 'r3', tenantId: 't', client: 'codex', provider: 'buddy',
    model: 'm1', account: 'a1', ok: true, status: 200, ms: 8,
  })
}

test('flowEvents 按 id 升序增量返回，不重复已消费事件', () => {
  const { db } = freshDb()
  const now = Date.now()
  seed(db, now)

  const first = flowEvents(db, { cursor: 0, limit: 2, now })
  assert.deepEqual(first.rows.map(r => r.id), [1, 2])
  assert.equal(first.nextCursor, 2)
  assert.equal(first.latestId, 3)
  assert.equal(first.truncated, true)
  assert.equal(first.failedCount, 1)
  assert.equal(first.errorCount, 0, '成功响应不应带查询错误数')

  const second = flowEvents(db, { cursor: first.nextCursor, limit: 2, now })
  assert.deepEqual(second.rows.map(r => r.id), [3])
  assert.equal(second.truncated, false)
  assert.equal(second.failedCount, 0)
  assert.equal(second.nextCursor, 3)

  const empty = flowEvents(db, { cursor: second.nextCursor, limit: 2, now })
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.nextCursor, 3)
  assert.equal(empty.latestId, 3)
  assert.equal(empty.failedCount, 0)

  closeUsageDb(db)
})

test('flowEvents 夹取 limit，字段形状含 client/provider/model/account', () => {
  const { db } = freshDb()
  const now = Date.now()
  seed(db, now)

  const huge = flowEvents(db, { cursor: 0, limit: 9999, now })
  assert.equal(huge.rows.length, 3)
  assert.equal(huge.truncated, false)

  const capped = flowEvents(db, { cursor: 0, limit: 0, now })
  assert.equal(capped.rows.length, 1, 'limit=0 应回落到 1 而不是返回空')

  const row = huge.rows[1]
  assert.equal(row.client, 'claude')
  assert.equal(row.provider, 'raccoon')
  assert.equal(row.model, 'm2')
  assert.equal(row.account, 'a2')
  assert.equal(row.ok, false)
  assert.equal(row.errorKind, 'rate_limit')
  assert.equal(row.stream, false)
  assert.equal(typeof row.credit, 'number')

  closeUsageDb(db)
})

test('flowEvents 返回服务端 lag 与成功时刻，不用前端时钟', () => {
  const { db } = freshDb()
  const now = Date.parse('2026-12-11T10:00:00+08:00')
  seed(db, now)

  const result = flowEvents(db, { cursor: 0, limit: 50, now })
  assert.equal(result.lagMs, 1000)
  assert.equal(result.lastSuccessAt, new Date(now).toISOString())

  const emptyDb = freshDb()
  const empty = flowEvents(emptyDb.db, { cursor: 0, limit: 50, now })
  assert.equal(empty.lagMs, null)
  assert.equal(empty.latestId, 0)
  closeUsageDb(emptyDb.db)
  closeUsageDb(db)
})

test('flowEvents cursor=latest 只取游标，不回放历史行', () => {
  const { db } = freshDb()
  const now = Date.now()
  seed(db, now)

  const boot = flowEvents(db, { cursor: 'latest', limit: 50, now })
  assert.deepEqual(boot.rows, [], 'bootstrap 不返回历史行')
  assert.equal(boot.latestId, 3)
  assert.equal(boot.nextCursor, 3)
  assert.equal(boot.lagMs, 1000)

  // 补一条新记录后，用 bootstrap 的游标应只拿到新行
  recordUsage(db, {
    ts: now, rid: 'r4', tenantId: 't', client: 'codex', provider: 'buddy',
    model: 'm1', account: 'a1', ok: true, status: 200, ms: 5,
  })
  const next = flowEvents(db, { cursor: boot.nextCursor, limit: 50, now })
  assert.deepEqual(next.rows.map(r => r.id), [4])
  closeUsageDb(db)
})
