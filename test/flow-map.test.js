import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

// vendor 是浏览器 IIFE：在空 window 上下文里加载后取导出的映射函数做离线单测
function loadMapData() {
  const p = path.join(process.cwd(), 'src', 'vendor', 'works-flow-wall.js')
  const win = {}
  vm.runInNewContext(fs.readFileSync(p, 'utf8'), { window: win, document: {}, console })
  return win.GwWorksFlowWall.__mapData
}

// 2026-01-02T01:05:00Z == 上海 09:05
const TS = Date.UTC(2026, 0, 2, 1, 5, 0)

test('flow map: telemetry comes from usage.summary', () => {
  const map = loadMapData()
  const out = map({
    accounts: [{ nickname: 'acct-a', models: ['sn-deepseek'] }],
    events: [{ id: 7, ts: TS, ok: true, client: 'cli', account: 'acct-a', model: 'sn-deepseek', ms: 120 }],
    usage: { summary: { requests: 4562, ok: 4514, failed: 48, credit: 859.9 }, groups: [] },
  })
  assert.deepEqual({ ...out.telemetry }, { deliv: 4514, silk: 859.9, knots: 4562 })
})

test('flow map: model names come from usage group keys', () => {
  const map = loadMapData()
  const out = map({
    accounts: [{ nickname: 'acct-a', models: ['account-model'] }],
    events: [],
    usage: { summary: null, groups: [{ key: 'sn-deepseek-v4-1-flash-1017' }, { key: 'kimi-k2' }] },
  })
  assert.deepEqual(Array.from(out.agents, a => a.role), ['sn-deepseek-…', 'kimi-k2'])
  assert.equal(out.agents.length, 2)
})

test('flow map: delivery time is derived from ts in Asia/Shanghai', () => {
  const map = loadMapData()
  const out = map({ events: [{ id: 9, ts: TS, ok: true, client: 'cli', account: 'acct-a', model: 'm1', ms: 88 }] })
  assert.equal(out.delivery.list[0].t, '09:05')
  assert.equal(out.delivery.list[0].d, '88ms')
  assert.match(out.delivery.list[0].title, /cli → acct-a · m1/)
  assert.equal(out.events[0].time, '09:05')
})

test('flow map: empty data still yields a renderable job', () => {
  const map = loadMapData()
  const out = map({})
  assert.deepEqual({ ...out.telemetry }, { deliv: 0, silk: 0, knots: 0 })
  assert.ok(out.jobs.length >= 1)
  assert.ok(out.jobs[0].secs.length >= 1)
  assert.equal(out.agents[0].role, '暂无数据')
  assert.equal(out.delivery.list.length, 0)
})

test('flow map: events are capped at 200 rows', () => {
  const map = loadMapData()
  const events = Array.from({ length: 260 }, (_, i) => ({ id: i + 1, ts: TS, ok: true }))
  const out = map({ events })
  assert.equal(out.events.length, 200)
})

test('flow wall no longer claims to show sample data', () => {
  const p = path.join(process.cwd(), 'src', 'vendor', 'works-flow-wall.js')
  assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /示例数据/)
})

test('flow wall telemetry is not mutated by the animation loop', () => {
  const p = path.join(process.cwd(), 'src', 'vendor', 'works-flow-wall.js')
  const s = fs.readFileSync(p, 'utf8')
  assert.doesNotMatch(s, /TEL\.silk\s*\+=/)
  assert.doesNotMatch(s, /TEL\.deliv\s*=\s*Math\.max/)
})
