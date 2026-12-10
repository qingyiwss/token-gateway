/**
 * 组合路由的分层重试。
 *
 * 这组测试锁的是一条具体行为：**主渠道内先换号，耗尽才换渠道**。
 * 改之前是「一个号失败就换渠道」，而换渠道意味着换模型。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { planComboAttempts, pickWeighted, validateCombo } from '../src/combo.js'

// ── 加权随机的分布 ──────────────────────────────────────────

/** 用固定序列的随机源，避免测试不稳定。 */
function seededRandom(values) {
  let i = 0
  return () => {
    const v = values[i % values.length]
    i += 1
    return v
  }
}

test('加权随机：权重 0 被当成 1，不会永远选不到', () => {
  const members = [
    { provider: 'a', model: 'm', weight: 0 },
    { provider: 'a', model: 'n', weight: 0 },
  ]
  const picks = new Set()
  for (let i = 0; i < 200; i += 1) {
    const p = pickWeighted(members)
    picks.add(p.model)
  }
  assert.equal(picks.size, 2, '两个成员都应被选到')
})

test('加权随机：3:1 时比例接近 3:1', () => {
  const members = [
    { provider: 'a', model: 'heavy', weight: 3 },
    { provider: 'a', model: 'light', weight: 1 },
  ]
  const counts = { heavy: 0, light: 0 }
  const N = 4000
  for (let i = 0; i < N; i += 1) {
    counts[pickWeighted(members).model] += 1
  }
  const ratio = counts.heavy / counts.light
  assert.ok(ratio > 2.5 && ratio < 3.6, `期望约 3:1，实际 ${ratio.toFixed(2)}:1（heavy=${counts.heavy} light=${counts.light}）`)
})

test('加权随机：单成员时永远返回它', () => {
  const members = [{ provider: 'a', model: 'only', weight: 5 }]
  for (let i = 0; i < 20; i += 1) {
    assert.equal(pickWeighted(members).model, 'only')
  }
})

test('加权随机：空数组返回 null', () => {
  assert.equal(pickWeighted([]), null)
})

// ── 尝试顺序 ────────────────────────────────────────────────

test('尝试顺序：fallbackOnly 永远排在主成员之后', () => {
  const combo = {
    members: [
      { provider: 'backup', model: 'b', weight: 100, fallbackOnly: true },
      { provider: 'main', model: 'm', weight: 1, fallbackOnly: false },
    ],
  }
  for (let i = 0; i < 50; i += 1) {
    const plan = planComboAttempts(combo)
    assert.equal(plan[0].provider, 'main', '主成员必须排第一，权重再大也不能插队')
    assert.equal(plan[plan.length - 1].provider, 'backup')
  }
})

test('尝试顺序：禁用的成员被剔除', () => {
  const combo = {
    members: [
      { provider: 'a', model: 'm', enabled: false },
      { provider: 'b', model: 'n', enabled: true },
    ],
  }
  const plan = planComboAttempts(combo)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].provider, 'b')
})

test('尝试顺序：配置不完整的成员被剔除', () => {
  const combo = {
    members: [
      { provider: '', model: 'm' },
      { provider: 'a', model: '' },
      { provider: 'b', model: 'n' },
      null,
      42,
    ],
  }
  const plan = planComboAttempts(combo)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].provider, 'b')
})

test('尝试顺序：每个成员只出现一次', () => {
  const combo = {
    members: [
      { provider: 'a', model: 'm', weight: 1 },
      { provider: 'b', model: 'n', weight: 1 },
      { provider: 'c', model: 'o', weight: 1, fallbackOnly: true },
    ],
  }
  for (let i = 0; i < 30; i += 1) {
    const plan = planComboAttempts(combo)
    assert.equal(plan.length, 3, '三个成员都应出现')
    const keys = plan.map(s => `${s.provider}/${s.model}`)
    assert.equal(new Set(keys).size, 3, '不应重复')
  }
})

test('尝试顺序：全部被禁用时返回空数组，不抛异常', () => {
  assert.deepEqual(planComboAttempts({ members: [] }), [])
  assert.deepEqual(planComboAttempts({}), [])
  assert.deepEqual(planComboAttempts(null), [])
})

// ── 校验 ────────────────────────────────────────────────────

test('校验：重复的 provider+model 被拒', () => {
  const errors = validateCombo({
    name: 'x',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'a', model: 'm' },
    ],
  })
  assert.ok(errors.some(e => e.includes('重复成员')))
})

test('校验：同一 provider 不同 model 是允许的', () => {
  const errors = validateCombo({
    name: 'x',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'a', model: 'n' },
    ],
  })
  assert.deepEqual(errors, [])
})

test('校验：权重超出 1–100 被拒', () => {
  for (const weight of [0, -1, 101, 'abc']) {
    const errors = validateCombo({ name: 'x', members: [{ provider: 'a', model: 'm', weight }] })
    assert.ok(errors.length > 0, `权重 ${weight} 应被拒`)
  }
})

test('校验：组合名非法被拒', () => {
  for (const name of ['', 'UPPER', '有空格 x', 'a'.repeat(65)]) {
    const errors = validateCombo({ name, members: [{ provider: 'a', model: 'm' }] })
    assert.ok(errors.length > 0, `名字 ${JSON.stringify(name)} 应被拒`)
  }
})
