/**
 * buddy（CodeBuddy）渠道的特征测试。
 *
 * 存在的理由：二期要把 buddy 的协议代码重构进 providers/buddy.js。
 * 重构前先把「对外可观察的行为」固定成测试，这样重构只允许改变**内部结构**，
 * 不允许改变任何一条断言。
 *
 * 这些测试不碰网络——全部针对纯函数与请求构造。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chatHeaders,
  classifyError,
  parseRate,
  isFreeRate,
  expiresAtMs,
  isRefreshable,
  jwtPayload,
  nicknameOf,
  UpstreamError,
  NEUTRAL_SYSTEM,
  neutralizeSystem,
  USER_AGENT,
  API_DOMAIN,
} from '../src/upstream.js'

const credential = {
  access_token: 'tok-abc',
  refresh_token: 'ref-xyz',
  expires_at: String(Date.now() + 3600_000),
  user_id: 'u-1',
  enterprise_id: '',
  nickname: '测试号',
}

test('契约：对话请求头必须完整模仿官方客户端', () => {
  const headers = chatHeaders(credential)

  // 鉴权与内容类型
  assert.equal(headers.Authorization, `Bearer ${credential.access_token}`)
  assert.match(headers['Content-Type'], /application\/json/)

  // 产品身份：缺任一项都会被上游判为非官方渠道
  assert.equal(headers['X-Domain'], API_DOMAIN)
  assert.equal(headers['X-Product-Code'], 'codebuddy')
  assert.equal(headers['X-Product'], 'CodeBuddy')
  assert.equal(headers['X-IDE-Name'], 'CodeBuddy')
  assert.equal(headers['X-IDE-Type'], 'CodeBuddy')
  assert.equal(headers['X-Agent-Purpose'], 'conversation')
  assert.equal(headers['User-Agent'], USER_AGENT)

  // 浏览器痕迹：Origin/Referer 与 Sec-Fetch 系列是渠道校验的一部分
  assert.match(headers.Origin, /^https:\/\//)
  assert.match(headers.Referer, /^https:\/\/.+\/$/)
  assert.equal(headers['Sec-Fetch-Mode'], 'cors')
  assert.equal(headers['Sec-Fetch-Site'], 'same-origin')
  assert.ok(headers['Sec-CH-UA'].includes('CodeBuddyIDE'))
  assert.equal(headers['Sec-CH-UA-Platform'], '"Windows"')
  assert.equal(headers['Accept-Language'].startsWith('zh-CN'), true)
})

test('契约：NEUTRAL_SYSTEM 不含会触发模板检测的 DSH 字样', () => {
  // 上游对 system 做模板检测，命中 DSH 原文即 400/11128。
  // 这条测试守住"不要为了好读把原文加回来"。
  assert.ok(NEUTRAL_SYSTEM.length > 100, '不能为空，否则模型没行为约束')
  assert.equal(NEUTRAL_SYSTEM.includes('DeepSeek Harness'), false)
  assert.equal(NEUTRAL_SYSTEM.includes('spawn_teammate'), false)
  assert.equal(NEUTRAL_SYSTEM.includes('list_agents'), false)
})

test('契约：限流错误按结构化 resetAt 解析，不依赖文案', () => {
  const body = JSON.stringify({
    code: 6004,
    msg: '您的使用量已超出频率限制，将在 2026-12-08 11:28:59 重置',
    resetAt: 1796700539,
  })
  const error = classifyError(429, body, 'm')
  assert.ok(error instanceof UpstreamError)
  assert.equal(error.kind, 'rate_limited')
  assert.equal(error.retryable, true)
  assert.equal(error.resetAtMs, 1796700539 * 1000, '优先用结构化字段')
})

test('契约：限流无 resetAt 时给出未来的兜底时刻', () => {
  const body = JSON.stringify({ code: 6004, msg: '频率限制' })
  const error = classifyError(429, body, 'm')
  assert.equal(error.kind, 'rate_limited')
  assert.ok(error.resetAtMs > Date.now(), '不能给过去时间，否则立刻重试')
})

test('契约：401 与 403 分开归类（token 失效 vs 风控）', () => {
  assert.equal(classifyError(401, '{}').kind, 'auth')
  assert.equal(classifyError(403, '{}').kind, 'forbidden')
  // 两者都可重试（换号），但只有 401 会累计「需重新登录」
  assert.equal(classifyError(401, '{}').retryable, true)
  assert.equal(classifyError(403, '{}').retryable, true)
})

test('契约：11128 模板拦截不可重试', () => {
  const error = classifyError(400, JSON.stringify({ code: 11128, msg: 'Illegal invocation' }))
  assert.equal(error.kind, 'template_blocked')
  assert.equal(error.retryable, false, '换号也没用')
})

test('契约：5xx 与网络错误可重试', () => {
  assert.equal(classifyError(500, '{}').kind, 'server')
  assert.equal(classifyError(500, '{}').retryable, true)
  assert.equal(classifyError(502, '{}').retryable, true)
})

test('契约：倍率解析支持 x 前缀与后缀两种写法', () => {
  assert.equal(parseRate('x0.11'), 0.11)
  assert.equal(parseRate('0.50x'), 0.5)
  assert.equal(parseRate('x0'), 0)
  assert.equal(parseRate('免费'), 0)
  assert.equal(parseRate(undefined), undefined)
})

test('契约：免费判定覆盖 x0 / 0x / 免费', () => {
  assert.equal(isFreeRate('x0'), true)
  assert.equal(isFreeRate('0x'), true, "上游促销用 '0x'")
  assert.equal(isFreeRate('免费'), true)
  assert.equal(isFreeRate('x0.11'), false)
  assert.equal(isFreeRate(undefined), false, '未声明不等于免费')
})

test('契约：凭据过期时间归一（秒/毫秒/ISO）', () => {
  const now = Date.now()
  assert.equal(expiresAtMs({ expires_at: String(Math.floor(now / 1000)) }), Math.floor(now / 1000) * 1000)
  assert.equal(expiresAtMs({ expires_at: String(now + 1000) }), now + 1000)
  assert.equal(expiresAtMs({ expires_at: new Date(now).toISOString() }), now)
})

test('契约：refreshable 与 nickname 的判定', () => {
  assert.equal(isRefreshable({ refresh_token: 'x' }), true)
  assert.equal(isRefreshable({ refresh_token: '' }), false)
  assert.equal(isRefreshable({}), false)

  // 没有 nickname 字段时从 JWT 兜底
  const payload = Buffer.from(JSON.stringify({ nickname: 'JWT名' })).toString('base64url')
  const fakeJwt = `h.${payload}.s`
  assert.equal(nicknameOf({ access_token: fakeJwt }), 'JWT名')
  assert.equal(jwtPayload(fakeJwt).nickname, 'JWT名')
  assert.equal(jwtPayload('bad'), undefined, '坏 token 不抛')
})


// ── 渠道注册表 ──────────────────────────────────────────────

test('契约：注册表拒绝缺少方法的渠道', async () => {
  const { registerProvider, __clearProviders, listProviders } = await import('../src/providers/registry.js')
  __clearProviders()
  assert.throws(
    () => registerProvider({ id: 'x' }),
    /缺少方法/,
    '残缺的适配器必须在注册时就拒绝，不能等到请求时才炸',
  )
  assert.equal(listProviders().length, 0)
  __clearProviders()
})

test('契约：取未知渠道时抛错而不是返回 undefined', async () => {
  const { getProvider, __clearProviders } = await import('../src/providers/registry.js')
  __clearProviders()
  assert.throws(() => getProvider('nope'), /未知渠道/)
  __clearProviders()
})

test('契约：raccoon 适配器实现了全部必需方法', async () => {
  const { raccoonProvider } = await import('../src/providers/raccoon.js')
  for (const method of ['chat', 'fetchModels', 'fetchBalance', 'beginLogin', 'pollLogin', 'refreshCredential', 'classifyError']) {
    assert.equal(typeof raccoonProvider[method], 'function', `raccoon 缺少 ${method}`)
  }
  assert.equal(raccoonProvider.id, 'raccoon')
})

test('契约：raccoon 错误分类（402 换号 / 400 不换号）', async () => {
  const { classifyRaccoonError } = await import('../src/providers/raccoon.js')

  // 积分不足 → 可换号
  const quota = classifyRaccoonError(402, JSON.stringify({ code: 100005, message: '积分不足' }))
  assert.equal(quota.kind, 'rate_limited')
  assert.equal(quota.retryable, true)
  assert.ok(quota.resetAtMs > Date.now(), '没有精确重置时刻时要给未来的兜底值')

  // 模型不支持 → 不换号（换号也没用，是模型 ID 错了）
  const badModel = classifyRaccoonError(400, JSON.stringify({ error: { code: 100004, message: 'param model unsupport' } }))
  assert.equal(badModel.retryable, false)

  // 风控封号 → 必须可换号，且要给冷却时刻，否则会反复撞同一个号
  const risk = classifyRaccoonError(429, JSON.stringify({ error: { code: 200109, message: '检测到异常调用或非官方客户端访问' } }))
  assert.equal(risk.kind, 'restricted')
  assert.equal(risk.retryable, true)
  assert.ok(risk.resetAtMs > Date.now() + 3600_000, '风控要给小时级的冷却，不是秒级')

  // 普通 429 也要可换号
  const plain429 = classifyRaccoonError(429, '{}')
  assert.equal(plain429.retryable, true)
})

test('契约：raccoon 手机号加密能被自己解密回来', async () => {
  const { encryptRaccoonPhone } = await import('../src/providers/raccoon.js')
  const crypto = await import('node:crypto')

  const phone = '13900000000'
  const encoded = encryptRaccoonPhone(phone)
  // 上游用的是不带 padding 的 base64
  assert.equal(encoded.includes('='), false, '不能带 = 填充')

  const raw = Buffer.from(encoded, 'base64')
  assert.equal(raw.length, 27, '16 字节 IV + 11 位手机号')

  const key = Buffer.from('senseraccoon2023', 'utf8')
  const d = crypto.createDecipheriv('aes-128-cfb', key, raw.subarray(0, 16))
  d.setAutoPadding(false)
  const plain = Buffer.concat([d.update(raw.subarray(16)), d.final()]).toString('utf8')
  assert.equal(plain, phone, '加密必须可逆，且密钥与上游一致')
})


// ── 商汤客户端指纹（按官方本地 Agent 对齐）──────────────────────

test('商汤：客户端头字段与官方本地 Agent 对齐', async () => {
  const { RACCOON_CLIENT, RACCOON_USER_AGENT } = await import('../src/providers/raccoon.js')

  // 2026-12-12 从官方本地 Agent 的宿主代码与 PYZ 字节码里取到的权威构造链。
  // 旧的网页/埋点头部值（raccoon-work / desktop-windows / 中文产品 UA）
  // 不属于当前 Box-Agent 的 OpenAI LLM 请求身份。
  assert.equal(RACCOON_CLIENT.name, '@raccoon/office-desktop')
  assert.equal(RACCOON_CLIENT.platform, 'desktop-windows-x64')
  assert.equal(RACCOON_CLIENT.version, '1.3.0', 'Box-Agent 发送时去掉 v 前缀')
  assert.equal(RACCOON_CLIENT.channel, 'official')
  assert.equal(RACCOON_CLIENT.osVersion, '10.0.26100')
  assert.equal(RACCOON_CLIENT.origin, 'raccoon-desktop://shell')
  assert.equal(RACCOON_USER_AGENT, 'AsyncOpenAI/Python 2.8.0')
})

test('商汤：官方本地 Agent 的 OpenAI SDK UA 可直接放进 HTTP 头', async () => {
  const { RACCOON_USER_AGENT, RACCOON_USER_AGENT_WIRE } = await import('../src/providers/raccoon.js')
  assert.equal(RACCOON_USER_AGENT, 'AsyncOpenAI/Python 2.8.0')
  assert.equal(RACCOON_USER_AGENT_WIRE, RACCOON_USER_AGENT)
  assert.doesNotThrow(() => new Headers({ 'User-Agent': RACCOON_USER_AGENT_WIRE }))
})

test('商汤：鉴权请求头带齐官方 OpenAI SDK 默认标识头', async () => {
  const { raccoonProvider } = await import('../src/providers/raccoon.js')
  const headers = raccoonProvider.headerBuilder({ access_token: 'x' }, { stream: true })
  assert.equal(headers['User-Agent'], 'AsyncOpenAI/Python 2.8.0')
  assert.equal(headers['X-Stainless-Lang'], 'python')
  assert.equal(headers['X-Stainless-Package-Version'], '2.8.0')
  assert.equal(headers['X-Stainless-OS'], 'Windows')
  assert.equal(headers['X-Stainless-Arch'], 'x64')
  assert.equal(headers['X-Stainless-Runtime'], 'CPython')
  assert.equal(headers['X-Stainless-Runtime-Version'], '3.12.13')
  assert.equal(headers['X-Stainless-Async'], 'async:asyncio')
  assert.equal(headers['x-stainless-retry-count'], '0')
  assert.equal(headers['x-stainless-read-timeout'], '1200.0')
  assert.equal(headers['X-Client-Version'], 'v1.3.0')
  assert.equal(headers.Accept, 'application/json')
  assert.equal(headers['X-Org-Code'], undefined)
  assert.equal(headers['X-Client-Device-ID'], undefined)
})


// ── 商汤身份头解析（参照 dsh-raccoon-connect 的做法）──────────

test('商汤身份：环境变量优先于一切', async () => {
  const { resolveClientIdentity } = await import('../src/providers/raccoon.js')
  const id = resolveClientIdentity({
    credential: { client_device_id: 'from-credential' },
    env: {
      RACCOON_CLIENT_PLATFORM: 'web',
      RACCOON_CLIENT_VERSION: '9.9.9',
      RACCOON_CLIENT_DEVICE_ID: 'from-env',
    },
  })
  assert.equal(id.platform, 'web')
  assert.equal(id.version, '9.9.9')
  assert.equal(id.deviceId, 'from-env')
})

test('商汤身份：无环境变量时用凭据里的 deviceId', async () => {
  const { resolveClientIdentity } = await import('../src/providers/raccoon.js')
  const id = resolveClientIdentity({
    credential: { client_device_id: 'from-credential' },
    env: {},   // 空环境：不能读真实文件，也不能用别的
  })
  assert.equal(id.deviceId, 'from-credential')
  assert.equal(id.platform, 'desktop-windows-x64', '没有覆盖时用官方本地 Agent 默认值')
  assert.equal(id.version, '1.3.0')
})

test('商汤身份：都拿不到 deviceId 时返回 undefined，而不是编一个', async () => {
  const { resolveClientIdentity } = await import('../src/providers/raccoon.js')
  const id = resolveClientIdentity({ credential: {}, env: {} })
  // 关键断言：不能返回随机值。上游若校验 token 与设备的绑定，
  // 编出来的 ID 会被判不匹配，而"不发这个头"至少是个诚实的陈述。
  assert.equal(id.deviceId, undefined)
})

test('商汤身份：空字符串环境变量不算覆盖', async () => {
  const { resolveClientIdentity } = await import('../src/providers/raccoon.js')
  const id = resolveClientIdentity({
    credential: {},
    env: { RACCOON_CLIENT_PLATFORM: '   ', RACCOON_CLIENT_VERSION: '' },
  })
  assert.equal(id.platform, 'desktop-windows-x64', '空白值应被忽略而非当成覆盖')
  assert.equal(id.version, '1.3.0')
})


// ── 消息角色规范化（template_blocked 的根因）────────────────

test('developer 消息必须改成 system——上游按 role 拦截，不按内容', () => {
  const migrated = neutralizeSystem({
    role: 'developer',
    content: 'You are Claude Code, an interactive agent tool.',
  })
  assert.equal(migrated.role, 'system', 'role 本身是触发信号，必须改')
  assert.equal(migrated.content, NEUTRAL_SYSTEM, '内容也要换成中性文案')
})

test('developer 内容不影响拦截：空串也要改 role', () => {
  for (const content of ['', '你好', '合理的内容', [{ type: 'text', text: 'x' }]]) {
    const migrated = neutralizeSystem({ role: 'developer', content })
    assert.equal(migrated.role, 'system', '不管内容是什么，role 都要改')
  }
})

test('system 消息内容换成中性文案，role 保持 system', () => {
  const migrated = neutralizeSystem({ role: 'system', content: '某模板' })
  assert.equal(migrated.role, 'system')
  assert.equal(migrated.content, NEUTRAL_SYSTEM)
})

test('user / assistant 消息原样不动', () => {
  for (const role of ['user', 'assistant', 'tool']) {
    const msg = { role, content: '原样保留' }
    assert.deepEqual(neutralizeSystem(msg), msg)
  }
})

test('脏数据不抛异常', () => {
  assert.equal(neutralizeSystem(null), null)
  assert.equal(neutralizeSystem(42), 42)
  // 没有 role 的对象不是 system/developer，应原样返回（同一个引用）
  const obj = { content: 'x' }
  assert.equal(neutralizeSystem(obj), obj)
})


// ── 015：稳定设备 id 派生 + 200108/200109 账号级 restricted ─────────

test('015 设备：deriveDeviceId 由 uid 稳定派生 56 字符，不同 uid 不同值', async () => {
  const { deriveDeviceId } = await import('../src/providers/raccoon.js')
  const a = deriveDeviceId('user-123')
  const b = deriveDeviceId('user-123')
  const c = deriveDeviceId('user-456')
  assert.equal(a, b, '同 uid 多次派生必须同值')
  assert.notEqual(a, c, '不同 uid 必须不同')
  assert.equal(a.length, 56, 'dev(3)+16+-(1)+uuid(36)=56 ≤ 64')
  assert.match(a, /^dev[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(deriveDeviceId(''), '')
})

test('015 设备：没有环境变量/凭据/本机文件时，用 credential.user_id 派生稳定 deviceId', async () => {
  const { resolveClientIdentity, deriveDeviceId } = await import('../src/providers/raccoon.js')
  const id = resolveClientIdentity({ credential: { user_id: 'pu-abc' }, env: {} })
  assert.equal(id.deviceId, deriveDeviceId('pu-abc'))
  assert.equal(resolveClientIdentity({ credential: { user_id: '' }, env: {} }).deviceId, undefined, '无 uid 时仍省略')
})

test('015 分类：200109 为 restricted 3h，200108 为 restricted 12h', async () => {
  const { classifyRaccoonError } = await import('../src/providers/raccoon.js')
  const now = Date.now()
  const a = classifyRaccoonError(429, JSON.stringify({ error: { code: 200109, message: '检测到异常调用或非官方客户端访问' } }))
  assert.equal(a.kind, 'restricted')
  assert.equal(a.retryable, true)
  assert.equal(a.code, 200109)
  assert.ok(a.resetAtMs >= now + 3 * 3600_000 - 1000 && a.resetAtMs <= now + 3 * 3600_000 + 2000)
  const b = classifyRaccoonError(429, JSON.stringify({ code: 200108, message: '风控限制' }))
  assert.equal(b.kind, 'restricted')
  assert.equal(b.code, 200108)
  assert.ok(b.resetAtMs >= now + 12 * 3600_000 - 1000 && b.resetAtMs <= now + 12 * 3600_000 + 2000)
  const c = classifyRaccoonError(403, JSON.stringify({ message: '检测到异常调用或非官方客户端访问' }))
  assert.equal(c.kind, 'restricted')
  const plain = classifyRaccoonError(429, '{}')
  assert.equal(plain.kind, 'rate_limited', '普通 429 仍走限流')
})

test('036 分类：403 + 200114 归 restricted（账号级限制），不再落 forbidden', async () => {
  const { classifyRaccoonError } = await import('../src/providers/raccoon.js')
  const e = classifyRaccoonError(403, JSON.stringify({ code: 200114, message: '当前请求无权访问模型服务' }))
  assert.equal(e.kind, 'restricted')
  assert.equal(e.code, 200114)
  assert.equal(e.retryable, true)
  assert.ok(String(e.rawBody).includes('200114'))
})
