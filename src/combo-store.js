/**
 * 组合路由的持久化。
 *
 * 存 `combos.json`，与 accounts.json 同目录。格式简单，用原子写
 * （临时文件 + rename），与 store.js 的账号池同一套模式。
 *
 * 为什么不用 SQLite：组合是**配置**不是**记录**。数量几十个，改得少，
 * 读得也不频繁（模型目录缓存 5 分钟）。放 JSON 便于人手工编辑与备份。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const FILE_MODE = 0o600

export class ComboStore {
  #file
  #queue = Promise.resolve()
  #cache = null

  constructor(file) {
    this.#file = file
  }

  async read() {
    if (this.#cache !== null) return this.#cache
    try {
      const text = await fs.readFile(this.#file, 'utf8')
      const parsed = JSON.parse(text)
      this.#cache = {
        combos: Array.isArray(parsed?.combos) ? parsed.combos : [],
        version: 1,
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.#cache = { combos: [], version: 1 }
    }
    return this.#cache
  }

  /** 串行化读-改-写，与 store.js 同一模式。 */
  async mutate(fn) {
    const run = async () => {
      const current = await this.read()
      const draft = structuredClone({ combos: current.combos, version: current.version })
      const next = await fn(draft)
      if (next === undefined) return current
      await this.#persist(next)
      this.#cache = next
      return next
    }
    const chained = this.#queue.then(run, run)
    this.#queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  async #persist(state) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: FILE_MODE })
    await fs.rename(temporary, this.#file)
    await fs.chmod(this.#file, FILE_MODE).catch(() => {})
  }

  invalidate() {
    this.#cache = null
  }
}

/**
 * 生成组合 id。用名字做 id（人类可读），冲突时拒绝。
 * 组合是配置项，不是实体记录，用名字直接标识比随机 id 好维护。
 */
export function newComboId(name) {
  return String(name).trim()
}

/** 归一化一个成员，补齐默认值。 */
export function normalizeMember(member) {
  return {
    provider: String(member?.provider ?? ''),
    model: String(member?.model ?? ''),
    weight: Number.isFinite(Number(member?.weight)) && Number(member.weight) >= 1
      ? Math.trunc(Number(member.weight))
      : 1,
    enabled: member?.enabled !== false,
    // 只在其它成员都失败时才用（"便宜的先用，贵的兜底"）
    fallbackOnly: member?.fallbackOnly === true,
  }
}

/** 归一化整个组合。 */
export function normalizeCombo(combo) {
  return {
    name: String(combo?.name ?? '').trim(),
    description: String(combo?.description ?? ''),
    members: Array.isArray(combo?.members) ? combo.members.map(normalizeMember) : [],
    createdAt: Number(combo?.createdAt ?? Date.now()),
    updatedAt: Date.now(),
  }
}

/** 给组合生成一个稳定的内部 id（名字可能被改，id 不变）。 */
export function comboKey(name) {
  return crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 12)
}
