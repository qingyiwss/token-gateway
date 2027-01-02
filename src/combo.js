/**
 * 组合路由（combo）。
 *
 * ## 它解决什么
 *
 * 同一个模型在多个渠道上都有（`deepseek-v4-flash` 在 CodeBuddy 与商汤都存在），
 * 想在这几个通道之间自动分流：某个通道限流/没钱/挂了，自动换下一个。
 *
 * ## 与「模型不自动切换」的关系
 *
 * 项目有一条硬约束：调用方指定什么模型，上游就收到什么模型，网关绝不偷换。
 * combo 没有违反它，因为：
 * - combo 用**独立命名空间** `combo/<name>`，呼叫方显式选择它
 * - 选了 combo 就等于声明「我同意在这组成员里选一个」
 * - 直接指定模型 ID 时，行为与以前完全一样
 *
 * ## 成员可以不同模型
 *
 * 组内成员允许指向不同模型（给最大自主权），但**不推荐**——不同模型的输出
 * 质量、上下文窗口、工具调用支持都可能不同，同一会话里混用会让行为不可复现。
 * UI 会给提示，但不阻止。
 */

import crypto from 'node:crypto'

/** combo 模型 ID 的命名空间前缀。 */
export const COMBO_PREFIX = 'combo/'

/** 是否为 combo 请求。 */
export function isComboModel(model) {
  return typeof model === 'string' && model.startsWith(COMBO_PREFIX)
}

/** 从 `combo/xxx` 取出组合名。 */
export function comboNameOf(model) {
  return isComboModel(model) ? model.slice(COMBO_PREFIX.length) : null
}

/**
 * 按权重挑一个成员。
 *
 * 加权**随机**而不是加权轮询：轮询需要维护跨请求的游标（要持久化、要考虑并发），
 * 而随机在大量请求下分布等价，且无状态。对"分流"这个目的够了。
 *
 * @param {Array} members 已过滤掉 disabled 与 fallbackOnly 的成员
 * @param {() => number} random 注入随机源便于测试
 */
export function pickWeighted(members, random = Math.random) {
  if (members.length === 0) return null

  const total = members.reduce((sum, m) => sum + normalizeWeight(m.weight), 0)
  if (total <= 0) return members[0]

  let threshold = random() * total
  for (const member of members) {
    threshold -= normalizeWeight(member.weight)
    if (threshold < 0) return member
  }
  // 浮点误差兜底
  return members[members.length - 1]
}

/** 权重归一：非数字/负数/0 一律当 1（否则该成员永远选不到）。 */
function normalizeWeight(weight) {
  const value = Number(weight)
  return Number.isFinite(value) && value > 0 ? value : 1
}

/**
 * 把一次 combo 请求展开成调用顺序。
 *
 * 返回的数组按尝试顺序排列：
 * 1. 先 `fallbackOnly === false` 的成员，按加权随机挑第一个，其余随机排序
 * 2. 再 `fallbackOnly === true` 的成员（备用通道）
 *
 * 为什么这里一次给出完整顺序而不是逐个试：调用方（server.js）的重试循环
 * 需要一个确定的序列，且要能"试过的就不再试"。一次展开最简单。
 *
 * @param {object} combo 组合定义
 * @param {() => number} random 随机源
 * @param {{primaryOrder?: Array, backupOrder?: Array}} options 044/046：调用方已算好的主/兜底通道顺序
 * @returns {Array<{provider: string, model: string}>}
 */
export function planComboAttempts(combo, random = Math.random, options = {}) {
  const members = Array.isArray(combo?.members) ? combo.members : []
  const usable = members.filter(m =>
    m !== null
    && typeof m === 'object'
    && m.enabled !== false
    && typeof m.provider === 'string' && m.provider !== ''
    && typeof m.model === 'string' && m.model !== '',
  )

  const primary = usable.filter(m => m.fallbackOnly !== true)
  const backup = usable.filter(m => m.fallbackOnly === true)

  const ordered = []

  // 主通道：加权随机选第一个，其余打乱后跟在后面
  if (primary.length > 0) {
    if (Array.isArray(options?.primaryOrder) && options.primaryOrder.length > 0) {
      const byKey = new Map(primary.map(m => [`${m.provider}\u0000${m.model}`, m]))
      const seen = new Set()
      for (const candidate of options.primaryOrder) {
        const key = `${candidate?.provider}\u0000${candidate?.model}`
        const member = byKey.get(key)
        if (member !== undefined && !seen.has(key)) {
          seen.add(key)
          ordered.push(member)
        }
      }
      const rest = primary.filter(m => !seen.has(`${m.provider}\u0000${m.model}`))
      if (rest.length > 0) ordered.push(...shuffle(rest, random))
    } else {
      const first = pickWeighted(primary, random)
      ordered.push(first)
      const rest = shuffle(primary.filter(m => m !== first), random)
      ordered.push(...rest)
    }
  }

  // 备用通道：全部失败后才轮到。046：若调用方传入 backupOrder（如按最快过期排序），按序排列，其余随机补尾。
  if (backup.length > 0) {
    if (Array.isArray(options?.backupOrder) && options.backupOrder.length > 0) {
      const byKey = new Map(backup.map(m => [`${m.provider}\u0000${m.model}`, m]))
      const seen = new Set()
      for (const candidate of options.backupOrder) {
        const key = `${candidate?.provider}\u0000${candidate?.model}`
        const member = byKey.get(key)
        if (member !== undefined && !seen.has(key)) {
          seen.add(key)
          ordered.push(member)
        }
      }
      const rest = backup.filter(m => !seen.has(`${m.provider}\u0000${m.model}`))
      if (rest.length > 0) ordered.push(...shuffle(rest, random))
    } else {
      ordered.push(...shuffle(backup, random))
    }
  }

  return ordered.map(m => ({ provider: m.provider, model: m.model }))
}

/** Fisher-Yates，注入随机源便于测试。 */
function shuffle(list, random) {
  const arr = [...list]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

/**
 * 校验组合定义。返回错误信息数组，空数组表示合法。
 *
 * 这里只做**结构性**校验，不查 provider 是否存在（那需要注册表，
 * 由调用方在注册完成后校验）。
 */
export function validateCombo(combo) {
  const errors = []
  const name = typeof combo?.name === 'string' ? combo.name.trim() : ''
  if (name === '') errors.push('组合名不能为空')
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) && name !== '') {
    errors.push('组合名只能用小写字母、数字、下划线和连字符，1–64 位')
  }

  const members = Array.isArray(combo?.members) ? combo.members : []
  if (members.length === 0) errors.push('至少要有一个成员')

  members.forEach((m, i) => {
    if (m === null || typeof m !== 'object') {
      errors.push(`第 ${i + 1} 个成员格式错误`)
      return
    }
    if (typeof m.provider !== 'string' || m.provider === '') errors.push(`第 ${i + 1} 个成员缺少 provider`)
    if (typeof m.model !== 'string' || m.model === '') errors.push(`第 ${i + 1} 个成员缺少 model`)
    if (m.weight !== undefined) {
      const w = Number(m.weight)
      if (!Number.isFinite(w) || w < 1 || w > 100) errors.push(`第 ${i + 1} 个成员权重必须是 1–100`)
    }
  })

  // 同一 (provider, model) 重复没有意义，会白占重试次数
  const seen = new Set()
  for (const m of members) {
    if (m === null || typeof m !== 'object') continue
    const key = `${m.provider}\u0000${m.model}`
    if (seen.has(key)) errors.push(`重复成员：${m.provider}/${m.model}`)
    seen.add(key)
  }

  return errors
}
