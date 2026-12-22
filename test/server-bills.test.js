import test from 'node:test'
import assert from 'node:assert/strict'

import { todaySpendFromBills } from '../src/spend.js'

test('商汤账单只统计当天负 points 消费，忽略赠送和跨天记录', () => {
  const body = {
    code: 0,
    data: {
      items: [
        { points: -14, created_at: '2026-12-11T13:41:07+08:00', biz_type: 'desktop' },
        { points: -2.5, created_at: '2026-12-11T00:00:01+08:00', biz_type: 'desktop' },
        { points: 300, created_at: '2026-12-11T09:14:19+08:00', biz_type: 'daily_grant' },
        { points: -99, created_at: '2026-12-10T23:59:59+08:00', biz_type: 'desktop' },
        { points: 0, created_at: '2026-12-11T12:00:00+08:00', biz_type: 'desktop' },
        { points: -7, created_at: 'not-a-date', biz_type: 'desktop' },
      ],
    },
  }
  assert.equal(todaySpendFromBills(body, '2026-12-11'), 16.5)
})

test('商汤账单响应没有条目时今日消耗为 0', () => {
  assert.equal(todaySpendFromBills({ code: 0, data: { items: [] } }, '2026-12-11'), 0)
  assert.equal(todaySpendFromBills(null, '2026-12-11'), 0)
})

test('商汤账单：空日键或非法日键不能把全部历史负分算成今日消耗', () => {
  const body = {
    code: 0,
    data: {
      items: [
        { points: -14, created_at: '2026-12-11T13:41:07+08:00', biz_type: 'desktop' },
        { points: -2, created_at: '2026-12-10T13:41:07+08:00', biz_type: 'desktop' },
      ],
    },
  }
  assert.equal(todaySpendFromBills(body, ''), 0)
  assert.equal(todaySpendFromBills(body, 'not-a-day'), 0)
})
