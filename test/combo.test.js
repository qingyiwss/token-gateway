/**
 * 组合路由的离线单测。
 *
 * 不碰网络——只测「选谁、什么顺序、怎么加权」这三件事。
 * 这几件事一旦错了，表现是"某个渠道从来不被选中"或"备用通道被提前用掉"，
 * 前者隐蔽、后者烧钱。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  COMBO_PREFIX,
  isComboModel,
  comboNameOf,
  pickWeighted,
  planComboAttempts,
  validateCombo,
} from '../src/combo.js'
import { normalizeCombo, normalizeMember } from '../src/combo-store.js'

// ── 命名空间 ────────────────────────────────────────────────

test('combo 用独立命名空间，不覆盖普通模型 ID', () => {
  assert.equal(COMBO_PREFIX, 'combo/')
  assert.equal(isComboModel('combo/fast'), true)
  assert.equal(isComboModel('deepseek-v4.1-flash'), false, '普通模型不能被当 combo')
  assert.equal(isComboModel('combo'), false, '缺少斜杠不算')
  assert.equal(comboNameOf('combo/fast'), 'fast')
  assert.equal(comboNameOf('auto'), null)
})

// ── 加权随机 ────────────────────────────────────────────────

test('加权随机：权重 2 的被选中概率约为权重 1 的两倍', () => {
  const members = [
    { provider: 'a', model: 'm', weight: 2 },
    { provider: 'b', model: 'm', weight: 1 },
  ]
  let aCount = 0
  const N = 30000
  for (let i = 0; i < N; i += 1) {
    const picked = pickWeighted(members, Math.random)
    if (picked.provider === 'a') aCount += 1
  }
  const ratio = aCount / N
  // 期望 2/3 ≈ 0.667，允许 ±0.03 的统计波动
  assert.ok(ratio > 0.63 && ratio < 0.70, `权重 2 应占约 2/3，实际 ${ratio.toFixed(3)}`)
})

test('加权随机：权重非法时当 1 处理，不会永远选不到', () => {
  const members = [
    { provider: 'a', model: 'm', weight: 0 },
    { provider: 'b', model: 'm', weight: -5 },
    { provider: 'c', model: 'm', weight: undefined },
  ]
  const seen = new Set()
  for (let i = 0; i < 3000; i += 1) {
    seen.add(pickWeighted(members, Math.random).provider)
  }
  assert.equal(seen.size, 3, '三个成员都应有机会被选中')
})

test('加权随机：空列表返回 null，单成员直接返回', () => {
  assert.equal(pickWeighted([]), null)
  const one = { provider: 'only', model: 'm', weight: 5 }
  assert.equal(pickWeighted([one]), one)
})

// ── 尝试顺序 ────────────────────────────────────────────────

test('主通道全部排在前，备用通道只在之后', () => {
  const combo = {
    name: 'x',
    members: [
      { provider: 'backup', model: 'm', fallbackOnly: true },
      { provider: 'main1', model: 'm' },
      { provider: 'main2', model: 'm' },
    ],
  }
  const plan = planComboAttempts(combo, Math.random)
  assert.equal(plan.length, 3)
  // 前两个必须是主通道
  const firstTwo = plan.slice(0, 2).map(p => p.provider).sort()
  assert.deepEqual(firstTwo, ['main1', 'main2'])
  // 备用永远在最后
  assert.equal(plan[2].provider, 'backup')
})

test('禁用成员不参与，且不影响其它成员', () => {
  const combo = {
    name: 'x',
    members: [
      { provider: 'a', model: 'm', enabled: false },
      { provider: 'b', model: 'm' },
    ],
  }
  const plan = planComboAttempts(combo, Math.random)
  assert.deepEqual(plan.map(p => p.provider), ['b'])
})

test('缺 provider 或 model 的成员被跳过（脏数据不致崩）', () => {
  const combo = {
    name: 'x',
    members: [
      { provider: '', model: 'm' },
      { provider: 'a', model: '' },
      null,
      { provider: 'ok', model: 'ok' },
    ],
  }
  const plan = planComboAttempts(combo, Math.random)
  assert.deepEqual(plan, [{ provider: 'ok', model: 'ok' }])
})

test('全员禁用时返回空计划（调用方据此报错）', () => {
  const combo = { name: 'x', members: [{ provider: 'a', model: 'm', enabled: false }] }
  assert.deepEqual(planComboAttempts(combo, Math.random), [])
})

test('计划里每个成员只出现一次（不会有重复重试）', () => {
  const combo = {
    name: 'x',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'b', model: 'm' },
      { provider: 'c', model: 'm' },
    ],
  }
  const plan = planComboAttempts(combo, Math.random)
  const keys = plan.map(p => `${p.provider}/${p.model}`)
  assert.equal(new Set(keys).size, keys.length, '不能有重复')
})

// ── 校验 ────────────────────────────────────────────────────

test('校验：合法组合无错误', () => {
  const errors = validateCombo({
    name: 'deepseek-flash',
    members: [
      { provider: 'buddy', model: 'deepseek-v4.1-flash', weight: 1 },
      { provider: 'raccoon', model: 'sn-deepseek-v4-1-flash', weight: 1 },
    ],
  })
  assert.deepEqual(errors, [])
})

test('校验：空名、非法名、空成员、重复成员都被拒', () => {
  assert.ok(validateCombo({ name: '', members: [{ provider: 'a', model: 'm' }] }).length > 0)
  assert.ok(validateCombo({ name: 'Bad Name', members: [{ provider: 'a', model: 'm' }] }).length > 0)
  assert.ok(validateCombo({ name: 'ok', members: [] }).length > 0)

  const dup = validateCombo({
    name: 'ok',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'a', model: 'm' },
    ],
  })
  assert.ok(dup.some(e => e.includes('重复')), '重复成员应被指出')
})

test('校验：权重必须在 1-100', () => {
  const bad = validateCombo({ name: 'ok', members: [{ provider: 'a', model: 'm', weight: 0 }] })
  assert.ok(bad.some(e => e.includes('权重')))
  const tooBig = validateCombo({ name: 'ok', members: [{ provider: 'a', model: 'm', weight: 101 }] })
  assert.ok(tooBig.some(e => e.includes('权重')))
})

// ── 归一化 ──────────────────────────────────────────────────

test('归一化：缺省字段补齐，禁用与兜底标志保留', () => {
  const m = normalizeMember({ provider: 'a', model: 'm' })
  assert.equal(m.weight, 1)
  assert.equal(m.enabled, true)
  assert.equal(m.fallbackOnly, false)

  const flagged = normalizeMember({ provider: 'a', model: 'm', enabled: false, fallbackOnly: true })
  assert.equal(flagged.enabled, false)
  assert.equal(flagged.fallbackOnly, true)
})

test('归一化：非法权重回落为 1', () => {
  assert.equal(normalizeMember({ provider: 'a', model: 'm', weight: 0 }).weight, 1)
  assert.equal(normalizeMember({ provider: 'a', model: 'm', weight: 'abc' }).weight, 1)
  assert.equal(normalizeMember({ provider: 'a', model: 'm', weight: 2.9 }).weight, 2)
})

test('归一化组合：members 为空时给空数组而不是崩', () => {
  const c = normalizeCombo({ name: 'x' })
  assert.deepEqual(c.members, [])
  assert.equal(c.name, 'x')
})


test('046 planComboAttempts：支持 backupOrder 对兜底通道排序', () => {
  const combo = {
    name: 'test',
    members: [
      { provider: 'p1', model: 'm1', weight: 1, enabled: true, fallbackOnly: false },
      { provider: 'b-late', model: 'm2', weight: 1, enabled: true, fallbackOnly: true },
      { provider: 'b-soon', model: 'm3', weight: 1, enabled: true, fallbackOnly: true },
    ],
  }
  const plan = planComboAttempts(combo, () => 0.5, {
    backupOrder: [
      { provider: 'b-soon', model: 'm3' },
      { provider: 'b-late', model: 'm2' },
    ],
  })
  assert.deepEqual(plan, [
    { provider: 'p1', model: 'm1' },
    { provider: 'b-soon', model: 'm3' },
    { provider: 'b-late', model: 'm2' },
  ])
})
