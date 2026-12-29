/**
 * 037 统一签到执行器的离线测试。
 *
 * 不碰网络：上游用全局 fetch 打桩，账号池/熔断状态用内存实现，
 * 时钟与延迟全部注入。这里测的是「什么条件下跑、跑完怎么记账」，
 * 上游协议的解析由 claim.test.js / scheduler.test.js 覆盖。
 *
 * 关键不变量：
 * - 08:00 前自动触发不跑、不写状态（不能污染 attempts，否则当天就作废了）；
 * - 渠道熔断 / 账号风控 / 当日已出结果 / 次数用尽 / 间隔未到 都不该打上游；
 * - 每次真正执行前先记 attempts（进程中途被杀也留痕）；
 * - 手动 force 可绕过次数与间隔限制。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { runCheckin, CHECKIN_DEFAULTS } from '../src/checkin/runner.js'
import { beijingDayKey, todayGrantOf } from '../src/claim/raccoon.js'
import { registerProvider } from '../src/providers/registry.js'
import { buddyProvider } from '../src/providers/buddy.js'

// runner 的 buddy 分支走注册表取产品配置。注册一次即可（本文件独立进程）。
registerProvider(buddyProvider)

const NOW = Date.parse('2026-12-28T09:30:00+08:00')
const EARLY = Date.parse('2026-12-28T07:59:00+08:00')
const TODAY = beijingDayKey(new Date(NOW))

/** 内存版账号池：read 给深拷贝，mutate 把回调结果写回。 */
function memoryStore(initial) {
  let accounts = structuredClone(initial)
  return {
    get accounts() { return accounts },
    async read() { return { accounts: structuredClone(accounts), version: 1 } },
    async mutate(fn) {
      const draft = { accounts: structuredClone(accounts), version: 1 }
      const next = await fn(draft)
      if (next !== undefined) accounts = structuredClone(next.accounts)
      return { accounts: structuredClone(accounts), version: 1 }
    },
  }
}

/** 内存版渠道熔断状态。list() 的语义：返回的都是当前不可用的渠道。 */
function memoryChannels(tripped) {
  return { async list() { return tripped.map(id => ({ id, disabled: true, until: 0 })) } }
}

function buddyAccount(id = 'b1', extra = {}) {
  return {
    id,
    nickname: id,
    provider: 'buddy',
    enabled: true,
    credential: { access_token: 'tok' },
    restrictedUntil: 0,
    checkin: null,
    ...extra,
  }
}

function raccoonAccount(id = 'r1', extra = {}) {
  return {
    id,
    nickname: id,
    provider: 'raccoon',
    enabled: true,
    credential: { access_token: 'tok' },
    restrictedUntil: 0,
    checkin: null,
    ...extra,
  }
}

const BUDDY_CLAIM_BODY = { code: 0, data: { credit: 100, streak_days: 3, is_streak_day: false } }

/** 打桩全局 fetch，按 URL 子串分派；未命中的请求直接抛错，暴露漏桩。 */
function stubFetch(routes) {
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    const target = String(url)
    for (const [needle, handler] of Object.entries(routes)) {
      if (!target.includes(needle)) continue
      const payload = typeof handler === 'function' ? handler(target) : handler
      const status = payload.status ?? 200
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => payload.body,
        text: async () => JSON.stringify(payload.body),
      }
    }
    throw new Error(`测试未打桩的请求：${target}`)
  }
  return () => { globalThis.fetch = original }
}

/** 默认的「商汤今天可领」打桩。 */
function raccoonRoutes({ settingStatus = 'claimable', businessMs = Date.parse('2026-12-28T00:00:00+08:00'), bills = [] } = {}) {
  return {
    setting_info: {
      body: {
        code: 0,
        data: {
          daily_point_claim: {
            enabled: true,
            status: settingStatus,
            points: 300,
            business_date_timestamp: businessMs,
          },
        },
      },
    },
    bills: { body: { code: 0, data: { items: bills } } },
  }
}

// ── 时间窗 ────────────────────────────────────────────────────

test('自动路径 08:00 前直接跳过，且不写账号状态', async () => {
  const store = memoryStore([buddyAccount()])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const result = await runCheckin({ store }, { trigger: 'scheduled', now: EARLY, sleep: async () => {} })
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'before-window')
    assert.equal(store.accounts[0].checkin, null, '跳过不应污染 attempts')
  } finally { restore() }
})

test('手动路径不受 08:00 时间窗限制', async () => {
  const store = memoryStore([buddyAccount()])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: EARLY, sleep: async () => {} })
    assert.equal(result.skipped, false)
    assert.equal(result.results[0].kind, 'claimed')
  } finally { restore() }
})

// ── 跳过条件 ──────────────────────────────────────────────────

