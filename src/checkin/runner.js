/**
 * 每日签到的统一执行器（037）。
 *
 * ## 为什么单独一个模块
 *
 * 原来 `src/index.js:137` 与 `src/admin/routes.js:467` 各有一份几乎相同的循环：
 * 遍历账号 → 按渠道分派 → 账号间固定 800ms。两边改一边漏一边是迟早的事，
 * 而「跳过冷却账号 / 随机延迟 / 失败重试」这类防风控参数最不该有两份。
 *
 * ## 为什么这些参数
 *
 * 账号是共享的真金白银，签到又是每天必发的一批写请求。参数取自
 * raccoon2api-hub 的实测经验（见 docs/specs/037）：
 * - 每天 08:00 前不跑：上游按北京时间 0 点重置，太早跑会撞上重置窗口；
 * - 账号间 3–8s 随机 + 打乱顺序：固定间隔与固定顺序看起来像定时脚本；
 * - 每号每日最多 3 次、间隔 ≥1h：失败是常态（网络抖动/上游抽风），
 *   但当日重试无限等于持续探测，会加深风控标记。
 *
 * ## 依赖全部注入
 *
 * store / channelStore / log / sleep / random 都由调用方传入。这样：
 * 测试不用起进程、不用真 sleep；生产由 index.js 与 admin 路由共用同一份。
 */

import { beijingDayKey, fetchRaccoonClaimStatus } from '../claim/raccoon.js'
import { claimBuddyCheckin } from '../claim/buddy.js'
import { getProvider } from '../providers/registry.js'

/** 北京时间相对 UTC 的偏移。 */
const BEIJING_OFFSET_MS = 8 * 3600 * 1000

/** 默认参数。所有值都可通过 options.config 覆盖（测试与后续配置项用）。 */
export const CHECKIN_DEFAULTS = {
  /** 北京时间；自动路径早于此刻不跑。 */
  earliestHour: 8,
  /** 账号间最小间隔（毫秒）。 */
  delayMinMs: 3000,
  /** 账号间最大间隔（毫秒）。0 表示不等待（测试用）。 */
  delayMaxMs: 8000,
  /** 每账号每日最多尝试次数。 */
  maxAttemptsPerDay: 3,
  /** 两次尝试之间的最小间隔（毫秒）。 */
  retryGapMs: 3600_000,
  /** 打乱执行顺序。 */
  shuffle: true,
}

/** 当日已「有结果」的 kind：成功，或今日不可能再变的状态，不再自动重试。
 * 注意不含 needs-manual：用户当天可能去浏览器领掉，再点签到应能刷新成 already。 */
const FINISHED_KINDS = new Set(['claimed', 'already', 'already-claimed', 'inactive'])

/** 同一进程内只允许一次签到在跑（scheduler 与 admin 手动可能撞上）。 */
let inFlight = false

/** 北京时间的「小时」（0-23）。 */
function beijingHour(nowMs) {
  return new Date(nowMs + BEIJING_OFFSET_MS).getUTCHours()
}

/** 原地洗牌。 */
function shuffleInPlace(list, random) {
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    ;[list[index], list[swap]] = [list[swap], list[index]]
  }
  return list
}

/** 今天已有终态结果（成功/无资格）返回跳过原因，否则 null。 */
function finishedReasonOf(account, today) {
  const checkin = account.checkin !== null && typeof account.checkin === 'object' ? account.checkin : null
  if (checkin === null || checkin.date !== today) return null
  return FINISHED_KINDS.has(String(checkin.kind ?? '')) ? 'finished-today' : null
}

/** 次数/间隔限制。手动触发默认不受限（用户主动点按钮），自动触发必守。 */
function limitReasonOf(account, today, now, config) {
  const checkin = account.checkin !== null && typeof account.checkin === 'object' ? account.checkin : null
  if (checkin === null || checkin.date !== today) return null
  if (Number(checkin.attempts ?? 0) >= config.maxAttemptsPerDay) return 'attempt-limit'
  const last = Number(checkin.lastAttemptAt ?? 0)
  if (last > 0 && now - last < config.retryGapMs) return 'retry-gap'
  return null
}

