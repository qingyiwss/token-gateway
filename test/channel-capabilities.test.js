/**
 * 031：渠道能力表的结构不变量。
 *
 * 这些断言不是为了覆盖率，而是把「渠道语义判断散落在选号路径」这个坑变成结构约束：
 * 新增渠道时若只改 pool.js 却忘了登记能力，这里会直接红灯。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { CHANNEL_SETTINGS } from '../src/settings/channel-schema.js'
import { CHANNEL_CAPABILITIES, capabilitiesOf, slotChannelIds } from '../src/settings/channel-capabilities.js'

function cred(nickname) {
  return { access_token: `tok-${nickname}`, refresh_token: '', expires_at: String(Date.now() + 3600_000), nickname }
}

test('031 能力表：参数页覆盖的每个渠道都必须登记能力，且前缀与渠道 id 一致', () => {
  for (const channel of CHANNEL_SETTINGS) {
    const caps = CHANNEL_CAPABILITIES[channel.id]
    assert.ok(caps, `渠道 ${channel.id} 有参数页但没有能力登记`)
    assert.equal(caps.slot, true, `${channel.id} 有 spendStep 参数，必须走槽位`)
    assert.equal(caps.configPrefix, channel.id, `${channel.id} 的参数前缀必须等于渠道 id`)
    for (const item of channel.items) {
      assert.ok(item.key.startsWith(`${caps.configPrefix}`), `${item.key} 与能力表前缀 ${caps.configPrefix} 不一致`)
    }
  }
})

test('031 能力表：枚举值合法，槽位渠道与 slotChannelIds 一致且按注册顺序', () => {
  const counters = new Set(['usage', 'billDelta', 'none'])
  const recoveries = new Set(['midnight', 'ledger'])
  const throttles = new Set(['queue', 'reject', 'none'])
  const restrictedBases = new Set(['channel', 'code'])
  for (const [id, caps] of Object.entries(CHANNEL_CAPABILITIES)) {
    assert.ok(counters.has(caps.counter), `${id}.counter 非法`)
    assert.ok(recoveries.has(caps.recovery), `${id}.recovery 非法`)
    assert.ok(throttles.has(caps.throttle), `${id}.throttle 非法`)
    assert.ok(restrictedBases.has(caps.restrictedBase), `${id}.restrictedBase 非法`)
    assert.equal(typeof caps.channelPauseOnRestricted, 'boolean', `${id}.channelPauseOnRestricted 必须是布尔值`)
    // 槽位渠道必须有计数来源；不计数就没法判「本步是否达步长」。
    if (caps.slot) assert.notEqual(caps.counter, 'none', `${id} 走槽位但 counter=none`)
  }
  assert.deepEqual(slotChannelIds(), ['buddy', 'raccoon'])
  assert.equal(CHANNEL_CAPABILITIES.codearts.slot, false, 'codearts 不在 031 范围，不能启用槽位')
})

test('031 能力表：未登记的渠道按中性兜底（不槽位、不节流、不计数）', () => {
  const caps = capabilitiesOf('mystery')
  assert.equal(caps.slot, false)
  assert.equal(caps.counter, 'none')
  assert.equal(caps.throttle, 'none')
  assert.equal(caps.channelPauseOnRestricted, false, '未知渠道不能连带暂停整条渠道')
  assert.equal(capabilitiesOf('mystery'), capabilitiesOf('another-unknown'), '未知渠道共用同一份兜底')
})

test('031 pool：排队预算按渠道取，不再一律用商汤的参数', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-031-queue-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const config = {
      load: async () => ({
        buddyQueueTimeoutMs: 5000,
        raccoonQueueTimeoutMs: 20000,
      }),
    }
    const pool = new Pool({ store, config })
    assert.equal(await pool.queueTimeoutMsFor('buddy'), 5000)
    assert.equal(await pool.queueTimeoutMsFor('raccoon'), 20000)
    // 未登记/非槽位渠道沿用 raccoon 前缀的键（与 031 之前一致），不是「不许超时」。
    assert.equal(await pool.queueTimeoutMsFor('codearts'), 20000, 'codearts 沿用 raccoon 前缀')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('031 能力表：buddy 用 SSE 计数+次日零点恢复，raccoon 用账单差+台账时刻恢复', () => {
  assert.equal(capabilitiesOf('buddy').counter, 'usage')
  assert.equal(capabilitiesOf('buddy').recovery, 'midnight')
  assert.equal(capabilitiesOf('buddy').throttle, 'queue')
  assert.equal(capabilitiesOf('raccoon').counter, 'billDelta')
  assert.equal(capabilitiesOf('raccoon').recovery, 'ledger')
  assert.equal(capabilitiesOf('raccoon').throttle, 'reject')
  // 027 的止损策略只对商汤成立；buddy 11140 只冷却账号、不暂停整条渠道。
  assert.equal(capabilitiesOf('raccoon').channelPauseOnRestricted, true)
  assert.equal(capabilitiesOf('buddy').channelPauseOnRestricted, false)
  assert.equal(capabilitiesOf('codearts').channelPauseOnRestricted, false)
})

test('031 pool：未登记渠道不继承任何渠道的并发与间隔参数', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cbg-031-caps-'))
  try {
    const store = new Store(path.join(dir, 'accounts.json'))
    const account = toAccountEntry(cred('甲'), { nickname: '甲', provider: 'mystery' })
    await store.mutate(state => ({ ...state, accounts: [account] }))
    const config = {
      load: async () => ({
        raccoonMaxConcurrency: 1, raccoonMinIntervalMs: 1000,
        buddyMaxConcurrency: 1, buddyMinIntervalMs: 1000,
      }),
    }
    const pool = new Pool({ store, config })
    const startedAt = Date.now()
    const picked = await Promise.all(Array.from({ length: 3 }, () => pool.pick('m', new Set(), 'mystery')))
    assert.equal(picked.filter(Boolean).length, 3)
    assert.ok(Date.now() - startedAt < 500, '未登记渠道不该被 1000ms 间隔或并发 1 挡住')
    assert.equal(await pool.shiftHolder('mystery'), null, '未登记渠道不该有槽位')
    assert.equal(await pool.queueTimeoutMsFor('mystery'), 30_000, '未知渠道的排队预算退回 30 秒默认值')
    for (const one of picked) pool.release(one.account.id)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
