/**
 * 027：raccoon 时段独占轮值状态存储。
 *
 * 同一时刻只有一个「值班」账号承接请求，连续独占 raccoonShiftMs 后才交班。
 * 状态落盘（data/raccoon-shift.json），重启不丢。与 ChannelStore 一样用
 * 临时文件 + rename 原子写；读失败视为空状态，不抛错。
 *
 * 结构：{ providers: { [providerId]: { holderId, since, until, lastHolderId } } }
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const FILE_MODE = 0o600
const FILE_NAME = 'raccoon-shift.json'

export class ShiftStore {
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
        providers: typeof parsed?.providers === 'object' && parsed.providers !== null
          ? parsed.providers
          : {},
      }
    } catch (error) {
      // 与 ChannelStore 一致：只有文件不存在才视为空状态；其它读取/解析错误上抛，
      // 不把一次坏读永久缓存成空状态（否则重启后会丢掉值班持班者）。
      if (error?.code !== 'ENOENT') throw error
      this.#cache = { providers: {} }
    }
    return this.#cache
  }

  async readProvider(providerId) {
    const state = await this.read()
    const entry = state.providers[String(providerId)]
    if (entry === null || typeof entry !== 'object') return null
    return {
      holderId: entry.holderId ?? null,
      since: Number(entry.since ?? 0),
      until: Number(entry.until ?? 0),
      lastHolderId: entry.lastHolderId ?? null,
    }
  }

  async write(providerId, entry) {
    const id = String(providerId)
    const run = async () => {
      const current = await this.read()
      const draft = { providers: structuredClone(current.providers) }
      draft.providers[id] = {
        holderId: entry?.holderId ?? null,
        since: Number(entry?.since ?? 0),
        until: Number(entry?.until ?? 0),
        lastHolderId: entry?.lastHolderId ?? null,
      }
      await fs.mkdir(path.dirname(this.#file), { recursive: true })
      const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(temporary, `${JSON.stringify(draft, null, 2)}\n`, { mode: FILE_MODE })
      await fs.rename(temporary, this.#file)
      await fs.chmod(this.#file, FILE_MODE).catch(() => {})
      this.#cache = draft
      return draft
    }
    const chained = this.#queue.then(run, run)
    this.#queue = chained.then(() => undefined, () => undefined)
    return chained
  }
}
