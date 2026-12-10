/**
 * 定时任务与商汤签到的离线测试。
 *
 * 不碰网络：时区计算、判据、配置归一化都是纯函数。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { nextRunAt, normalizeSchedule, CheckinScheduler } from '../src/scheduler.js'
import { todayGrantOf, beijingDayKey } from '../src/claim.js'

// ── 时区与下次执行时刻 ──────────────────────────────────────

test('定时：北京时间日期键，与服务器时区无关', () => {
  // 2026-12-10T16:30:00Z = 北京时间 2026-12-11 00:30
  assert.equal(beijingDayKey(new Date('2026-12-10T16:30:00Z')), '2026-12-11')
  // 2026-12-10T15:59:59Z = 北京时间 2026-12-10 23:59:59
  assert.equal(beijingDayKey(new Date('2026-12-10T15:59:59Z')), '2026-12-10')
})

test('定时：下次执行时刻按北京时间算', () => {
  // 北京时间 2026-12-10 15:26 → 今天 09:00 已过 → 明天 09:00
  const now = Date.parse('2026-12-10T15:26:00+08:00')
  const next = nextRunAt(now, 9, 0)
  assert.equal(new Date(next).toISOString(), '2026-12-11T01:00:00.000Z', '北京 09:00 = UTC 01:00')

  // 北京时间 2026-12-10 03:00 → 今天 09:00 还没到 → 今天
  const early = Date.parse('2026-12-10T03:00:00+08:00')
  assert.equal(
    new Date(nextRunAt(early, 9, 0)).toISOString(),
    '2026-12-10T01:00:00.000Z',
  )
})

test('定时：跨日边界——北京时间 00:30 落在 UTC 的前一天', () => {
  const now = Date.parse('2026-12-10T15:00:00+08:00')
  const next = nextRunAt(now, 0, 30)
  // 北京 2026-12-11 00:30 = UTC 2026-12-10 16:30
  assert.equal(new Date(next).toISOString(), '2026-12-10T16:30:00.000Z')
})

test('定时：配置归一化，越界值回落默认而不是报错', () => {
  assert.deepEqual(normalizeSchedule({}), { enabled: false, hour: 9, minute: 0 })
  assert.deepEqual(
    normalizeSchedule({ enabled: true, hour: 8, minute: 30 }),
    { enabled: true, hour: 8, minute: 30 },
  )
  // 越界与非法值一律回落
  assert.deepEqual(normalizeSchedule({ hour: 99, minute: -1 }), { enabled: false, hour: 9, minute: 0 })
  assert.deepEqual(normalizeSchedule({ hour: 'abc' }), { enabled: false, hour: 9, minute: 0 })
  // enabled 只认严格的 true
  assert.equal(normalizeSchedule({ enabled: 'yes' }).enabled, false)
})

// ── 商汤「今天签过没」的判据 ────────────────────────────────

const TODAY = beijingDayKey()

test('商汤判据：当天 24:00 失效 = 未续期', () => {
  const r = todayGrantOf([{
    biz_type: 'daily_grant',
    points: 300,
    grant_at: `${TODAY}T00:00:05+08:00`,
    expire_at: `${TODAY}T23:59:59+08:00`,
  }])
  assert.equal(r.granted, true)
  assert.equal(r.extended, false, '有效期只到当天，说明还没续')
  assert.equal(r.points, 300)
})

test('商汤判据：有效期延到 7 天后 = 已续期', () => {
  const r = todayGrantOf([{
    biz_type: 'daily_grant',
    points: 300,
    grant_at: `${TODAY}T00:00:05+08:00`,
    expire_at: `${TODAY}T23:59:59+08:00`.replace(TODAY, addDays(TODAY, 7)),
  }])
  assert.equal(r.granted, true)
  assert.equal(r.extended, true, '有效期晚于今天 24:00，说明签过了')
})

test('商汤判据：昨天的 daily_grant 不算今天', () => {
  const yesterday = addDays(TODAY, -1)
  const r = todayGrantOf([{
    biz_type: 'daily_grant',
    points: 300,
    grant_at: `${yesterday}T00:00:05+08:00`,
    expire_at: `${TODAY}T23:59:59+08:00`,
  }])
  assert.equal(r.granted, false)
})

test('商汤判据：只有 reward_grant 时视为今天无发放', () => {
  const r = todayGrantOf([
    { biz_type: 'reward_grant', points: 3000, grant_at: `${TODAY}T13:41:53+08:00` },
  ])
  assert.equal(r.granted, false)
})

test('商汤判据：脏数据不抛异常', () => {
  assert.equal(todayGrantOf(null).granted, false)
  assert.equal(todayGrantOf([]).granted, false)
  assert.equal(todayGrantOf([null, 42, 'x']).granted, false)
  // grant_at 不是合法时间时跳过
  assert.equal(todayGrantOf([{ biz_type: 'daily_grant', grant_at: 'bad' }]).granted, false)
})

// ── 定时任务存储与执行 ──────────────────────────────────────

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'))
}

test('定时任务：配置落盘，重开实例仍能读到', async () => {
  const dir = tempDir()
  const first = new CheckinScheduler({ file: path.join(dir, 'schedule.json'), run: async () => [] })
  await first.configure({ enabled: true, hour: 7, minute: 15 })

  const second = new CheckinScheduler({ file: path.join(dir, 'schedule.json'), run: async () => [] })
  const state = await second.read()
  assert.equal(state.schedule.enabled, true)
  assert.equal(state.schedule.hour, 7)
  assert.equal(state.schedule.minute, 15)
})

test('定时任务：执行结果记入历史，最多留 30 条', async () => {
  const dir = tempDir()
  let calls = 0
  const scheduler = new CheckinScheduler({
    file: path.join(dir, 'schedule.json'),
    run: async () => {
      calls += 1
      return [{ id: 'a', provider: 'buddy', nickname: 'A', kind: 'claimed', credit: 100 }]
    },
  })

  for (let i = 0; i < 33; i += 1) {
    await scheduler.runNow('manual')
  }

  const state = await scheduler.read()
  assert.equal(calls, 33, '每次都执行了')
  assert.equal(state.history.length, 30, '历史截断到 30 条')
  assert.equal(state.history[0].trigger, 'manual')
  assert.equal(state.history[0].results[0].kind, 'claimed')
})

test('定时任务：执行体抛错时记为失败，不中断后续', async () => {
  const dir = tempDir()
  const scheduler = new CheckinScheduler({
    file: path.join(dir, 'schedule.json'),
    run: async () => { throw new Error('模拟上游挂了') },
  })

  const entry = await scheduler.runNow('scheduled')
  assert.equal(entry.ok, false)
  assert.ok(entry.error.includes('模拟上游挂了'))

  // 下一次仍能跑
  const again = await scheduler.runNow('manual')
  assert.equal(again.ok, false)
})

test('定时任务：未启用时 nextRunAt 为 null', async () => {
  const dir = tempDir()
  const scheduler = new CheckinScheduler({ file: path.join(dir, 'schedule.json') })
  assert.equal(await scheduler.nextRunAt(), null)

  await scheduler.configure({ enabled: true, hour: 9, minute: 0 })
  const next = await scheduler.nextRunAt()
  assert.ok(next > Date.now(), '启用后应给未来的时刻')
})

/** YYYY-MM-DD 加减天数 */
function addDays(dayKey, delta) {
  const d = new Date(`${dayKey}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}
