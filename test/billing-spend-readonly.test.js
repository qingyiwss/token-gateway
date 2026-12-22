import test from 'node:test'
import assert from 'node:assert/strict'

import { createBillingContext } from '../src/billing.js'
// 注册真实 raccoon 渠道：账单 URL 取自 provider.endpoint（生产里由 index.js 注册，否则抛「未知渠道」）。
import { registerProvider } from '../src/providers/registry.js'
import { raccoonProvider } from '../src/providers/raccoon.js'

registerProvider(raccoonProvider)

/**
 * 030：选号路径每次 pick 都会读「今日消耗」。若那里 lazily 刷新账单，
 * 每个商汤号会每分钟打一次上游账单接口、昼夜不停——正是 AGENTS.md 记录的封号触发模式。
 * 所以 todaySpendOf 必须纯读缓存，刷新只能走 warmTodaySpend。
 */
test('030：todaySpendOf 只读缓存不发请求，warmTodaySpend 才允许打一次账单', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    calls.push(String(url))
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [] } }) }
  }
  try {
    const billing = createBillingContext()
    const account = { id: 'raccoon-readonly', credential: { access_token: 'tok' } }

    const now = Date.now()
    assert.equal(billing.todaySpendOf(account, now), null, '没有当天缓存时返回 null（不知道）')
    assert.equal(calls.length, 0, '选号路径不能触发上游请求')

    await billing.warmTodaySpend(account, now)
    assert.equal(calls.length, 1, '预热是唯一允许打账单的入口')
    assert.equal(billing.todaySpendOf(account, now), 0, '预热之后能读到当天值')
    assert.equal(calls.length, 1, '再读一次仍然不新增请求')
  } finally {
    globalThis.fetch = original
  }
})

/**
 * 回归：warmTodaySpend/todaySpendOf 曾把 epoch 毫秒直接传给只认 Date 的 beijingDayKey，
 * 日键恒为 ''，缓存永远命中不了 /accounts 的 'YYYY-MM-DD'，选号也读不到当日消耗。
 */
test('030：epoch ms 下预热与读取用同一个北京日键，且只统计当日消耗', async () => {
  const now = Date.parse('2026-12-22T12:00:00+08:00')
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    calls.push(String(url))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: {
          items: [
            { points: -123.5, created_at: new Date(now).toISOString(), biz_type: 'desktop' },
            { points: 300, created_at: new Date(now).toISOString(), biz_type: 'daily_grant' },
            { points: -500, created_at: new Date(now - 2 * 24 * 3600 * 1000).toISOString(), biz_type: 'desktop' },
          ],
        },
      }),
    }
  }
  try {
    const billing = createBillingContext()
    const account = { id: 'raccoon-daykey', credential: { access_token: 'tok' } }
    await billing.warmTodaySpend(account, now)
    assert.equal(calls.length, 1)
    assert.equal(billing.todaySpendOf(account, now), 123.5, '缓存写入与读取必须用同一个北京日键，且不能把历史消费算进今天')
    // 管理台 /accounts 用 todayCreditsByAccount 的 YYYY-MM-DD 日键查同一账号：
    // 与 warm 写入的日键一致时必须直接命中缓存，不能再打一次上游账单。
    const day = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
    const fromAdmin = await billing.raccoonTodaySpend(account, day, now, { defer: true })
    assert.equal(fromAdmin, 123.5)
    assert.equal(calls.length, 1, 'warm 与管理台必须共用同一个日键，才能命中同一份缓存')
  } finally {
    globalThis.fetch = original
  }
})