test('渠道熔断与账号风控受限都跳过，不打上游', async () => {
  const store = memoryStore([
    buddyAccount('b1'),
    raccoonAccount('r1', { restrictedUntil: NOW + 3_600_000 }),
  ])
  const restore = stubFetch({}) // 任何请求都会抛错——证明没有打上游
  try {
    const result = await runCheckin(
      { store, channelStore: memoryChannels(['buddy']) },
      { trigger: 'manual', now: NOW, sleep: async () => {} },
    )
    const skips = Object.fromEntries(result.results.map(r => [r.id, r.skip]))
    assert.equal(skips.b1, 'channel-tripped')
    assert.equal(skips.r1, 'account-restricted')
  } finally { restore() }
})

test('今天已有结果（claimed）的账号跳过', async () => {
  const store = memoryStore([
    buddyAccount('b1', { checkin: { date: TODAY, kind: 'claimed', attempts: 1, lastAttemptAt: NOW - 60_000 } }),
  ])
  const restore = stubFetch({})
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].skip, 'finished-today')
  } finally { restore() }
})

test('自动触发：当日尝试用尽后跳过；手动触发默认绕过次数限制', async () => {
  const store = memoryStore([
    buddyAccount('b1', { checkin: { date: TODAY, kind: 'failed', attempts: 3, lastAttemptAt: NOW - 10 } }),
  ])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const auto = await runCheckin({ store }, { trigger: 'scheduled', now: NOW, sleep: async () => {} })
    assert.equal(auto.results[0].skip, 'attempt-limit')

    // 手动点按钮就是明确的重试意图，不该被「今日 3 次」挡回去。
    const manual = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(manual.results[0].kind, 'claimed')
    assert.equal(store.accounts[0].checkin.attempts, 4)
  } finally { restore() }
})

test('自动触发：距上次尝试不足 1 小时时跳过；手动不受限', async () => {
  const store = memoryStore([
    buddyAccount('b1', { checkin: { date: TODAY, kind: 'failed', attempts: 1, lastAttemptAt: NOW - 10 * 60_000 } }),
  ])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const auto = await runCheckin({ store }, { trigger: 'scheduled', now: NOW, sleep: async () => {} })
    assert.equal(auto.results[0].skip, 'retry-gap')

    const manual = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(manual.skipped, false)
    assert.equal(manual.results[0].kind, 'claimed')
  } finally { restore() }
})

test('已成功账号即使 force 也不再打上游', async () => {
  const store = memoryStore([
    buddyAccount('b1', { checkin: { date: TODAY, kind: 'claimed', attempts: 1, lastAttemptAt: NOW - 60_000 } }),
  ])
  const restore = stubFetch({}) // 任何请求都会抛错——证明没有打上游
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, force: true, sleep: async () => {} })
    assert.equal(result.results[0].skip, 'finished-today')
  } finally { restore() }
})

test('一轮运行中账号被置为受限：执行前重判并跳过', async () => {
  const store = memoryStore([buddyAccount('b1'), buddyAccount('b2')])
  let calls = 0
  const restore = stubFetch({
    'daily-checkin': () => {
      calls += 1
      // 第一个请求进行中：把第二个账号置为风控受限（模拟回合内状态变化）
      if (calls === 1) store.accounts[1].restrictedUntil = Date.now() + 3_600_000
      return { body: BUDDY_CLAIM_BODY }
    },
  })
  try {
    const result = await runCheckin({ store }, {
      trigger: 'manual',
      now: NOW,
      config: { ...CHECKIN_DEFAULTS, delayMinMs: 0, delayMaxMs: 0, shuffle: false },
      sleep: async () => {},
    })
    assert.equal(calls, 1, '第二个账号不该再发出请求')
    assert.equal(result.results.find(r => r.id === 'b2').skip, 'account-restricted')
  } finally { restore() }
})

// ── 执行与记账 ────────────────────────────────────────────────

test('buddy 领取成功：结果带 credit，账号 checkin 记 claimed', async () => {
  const store = memoryStore([buddyAccount()])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const result = await runCheckin({ store }, { trigger: 'scheduled', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'claimed')
    assert.equal(result.results[0].credit, 100)
    assert.equal(store.accounts[0].checkin.kind, 'claimed')
    assert.equal(store.accounts[0].checkin.date, TODAY)
    assert.equal(store.accounts[0].checkin.attempts, 1)
  } finally { restore() }
})

test('上游失败：结果与账号状态都记 failed，attempts 递增，不抛', async () => {
  const store = memoryStore([buddyAccount()])
  const restore = stubFetch({ 'daily-checkin': { status: 500, body: { code: 9999, msg: '上游挂了' } } })
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'failed')
    assert.equal(store.accounts[0].checkin.kind, 'failed')
    assert.equal(store.accounts[0].checkin.attempts, 1)
  } finally { restore() }
})

