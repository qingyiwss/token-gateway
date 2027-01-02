/**
 * 配置与密钥。
 *
 * 两把钥分权：`accessKey` 给调用方（打 /v1/*），`adminKey` 管后台（打 /admin/*）。
 * 分开的理由是爆炸半径——把网关 key 发给一个 agent，不该顺带把「增删账号、
 * 读别人账号列表」的能力一起交出去。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { SESSION_DEFAULTS } from './settings/session-schema.js'

const FILE_MODE = 0o600

export class Config {
  #file
  #data = null
  #mtimeMs = 0
  #patchQueue = Promise.resolve()

  constructor(file) {
    this.#file = file
  }

  async load() {
    // 027：配置文件被外部修改（mtime 变化）时重新读取，让配置项热更新生效。
    if (this.#data !== null) {
      try {
        const stat = await fs.stat(this.#file)
        if (stat.mtimeMs === this.#mtimeMs) return this.#data
      } catch {
        return this.#data
      }
      this.#data = null
    }
    let stored = null
    try {
      stored = JSON.parse(await fs.readFile(this.#file, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }

    const env = process.env
    const data = {
      port: numberOr(env.CBG_PORT, stored?.port, 8327),
      host: String(env.CBG_HOST ?? stored?.host ?? '127.0.0.1'),
      accessKey: String(env.CBG_ACCESS_KEY ?? stored?.accessKey ?? ''),
      adminKey: String(env.CBG_ADMIN_KEY ?? stored?.adminKey ?? ''),
      modelsTtlMs: numberOr(env.CBG_MODELS_TTL_MS, stored?.modelsTtlMs, 5 * 60 * 1000),
      upstreamTimeoutMs: numberOr(env.CBG_UPSTREAM_TIMEOUT_MS, stored?.upstreamTimeoutMs, 300_000),
      maxRetries: numberOr(env.CBG_MAX_RETRIES, stored?.maxRetries, 3),
      logFile: String(env.CBG_LOG_FILE ?? stored?.logFile ?? ''),
      // 企业微信「消息推送」webhook。为空则不推送。
      //
      // 环境变量优先于配置文件：容器部署时用 CBG_WECOM_WEBHOOK 更省事，
      // 也避免把 webhook key 写进挂载的 config.json。
      wecomWebhookUrl: String(env.CBG_WECOM_WEBHOOK ?? stored?.wecomWebhookUrl ?? ''),
      // raccoon 渠道的并发节流（018）：单账号在途上限、满载排队超时、模型级限流冷却。
      raccoonMaxConcurrency: numberOr(env.CBG_RACCOON_MAX_CONCURRENCY, stored?.raccoonMaxConcurrency, 3),
      raccoonQueueTimeoutMs: numberOr(env.CBG_RACCOON_QUEUE_TIMEOUT_MS, stored?.raccoonQueueTimeoutMs, 30_000),
      raccoonModelRateLimitMs: numberOr(env.CBG_RACCOON_MODEL_RATE_LIMIT_MS, stored?.raccoonModelRateLimitMs, 25 * 60 * 1000),
      // 019：商汤流式空闲超时（毫秒，0 = 关闭）。首字超时管响应头后第一块，分块超时管相邻两块间隔。
      raccoonFirstTokenTimeoutMs: numberOr(env.CBG_RACCOON_FIRST_TOKEN_TIMEOUT_MS, stored?.raccoonFirstTokenTimeoutMs, 120_000),
      raccoonChunkTimeoutMs: numberOr(env.CBG_RACCOON_CHUNK_TIMEOUT_MS, stored?.raccoonChunkTimeoutMs, 120_000),
      // 管理台 /accounts 等商汤账单的同步预算（020）：超时先返回列表，账单在后台继续查。
      raccoonBillsBudgetMs: numberOr(env.CBG_RACCOON_BILLS_BUDGET_MS, stored?.raccoonBillsBudgetMs, 4_000),
      // 024：商汤每账号节流（毫秒/次数/毫秒，0 = 关闭）。最小间隔带 0–25% 抖动；
      // 每小时上限按滑动 60 分钟窗口计（内存，重启清零）；风控恢复后进入降速期。
      // 028/031：小时上限默认关闭（031 的槽位不再按时间交班，但小时上限仍是硬上限）；
      // 最小间隔对齐参考项目（5115 fork 800ms+0–400ms）取 1000ms。
      raccoonMinIntervalMs: numberOr(env.CBG_RACCOON_MIN_INTERVAL_MS, stored?.raccoonMinIntervalMs, 1_000),
      raccoonHourlyLimit: numberOr(env.CBG_RACCOON_HOURLY_LIMIT, stored?.raccoonHourlyLimit, 0),
      raccoonRampUpMs: numberOr(env.CBG_RACCOON_RAMP_UP_MS, stored?.raccoonRampUpMs, 30 * 60 * 1000),
      // 027：首个受限即暂停渠道的时长（毫秒，0 = 关闭）。
      raccoonRestrictedPauseMs: numberOr(env.CBG_RACCOON_RESTRICTED_PAUSE_MS, stored?.raccoonRestrictedPauseMs, 30 * 60 * 1000),
      // 031：重评步长（积分）——槽位内的号累计消耗满 step 才重新按「谁先到期」选号。
      // 不是每日额度：不跨日归零，也没有「全员超额」。旧配置里的 raccoonDailyQuota 回填到步长。
      raccoonSpendStep: numberOr(env.CBG_RACCOON_SPEND_STEP, stored?.raccoonSpendStep ?? stored?.raccoonDailyQuota, 300),
      // 031：buddy 渠道的独立节流（此前 buddy 借用商汤的并发/间隔参数）。
      // 小时上限 0 = 关闭；rampUp 用于 11140 风控恢复后的降速；spendStep 是 buddy 的重评步长。
      buddyMaxConcurrency: numberOr(env.CBG_BUDDY_MAX_CONCURRENCY, stored?.buddyMaxConcurrency, 5),
      buddyQueueTimeoutMs: numberOr(env.CBG_BUDDY_QUEUE_TIMEOUT_MS, stored?.buddyQueueTimeoutMs, 30_000),
      buddyMinIntervalMs: numberOr(env.CBG_BUDDY_MIN_INTERVAL_MS, stored?.buddyMinIntervalMs, 500),
      buddyHourlyLimit: numberOr(env.CBG_BUDDY_HOURLY_LIMIT, stored?.buddyHourlyLimit, 0),
      buddyRampUpMs: numberOr(env.CBG_BUDDY_RAMP_UP_MS, stored?.buddyRampUpMs, 30 * 60 * 1000),
      buddyRestrictedPauseMs: numberOr(env.CBG_BUDDY_RESTRICTED_PAUSE_MS, stored?.buddyRestrictedPauseMs, 2 * 3600 * 1000),
      buddySpendStep: numberOr(env.CBG_BUDDY_SPEND_STEP, stored?.buddySpendStep, 100),
      // 044：会话级粘性路由与活跃会话错峰占槽（纯内存，重启清零）。
      sessionActiveMs: numberOr(env.CBG_SESSION_ACTIVE_MS, stored?.sessionActiveMs, SESSION_DEFAULTS.sessionActiveMs),
      sessionTtlMs: numberOr(env.CBG_SESSION_TTL_MS, stored?.sessionTtlMs, SESSION_DEFAULTS.sessionTtlMs),
      sessionMaxSpend: numberOr(env.CBG_SESSION_MAX_SPEND, stored?.sessionMaxSpend, SESSION_DEFAULTS.sessionMaxSpend),
      sessionMaxRequests: numberOr(env.CBG_SESSION_MAX_REQUESTS, stored?.sessionMaxRequests, SESSION_DEFAULTS.sessionMaxRequests),
      raccoonLedgerEnabled: env.CBG_RACCOON_LEDGER === undefined
        ? stored?.raccoonLedgerEnabled !== false
        : env.CBG_RACCOON_LEDGER !== '0' && env.CBG_RACCOON_LEDGER !== 'false',
      raccoonLedgerHour: numberOr(env.CBG_RACCOON_LEDGER_HOUR, stored?.raccoonLedgerHour, 8),
      raccoonLedgerMinute: numberOr(env.CBG_RACCOON_LEDGER_MINUTE, stored?.raccoonLedgerMinute, 0),
    }

    let dirty = stored === null
    // 缺 key 就生成：两把都用 32 字节 base64url（43 字符），与常见网关同形。
    if (data.accessKey === '') {
      data.accessKey = randomKey()
      dirty = true
    }
    if (data.adminKey === '') {
      data.adminKey = randomKey()
      dirty = true
    }
    if (dirty) {
      await this.#persist(data)
    }
    this.#data = data
    try { this.#mtimeMs = (await fs.stat(this.#file)).mtimeMs } catch { this.#mtimeMs = 0 }
    return data
  }

  async #persist(data) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: FILE_MODE })
    await fs.rename(temporary, this.#file)
    await fs.chmod(this.#file, FILE_MODE).catch(() => {})
    try { this.#mtimeMs = (await fs.stat(this.#file)).mtimeMs } catch { this.#mtimeMs = 0 }
  }

  /** 031：读配置文件里的原始键（参数页判断「来源=配置文件」用；读不到按空对象）。 */
  async stored() {
    try {
      return JSON.parse(await fs.readFile(this.#file, 'utf8'))
    } catch {
      return {}
    }
  }

  /** 管理台改完配置后热更新（只需要保留 key 之类的小项）。 */
  async patch(partial) {
    // 读-改-写串行化：并发保存（两个管理员同时点保存、或保存与其它 patch）
    // 会各自基于同一份旧值 merge，后写的把先写的改动吞掉。
    const run = async () => {
      const current = await this.load()
      const next = { ...current, ...partial }
      await this.#persist(next)
      this.#data = next
      return next
    }
    const chained = this.#patchQueue.then(run, run)
    this.#patchQueue = chained.then(() => undefined, () => undefined)
    return chained
  }
}

function randomKey() {
  return crypto.randomBytes(32).toString('base64url')
}

function numberOr(envValue, storedValue, fallback) {
  for (const candidate of [envValue, storedValue]) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    const value = Number(candidate)
    if (Number.isFinite(value) && value >= 0) return value
  }
  return fallback
}

/** 定时比较，避免逐字符泄露长度与前缀。 */
export function keyEquals(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false
  if (expected === '') return false
  const a = Buffer.from(presented)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}
