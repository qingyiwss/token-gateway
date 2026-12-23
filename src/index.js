#!/usr/bin/env node
/**
 * 入口：加载配置 → 打开账号池与用量库 → 起 HTTP 服务 → 起续期巡检。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config } from './config.js'
import { Store } from './store.js'
import { ShiftStore } from './shift.js'
import { RaccoonLedgerStore, grantLotsFromBills } from './raccoon-ledger.js'
import { createBillingContext } from './billing.js'
import { Pool } from './pool.js'
import { createServer } from './server.js'
import { openUsageDb, closeUsageDb, usageStats } from './usage.js'
import { ensureDefaultTenant } from './tenant.js'
import { ComboStore } from './combo-store.js'
import { ChannelStore } from './breaker.js'
import { CheckinScheduler } from './scheduler.js'
import { notifyWebhook } from './breaker.js'
import { claimBuddyCheckin } from './claim/buddy.js'
import { fetchRaccoonClaimStatus } from './claim/raccoon.js'
import { registerProvider, listProviders, getProvider } from './providers/registry.js'
import { buddyProvider } from './providers/buddy.js'
import { raccoonProvider } from './providers/raccoon.js'
import { codeartsProvider } from './providers/codearts/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 简单日志：带时间戳写 stdout，同时可选追加到文件。不记请求体。
 *
 * 两个必须守住的点：
 * 1. **WriteStream 必须有 'error' 监听**。没有监听时 Node 会把 'error' 抛成
 *    uncaughtException —— 而写失败是异步的，落不在 main().catch 的保护范围内，
 *    配合 systemd Restart=always 就是每 3 秒重启一次的循环，且日志里看不出原因
 *    （因为根本写不进去）。
 * 2. **日志必须轮转**。Caddy 那份只轮转访问日志；应用日志如果只 append，
 *    迟早把 20G 盘写满，而盘满又会连锁触发别的失败。
 */
export function makeLogger({ logFile, maxBytes = 20 * 1024 * 1024, keep = 3 }) {
  let stream = null
  let written = 0
  let broken = false

  if (typeof logFile === 'string' && logFile !== '') {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      written = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0
      stream = fs.createWriteStream(logFile, { flags: 'a' })
      // 写失败降级为「只写 stdout」，绝不让它冒泡成 uncaughtException。
      stream.on('error', error => {
        broken = true
        console.error(`日志文件不可写，已降级为仅 stdout：${error?.message ?? error}`)
      })
    } catch (error) {
      console.error(`日志文件打开失败，已降级为仅 stdout：${error?.message ?? error}`)
    }
  }

  function rotateIfNeeded() {
    const target = logFile
    if (target === undefined || target === '' || stream === null || broken) return
    if (written < maxBytes) return
    try {
      stream.end()
      // gateway.log.2 ← gateway.log.1 ← gateway.log
      for (let index = keep - 1; index >= 1; index -= 1) {
        const from = index === 1 ? target : `${target}.${index - 1}`
        const to = `${target}.${index}`
        if (fs.existsSync(from)) fs.renameSync(from, to)
      }
      written = 0
      stream = fs.createWriteStream(target, { flags: 'a' })
      stream.on('error', () => { broken = true })
    } catch (error) {
      broken = true
      console.error(`日志轮转失败，已降级：${error?.message ?? error}`)
    }
  }

  return message => {
    const line = `${new Date().toISOString()} ${message}`
    console.log(line)
    if (stream !== null && !broken) {
      written += Buffer.byteLength(line) + 1
      stream.write(`${line}\n`)
      rotateIfNeeded()
    }
  }
}

