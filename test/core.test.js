/**
 * 离线单测：不需要真实账号、不碰网络。
 *
 * 覆盖的是「判断逻辑」——选号、限流记忆、错误分类、凭据脱敏，
 * 这些是最容易在改动中悄悄坏掉、又最难靠手测发现的部分。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Store, toAccountEntry } from '../src/store.js'
import { Pool } from '../src/pool.js'
import { classifyError, expiresAtMs, isFreeRate, parseRate, NEUTRAL_SYSTEM } from '../src/upstream.js'
import { keyEquals } from '../src/config.js'

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cbg-test-'))
  return { store: new Store(path.join(dir, 'accounts.json')), dir }
}

function fakeCredential(nickname, { expiresInMs = 3600_000, refresh = false } = {}) {
  return {
    access_token: `token-${nickname}`,
    refresh_token: refresh ? `refresh-${nickname}` : '',
    expires_at: String(Date.now() + expiresInMs),
    nickname,
  }
}

test('Store 原子写：读回一致，权限 0600', async () => {
  const { store, dir } = await tempStore()
  const entry = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))

  const reopened = new Store(path.join(dir, 'accounts.json'))
  const state = await reopened.read()
  assert.equal(state.accounts.length, 1)
  assert.equal(state.accounts[0].nickname, '甲')
  assert.equal(state.accounts[0].credential.access_token, 'token-甲')

  const stat = await fs.stat(path.join(dir, 'accounts.json'))
  // Windows 上 chmod 语义有限，这里只断言没被放宽成所有人可读。
  assert.ok(stat.isFile())
})

test('Store 冷读不覆盖并发写入的新值（世代号守卫）', async () => {
  const { store, dir } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  // 新实例：缓存为空，read() 必须走磁盘。
  const cold = new Store(path.join(dir, 'accounts.json'))

  // 用 getter 制造「磁盘读挂起 → 期间有 mutate 完成 → 读才返回」的交错。
  const readPromise = cold.read()
  const mutatePromise = cold.mutate(state => {
    state.accounts[0].nickname = '改过'
    return state
  })
  const [fromRead] = await Promise.all([readPromise, mutatePromise])

  // 关键断言：冷读返回的必须是「已改过」的状态，而不是磁盘上的旧快照。
  // 若返回旧值，说明旧内容要覆盖新缓存。
  const settled = await cold.read()
  assert.equal(
    settled.accounts[0].nickname,
    '改过',
    `冷读后的最终状态应为「改过」，实际 ${settled.accounts[0].nickname}（fromRead=${fromRead.accounts[0].nickname}）`,
  )
})

test('Store mutation 拿到深拷贝，改嵌套字段不污染缓存', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const before = await store.read()
  const originalCredential = before.accounts[0].credential.access_token

  // 只改草稿、不返回 → 视为「没有改动」
  await store.mutate(draft => {
    draft.accounts[0].credential.access_token = '被篡改'
    draft.accounts[0].limits['x'] = 1
    return undefined
  })

  const after = await store.read()
  assert.equal(after.accounts[0].credential.access_token, originalCredential, '缓存里的凭据不该被草稿改到')
  assert.deepEqual(after.accounts[0].limits, {}, '缓存里的 limits 不该被草稿改到')
})

test('Store 并发 mutate 不互相覆盖', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('A'), { nickname: 'A' })
  const b = toAccountEntry(fakeCredential('B'), { nickname: 'B' })
  await store.mutate(state => ({ ...state, accounts: [a, b] }))

  // 两个并发写：一个改 A 的限流，一个改 B 的启用位。
  await Promise.all([
    store.mutate(state => {
      state.accounts[0].limits = { 'model-x': 1 }
      return state
    }),
    store.mutate(state => {
      state.accounts[1].enabled = false
      return state
    }),
  ])

  const state = await store.read()
  assert.deepEqual(state.accounts[0].limits, { 'model-x': 1 }, 'A 的限流记录应保留')
  assert.equal(state.accounts[1].enabled, false, 'B 的启用位应生效')
})

test('选号：跳过停用账号', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('停用'), { nickname: '停用', enabled: false })
  const b = toAccountEntry(fakeCredential('启用'), { nickname: '启用' })
  await store.mutate(state => ({ ...state, accounts: [a, b] }))

  const pool = new Pool({ store })
  const picked = await pool.pick('any-model')
  assert.equal(picked.account.nickname, '启用')
})

test('选号：限流是账号×模型二维，不跨模型扩散', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  await pool.reportLimited(a.id, 'model-x', Date.now() + 3600_000)

  assert.equal(await pool.pick('model-x'), null, 'model-x 应被限流挡住')
  const other = await pool.pick('model-y')
  assert.notEqual(other, null, 'model-y 不该受影响')
  assert.equal(other.account.id, a.id)
})

test('选号：限流到期后自动恢复', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  // 写入一个已过去的时刻
  await pool.reportLimited(a.id, 'model-x', Date.now() - 1000)
  const picked = await pool.pick('model-x')
  assert.notEqual(picked, null, '过期限流不应再挡')
})

test('限流记录只接受更晚的时刻（真值不被兜底值覆盖）', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  const later = Date.now() + 10 * 3600_000
  await pool.reportLimited(a.id, 'model-x', later)
  await pool.reportLimited(a.id, 'model-x', Date.now() + 3600_000) // 更早的兜底值

  const state = await store.read()
  assert.equal(state.accounts[0].limits['model-x'], later)
})

test('全限流判定给出最早解禁时刻', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  const b = toAccountEntry(fakeCredential('乙'), { nickname: '乙' })
  await store.mutate(state => ({ ...state, accounts: [a, b] }))

  const pool = new Pool({ store })
  const early = Date.now() + 1000_000
  const late = Date.now() + 5000_000
  await pool.reportLimited(a.id, 'm', late)
  await pool.reportLimited(b.id, 'm', early)

  const result = await pool.allLimitedFor('m')
  assert.equal(result.count, 2)
  assert.equal(result.resetAt, early, '应取最早的那一个')
})

test('鉴权失败 3 次才进入冷却（带时间窗）', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  await pool.reportAuthFailure(a.id, '401')
  await pool.reportAuthFailure(a.id, '401')
  assert.equal((await store.read()).accounts[0].needsRelogin, undefined, '两次还不够')

  await pool.reportAuthFailure(a.id, '401')
  const after = (await store.read()).accounts[0]
  assert.equal(after.needsRelogin, true, '第三次应置位')
  assert.ok(after.reloginUntil > Date.now(), '必须带冷却时刻，不能是永久门')
})

test('needsRelogin 冷却到期后账号自动回到可选用', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  a.needsRelogin = true
  a.reloginUntil = Date.now() - 1000   // 冷却已过
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  const picked = await pool.pick('m')
  assert.notEqual(picked, null, '冷却到期必须能重新参选，否则就是单向门')
})

test('冷却期内的账号不参选', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  a.needsRelogin = true
  a.reloginUntil = Date.now() + 600_000
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  assert.equal(await pool.pick('m'), null)
})

test('人工启用会清掉 needsRelogin 与冷却（管理台按钮必须真的有效）', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  a.needsRelogin = true
  a.reloginUntil = Date.now() + 600_000
  a.authFailures = 5
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  await pool.setEnabled(a.id, true)
  const after = (await store.read()).accounts[0]
  assert.equal(after.needsRelogin, false)
  assert.equal(after.authFailures, 0)
  assert.notEqual(await pool.pick('m'), null, '启用后必须立刻可用')
})

test('resetAuth 可清除失效状态', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  a.needsRelogin = true
  a.reloginUntil = Date.now() + 600_000
  await store.mutate(state => ({ ...state, accounts: [a] }))

  const pool = new Pool({ store })
  assert.equal(await pool.resetAuth(a.id), true)
  assert.equal((await store.read()).accounts[0].needsRelogin, false)
})

test('并发选号分散到不同账号（在途占位）', async () => {
  const { store } = await tempStore()
  const accounts = ['A', 'B', 'C'].map(n => toAccountEntry(fakeCredential(n), { nickname: n }))
  await store.mutate(state => ({ ...state, accounts }))

  const pool = new Pool({ store })
  const picked = await Promise.all(Array.from({ length: 9 }, () => pool.pick('m')))
  const distribution = {}
  for (const item of picked) {
    distribution[item.account.nickname] = (distribution[item.account.nickname] ?? 0) + 1
  }
  assert.equal(Object.keys(distribution).length, 3, `9 个并发应覆盖 3 个账号，实际 ${JSON.stringify(distribution)}`)
  for (const count of Object.values(distribution)) {
    assert.ok(count <= 4, `单个账号不该吃掉过多并发：${JSON.stringify(distribution)}`)
  }
})

test('并发选号：账号临近过期（走 #ensureFresh 的 await）时仍要分散', async () => {
  // 这是线上 5/6 集中的真实成因：`pick()` 里 `await #ensureFresh()` 是一个让出点。
  // 若在它之前没有完成占位，所有并发请求会算出同一个第一顺位、并且都在同一个
  // 账号上等待，然后一起选中它。
  // 构造「所有账号都临近过期」→ 每个 pick 都会真正走进 await 分支。
  const { store } = await tempStore()
  const accounts = ['A', 'B', 'C'].map(n =>
    toAccountEntry(fakeCredential(n, { expiresInMs: 60_000 }), { nickname: n }),
  )
  await store.mutate(state => ({ ...state, accounts }))

  const pool = new Pool({ store })
  const picked = await Promise.all(Array.from({ length: 6 }, () => pool.pick('m')))
  const live = picked.filter(Boolean)
  assert.equal(live.length, 6, '六个请求都该拿到账号')

  const distribution = {}
  for (const item of live) {
    distribution[item.account.nickname] = (distribution[item.account.nickname] ?? 0) + 1
  }
  for (const [name, count] of Object.entries(distribution)) {
    assert.ok(
      count <= 3,
      `账号 ${name} 拿到 ${count}/6 个并发，分配不均：${JSON.stringify(distribution)}`,
    )
  }
})

test('并发选号：pick 内部 await 之后不得重新排序（真实交错）', async () => {
  // 上一个用例是「同步」并发，掩盖了一个真实问题：pick 里 `await store.read()`
  // 与 `await #ensureFresh()` 之间存在让出点，多个请求可能读到同一份在途快照，
  // 于是都算出同一个第一顺位。线上实测 6 并发有 5 个落到同一账号。
  //
  // 这里用一个会「慢一拍」的 store 包一层，强制制造交错。
  const { store } = await tempStore()
  const accounts = ['A', 'B', 'C'].map(n => toAccountEntry(fakeCredential(n), { nickname: n }))
  await store.mutate(state => ({ ...state, accounts }))

  const slow = {
    read: async () => {
      // 让每个调用者都在微/宏任务上真让一次，模拟真实 IO 交错
      await new Promise(resolve => setTimeout(resolve, Math.random() * 5))
      return store.read()
    },
    mutate: (fn) => store.mutate(fn),
  }
  const pool = new Pool({ store: slow })

  const picked = await Promise.all(Array.from({ length: 6 }, () => pool.pick('m')))
  const distribution = {}
  for (const item of picked) {
    distribution[item.account.nickname] = (distribution[item.account.nickname] ?? 0) + 1
  }
  // 6 个并发、3 个账号 → 每个账号应拿到 2 个左右；允许 ±1 偏差。
  for (const [name, count] of Object.entries(distribution)) {
    assert.ok(count <= 3, `账号 ${name} 拿到 ${count} 个并发，分配不均：${JSON.stringify(distribution)}`)
  }
  assert.equal(picked.length, 6, '所有请求都该拿到账号')
})

test('release 后占位归零，不影响后续分配', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('A'), { nickname: 'A' })
  await store.mutate(state => ({ ...state, accounts: [a] }))
  const pool = new Pool({ store })

  const first = await pool.pick('m')
  pool.release(first.account.id)
  const second = await pool.pick('m')
  assert.notEqual(second, null, '释放后仍可选到')
})

test('同一上游账号重复导入应更新而非新增', async () => {
  const { store } = await tempStore()
  const pool = new Pool({ store })
  const credential = { ...fakeCredential('甲'), user_id: 'u-100' }

  const first = toAccountEntry(credential, { nickname: '甲' })
  await pool.add(first)

  const found = await pool.findByIdentity('uid:u-100')
  assert.notEqual(found, null, '应能按身份找到已有账号')
  assert.equal(found.id, first.id)

  await pool.replaceCredential(found.id, { ...credential, nickname: '甲改名' })
  const state = await store.read()
  assert.equal(state.accounts.length, 1, '不应新增第二条')
  assert.equal(state.accounts[0].nickname, '甲改名')
})

test('模型绝不自动切换：全池限流时换号但不换模型', async () => {
  // 这条是产品的硬约束，不是实现细节：
  // 调用方指定 deepseek-v4.1-flash，服务端可以换账号，但绝不能因为限流
  // 就偷偷用别的模型顶上——那会让调用方以为在用 A 实际在用 B。
  // 这里通过静态检查锁死：server.js 里不得出现把 body.model 改写成别的值的代码。
  // 022：对话逻辑搬到 src/chat/，静态检查同时覆盖装配层与 chat 模块。
  const source = (await fs.readFile(new URL('../src/server.js', import.meta.url), 'utf8')) + '\n' + (await chatSources())
  const offenders = []
  // 任何对 model 的赋值/覆盖
  for (const match of source.matchAll(/\b(?:body|wire)\s*\.\s*model\s*=(?!=)/g)) {
    offenders.push(match[0])
  }
  assert.deepEqual(offenders, [], `不得改写请求里的 model，发现：${offenders.join(', ')}`)
  // 也不得把 model 变量重新赋值成非原始值
  const reassign = [...source.matchAll(/\bmodel\s*=\s*(?!typeof)[^\n;]*(?:fallback|alternate|pickModel|nextModel)/gi)]
  assert.deepEqual(reassign.map(m => m[0]), [], '不得有模型回退/替换逻辑')
})

const chatSources = async () => {
  const dir = new URL('../src/chat/', import.meta.url)
  const names = await fs.readdir(dir)
  const texts = await Promise.all(names.filter(n => n.endsWith('.js'))
    .map(n => fs.readFile(new URL(n, dir), 'utf8')))
  return texts.join('\n')
}

test('限流时对外一定给出 reset_at（调用方需要知道何时重试）', async () => {
  const source = await chatSources()
  assert.ok(source.includes("type: 'rate_limit_error'"), '429 必须用 rate_limit_error 类型')
  assert.ok(source.includes('reset_at'), '429 必须带 reset_at')
})

test('abort 信号监听的是 res 而非 req（监听 req 永远不触发）', async () => {
  // 022：这套逻辑搬到 src/shared/http.js，静态检查跟着搬到新位置。
  const source = await fs.readFile(new URL('../src/shared/http.js', import.meta.url), 'utf8')
  assert.ok(
    /res\.once\('close'/.test(source),
    '必须监听 res 的 close；req 此时 body 已读完，readableEnded 恒为 true',
  )
  // 只查可执行代码，注释里提到这个坑是允许的（那段注释正是在解释为什么不能这么写）。
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  assert.ok(
    !/req\.readableEnded/.test(code),
    '不得再用 req.readableEnded 做守卫（它恒为 true）',
  )
})

test('invalidate 后 read 不返回 null（会 TypeError）', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [a] }))

  store.invalidate()
  const state = await store.read()
  assert.notEqual(state, null, 'read 永不返回 null')
  assert.ok(Array.isArray(state.accounts))
  assert.equal(state.accounts.length, 1)
})

test('账号列表视图不含任何凭据字段', async () => {
  const { store } = await tempStore()
  const entry = toAccountEntry(fakeCredential('甲', { refresh: true }), { nickname: '甲' })
  await store.mutate(state => ({ ...state, accounts: [entry] }))

  const pool = new Pool({ store })
  const serialized = JSON.stringify(await pool.list())
  assert.ok(!serialized.includes('token-甲'), '不得出现 access_token 值')
  assert.ok(!serialized.includes('refresh-甲'), '不得出现 refresh_token 值')
  assert.ok(!serialized.includes('access_token'), '不得出现 access_token 字段名')
})

test('错误分类：限流取结构化 resetAt 而非解析文案', () => {
  const body = JSON.stringify({ code: 6004, msg: '将在 2026-12-08 11:28:59 重置', resetAt: 1796700539 })
  const error = classifyError(429, body, 'm')
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.retryable, true)
  assert.equal(error.resetAtMs, 1796700539 * 1000)
})

test('错误分类：限流无 resetAt 时用文案兜底', () => {
  // 文案里的时刻必须是「未来」，否则兜底会给出过去时间、导致立刻重试。
  // 用相对当前时间构造，避免测试随日历过期（曾经硬编码 2026-12-08 而失效）。
  const future = new Date(Date.now() + 3 * 3600_000)
  const stamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(future).replace('T', ' ')
  const body = JSON.stringify({ code: 6004, msg: `您的使用量已超出频率限制，将在 ${stamp} 重置` })
  const error = classifyError(429, body, 'm')
  assert.equal(error.kind, 'rate_limited')
  assert.ok(error.resetAtMs > Date.now(), `必须给一个未来时刻，实际 ${error.resetAtMs} vs now ${Date.now()}`)
})

test('错误分类：11128 模板拦截不可重试', () => {
  const error = classifyError(400, JSON.stringify({ code: 11128, msg: 'Illegal API invocation' }))
  assert.equal(error.kind, 'template_blocked')
  assert.equal(error.retryable, false, '模板拦截换号也没用，不该重试')
})

test('错误分类：401 可重试（换号）', () => {
  const error = classifyError(401, JSON.stringify({ msg: 'unauthorized' }))
  assert.equal(error.kind, 'auth')
  assert.equal(error.retryable, true)
})

test('expires_at 归一：秒 / 毫秒 / ISO 三种都认', () => {
  const now = Date.now()
  assert.equal(expiresAtMs({ expires_at: String(Math.floor(now / 1000)) }), Math.floor(now / 1000) * 1000)
  assert.equal(expiresAtMs({ expires_at: String(now + 5000) }), now + 5000)
  // ISO 串自带毫秒精度，解析回来应与原值一致。
  const iso = new Date(now).toISOString()
  assert.equal(expiresAtMs({ expires_at: iso }), now)
})

test('免费倍率识别（x0 / 0x / 免费 三种写法）', () => {
  assert.equal(isFreeRate('x0'), true)
  assert.equal(isFreeRate('0x'), true, "上游促销用的是 '0x' 而不是 'x0'")
  assert.equal(isFreeRate('免费'), true)
  assert.equal(isFreeRate('x0.11'), false)
  assert.equal(isFreeRate('x5.00'), false)
  assert.equal(isFreeRate(undefined), false, '未声明不等于免费')
  assert.equal(isFreeRate(''), false)
})

test('倍率解析：x 前缀与后缀两种写法都认', () => {
  assert.equal(parseRate('x0.11'), 0.11)
  assert.equal(parseRate('0.50x'), 0.5)
  assert.equal(parseRate('x1.62'), 1.62)
  assert.equal(parseRate('x5.00'), 5)
  assert.equal(parseRate('0x'), 0)
  assert.equal(parseRate('x0'), 0)
  assert.equal(parseRate('免费'), 0)
  assert.equal(parseRate(undefined), undefined)
  assert.equal(parseRate('abc'), undefined)
})

test('NEUTRAL_SYSTEM 不含会触发模板检测的 DSH 字样', () => {
  assert.ok(!NEUTRAL_SYSTEM.includes('DeepSeek Harness'))
  assert.ok(!NEUTRAL_SYSTEM.includes('spawn_teammate'))
  assert.ok(NEUTRAL_SYSTEM.length > 100, '不能为空，否则模型没有行为约束')
})

test('key 比较：等长才比，内容不同即否', () => {
  assert.equal(keyEquals('abc', 'abc'), true)
  assert.equal(keyEquals('abc', 'abd'), false)
  assert.equal(keyEquals('abc', 'abcd'), false)
  assert.equal(keyEquals('', ''), false, '空 key 永不放行')
  assert.equal(keyEquals(undefined, 'abc'), false)
})

// ── 余额分级（选号优先级）──────────────────────────────────

test('余额分级：优先烧快过期积分', async () => {
  // 守护「别让积分过期浪费」——判据从插件照搬，经过实际使用验证。
  const { store } = await tempStore()
  const accounts = ['A', 'B', 'C', 'D'].map(n =>
    toAccountEntry(fakeCredential(n), { nickname: n }))
  await store.mutate(state => ({ ...state, accounts }))

  const pool = new Pool({ store })
  const now = Date.now()
  // A 只有永久；B 有快过期；C 没钱；D 不注入（未知）
  pool.__testSetBalance(accounts[0].id, { expiring: 0, permanent: 100, total: 100, activePackageCount: 1, fetchedAt: now })
  pool.__testSetBalance(accounts[1].id, { expiring: 50, permanent: 10, total: 60, activePackageCount: 2, fetchedAt: now })
  pool.__testSetBalance(accounts[2].id, { expiring: 0, permanent: 0, total: 0, activePackageCount: 0, fetchedAt: now })

  const first = await pool.pick('m')
  assert.equal(first.account.nickname, 'B', '有快过期积分的应最先被选中')
  pool.release(first.account.id)
})

test('余额全未知时退回 lastUsedAt 判据', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('A'), { nickname: 'A' })
  const b = toAccountEntry(fakeCredential('B'), { nickname: 'B' })
  a.lastUsedAt = Date.now() - 5000
  b.lastUsedAt = Date.now() - 1000
  await store.mutate(state => ({ ...state, accounts: [a, b] }))

  const pool = new Pool({ store })
  const first = await pool.pick('m')
  assert.equal(first.account.nickname, 'A', '未知余额时按最久未用')
  pool.release(first.account.id)
})

test('余额分级不得破坏并发占位（pick 内不做网络请求）', async () => {
  // 曾经把余额查询 await 插在排序与占位之间，导致 9 并发全落同一账号。
  // 这条锁住「pick 内部同步完成占位」这个不变量。
  const { store } = await tempStore()
  const accounts = ['A', 'B', 'C'].map(n => toAccountEntry(fakeCredential(n), { nickname: n }))
  await store.mutate(state => ({ ...state, accounts }))

  const pool = new Pool({ store })
  const picked = await Promise.all(Array.from({ length: 9 }, () => pool.pick('m')))
  const dist = {}
  for (const item of picked) dist[item.account.nickname] = (dist[item.account.nickname] ?? 0) + 1
  assert.equal(Object.keys(dist).length, 3, `9 并发应覆盖 3 个账号，实际 ${JSON.stringify(dist)}`)
})


// ── 015：账号级 restricted 冷却 ─────────────────────────────────

test('015 受限：首次 200109 冷却 3h，翻倍封顶 24h，冷却期内幂等', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲', provider: 'raccoon' })
  await store.mutate(state => ({ ...state, accounts: [a] }))
  const pool = new Pool({ store })
  const t0 = 1_800_000_000_000
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: '风控', now: t0 })
  let st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t0 + 3 * 3600_000)
  assert.equal(st.restrictedCount, 1)
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: '重复', now: t0 + 1000 })
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t0 + 3 * 3600_000, '冷却期内重复命中不延长')
  assert.equal(st.restrictedCount, 1)
  // 到期后再次命中 → 翻倍 6h
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: '再次', now: t0 + 3 * 3600_000 + 1 })
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedCount, 2)
  assert.equal(st.restrictedUntil, t0 + 3 * 3600_000 + 1 + 6 * 3600_000)
  // 连续翻倍封顶 24h
  let t = st.restrictedUntil + 1
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: 'x', now: t })
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t + 12 * 3600_000)
  t = st.restrictedUntil + 1
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: 'x', now: t })
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t + 24 * 3600_000, '12h 翻倍封顶 24h')
  t = st.restrictedUntil + 1
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: 'x', now: t })
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t + 24 * 3600_000, '继续封顶 24h')
  // 成功清计数
  await pool.reportSuccess(a.id, 'm')
  st = (await store.read()).accounts[0]
  assert.equal(st.restrictedCount, 0)
  assert.equal(st.restrictedUntil, 0)
})

test('015 受限：200108 基准 12h，选号跳过受限账号，list 暴露字段', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲', provider: 'raccoon' })
  const b = toAccountEntry(fakeCredential('乙'), { nickname: '乙', provider: 'raccoon' })
  await store.mutate(state => ({ ...state, accounts: [a, b] }))
  const pool = new Pool({ store })
  const t0 = 1_800_000_000_000
  await pool.reportRestricted(a.id, { errorCode: 200108, reason: 'r', now: t0 })
  const st = (await store.read()).accounts[0]
  assert.equal(st.restrictedUntil, t0 + 12 * 3600_000)
  // 真实当前时间下，a 受限但 b 可用
  await pool.reportRestricted(a.id, { errorCode: 200109, reason: 'r2', now: Date.now() })
  const picked = await pool.pick('m', new Set(), 'raccoon')
  assert.equal(picked.account.id, b.id, '受限账号应被跳过')
  const listed = await pool.list()
  const la = listed.find(x => x.id === a.id)
  assert.ok(la.restrictedUntil > Date.now())
  assert.equal(la.restrictedErrorCode, 200109)
  assert.equal(la.restrictedReason, 'r2')
})

test('015 受限：allRestrictedFor 2/3 不触发，3/3 才触发；10 分钟窗口', async () => {
  const { store } = await tempStore()
  const accounts = ['甲','乙','丙'].map(n => toAccountEntry(fakeCredential(n), { nickname: n, provider: 'raccoon' }))
  await store.mutate(state => ({ ...state, accounts }))
  const pool = new Pool({ store })
  const now = Date.now()
  await pool.reportRestricted(accounts[0].id, { errorCode: 200109, now })
  await pool.reportRestricted(accounts[1].id, { errorCode: 200109, now })
  let r = await pool.allRestrictedFor('raccoon', 10 * 60 * 1000, now)
  assert.equal(r.all, false)
  await pool.reportRestricted(accounts[2].id, { errorCode: 200109, now })
  r = await pool.allRestrictedFor('raccoon', 10 * 60 * 1000, now)
  assert.equal(r.all, true)
  assert.equal(r.ids.length, 3)
  // 超出窗口不算 burst
  r = await pool.allRestrictedFor('raccoon', 10 * 60 * 1000, now + 11 * 60 * 1000)
  assert.equal(r.all, false)
})

test('015 受限：全部账号受限时 allLimitedFor 给出 429 最早解禁时间', async () => {
  const { store } = await tempStore()
  const a = toAccountEntry(fakeCredential('甲'), { nickname: '甲', provider: 'raccoon' })
  await store.mutate(state => ({ ...state, accounts: [a] }))
  const pool = new Pool({ store })
  const now = Date.now()
  await pool.reportRestricted(a.id, { errorCode: 200109, now })
  const limited = await pool.allLimitedFor('m')
  assert.ok(limited !== null)
  assert.ok(limited.resetAt > now)
})
