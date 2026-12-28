/**
 * 渠道级熔断。
 *
 * ## 为什么需要
 *
 * 有些上游错误不是「这个号不行」，而是「这个渠道的协议特征被识破了」——
 * 典型如商汤的 `200109 检测到异常调用或非官方客户端访问`。这种时候换个号
 * 继续试只会让更多号被封。正确做法是**整条渠道停下来**，等人看。
 *
 * ## 为什么不自动恢复
 *
 * 风控解除的时刻上游说了算（"几小时后自动解除"）。定时自动恢复会在风控
 * 未解除时反复试探，每次试探都可能延长封禁。所以恢复必须是人工动作，
 * 管理台会显示触发时刻与原始错误，供人判断。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * 高危错误判据。
 *
 * 命中任一条件，说明问题在渠道层面而非单个账号：
 *
 * 1. **明确的风控/封禁字眼** —— 上游直接说了，不需要猜
 * 2. **账号级封停错误码** —— 有明确语义的码
 * 3. **限流但没有任何重置时间** —— 说明不是「等一会就好」，是长期限制
 *
 * 不命中的情况（只是换号即可）：
 * - 带明确 resetAt 的限流
 * - 单个账号积分不足
 * - 模型不存在
 * - 普通 5xx
 */

/** 风控/封禁类文案。命中即高危。 */
const RISK_PATTERNS = [
  /异常调用/,
  /非官方客户端/,
  /账号已(?:临时)?(?:限制|封禁|停用)/,
  /风控/,
  /违反(?:用户协议|服务条款)/,
  /abnormal\s+(?:call|request|activity)/i,
  /non-?official\s+client/i,
  /account\s+(?:banned|suspended|restricted)/i,
  /risk\s+control/i,
]

/**
 * 账号级风控错误码：不交给 classifyHighRisk 的高危兜底（渠道熔断在那里是另一条路）。
 * - 200108 / 200109（商汤风控）：账号冷却 + 首个即暂停整条渠道 30 分钟；
 * - 200114（商汤账号级永久限制）：036 起该号停用 + 整条渠道永久熔断（见 chat.js）。
 */
export const ACCOUNT_RESTRICTED_CODES = new Set([200108, 200109, 200114])

/**
 * 判断一个上游错误是否为高危（渠道级）。
 *
 * @param {number} status HTTP 状态码
 * @param {string} bodyText 响应体原文
 * @returns {{highRisk: boolean, reason: string, code: number}}
 */
export function classifyHighRisk(status, bodyText) {
  let body = null
  try { body = JSON.parse(bodyText) } catch { /* 非 JSON，按文本处理 */ }

  const code = Number(body?.error?.code ?? body?.code ?? 0)
  const message = String(
    body?.error?.message ?? body?.message ?? body?.msg ?? bodyText ?? '',
  ).slice(0, 500)

  // 1. 账号级风控码（200108/200109）：由调用方走账号 restricted 冷却；
  // 只有全渠道账号在 10 分钟内都受限时才由 server 自动暂停渠道。
  if (ACCOUNT_RESTRICTED_CODES.has(code)) {
    return { highRisk: false, reason: message || `账号受限错误码 ${code}`, code, accountRestricted: true }
  }

  // 2. 风控/封禁文案
  for (const pattern of RISK_PATTERNS) {
    if (pattern.test(message)) {
      return { highRisk: true, reason: message, code }
    }
  }

  // 3. 限流但没有任何重置时间 —— 不是「等一会」，是说不清的长期限制
  //
  // ⚠️ 这一条要谨慎：普通 429 如果上游没给 resetAt，也可能只是短暂的。
  // 所以额外要求状态码是 429 且文案里不含秒/分钟这类明确的短时线索。
  if (status === 429) {
    const hasExplicitWindow = /\d+\s*(?:秒|分钟|second|minute)|\d+\s*s(?:ec)?\b/i.test(message)
    const hasShortTermHint = /稍后|稍候|retry|重试|频率|too\s+many\s+requests/i.test(message)
    if (!hasExplicitWindow && !hasShortTermHint) {
      return { highRisk: true, reason: message || '限流但未给出重置时间', code }
    }
  }

  return { highRisk: false, reason: '', code }
}

const FILE_MODE = 0o600
const FILE_NAME = 'channels.json'

/**
 * 渠道熔断状态存储。
 *
 * 与 accounts.json 同目录、同样用原子写（临时文件 + rename）。
 */
export class ChannelStore {
  #file
  #queue = Promise.resolve()
  #cache = null

  constructor(dataDir) {
    this.#file = path.join(dataDir, FILE_NAME)
  }

