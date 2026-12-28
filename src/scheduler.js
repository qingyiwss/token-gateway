/**
 * 定时任务：每天自动跑签到。
 *
 * ## 为什么用「每天 HH:MM」而不是 cron 表达式
 *
 * 这个功能只有一件事要做——每天跑一次。cron 表达式给的是灵活性，代价是
 * 用户要学语法、写错了要调试。一个时刻下拉框够用。
 *
 * ## 为什么不用系统 crontab
 *
 * 部署在 Docker 里，容器内的 cron 需要额外进程管理；而且配置要跟着数据目录
 * 走（容器重建后还在）。用 Node 自己的定时器 + 持久化配置最省事。
 *
 * ## 时区固定北京时间
 *
 * 上游的每日积分按北京时间 0 点重置。如果按服务器本地时区（可能是 UTC）
 * 算"每天 09:00"，会在北京时间 17:00 跑——签到不会失败，但会晚一整天。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

/** 北京时间相对 UTC 的偏移。 */
const BEIJING_OFFSET_MS = 8 * 3600 * 1000

/** 一天的毫秒数。 */
const DAY_MS = 24 * 3600 * 1000

const FILE_MODE = 0o600

/**
 * 算出「下一个北京时间 HH:MM」的 UTC 毫秒。
 *
 * 思路：把当前时间平移到北京时区，在那个坐标系里算出下一个时刻，
 * 再平移回 UTC。这样不用依赖服务器时区设置。
 */
export function nextRunAt(nowMs, hour, minute) {
  const shifted = new Date(nowMs + BEIJING_OFFSET_MS)

  // 在北京时区坐标系里构造今天的 HH:MM
  const candidate = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    hour,
    minute,
    0,
    0,
  ) - BEIJING_OFFSET_MS

  // 已经过了就明天
  return candidate > nowMs ? candidate : candidate + DAY_MS
}

/** 校验并归一化时刻配置。 */
export function normalizeSchedule(input = {}) {
  const enabled = input.enabled === true
  const rawHour = Number(input.hour)
  const rawMinute = Number(input.minute)

  const hour = Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23 ? rawHour : 9
  const minute = Number.isInteger(rawMinute) && rawMinute >= 0 && rawMinute <= 59 ? rawMinute : 0

  return { enabled, hour, minute }
}

/**
 * 定时任务的状态与执行记录。
 *
 * 配置与记录都落盘，容器重启后还在——签到是每日动作，
 * 重启就把"上次跑成功没"忘掉会很麻烦。
 */
export class CheckinScheduler {
  #file
  #timer = null
  #queue = Promise.resolve()
  #state = null
  #log
  #run
  /** @param {{ file: string, log?: Function, run?: Function }} options */
  constructor({ file, log = () => {}, run = async () => [] }) {
    this.#file = file
    this.#log = log
    this.#run = run
  }

  async read() {
    if (this.#state !== null) return this.#state
    try {
      const text = await fs.readFile(this.#file, 'utf8')
      const parsed = JSON.parse(text)
      this.#state = {
        schedule: normalizeSchedule(parsed?.schedule ?? {}),
        history: Array.isArray(parsed?.history) ? parsed.history : [],
        lastRunAt: Number(parsed?.lastRunAt ?? 0) || null,
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.#state = { schedule: normalizeSchedule({}), history: [], lastRunAt: null }
    }
    return this.#state
  }

  async #persist(next) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: FILE_MODE })
    await fs.rename(temporary, this.#file)
    await fs.chmod(this.#file, FILE_MODE).catch(() => {})
    this.#state = next
  }

  /**
   * 更新配置。传 `enabled` 会同时启停定时器。
   */
  async configure(patch = {}) {
    const state = await this.read()
    const schedule = normalizeSchedule({ ...state.schedule, ...patch })
    await this.#persist({ ...state, schedule })
    this.#reschedule()
    return schedule
  }

  /** 当前计划的下次执行时刻（UTC 毫秒）。未启用时返回 null。 */
  async nextRunAt() {
    const state = await this.read()
    if (!state.schedule.enabled) return null
    return nextRunAt(Date.now(), state.schedule.hour, state.schedule.minute)
  }

  /** 启停定时器。 */
  #reschedule() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }

    void this.read().then(state => {
      if (!state.schedule.enabled) return

      const wait = nextRunAt(Date.now(), state.schedule.hour, state.schedule.minute) - Date.now()
      this.#log(`[scheduler] 下次签到：${new Date(Date.now() + wait).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`)

      this.#timer = setTimeout(() => {
        void this.runNow('scheduled').finally(() => this.#reschedule())
      }, Math.max(wait, 1000))
      // 不挡住进程退出
      this.#timer.unref?.()
    })
  }

  /** 启动时调用：读配置并挂上定时器。 */
  async start() {
    await this.read()
    this.#reschedule()
  }

  /**
   * 立刻跑一次，结果记入历史。
   *
   * 串行化：手动点「立即执行」时如果定时任务正在跑，不并发。
   */
  async runNow(trigger = 'manual') {
    const run = async () => {
      const startedAt = Date.now()
      let results = []
      let error = null
      try {
        // 037：把触发来源透传下去——自动路径要遵守 08:00 时间窗，手动不受限。
        results = await this.#run(trigger)
      } catch (e) {
        error = String(e?.message ?? e)
      }

      const state = await this.read()
      const entry = {
        at: startedAt,
        trigger,
        ms: Date.now() - startedAt,
        ok: error === null,
        ...(error === null ? {} : { error }),
        results: Array.isArray(results) ? results : [],
      }

      // 只留最近 30 次：要看"昨天跑成功没"，不需要无限历史
      const history = [entry, ...state.history].slice(0, 30)
      await this.#persist({ ...state, history, lastRunAt: startedAt })

      const claimed = entry.results.filter(r => r.kind === 'claimed')
      const totalCredit = claimed.reduce((sum, r) => sum + (Number(r.credit) || 0), 0)
      this.#log(`[scheduler] ${trigger} 执行完成：${claimed.length}/${entry.results.length} 有动作，${totalCredit} credit，${entry.ms}ms`)

      return entry
    }

    const chained = this.#queue.then(run, run)
    this.#queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  stop() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }
}