async function main() {
  const dataDir = process.env.CBG_DATA_DIR ?? path.join(ROOT, 'data')
  fs.mkdirSync(dataDir, { recursive: true })

  const config = new Config(path.join(dataDir, 'config.json'))
  const settings = await config.load()
  const log = makeLogger({ logFile: settings.logFile })

  const store = new Store(path.join(dataDir, 'accounts.json'))
  // 渠道熔断状态。与账号池同目录。必须在 pool 之前建好——pool 构造时要拿到它。
  const channelStore = new ChannelStore(dataDir)
  // 027：raccoon 时段独占轮值状态（重启不丢）。
  const shiftStore = new ShiftStore(dataDir)
  // 030：每日积分批次台账 + 「今日已用」同步读（选号路径不能 await）。
  const ledger = new RaccoonLedgerStore(dataDir)
  const billing = createBillingContext()
  const pool = new Pool({
    store, channelStore, log, config, shiftStore, ledger,
    spend: (account, now) => billing.todaySpendOf(account, now),
  })

  // 注册渠道适配器。顺序无关，按 id 查找。
  //
  // 在这里集中注册（而不是各模块自己注册）的好处：启动日志能一次列出
  // 当前支持的渠道，出问题时一眼看出"是不是某个渠道没加载"。
  registerProvider(buddyProvider)
  registerProvider(raccoonProvider)
  registerProvider(codeartsProvider)

  // 用量库。与账号池同目录，便于一起备份。
  const usageDb = openUsageDb(path.join(dataDir, 'usage.db'))

  // 组合路由配置。与账号池同目录。
  const comboStore = new ComboStore(path.join(dataDir, 'combos.json'))

  // 首次启动时用现有的 accessKey 建默认租户——已接入的调用方一行都不用改。
  const seeded = ensureDefaultTenant(usageDb, settings.accessKey)
  if (seeded.created) {
    log('[tenant] 已用现有 accessKey 创建默认租户（旧 key 继续可用）')
  }

  // 定时签到。执行体放在这里而不是 server.js，因为它要读写账号池。
  const scheduler = new CheckinScheduler({
    file: path.join(dataDir, 'schedule.json'),
    log,
    run: async () => {
      const state = await store.read()
      const results = []

      for (const account of state.accounts) {
        if (account.enabled === false) continue
        const providerId = String(account.provider ?? 'buddy')

        try {
          if (providerId === 'buddy') {
            const outcome = await claimBuddyCheckin(account.credential, getProvider('buddy'))
            results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })
          } else if (providerId === 'raccoon') {
            const status = await fetchRaccoonClaimStatus(account.credential)
            const outcome = status.claimable === true
              ? { kind: 'needs-manual', points: status.points, message: `今日 ${status.points || 300} 积分待手动领取` }
              : status.claimable === false
                ? { kind: 'already', points: status.claimedPoints ?? 0, message: '今天已领取' }
                : { kind: 'failed', message: status.reason ?? '查询失败' }
            results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })
          } else if (providerId === 'codearts') {
            const adapter = getProvider(providerId)
            const outcome = typeof adapter.runCheckin === 'function'
              ? await adapter.runCheckin(account.credential)
              : { kind: 'failed', message: '该渠道未提供签到实现' }
            results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })
          }
        } catch (error) {
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: providerId,
            kind: 'failed',
            message: String(error?.message ?? error).slice(0, 150),
          })
        }
        // 账号之间留间隔，避免瞬时并发触发风控
        await new Promise(resolve => setTimeout(resolve, 800))
      }

      // 商汤只能手动领，有待领取时推一条企微提醒。
      // 推送失败不影响签到本身——它只是通知。
      const pendingRaccoon = results.filter(r => r.provider === 'raccoon' && r.kind === 'needs-manual')
      if (pendingRaccoon.length > 0) {
        const settings = await config.load().catch(() => ({}))
        const total = pendingRaccoon.reduce((sum, r) => sum + (Number(r.points) || 300), 0)
        void notifyWebhook(settings.wecomWebhookUrl, {
          title: '商汤积分待领取',
          lines: [
            `**账号**：${pendingRaccoon.map(r => r.nickname || r.id).join('、')}`,
            `**合计**：${total} 积分`,
            `**说明**：上游已改为手动领取，需过验证码，无法自动完成`,
            // 不写死地址：这个仓库是公开的，部署域名不该出现在代码里。
            // 提醒只说"去管理台"，用户自己知道地址。
            `**操作**：打开管理台 → 账号 → 补领商汤积分`,
          ],
        })
      }

      return results
    },
  })

  // 030：每日积分批次台账。与 09:00 签到是两个独立任务（种子文件分开，日志分开看），
  // 默认北京时间 08:00 采一次：早点跑完，白天的选号就能按「谁先作废」排。
  const ledgerScheduler = new CheckinScheduler({
    file: path.join(dataDir, 'raccoon-ledger-job.json'),
    log,
    run: async () => {
      const state = await store.read()
      const results = []
      for (const account of state.accounts) {
        if (account.enabled === false) continue
        if (String(account.provider ?? 'buddy') !== 'raccoon') continue
        try {
          const body = await billing.raccoonBillsBody(account)
          const outcome = await ledger.record(account.id, grantLotsFromBills(body, Date.now()))
          results.push({ id: account.id, nickname: account.nickname, provider: 'raccoon', kind: 'ok', ...outcome })
        } catch (error) {
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: 'raccoon',
            kind: 'failed',
            message: String(error?.message ?? error).slice(0, 150),
          })
        }
        // 与签到同一条风控纪律：账号之间留间隔。
        await new Promise(resolve => setTimeout(resolve, 800))
      }
      if (results.length > 0) {
        const added = results.reduce((sum, row) => sum + (Number(row.added) || 0), 0)
        log(`[ledger] 台账采集完成：${results.length} 个账号，新增 ${added} 个批次`)
      }
      return results
    },
  })
  if (settings.raccoonLedgerEnabled !== false) {
    await ledgerScheduler.configure({
      enabled: true,
      hour: Number(settings.raccoonLedgerHour ?? 8),
      minute: Number(settings.raccoonLedgerMinute ?? 0),
    })
  } else {
    await ledgerScheduler.configure({ enabled: false })
  }

  /**
   * 030：错过了今天的 08:00 就补跑一次。
   *
   * `CheckinScheduler.start()` 只挂「下一次」定时器，不会回补今天已经过去的那个点；
   * 网关白天重启（部署、改配置）时当天台账就是空的，排序会退化成按余额。
   */
  const catchUpLedger = async () => {
    if (settings.raccoonLedgerEnabled === false) return
    const state = await ledgerScheduler.read()
    if (state.schedule?.enabled !== true) return
    const now = Date.now()
    // 北京时间当天 08:00（配置可改）对应的 UTC 毫秒。
    const day = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
    const hh = String(Number(state.schedule.hour ?? 8)).padStart(2, '0')
    const mm = String(Number(state.schedule.minute ?? 0)).padStart(2, '0')
    const instant = Date.parse(`${day}T${hh}:${mm}:00+08:00`)
    if (!Number.isFinite(instant) || now < instant) return
    if (Number(state.lastRunAt ?? 0) >= instant) return
    log('[ledger] 今天这个点还没采过，启动后补跑一次')
    await ledgerScheduler.runNow('catch-up')
  }

  const { server, primeKeys, listen } = createServer({ config, pool, store, usageDb, comboStore, channelStore, scheduler, ledgerScheduler, billing, log })
  primeKeys(settings)
  const address = await listen()

  // 启动后立刻预热余额缓存，让首次选号就能用上「优先烧快过期积分」的判据。
  // 失败不影响启动——余额只是辅助判据。
  void scheduler.start().catch(error => log(`[scheduler] 启动失败：${error?.message ?? error}`))
  void ledgerScheduler.start()
    .then(catchUpLedger)
    .catch(error => log(`[ledger] 定时任务启动失败：${error?.message ?? error}`))
  void pool.refreshTripped().catch(error => log(`[breaker] 刷新熔断状态失败：${error?.message ?? error}`))
  void pool.warmBalances().catch(error => log(`[balance] 预热失败：${error?.message ?? error}`))

  const stats = usageStats(usageDb)
  log(`Token Gateway 已启动 http://${address.address}:${address.port}`)
  log(`管理台 http://${address.address}:${address.port}/admin （需要 adminKey）`)
  log(`对外接口 <base>/v1/chat/completions （需要租户 key）`)
  log(`用量库 ${path.join(dataDir, 'usage.db')}，现有 ${stats.rows} 条记录`)
  log(`已注册渠道：${listProviders().map(p => `${p.id}(${p.displayName})`).join(', ')}`)

  // 续期巡检：每 10 分钟挑**最临期**的账号提前续掉，避免请求路径上才发现要续。
  // 只续一个，是为了不让一次巡检把多个账号的 refresh_token 一起消耗掉
  // （上游 refresh_token 是否一次性未验证，见 spec 的 A1 假设）。
  const sweep = setInterval(async () => {
    try {
      // 顺带刷新余额缓存（60 秒 TTL，10 分钟一次足够）
      await pool.refreshTripped().catch(() => null)
      await pool.warmBalances().catch(() => null)
      // 030：商汤今日消耗只能在这里刷新——选号路径只读缓存（每轮 pick 打账单会被风控）。
      if (Number(settings.raccoonSpendStep ?? 0) > 0) {
        const raccoon = (await store.read()).accounts.filter(account =>
          String(account.provider ?? '') === 'raccoon' && account.enabled !== false)
        for (const account of raccoon) {
          await billing.warmTodaySpend(account).catch(() => null)
        }
      }

      const due = await pool.mostExpiring()
      if (due === null) return
      const credential = await pool.forceRefresh(due.id)
      log(
        credential === null
          ? `[sweep] 账号 ${due.nickname} 续期未成功，留待请求时重试`
          : `[sweep] 账号 ${due.nickname} 已提前续期`,
      )
    } catch (error) {
      log(`[sweep] 巡检失败：${error?.message ?? error}`)
    }
  }, 10 * 60 * 1000)
  sweep.unref?.()

  const shutdown = async signal => {
    log(`收到 ${signal}，正在关闭…`)
    clearInterval(sweep)
    await new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections?.()
    })
    // 先关服务再关库：避免在途请求写已关闭的连接。
    closeUsageDb(usageDb)
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch(error => {
  console.error(`启动失败：${error?.stack ?? error}`)
  process.exit(1)
})
