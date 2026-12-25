/**
 * 035：buddy 余额包到期时刻 = min(deductionEndTime, cycleEndTime)。
 * 全部离线：纯函数 + globalThis.fetch 桩。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { creditPackageExpireAt, fetchCreditBalance } from '../src/upstream.js'

const BEIJING_2026_12_31_END = Date.parse('2026-12-31T23:59:59+08:00') // 1798732799000

test('035：cycleEndTime 早于 deductionEndTime（体验版）→ 取 cycleEndTime，裸字符串按 +08', () => {
  const pkg = {
    deductionEndTime: Date.parse('2035-02-09T12:16:13+08:00'),
    cycleEndTime: '2026-12-31 23:59:59',
  }
  assert.equal(creditPackageExpireAt(pkg), BEIJING_2026_12_31_END)
})

test('035：裂变包 cycleEndTime 与 deductionEndTime 同刻 → 取该值（ms 与字符串都认）', () => {
  const ms = 1798769993000 // 2027-01-01 10:19:53 +08
  assert.equal(creditPackageExpireAt({ deductionEndTime: ms, cycleEndTime: '2027-01-01 10:19:53' }), ms)
})

test('035：无 cycleEndTime → 退回 deductionEndTime；秒级数值 ×1000', () => {
  const ms = 1798769993000
  assert.equal(creditPackageExpireAt({ deductionEndTime: ms }), ms)
  assert.equal(creditPackageExpireAt({ deductionEndTime: Math.floor(ms / 1000) }), ms)
  assert.equal(creditPackageExpireAt({ deductionEndTime: '2027-01-01 10:19:53' }), ms)
})

test('035：带时区的 ISO 按原样解析（不叠加 +08）', () => {
  const iso = '2026-12-31T15:59:59.000Z'
  assert.equal(creditPackageExpireAt({ cycleEndTime: iso }), Date.parse(iso))
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026-12-31T23:59:59+08:00' }), BEIJING_2026_12_31_END)
})

test('035：斜杠日期格式也按 +08', () => {
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026/12/31 23:59:59' }), BEIJING_2026_12_31_END)
})

test('035：非补零 / 纯日期 / 数字字符串都要能解析（评审 B2——旧 Date.parse 能读的不能回归成 null）', () => {
  // 上游真实形态就是混用的：DeductionStartTime '2026/11/9 12:16:14'（非补零）
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2027-1-1 10:19:53' }), 1798769993000)
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026/1/5 23:59:59' }), Date.parse('2026-01-05T23:59:59+08:00'))
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026-12-31' }), Date.parse('2026-12-31T00:00:00+08:00'))
  assert.equal(creditPackageExpireAt({ deductionEndTime: '1798769993000' }), 1798769993000)
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026-12-31T23:59:59' }), BEIJING_2026_12_31_END)
  assert.equal(creditPackageExpireAt({ cycleEndTime: '2026-13-01 00:00:00' }), null)
});
test('035：字段缺失 / 不可解析 → null', () => {
  assert.equal(creditPackageExpireAt({}), null)
  assert.equal(creditPackageExpireAt(null), null)
  assert.equal(creditPackageExpireAt({ cycleEndTime: '', deductionEndTime: Number.NaN }), null)
  assert.equal(creditPackageExpireAt({ cycleEndTime: 'not a date' }), null)
  assert.equal(creditPackageExpireAt({ deductionEndTime: 0 }), null)
})

function stubFetch(accounts) {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0,
    data: { Response: { Data: { Accounts: accounts } } },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  return () => { globalThis.fetch = original }
}

function experiencePkg(cycleEndTime, remaining) {
  return {
    PackageName: 'Buddy AI个人体验版',
    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
    Status: 0,
    CycleCapacitySizePrecise: '500',
    CycleCapacityUsedPrecise: String(500 - remaining),
    CycleCapacityRemainPrecise: String(remaining),
    CycleStartTime: '2026-12-01 00:00:00',
    CycleEndTime: cycleEndTime,
    TotalCycles: 1,
    RemainCycles: 0,
    DeductionStartTime: '2026/11/9 12:16:14',
    DeductionEndTime: Date.parse('2035-02-09T12:16:13+08:00'),
    ExpiredTime: '',
  }
}

function fmtBeijing(ms) {
  // 生成 +08 墙上时间字符串，与上游 CycleEndTime 同格式
  const d = new Date(ms + 8 * 3600_000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

test('035：fetchCreditBalance——体验版 cycleEnd 在 15 天内 → expiring 含其剩余', async () => {
  const restore = stubFetch([experiencePkg(fmtBeijing(Date.now() + 3 * 86400_000), 411.41)])
  try {
    const balance = await fetchCreditBalance({ access_token: 'tok' })
    assert.ok(balance !== null)
    assert.equal(balance.total, 411.41)
    assert.equal(balance.expiring, 411.41)
    assert.equal(balance.permanent, 0)
    assert.equal(typeof balance.packages[0].expireAt, 'number')
  } finally { restore() }
})

test('035：fetchCreditBalance——体验版 cycleEnd 在 15 天外 → permanent', async () => {
  const restore = stubFetch([experiencePkg(fmtBeijing(Date.now() + 30 * 86400_000), 411.41)])
  try {
    const balance = await fetchCreditBalance({ access_token: 'tok' })
    assert.equal(balance.expiring, 0)
    assert.equal(balance.permanent, 411.41)
  } finally { restore() }
})

test('035：fetchCreditBalance——体验版 cycleEnd 已过 → 余额作废，不计 expiring/permanent，计入 expiredTotal（评审 B1）', async () => {
  const past = fmtBeijing(Date.now() - 2 * 86400_000)
  const restore = stubFetch([experiencePkg(past, 411.41)])
  try {
    const balance = await fetchCreditBalance({ access_token: 'tok' })
    assert.ok(balance !== null)
    assert.equal(balance.expiring, 0, '已过期的周期余额不能永久算 expiring')
    assert.equal(balance.permanent, 0)
    assert.equal(balance.total, 0)
    assert.equal(balance.expiredTotal, 411.41)
    assert.equal(balance.activePackageCount, 0)
  } finally { restore() }
})

test('035：fetchCreditBalance——已过期的周期包 + 未过期裂变包共存：只算后者', async () => {
  const past = fmtBeijing(Date.now() - 2 * 86400_000)
  const future = fmtBeijing(Date.now() + 20 * 86400_000)
  const restore = stubFetch([experiencePkg(past, 411.41), experiencePkg(future, 2500)])
  try {
    const balance = await fetchCreditBalance({ access_token: 'tok' })
    assert.equal(balance.expiredTotal, 411.41)
    assert.equal(balance.permanent, 2500)
    assert.equal(balance.expiring, 0)
    assert.equal(balance.activePackageCount, 1)
  } finally { restore() }
})
