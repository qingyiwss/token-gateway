/**
 * 030 回归：/accounts 返回 billsPending 时前端每 5 秒重拉一次（scheduleBillsRecheck）。
 * 账单慢于预算时若没有上限，会变成永久循环、每轮都触达上游账单接口。
 * 这里在 vm 里加载真实的 src/ui/accounts-view.js，用假定时器数出实际排了几次重拉。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

function loadView(payloads) {
  const timers = []
  let apiCalls = 0
  const sandbox = {
    state: { adminKey: 'k', accounts: [], providers: [], channels: [] },
    $: () => ({ innerHTML: '', textContent: '', hidden: false }),
    // 031：loadAccounts 末尾会按渠道同步签到按钮，需要查询 DOM
    document: { querySelectorAll: () => [] },
    escapeHtml: value => String(value ?? ''),
    renderAccounts: () => {},
    renderKpi: () => {},
    paintNavCounts: () => {},
    api: async () => { apiCalls += 1; return payloads[Math.min(apiCalls - 1, payloads.length - 1)] },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
    Date, Math, Number, String, Array, Map, Set, JSON, Promise,
  }
  const file = path.join(process.cwd(), 'src', 'ui', 'accounts-view.js')
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file })
  return { sandbox, timers, apiCalls: () => apiCalls }
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve))
}

test('030：billsPending 持续为 true 时重拉有上限，不再无限循环', async () => {
  const { sandbox, timers, apiCalls } = loadView([{ accounts: [], billsPending: true }])
  await sandbox.loadAccounts()
  for (let i = 0; i < 20 && timers.length > 0 && i < timers.length; i += 1) {
    const timer = timers[i]
    await timer.fn()
    await flush()
  }
  assert.equal(timers.length, 5, '最多排 BILLS_RECHECK_MAX=5 次重拉')
  assert.equal(apiCalls(), 6, '首次拉取 + 5 次重拉')
  assert.ok(timers.every(timer => timer.ms === 5000), '重拉间隔保持 5 秒')
})

test('030：账单查完后 billsPending=false 会清零重试计数，下次进入可重新重拉', async () => {
  const { sandbox, timers, apiCalls } = loadView([{ accounts: [], billsPending: true }, { accounts: [], billsPending: false }, { accounts: [], billsPending: true }])
  await sandbox.loadAccounts()
  assert.equal(timers.length, 1)
  await timers[0].fn()
  await flush()
  assert.equal(sandbox.state.billsRetries, 0, '没在 pending 时计数清零')
  await sandbox.loadAccounts()
  assert.equal(timers.length, 2, '清零后再次 pending 仍能安排重拉')
  assert.equal(apiCalls(), 3)
})