test('账号间延迟落在 [min,max]，shuffle 关闭时保持原顺序', async () => {
  const sleeps = []
  const store = memoryStore([buddyAccount('b1'), buddyAccount('b2'), buddyAccount('b3')])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const result = await runCheckin({ store }, {
      trigger: 'manual',
      now: NOW,
      config: { ...CHECKIN_DEFAULTS, delayMinMs: 100, delayMaxMs: 200, shuffle: false },
      sleep: async ms => { sleeps.push(ms) },
    })
    assert.deepEqual(result.results.map(r => r.id), ['b1', 'b2', 'b3'])
    assert.equal(sleeps.length, 2, '3 个账号之间只等 2 次')
    for (const ms of sleeps) assert.ok(ms >= 100 && ms <= 200, `延迟越界：${ms}`)
  } finally { restore() }
})

test('默认打乱执行顺序（注入 random 可预测）', async () => {
  const store = memoryStore([buddyAccount('b1'), buddyAccount('b2'), buddyAccount('b3')])
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    // random 恒为 0 时 Fisher-Yates 每轮都换到下标 0：
    // [b1,b2,b3] → i=2 换 0 → [b3,b2,b1] → i=1 换 0 → [b2,b3,b1]
    const result = await runCheckin({ store }, {
      trigger: 'manual',
      now: NOW,
      random: () => 0,
      sleep: async () => {},
    })
    assert.deepEqual(result.results.map(r => r.id), ['b2', 'b3', 'b1'])
  } finally { restore() }
})

test('并发重入返回 busy，不重复打上游', async () => {
  const store = memoryStore([buddyAccount('b1'), buddyAccount('b2')])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const restore = stubFetch({ 'daily-checkin': { body: BUDDY_CLAIM_BODY } })
  try {
    const first = runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: () => gate })
    // 让 first 先走到第二个账号的 sleep，确保 inFlight 已置位
    await new Promise(resolve => setTimeout(resolve, 10))
    const second = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(second.skipped, true)
    assert.equal(second.reason, 'busy')
    release()
    await first
  } finally { restore() }
})

// ── 商汤（raccoon）分支 ──────────────────────────────────────

test('商汤可领：给 needs-manual，不代领', async () => {
  const store = memoryStore([raccoonAccount()])
  const restore = stubFetch(raccoonRoutes())
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'needs-manual')
    assert.ok(result.results[0].message.includes('待手动领取'))
    assert.equal(store.accounts[0].checkin.kind, 'needs-manual')
  } finally { restore() }
})

test('商汤今天已领：给 already 并带已领积分', async () => {
  const store = memoryStore([raccoonAccount()])
  const restore = stubFetch(raccoonRoutes({ settingStatus: 'claimed' }))
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'already')
    assert.equal(store.accounts[0].checkin.kind, 'already')
  } finally { restore() }
})

test('商汤登录失效：failed 并带原因', async () => {
  const store = memoryStore([raccoonAccount()])
  const restore = stubFetch({ setting_info: { status: 401, body: { code: 401 } } })
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'failed')
    assert.ok(result.results[0].message.includes('登录'))
  } finally { restore() }
})

test('商汤 setting_info 业务日不是今天：退回 bills 兜底判据', async () => {
  const store = memoryStore([raccoonAccount()])
  // 业务日 = 昨天；bills 里今天有一条 300 积分的 daily_grant → 视为今天已领
  const yesterdayMs = Date.parse('2026-12-27T00:00:00+08:00')
  const restore = stubFetch(raccoonRoutes({
    settingStatus: 'claimable',
    businessMs: yesterdayMs,
    bills: [{
      biz_type: 'daily_grant',
      points: 300,
      created_at: `${TODAY}T00:00:05+08:00`,
      grant_at: `${TODAY}T00:00:05+08:00`,
    }],
  }))
  try {
    const result = await runCheckin({ store }, { trigger: 'manual', now: NOW, sleep: async () => {} })
    assert.equal(result.results[0].kind, 'already', '业务日过期时不能信 setting_info 的 claimable')
  } finally { restore() }
})

// ── 商汤账单判据（todayGrantOf） ─────────────────────────────

test('bills 判据：created_at 今日且 points>0 才算今天发放', () => {
  const today = beijingDayKey(new Date(NOW))
  const base = { biz_type: 'daily_grant', points: 300 }
  // 传入固定 now：todayGrantOf 默认取真实当前时间，跨日跑会错一天。
  const at = item => todayGrantOf([item], new Date(NOW)).granted

  assert.equal(at({ ...base, created_at: `${today}T00:00:05+08:00` }), true)
  // 0 积分的状态行不是发放记录
  assert.equal(at({ ...base, points: 0, created_at: `${today}T00:00:05+08:00` }), false)
  // created_at 优先于 grant_at：批次标记是昨天的，不算今天
  assert.equal(at({
    ...base,
    created_at: '2026-12-27T23:59:00+08:00',
    grant_at: `${today}T00:00:05+08:00`,
  }), false)
  // 没有 created_at 时回退 grant_at（旧响应兼容）
  assert.equal(at({ ...base, grant_at: `${today}T00:00:05+08:00` }), true)
})