/** 跳过的可读文案（进 results 给前端看）。只覆盖会进 results 的跳过原因。 */
function skipMessage(reason) {
  switch (reason) {
    case 'channel-tripped': return '渠道已熔断，跳过'
    case 'account-restricted': return '账号风控受限中，跳过'
    case 'finished-today': return '今天已有结果，跳过'
    case 'attempt-limit': return '今日尝试次数已用尽'
    case 'retry-gap': return '距上次尝试不足 1 小时'
    case 'disabled': return '账号已停用'
    default: return '跳过'
  }
}

/** 读-改-写账号的 checkin 字段。回调拿上一版，返回要落盘的新值。 */
async function updateCheckin(store, accountId, patch) {
  await store.mutate(draft => {
    const target = draft.accounts.find(item => item.id === accountId)
    if (target === undefined) return undefined
    const previous = target.checkin !== null && typeof target.checkin === 'object' ? target.checkin : {}
    target.checkin = patch(previous)
    return draft
  })
}

/** 把上游的签到结果统一到 runner 的 kind 词表。 */
function normalizeBuddyOutcome(outcome) {
  const kind = String(outcome?.kind ?? 'failed')
  if (kind === 'claimed') return { kind, credit: outcome.credit, streakDays: outcome.streakDays, isStreakDay: outcome.isStreakDay }
  if (kind === 'already-claimed') return { kind, message: '今天已领过' }
  if (kind === 'inactive') return { kind, message: outcome.message ?? '当前无资格' }
  return { kind: 'failed', message: outcome?.message ?? '签到失败' }
}

/** 按渠道执行一次签到，返回统一结果。 */
async function runProvider(providerId, account, log, now) {
  if (providerId === 'buddy') {
    const product = getProvider('buddy')
    if (product === null) return { kind: 'failed', message: '渠道未注册' }
    return normalizeBuddyOutcome(await claimBuddyCheckin(account.credential, product))
  }
  if (providerId === 'raccoon') {
    // 商汤不能自动领（上游有 TRACELESS 验证码），只查状态并给出人工入口。
    const status = await fetchRaccoonClaimStatus(account.credential, new Date(now))
    if (status.claimable === true) {
      return {
        kind: 'needs-manual',
        points: status.points,
        message: `今日 ${status.points || 300} 积分待手动领取`,
      }
    }
    if (status.claimable === false) {
      return {
        kind: 'already',
        points: status.claimedPoints ?? 0,
        message: status.claimedPoints > 0 ? `今天已领取 ${status.claimedPoints} 积分` : '今天已领取',
      }
    }
    return { kind: 'failed', message: status.reason ?? '查询失败' }
  }
  if (providerId === 'codearts') {
    const adapter = getProvider('codearts')
    if (adapter === null || typeof adapter.runCheckin !== 'function') {
      return { kind: 'failed', message: '该渠道未提供签到实现' }
    }
    return adapter.runCheckin(account.credential)
  }
  log(`[checkin] 未知渠道 ${providerId}，跳过`)
  return { kind: 'failed', message: '不支持的渠道' }
}

/**
 * 跑一轮签到。
 *
 * @param {{ store: object, channelStore?: object, log?: Function }} ctx
 * @param {{ trigger?: string, now?: number, force?: boolean, sleep?: Function, random?: Function, config?: object }} [options]
 * @returns {Promise<{ skipped: boolean, reason?: string, results: Array<object> }>}
 */
