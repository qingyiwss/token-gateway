/**
 * 032 回归：所有给人看的时间都按北京时间（Asia/Shanghai）显示，
 * 不依赖容器 TZ=UTC 或浏览器本地时区。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { rateLimitedMessage, unavailableMessage } from '../src/chat/errors.js'

// 2026-12-23T08:02:12Z = 北京时间 2026/12/23 16:02:12
const RESET_AT = Date.UTC(2026, 11, 23, 8, 2, 12)
const BEIJING_TIME = '16:02:12'
const UTC_TIME = '08:02:12'

test('032：429 文案按北京时间显示解禁/恢复时刻', () => {
  const limited = rateLimitedMessage('m', { resetAt: RESET_AT, count: 2 })
  assert.ok(limited.includes(BEIJING_TIME), '期望北京时间，实际：' + limited)
  assert.ok(!limited.includes(UTC_TIME), '不应显示 UTC：' + limited)
  const unavailable = unavailableMessage('m', { resetAt: RESET_AT, count: 2, reason: 'rate_limited' })
  assert.ok(unavailable.includes(BEIJING_TIME), '期望北京时间，实际：' + unavailable)
  assert.ok(!unavailable.includes(UTC_TIME), '不应显示 UTC：' + unavailable)
})

test('032：reportLimited 写进账号 lastError 的时刻按北京时间显示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-032-time-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    await store.mutate(state => ({
      ...state,
      accounts: [{
        id: 'buddy-time-1', provider: 'buddy', enabled: true, needsRelogin: false,
        credential: { access_token: 'tok' }, nickname: '号0',
      }],
    }))
    const pool = new Pool({ store, config: { load: async () => ({ buddySpendStep: 100 }) } })
    await pool.reportLimited('buddy-time-1', 'm', RESET_AT, 429, false)
    const account = (await store.read()).accounts[0]
    assert.ok(account.lastError.includes(BEIJING_TIME), '限流 lastError 应为北京时间：' + account.lastError)
    assert.ok(!account.lastError.includes(UTC_TIME), '限流 lastError 不应为 UTC：' + account.lastError)
    await pool.reportLimited('buddy-time-1', 'm', null, 402, true)
    const quotaAccount = (await store.read()).accounts[0]
    assert.ok(quotaAccount.lastError.includes('恢复'))
    // 额度耗尽恢复到次日北京 0 点：按当前时刻算（写死日期会在跨天后失效）。
    // 北京时间显示 <明天> 00:00:00（若按 UTC 会显示今天 16:00:00）
    const now = Date.now()
    const beijingNow = new Date(now + 8 * 3600_000)
    const nextDay = new Date(Date.UTC(beijingNow.getUTCFullYear(), beijingNow.getUTCMonth(), beijingNow.getUTCDate() + 1))
    // zh-CN 的 toLocaleString 月/日不补零（2027/1/2 00:00:00），跨月跨年后个位数日期会
    // 让写死补零格式的断言误报；这里按实际格式校验日期与时刻。
    const expected = `${nextDay.getUTCFullYear()}/${nextDay.getUTCMonth() + 1}/${nextDay.getUTCDate()} 00:00:00`
    assert.ok(quotaAccount.lastError.includes(expected), '额度 lastError 应为北京时间次日 0 点（' + expected + '）：' + quotaAccount.lastError)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('032：src 下所有 toLocale* 调用都显式带 timeZone Asia/Shanghai', () => {
  const root = path.join(process.cwd(), 'src')
  const files = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) { if (name !== 'vendor') walk(full) }
      else if (name.endsWith('.js')) files.push(full)
    }
  }
  walk(root)
  const bad = []
  const reCall = new RegExp('toLocale(?:String|TimeString|DateString)\\(')
  const reZone = new RegExp("timeZone:\\s*'Asia/Shanghai'")
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (!reCall.test(lines[i])) continue
      const window = lines.slice(i, i + 6).join('\n')
      if (!reZone.test(window)) bad.push(file + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 120))
    }
  }
  assert.deepEqual(bad, [], '以下 toLocale* 调用缺 timeZone Asia/Shanghai：' + bad.join(' | '))
})
