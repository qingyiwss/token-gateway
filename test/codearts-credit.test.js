import test from 'node:test'
import assert from 'node:assert/strict'

import { parseStats, parseEndDate, fetchCredit } from '../src/providers/codearts/credit.js'

// 真实响应形态（2026-11 抓包）：metrics 项的 `value` 只是类型标记，
// 额度在 package_credit_*。把 value 当额度会读出 67 这种无意义数字。
const REAL = {
  data: {
    metrics: [
      {
        name: 'usageTotalPackageCredit',
        value: 67,
        package_credit_amount: 13600,
        package_credit_used: 9137.06,
        package_credit_remain: 4462.94,
        package_credit_expiring_amount: 2000,
      },
      { name: 'usageBasicPackageCredit', value: 10000, package_credit_amount: 10000, package_credit_remain: 4000 },
      { name: 'usageBonusPackageCredit', value: 3600, package_credit_amount: 3600, package_credit_remain: 462.94 },
    ],
    end_date: '2027-01-15T00:00:00Z',
    earned: 500,
    consumed: 1200,
  },
}

test('真实响应：额度取 package_credit_*，不取 value', () => {
  const stats = parseStats(REAL)
  assert.equal(stats.total, 13600)
  assert.equal(stats.used, 9137.06)
  assert.equal(stats.remain, 4462.94)
  assert.equal(stats.expiring, 2000)
  assert.equal(stats.basicAmount, 10000)
  assert.equal(stats.basicRemain, 4000)
  assert.equal(stats.bonusAmount, 3600)
  assert.equal(stats.bonusRemain, 462.94)
  assert.equal(stats.earned, 500)
  assert.equal(stats.consumed, 1200)
  assert.equal(stats.endDate, Math.floor(Date.parse('2027-01-15T00:00:00Z') / 1000))
  assert.equal(stats.message, '')
})

test('旧 KV 形态：{name, value} 能被展平识别', () => {
  const stats = parseStats({ data: { metrics: [
    { name: 'usageTotalPackageCreditRemain', value: 321 },
    { name: 'usageTotalPackageCredit', value: 1000 },
  ] } })
  assert.equal(stats.remain, 321)
  assert.equal(stats.total, 1000)
})

test('只有总额没有剩余时用 total - used 兜底', () => {
  const stats = parseStats({ metrics: [{ name: 'usageTotalPackageCredit', value: 500, package_credit_used: 120 }] })
  assert.equal(stats.total, 500)
  assert.equal(stats.used, 120)
  assert.equal(stats.remain, 380)
})

test('完全没有额度字段时给出「结构未识别」', () => {
  const stats = parseStats({ data: { metrics: [{ name: 'somethingElse', value: 1 }] } })
  assert.equal(stats.total, undefined)
  assert.equal(stats.remain, undefined)
  assert.match(stats.message, /结构未识别/)
})

test('end_date 解析：秒/毫秒/RFC3339 三种形态', () => {
  assert.equal(parseEndDate(1_800_000_000), 1_800_000_000)
  assert.equal(parseEndDate(1_800_000_000_000), 1_800_000_000)
  assert.equal(parseEndDate('2027-01-15T00:00:00Z'), Math.floor(Date.parse('2027-01-15T00:00:00Z') / 1000))
  assert.equal(parseEndDate(0), undefined)
  assert.equal(parseEndDate('abc'), undefined)
  assert.equal(parseEndDate(undefined), undefined)
})

test('end_date 在 metric 项里也能取到', () => {
  const stats = parseStats({ metrics: [
    { name: 'usageTotalPackageCredit', value: 10, package_credit_remain: 5, end_date: 1_900_000_000_000 },
  ] })
  assert.equal(stats.endDate, 1_900_000_000)
})

test('fetchCredit：401 → 失败且文案点明鉴权，不抛', async () => {
  const fakeFetch = async () => ({ status: 401, text: async () => '{"error":"x"}' })
  const result = await fetchCredit({ ak: 'A', sk: 'S' }, { fetchImpl: fakeFetch })
  assert.equal(result.ok, false)
  assert.equal(result.status, 401)
  assert.match(result.message, /鉴权失败/)
})

test('fetchCredit：签名头里有 agent-type 与 Authorization，且带客户端 UA', async () => {
  let captured = null
  const fakeFetch = async (url, init) => {
    captured = { url, headers: init.headers }
    return { status: 200, text: async () => JSON.stringify(REAL) }
  }
  const result = await fetchCredit({ ak: 'A', sk: 'S' }, { fetchImpl: fakeFetch })
  assert.equal(result.ok, true)
  assert.match(captured.url, /snapManager|snap-manager/)
  assert.equal(captured.headers['agent-type'], 'PromptCenter')
  assert.match(captured.headers.authorization, /^SDK-HMAC-SHA256 Access=A, SignedHeaders=agent-type;content-type;host;x-sdk-date, Signature=/)
  assert.match(captured.headers['user-agent'], /CodeArts Agent\//)
})

test('fetchCredit：网络异常返回失败而不是抛', async () => {
  const result = await fetchCredit({ ak: 'A', sk: 'S' }, {
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /网络不可达/)
})