export async function runCheckin(ctx, options = {}) {
  const { store, channelStore = null, log = () => {} } = ctx
  const trigger = String(options.trigger ?? 'manual')
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const manual = trigger === 'manual'
  const force = options.force === true
  // 手动入口默认不受次数/间隔限制：用户点按钮就是明确意图，被「距上次不足 1 小时」
  // 挡回去只剩干等。已成功/无资格账号仍然跳过（finished-today），不重复打上游。
  const bypassLimits = manual || force
  const config = { ...CHECKIN_DEFAULTS, ...(options.config ?? {}) }
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const random = typeof options.random === 'function' ? options.random : Math.random

  // 自动路径的时间窗：太早不跑，也不消耗当日次数（写状态会污染 attempts）。
  if (!manual && beijingHour(now) < config.earliestHour) {
    log(`[checkin] 自动签到在 ${config.earliestHour}:00 前，跳过`)
    return { skipped: true, reason: 'before-window', results: [] }
  }
  if (inFlight) {
    return { skipped: true, reason: 'busy', results: [] }
  }
  inFlight = true
  try {
    const state = await store.read()
    const today = beijingDayKey(new Date(now))

    // 渠道熔断：ChannelStore.list() 已过滤掉「到期的自动暂停」，留下的都是当前不可用。
    const tripped = new Set()
    if (channelStore !== null) {
      try {
        for (const item of await channelStore.list(now)) tripped.add(String(item.id))
      } catch {
        // 熔断状态读不到不该阻断签到
      }
    }

    const jobs = []
    for (const account of state.accounts ?? []) {
      const providerId = String(account.provider ?? 'buddy')
      if (providerId !== 'buddy' && providerId !== 'raccoon' && providerId !== 'codearts') continue
      // 停用的账号任何路径都不该打上游（force 只绕过次数/间隔，不绕过停用）。
      if (account.enabled === false) {
        jobs.push({ account, skip: 'disabled' })
        continue
      }
      if (tripped.has(providerId)) {
        jobs.push({ account, skip: 'channel-tripped' })
        continue
      }
      if (Number(account.restrictedUntil ?? 0) > now) {
        jobs.push({ account, skip: 'account-restricted' })
        continue
      }
      // 今天已有终态：任何触发都不再打上游（force 也不能把 claimed 覆盖成 already-claimed）。
      const finished = finishedReasonOf(account, today)
      if (finished !== null) {
        jobs.push({ account, skip: finished })
        continue
      }
      if (!bypassLimits) {
        const reason = limitReasonOf(account, today, now, config)
        if (reason !== null) {
          jobs.push({ account, skip: reason })
          continue
        }
      }
      jobs.push({ account })
    }

    if (config.shuffle) shuffleInPlace(jobs, random)

    const results = []
    let first = true
    for (const job of jobs) {
      const { account } = job
      const providerId = String(account.provider ?? 'buddy')
      if (job.skip !== undefined) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          kind: 'skipped',
          skip: job.skip,
          message: skipMessage(job.skip),
        })
        continue
      }

      // 一轮可能跑几十秒（3–8s 间隔 × N 号）：执行前按最新状态再判一次，
      // 别用回合开始时的快照——期间账号可能被停用、被判风控受限、渠道被熔断。
      const checkNow = Date.now()
      const fresh = (await store.read()).accounts.find(item => item.id === account.id)
      let lateSkip = null
      if (fresh === undefined || fresh.enabled === false) {
        lateSkip = 'disabled'
      } else if (Number(fresh.restrictedUntil ?? 0) > checkNow) {
        lateSkip = 'account-restricted'
      } else if (finishedReasonOf(fresh, today) !== null) {
        lateSkip = 'finished-today'
      } else if (!bypassLimits) {
        lateSkip = limitReasonOf(fresh, today, checkNow, config)
      }
      if (lateSkip === null && channelStore !== null) {
        try {
          const trippedNow = await channelStore.list(checkNow)
          if (trippedNow.some(item => String(item.id) === providerId)) lateSkip = 'channel-tripped'
        } catch {
          // 熔断状态读不到不阻断签到
        }
      }
      if (lateSkip !== null) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          kind: 'skipped',
          skip: lateSkip,
          message: skipMessage(lateSkip),
        })
        continue
      }

      if (!first) {
        const span = Math.max(0, config.delayMaxMs - config.delayMinMs)
        const delay = config.delayMinMs + Math.floor(random() * (span + 1))
        if (delay > 0) await sleep(delay)
      }
      first = false

      // 先记账再请求：即使进程在请求中途被杀，attempts 也留下了痕迹。
      await updateCheckin(store, account.id, previous => ({
        ...(previous.date === today ? previous : {}),
        date: today,
        attempts: (previous.date === today ? Number(previous.attempts ?? 0) : 0) + 1,
        lastAttemptAt: now,
      }))

      let outcome
      try {
        outcome = await runProvider(providerId, account, log, now)
      } catch (error) {
        outcome = { kind: 'failed', message: String(error?.message ?? error).slice(0, 200) }
      }
      results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })

      await updateCheckin(store, account.id, previous => ({
        ...previous,
        date: today,
        kind: String(outcome.kind ?? 'failed'),
        ...(Number.isFinite(outcome.points) ? { points: outcome.points } : {}),
        at: Date.now(),
      }))
    }

    const claimed = results.filter(item => item.kind === 'claimed').length
    const manualCount = results.filter(item => item.kind === 'needs-manual').length
    log(`[checkin] ${trigger} 完成：${results.length} 个账号，领取 ${claimed}，待手动 ${manualCount}`)
    return { skipped: false, results }
  } finally {
    inFlight = false
  }
}