  async read() {
    if (this.#cache !== null) return this.#cache
    try {
      const text = await fs.readFile(this.#file, 'utf8')
      const parsed = JSON.parse(text)
      this.#cache = {
        channels: typeof parsed?.channels === 'object' && parsed.channels !== null
          ? parsed.channels
          : {},
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.#cache = { channels: {} }
    }
    return this.#cache
  }

  async #mutate(fn) {
    const run = async () => {
      const current = await this.read()
      const draft = { channels: structuredClone(current.channels) }
      const next = await fn(draft)
      if (next === undefined) return current
      await fs.mkdir(path.dirname(this.#file), { recursive: true })
      const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: FILE_MODE })
      await fs.rename(temporary, this.#file)
      await fs.chmod(this.#file, FILE_MODE).catch(() => {})
      this.#cache = next
      return next
    }
    const chained = this.#queue.then(run, run)
    this.#queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  /** 某渠道是否被熔断。 */
  async isTripped(channelId, now = Date.now()) {
    const state = await this.read()
    const entry = state.channels[String(channelId)]
    if (entry?.disabled !== true) return false
    const until = Number(entry.until ?? 0)
    // until 为 0/缺省表示永久熔断（旧记录兼容）；有 until 时到期自动解除
    if (until > 0 && until <= now) return false
    return true
  }

  /**
   * 熔断一个渠道。已有记录时保留首次触发时刻（不因重复触发而刷新）。
   *
   * 036：已有**永久熔断**（until=0、disabled=true）时，后来的定时熔断（until>0）不能
   * 把它降级成定时——否则并发请求里「先 read 到旧状态、再 trip」的自动暂停会覆盖掉
   * 200114 的永久熔断，到期自愈。此时只更新 lastSeenAt / occurrences。
   */
  async trip(channelId, { reason, errorCode = 0, sample = '', until = null } = {}) {
    const id = String(channelId)
    return this.#mutate(draft => {
      const existing = draft.channels[id]
      const requestedUntil = Number(until) > 0 ? Number(until) : 0
      // 只在「已有永久熔断（until=0）+ 本次想写成定时（until>0）」时锁住 until：
      // 重复的永久熔断仍按老语义更新 reason / errorCode，保持既有行为。
      const permanentLocked = existing?.disabled === true
        && Number(existing.until ?? 0) === 0
        && requestedUntil > 0
      if (permanentLocked) {
        draft.channels[id] = {
          ...existing,
          lastSeenAt: Date.now(),
          occurrences: Number(existing.occurrences ?? 0) + 1,
        }
        return draft
      }
      draft.channels[id] = {
        disabled: true,
        reason: String(reason ?? ''),
        errorCode: Number(errorCode) || 0,
        // 首次触发时刻保留：用户要看的是「什么时候开始坏的」，
        // 后续重复触发不该把它刷新成"刚刚"
        triggeredAt: existing?.triggeredAt ?? Date.now(),
        lastSeenAt: Date.now(),
        source: 'auto',
        sample: String(sample ?? '').slice(0, 500),
        occurrences: Number(existing?.occurrences ?? 0) + 1,
        until: requestedUntil,
      }
      return draft
    })
  }

  /** 人工解除熔断。 */
  async clear(channelId) {
    const id = String(channelId)
    return this.#mutate(draft => {
      if (draft.channels[id] === undefined) return undefined
      delete draft.channels[id]
      return draft
    })
  }

  /** 解除全部。 */
  async clearAll() {
    return this.#mutate(draft => {
      if (Object.keys(draft.channels).length === 0) return undefined
      draft.channels = {}
      return draft
    })
  }

  /** 所有被熔断的渠道；until 已到期的自动暂停项不返回（过期自动恢复）。 */
  async list(now = Date.now()) {
    const state = await this.read()
    return Object.entries(state.channels)
      .filter(([, v]) => v?.disabled === true)
      .filter(([, v]) => { const until = Number(v.until ?? 0); return !(until > 0 && until <= now) })
      .map(([id, v]) => ({ id, ...v, until: Number(v.until ?? 0) }))
  }
}

/**
 * 推送到企业微信「消息推送」。
 *
 * 未配置 webhookUrl 时直接返回 false，不报错——推送是可选的。
 * 用 markdown 消息类型，内容包含渠道、原因、时刻。
 *
 * ⚠️ 推送失败绝不影响熔断本身：熔断是安全动作，通知只是附带。
 */
export async function notifyWebhook(webhookUrl, { title, lines = [] }) {
  if (typeof webhookUrl !== 'string' || webhookUrl === '') return false

  const content = [
    `## ${title}`,
    ...lines.map(line => `> ${line}`),
    '',
    `时刻：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
  ].join('\n')

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
      signal: AbortSignal.timeout(10_000),
    })
    return response.ok
  } catch {
    return false
  }
}
