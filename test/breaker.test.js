/**
 * 熔断与渠道分组的离线测试。
 *
 * 不碰网络——只测判据与状态机。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { classifyHighRisk, ChannelStore } from '../src/breaker.js'
import { checkModelAllowed, normalizeAllowedModels } from '../src/tenant.js'

// ── 高危错误判据 ────────────────────────────────────────────

test('高危：风控文案命中', () => {
  const cases = [
    [403, '{"message":"账号已限制使用"}'],
    [400, '{"message":"违反服务条款"}'],
    [429, '{"message":"abnormal call detected"}'],
    [403, '{"message":"non-official client"}'],
  ]
  for (const [status, body] of cases) {
    const r = classifyHighRisk(status, body)
    assert.equal(r.highRisk, true, `应判高危：${body.slice(0, 40)}`)
  }
})

test('高危：200108/200109 属于账号级风控，不直接判渠道熔断', () => {
  for (const code of [200108, 200109]) {
    const r = classifyHighRisk(429, JSON.stringify({ error: { code } }))
    assert.equal(r.highRisk, false)
    assert.equal(r.accountRestricted, true)
    assert.equal(r.code, code)
  }
})

test('高危：限流但无任何重置线索时命中', () => {
  // 措辞不说多久、也没说稍后重试 —— 说明不是"等一会"
  const r = classifyHighRisk(429, '{"message":"rate limit exceeded"}')
  assert.equal(r.highRisk, true, '没有时间线索的限流应当作渠道级问题')
})

test('不命中：带明确时间窗口的限流', () => {
  const cases = [
    '{"message":"请求过于频繁，请 30 秒后重试"}',
    '{"message":"rate limited, retry in 60 seconds"}',
    '{"message":"请稍后重试"}',
    '{"message":"Too Many Requests"}',
  ]
  for (const body of cases) {
    const r = classifyHighRisk(429, body)
    assert.equal(r.highRisk, false, `不该判高危：${body}`)
  }
})

test('不命中：普通业务错误不该停用整个渠道', () => {
  const cases = [
    [402, '{"code":402,"message":"积分不足"}'],
    [400, '{"error":{"code":100004,"message":"param model unsupport"}}'],
    [500, '{"message":"internal error"}'],
    [200, '{}'],
  ]
  for (const [status, body] of cases) {
    const r = classifyHighRisk(status, body)
    assert.equal(r.highRisk, false, `不该判高危：${status} ${body}`)
  }
})

// ── 熔断状态存储 ────────────────────────────────────────────

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'breaker-'))
}

test('熔断：trip → isTripped → clear 完整流程', async () => {
  const dir = tempDir()
  const store = new ChannelStore(dir)

  assert.equal(await store.isTripped('raccoon'), false)

  await store.trip('raccoon', { reason: '检测到异常调用', errorCode: 200109, sample: '原文' })
  assert.equal(await store.isTripped('raccoon'), true)

  const list = await store.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'raccoon')
  assert.equal(list[0].errorCode, 200109)

  await store.clear('raccoon')
  assert.equal(await store.isTripped('raccoon'), false)
  assert.equal((await store.list()).length, 0)
})

test('熔断：重复触发保留首次时刻，只累加次数', async () => {
  const dir = tempDir()
  const store = new ChannelStore(dir)

  await store.trip('raccoon', { reason: '第一次' })
  const first = (await store.list())[0]

  await new Promise(resolve => setTimeout(resolve, 20))
  await store.trip('raccoon', { reason: '第二次' })
  const second = (await store.list())[0]

  assert.equal(second.triggeredAt, first.triggeredAt, '首次触发时刻不能被刷新')
  assert.equal(second.occurrences, 2)
  assert.equal(second.reason, '第二次', '原因取最新一次')
})

test('熔断：clearAll 清空全部', async () => {
  const dir = tempDir()
  const store = new ChannelStore(dir)
  await store.trip('a', { reason: 'x' })
  await store.trip('b', { reason: 'y' })
  assert.equal((await store.list()).length, 2)
  await store.clearAll()
  assert.equal((await store.list()).length, 0)
})

test('熔断：状态落盘，重开实例仍能读到', async () => {
  const dir = tempDir()
  const first = new ChannelStore(dir)
  await first.trip('raccoon', { reason: '持久化测试', errorCode: 200109 })

  const second = new ChannelStore(dir)
  assert.equal(await second.isTripped('raccoon'), true, '熔断必须持久化——重启后不该自动恢复')
})

// ── 白名单：旧格式兼容 ──────────────────────────────────────

test('白名单：旧扁平数组格式仍然生效（不能因升级锁死租户）', () => {
  const tenant = { allowedModels: ['auto', 'glm-5.4'] }
  assert.equal(checkModelAllowed(tenant, 'auto'), true)
  assert.equal(checkModelAllowed(tenant, 'glm-5.4'), true)
  assert.equal(checkModelAllowed(tenant, 'other'), false)
})

test('白名单：新分组格式按渠道判断', () => {
  const tenant = {
    allowedModels: {
      buddy: ['deepseek-v4.1-flash'],
      raccoon: ['sn-sensenova-6-8-flash'],
    },
  }
  assert.equal(checkModelAllowed(tenant, 'deepseek-v4.1-flash'), true)
  assert.equal(checkModelAllowed(tenant, 'sn-sensenova-6-8-flash'), true)
  assert.equal(checkModelAllowed(tenant, 'nope'), false)
})

test('白名单：分组里出现 * 表示该渠道全放行', () => {
  const tenant = { allowedModels: { buddy: ['*'] } }
  assert.equal(checkModelAllowed(tenant, '任意模型'), true)
})

test('白名单：null 表示不限', () => {
  assert.equal(checkModelAllowed({ allowedModels: null }, 'x'), true)
})

test('白名单：归一化把旧数组包成 * 渠道', () => {
  assert.deepEqual(normalizeAllowedModels(['a', 'b']), { '*': ['a', 'b'] })
  assert.equal(normalizeAllowedModels(null), null)
  assert.deepEqual(
    normalizeAllowedModels({ buddy: ['x'] }),
    { buddy: ['x'] },
  )
})


// ── 015：渠道自动暂停（until 到期自动失效）──────────────────────

test('015 熔断：until 到期的自动暂停会自动失效，永久熔断仍保持', async () => {
  const dir = tempDir()
  const store = new ChannelStore(dir)
  const now = 1_800_000_000_000
  await store.trip('raccoon', { reason: '全池受限', until: now + 3600_000 })
  assert.equal(await store.isTripped('raccoon', now), true, '暂停期内仍生效')
  assert.equal(await store.isTripped('raccoon', now + 3600_001), false, '到期自动恢复')
  assert.equal((await store.list(now)).length, 1, '未到期仍在列表中')
  assert.equal((await store.list(now + 3600_001)).length, 0, '到期后列表不再返回')
  await store.trip('raccoon', { reason: '永久熔断' })
  const permanent = (await store.list(now + 999999_999))[0]
  assert.equal(permanent.until, 0, '缺省 until 保持永久熔断兼容')
})

test('036 F2：永久熔断（until=0）不会被后来的定时熔断（until>0）降级', async () => {
  const dir = tempDir()
  const store = new ChannelStore(dir)

  await store.trip('raccoon', { reason: '账号级永久限制 200114', errorCode: 200114 })
  const before = (await store.list())[0]
  assert.equal(before.until, 0, '永久熔断 until=0')

  // 模拟并发请求：先 read 到旧的「未熔断」，再 trip(until=now+30min)
  await store.trip('raccoon', { reason: '风控受限自动暂停', errorCode: 200109, until: Date.now() + 30 * 60_000 })
  const after = (await store.list())[0]
  assert.equal(after.until, 0, '永久熔断不能被定时熔断覆写成定时')
  assert.equal(after.errorCode, 200114, '保留永久熔断的错误码')
  assert.equal(after.reason, '账号级永久限制 200114', '保留永久熔断的原因')
  assert.equal(after.occurrences, before.occurrences + 1, '重复触发仍累加次数')
  assert.equal(after.triggeredAt, before.triggeredAt, '首次触发时刻不变')
})
