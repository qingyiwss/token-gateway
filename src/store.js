/**
 * 账号池持久化。
 *
 * 一个 JSON 文档，原子写（临时文件 + rename），权限 0600。
 * 所有改动都走 `mutate()`，它串行化读-改-写，避免并发请求互相覆盖。
 *
 * 并发上有两处必须守住，否则状态会悄悄回退：
 *
 * 1. **冷读不许覆盖新值**。`read()` 在缓存为空时要等磁盘 I/O，这期间可能有
 *    一个 `mutate()` 已经完成并更新了缓存。若冷读醒来后无条件写缓存，就会用
 *    磁盘上的旧内容盖掉内存里的新内容。用世代号（generation）拦：只有读期间
 *    没发生过写入，才提交缓存。
 * 2. **mutation 拿到的是深拷贝**。浅拷贝会让 `limits`、`credential` 这类嵌套
 *    对象与缓存共享引用，改它就是改缓存——绕过落盘、也污染正在读它的请求。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const FILE_MODE = 0o600

export class Store {
  #file
  #queue = Promise.resolve()
  #cache = null
  /** 每次成功写入 +1；冷读用它判断「我读的这段时间里有没有人写过」。 */
  #generation = 0

  constructor(file) {
    this.#file = file
  }

  /** 044：同步只读快照（未加载过或刚失效返回 null）；只供选号排序读缓存。 */
  peek() {
    return this.#cache
  }

  /** 读全量（带内存缓存）。文件不存在时返回空池。 */
  async read() {
    const cached = this.#cache
    if (cached !== null) return cached

    let generationAtStart = this.#generation
    let loaded
    try {
      const text = await fs.readFile(this.#file, 'utf8')
      const parsed = JSON.parse(text)
      loaded = {
        accounts: Array.isArray(parsed?.accounts) ? parsed.accounts : [],
        version: Number(parsed?.version ?? 1),
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      loaded = { accounts: [], version: 1 }
    }
    // 读盘期间有人写过 → 以内存里的为准，别用旧磁盘内容覆盖。
    // 若那个「写」其实是 invalidate() 把缓存清成了 null，就再读一次。
    // 循环而非直接 return，保证本函数**永不返回 null**——
    // 否则调用方 `state.accounts` 会 TypeError。
    for (let round = 0; round < 3; round += 1) {
      if (this.#cache !== null) return this.#cache
      if (this.#generation === generationAtStart) {
        this.#cache = loaded
        return loaded
      }
      // 期间状态被清空过：重新读磁盘再判断。
      try {
        const text = await fs.readFile(this.#file, 'utf8')
        const parsed = JSON.parse(text)
        loaded = {
          accounts: Array.isArray(parsed?.accounts) ? parsed.accounts : [],
          version: Number(parsed?.version ?? 1),
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        loaded = { accounts: [], version: 1 }
      }
      generationAtStart = this.#generation
    }
    this.#cache = loaded
    return loaded
  }

  /**
   * 串行化的读-改-写。
   *
   * 每个 mutation 都基于**最新**状态计算，因此「A 写限流、B 写启用」交错
   * 执行时不会互相抹掉——这正是插件侧踩过的坑（整体替换 + 滞后快照）。
   *
   * 先落盘再更新缓存：持久化失败时不应该让缓存假装已经写成功。
   */
  async mutate(fn) {
    const run = async () => {
      const current = await this.read()
      // 深拷贝：调用方可以随意改嵌套字段，不会碰到缓存里那份。
      const draft = structuredClone({ accounts: current.accounts, version: current.version })
      const next = await fn(draft)
      if (next === undefined) return current

      await this.#persist(next)
      this.#cache = next
      this.#generation += 1
      return next
    }
    const chained = this.#queue.then(run, run)
    // 让队列继续跑下去，同时把本次结果/异常交回调用方。
    this.#queue = chained.then(
      () => undefined,
      () => undefined,
    )
    return chained
  }

  async #persist(state) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    const text = `${JSON.stringify(state, null, 2)}\n`
    await fs.writeFile(temporary, text, { mode: FILE_MODE })
    await fs.rename(temporary, this.#file)
    // rename 保留临时文件的权限；显式再设一次，防止 umask 干扰。
    await fs.chmod(this.#file, FILE_MODE).catch(() => {})
  }

  /** 强制从磁盘重读（外部改文件后调用）。 */
  invalidate() {
    this.#cache = null
    this.#generation += 1
  }
}
/** 账号 id：昵称/时间不稳定，用 provider + 随机串即可，只要在本池内唯一。 */
export function newAccountId(provider = 'buddy') {
  // 前缀用渠道名，这样在 accounts.json 里一眼能看出账号类型；
  // 加随机串保证同渠道内唯一。
  const prefix = String(provider).replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'acc'
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`
}

/**
 * 把一份原始凭据整理成池条目。
 *
 * 凭据本体存 `credential`，与元数据放在同一条目里——这个服务是单机单进程，
 * 拆成「凭据文件 + 索引文件」只增加不一致的机会，不带来隔离收益
 * （两者都会落同一块磁盘、同一个 root）。
 */
export function toAccountEntry(credential, { nickname, enabled = true, provider = 'buddy', groupId = null } = {}) {
  const now = Date.now()
  return {
    id: newAccountId(provider),
    // 渠道归属决定这个账号走哪个适配器。默认 buddy 保持旧调用方无需改动。
    provider: String(provider),
    // 账号 × key：同一个上游账号下的多把 key 共用 groupId；单 key 渠道为 null。
    groupId: groupId === null || groupId === undefined || String(groupId) === '' ? null : String(groupId),
    nickname: String(nickname ?? credential?.nickname ?? '') || '未命名账号',
    enabled,
    createdAt: now,
    expiresAt: numberOrUndefined(credential?.expires_at),
    // 账号 × 模型 的限流记忆：{ [modelId]: resetAtMs }
    limits: {},
    // 账号级风控受限（200108/200109）：到期自动恢复，重复命中翻倍封顶。
    restrictedUntil: 0,
    restrictedCount: 0,
    restrictedErrorCode: null,
    restrictedAt: 0,
    restrictedReason: null,
    // 038：RPS 类限流是账号级（同组所有 key 一起停），与只锁模型的 limits 分开存。
    rateLimitedUntil: 0,
    // 037：每日签到状态（按北京时间日切换）。旧池没有这个字段时按 null 处理。
    checkin: null,
    authFailures: 0,
    lastError: null,
    lastUsedAt: 0,
    credential: structuredClone(credential),
  }
}

/** 上游把 expires_at 给成字符串，也可能是秒；统一成毫秒数。 */
function numberOrUndefined(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const text = String(raw)
  if (/^\d+$/.test(text)) {
    const value = Number(text)
    return value > 1e12 ? value : value * 1000
  }
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? undefined : parsed
}
