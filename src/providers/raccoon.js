/**
 * Raccoon（商汤小浣熊）渠道适配器。
 *
 * ## 协议来源
 *
 * 全部**实测得出**，不是照抄插件。插件里四处错误已逐一纠正（见下）。
 *
 * ## 登录机制：微信扫码
 *
 * 与 CodeBuddy 的 OAuth 完全同构 —— 服务端生成会话，用户在自己设备上完成认证，
 * 服务端轮询换 token。全程不需要人机验证（不需要滑块）。
 *
 * 手机号登录那条路走不通：`/api/iam/v1/sms/send` 要求真实的阿里云滑块产物
 * （`captcha_token` 内含 `certifyId` + `deviceToken`，后者绑定浏览器指纹与鼠标
 * 轨迹），服务端无法生成。扫码没有这个门槛。
 *
 * ## 实测协议
 *
 * ```
 * ① POST /api/iam/v1/auth/mp/qrcode          （无鉴权）
 *    {} → { qrcode_code, scan_path, expires_in, poll_interval, status }
 *
 * ② 二维码内容（从官网 SVG 点阵解码得出，49×49 模块）：
 *    {apiBase}{scan_path}?code={qrcode_code}&appname=商汤小浣熊&source=platform
 *
 * ③ POST /api/iam/v1/auth/mp/qrcode/login    （无鉴权）
 *    { qrcode_code } → { status, expires_in, poll_interval }
 *    status: pending → （扫码后）→ 带 token
 * ```
 *
 * ## 插件错在哪（四处）
 *
 * | 插件做法 | 实测 |
 * |---|---|
 * | 客户端 `randomBytes(16)` 自造 code | **服务端下发 `qr-` UUID** |
 * | URL 用 `/login/mp?code=x&appname=商汤小浣熊官网` | appname 是 `商汤小浣熊`，且需 `source=platform` |
 * | 轮询 `POST /api/web/auth/v1/login_with_qrcode_code` | 真实是 `/api/iam/v1/auth/mp/qrcode/login` |
 * | 轮询字段 `qrcode_code` | 字段名对，但那条路径根本不存在 |
 *
 * 手机号加密那部分插件是**对的**（AES-128-CFB + `senseraccoon2023`），
 * 实测能解密真实抓包，但那是以防将来需要，当前流程用不到。
 */

import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { jwtPayload, maskPhone } from '../shared/identity.js'

export const RACCOON_API_BASE = 'https://www.xiaohuanxiong.com'
/**
 * 客户端身份。2026-12-12 按当前官方本地 Agent（Box-Agent）的 OpenAI LLM 链路对齐。
 *
 * 官方 Electron 宿主在 `boxAgentManager.js` 里构造 host_client_info：
 * name 取 package.json 的 `name`，platform 映射为 `desktop-windows-x64`，
 * version 加 `v` 前缀，channel 固定为 `official`；Box-Agent 的
 * `ClientInfo.headers_for_url()` 再把 version 前缀去掉后发送。
 * 这些值来自本机安装的实际客户端文件与 PYZ 字节码，不是猜的。
 *
 * 旧值 `raccoon-work` / `desktop-windows` / `local-agent` / 自定义 Origin /
 * 中文产品 UA 来自更早的网页/埋点请求抓包，不是当前本地 Agent 的 LLM 身份；
 * 混用两套特征会增加上游判定“非官方客户端”的风险。
 */
export const RACCOON_CLIENT = {
  name: '@raccoon/office-desktop',
  platform: 'desktop-windows-x64',
  version: '1.3.0',
  channel: 'official',
  osVersion: '10.0.26100',
  origin: 'raccoon-desktop://shell',
  /** OpenAI Python SDK 默认 UA；官方 Box-Agent 没有再设置中文产品 UA。 */
  userAgent: 'AsyncOpenAI/Python 2.8.0',
}

/** OpenAI Python SDK 在 Windows 上的运行时版本 / 读超时（与官方客户端头一致）。 */
export const RACCOON_CPYTHON_VERSION = '3.12.13'
export const RACCOON_READ_TIMEOUT_S = '1200.0'

/**
 * 解析运行时要发的身份头。
 *
 * 取值的优先顺序（照 dsh-raccoon-connect 的做法，它比我们早踩过这条路）：
 *
 * 1. **环境变量覆盖** —— 换机器、便携版、不同安装路径时不用改代码
 * 2. **读客户端真实文件** —— `desktop-device-identity.json` 里的 deviceId，
 *    安装目录里的版本号
 * 3. **本文件的常量** —— 抓包实测值，作为最后兜底
 *
 * 为什么要读真实 deviceId 而不是自己造：
 * 上游可能校验 deviceId 与 token 的绑定关系。我此前按账号随机生成 UUID，
 * 那是"看起来像一个设备"，但如果上游认的是"这个 token 属于这个设备"，
 * 随机值会被拒。读真实的更安全。
 *
 * 环境变量：
 *   RACCOON_CLIENT_PLATFORM / RACCOON_CLIENT_VERSION / RACCOON_CLIENT_DEVICE_ID
 */
export function resolveClientIdentity({ credential = null, env = process.env } = {}) {
  const readEnv = (key) => {
    const v = env[key]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  }

  const name = readEnv('RACCOON_CLIENT_NAME') ?? RACCOON_CLIENT.name
  const platform = readEnv('RACCOON_CLIENT_PLATFORM') ?? RACCOON_CLIENT.platform
  const channel = readEnv('RACCOON_CLIENT_CHANNEL') ?? RACCOON_CLIENT.channel
  const osVersion = readEnv('RACCOON_CLIENT_OS_VERSION') ?? RACCOON_CLIENT.osVersion
  let version = readEnv('RACCOON_CLIENT_VERSION')
  let deviceId = readEnv('RACCOON_CLIENT_DEVICE_ID')

  // 凭据里存的（登录时写入或人工配置）优先于磁盘探测
  if (deviceId === undefined && typeof credential?.client_device_id === 'string' && credential.client_device_id !== '') {
    deviceId = credential.client_device_id
  }

  const userDataDir = findUserDataDir(env)
  if (userDataDir !== null) {
    version ??= readInstalledVersion(userDataDir)
    deviceId ??= readDeviceId(userDataDir)
  }

  // 本地文件、凭据、环境变量都没有时，由 user_id 稳定派生。
  // 上游绑定字段限 64 字符；随机值会触发风控（Coding2API 实测）。
  if (deviceId === undefined) {
    const derived = deriveDeviceId(credential?.user_id)
    if (derived !== '') deviceId = derived
  }

  return {
    name,
    platform,
    version: version ?? RACCOON_CLIENT.version,
    channel,
    osVersion,
    deviceId,
    userDataDir,
  }
}

/**
 * 由用户标识稳定派生设备 ID（56 字符 ≤ 64）。
 * 算法沿用 Coding2API：md5(seed) 前 16 位 + sha256(seed) 前 32 位组成 UUID 形态。
 */
export function deriveDeviceId(uid) {
  const key = typeof uid === 'string' ? uid.trim() : ''
  if (key === '') return ''
  const seed = `raccoon-device:${key}`
  const md5 = crypto.createHash('md5').update(seed).digest('hex').slice(0, 16)
  const sha = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)
  const formatted = `${sha.slice(0, 8)}-${sha.slice(8, 12)}-${sha.slice(12, 16)}-${sha.slice(16, 20)}-${sha.slice(20, 32)}`
  return `dev${md5}-${formatted}`
}

/** 客户端 user-data 目录。按平台惯例找，找到即用。 */
function findUserDataDir(env) {
  const home = env.USERPROFILE ?? env.HOME ?? ''
  const candidates = []

  if (process.platform === 'win32') {
    const appData = env.APPDATA ?? (home === '' ? '' : `${home}\\AppData\\Roaming`)
    if (appData !== '') candidates.push(`${appData}\\office-raccoon`)
    // 客户端也可能把 user-data 放在家目录下的点目录里
    if (home !== '') candidates.push(`${home}\\.office-raccoon\\user-data`)
  } else if (process.platform === 'darwin') {
    if (home !== '') candidates.push(`${home}/Library/Application Support/office-raccoon`)
  } else {
    const xdg = env.XDG_CONFIG_HOME ?? (home === '' ? '' : `${home}/.config`)
    if (xdg !== '') candidates.push(`${xdg}/office-raccoon`)
  }

  for (const dir of candidates) {
    if (dir !== '' && existsSync(dir)) return dir
  }
  return null
}

/** 读客户端自己的设备 ID 文件。 */
function readDeviceId(userDataDir) {
  try {
    const text = readFileSync(path.join(userDataDir, 'desktop-device-identity.json'), 'utf8')
    const parsed = JSON.parse(text)
    const value = parsed?.clientDeviceId
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 读客户端安装版本。
 *
 * Windows 上 Electron 的安装目录不记录在任何配置里，所以从客户端自己维护的
 * 更新元数据里读。读不到就算了——版本号是可选头，**发错比不发更糟**。
 */
function readInstalledVersion(userDataDir) {
  const candidates = [
    path.join(userDataDir, 'update-install-attempt.json'),
    path.join(userDataDir, '..', '..', 'version'),
  ]

  for (const candidate of candidates) {
    try {
      const text = readFileSync(candidate, 'utf8')
      if (candidate.endsWith('.json')) {
        const json = JSON.parse(text)
        for (const key of ['version', 'appVersion', 'targetVersion']) {
          const value = json?.[key]
          if (typeof value === 'string' && /^\d+\.\d+\.\d+/.test(value)) return value
        }
      }
      // 纯文本文件里可能就一行版本号
      const match = /^\s*(\d+\.\d+\.\d+[^\s]*)\s*$/m.exec(text)
      if (match !== null) return match[1]
    } catch {
      // 没有就试下一个；机器上没装客户端也正常
    }
  }
  return undefined
}

/** 兼容旧测试与配置展示：官方 Box-Agent 的 LLM 请求没有中文产品 UA。 */
export const RACCOON_USER_AGENT = RACCOON_CLIENT.userAgent
export const RACCOON_USER_AGENT_WIRE = RACCOON_CLIENT.userAgent

const LLM_PREFIX = '/api/web/llm/v2'
const QR_CREATE_PATH = '/api/iam/v1/auth/mp/qrcode'
const QR_POLL_PATH = '/api/iam/v1/auth/mp/qrcode/login'

/** 二维码里 appname 参数的固定值（实测值，与插件写的不同）。 */
const QR_APP_NAME = '商汤小浣熊'

/** 登录（无鉴权）请求的客户端 UA：早期实测的桌面客户端抓包值，与 LLM 的 Box-Agent 身份不同。 */
const LOGIN_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 商汤小浣熊/1.3.0 Chrome/146.0.7680.72 Electron/41.0.1 Safari/537.36'
/**
 * UA 的线上形态。fetch 的 HTTP 头按规范只能是 ByteString（每字符 0-255），
 * 真实 UA 含中文「商汤小浣熊」——必须按 UTF-8 编成字节再按 latin1 读回，
 * 否则 fetch 直接抛 `Cannot convert argument to a ByteString because the
 * character at index 81 has a value of 21830 which is greater than 255.`
 */
const LOGIN_USER_AGENT_WIRE = Buffer.from(LOGIN_USER_AGENT, 'utf8').toString('latin1')

const REQUEST_TIMEOUT_MS = 60_000

/** AES 加密手机号用的密钥。当前流程用不到，为将来短信路径预留。 */
const PHONE_CIPHER_SECRET = 'senseraccoon2023'

export class RaccoonError extends Error {
  constructor(message, { status = 0, code = 0, kind = 'unknown', retryable = false, resetAtMs = null, rawBody = '' } = {}) {
    super(message)
    this.name = 'RaccoonError'
    this.status = status
    this.code = code
    this.kind = kind
    this.retryable = retryable
    this.resetAtMs = resetAtMs
    // 上游响应原文。上层用它做高危错误识别（风控文案、封停码），
    // 也用于在管理台展示「到底上游说了什么」。
    this.rawBody = rawBody
    // 018：429 user_model_rate_limited（模型级限流），server 可据此套用配置的冷却时长。
    this.modelRateLimited = false
  }
}

/**
 * 带鉴权的请求头。
 *
 * 2026-12-12 按官方本地 Agent（Box-Agent）的 OpenAI LLM 链路对齐；
 * 不再混用早期网页/埋点抓包里的 raccoon-work、desktop-windows、
 * local-agent 和中文产品 UA。
 */
export function authHeaders(credential, { llmContext = null } = {}) {
  const identity = resolveClientIdentity({ credential })
  const version = identity.version.startsWith('v') ? identity.version : `v${identity.version}`
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${credential.access_token}`,
    'User-Agent': RACCOON_CLIENT.userAgent,
    'X-Stainless-Lang': 'python',
    'X-Stainless-Package-Version': '2.8.0',
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'x64',
    'X-Stainless-Runtime': 'CPython',
    'X-Stainless-Runtime-Version': RACCOON_CPYTHON_VERSION,
    'X-Stainless-Async': 'async:asyncio',
    'x-stainless-retry-count': '0',
    'x-stainless-read-timeout': RACCOON_READ_TIMEOUT_S,
    'X-Client-Name': identity.name,
    'X-Client-Platform': identity.platform,
    'X-Client-Version': version,
    'X-Client-OS-Version': identity.osVersion,
    'X-Client-Channel': identity.channel,
  }

  // 会话头只在有会话时发送（官方 sendOnce 的写法）：会话由账号 + 首条用户消息
  // 派生，后续轮次复用同一个 session，turn 按用户消息数递增。
  const session = typeof llmContext?.sessionId === 'string' ? llmContext.sessionId.trim() : ''
  if (session !== '') {
    headers['X-RACCOON-Call-Kind'] = 'session_turn'
    headers['X-RACCOON-Session-ID'] = session
  }
  const turn = typeof llmContext?.turnId === 'string' ? llmContext.turnId.trim() : ''
  if (session !== '' && turn !== '') headers['X-RACCOON-Turn-ID'] = turn

  return headers
}

/** 非对话接口（模型目录 / 余额 / 账单 / 用户信息）的最小鉴权头，与官方 apiGetJson 一致。 */
export function minimalAuthHeaders(credential) {
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${credential.access_token}`,
  }
}

/**
 * 无鉴权请求头（登录相关）。
 *
 * 这里保留早期实测的网页/桌面登录身份，不能套用 Box-Agent 的
 * LLM 身份；两类端点的来源校验标准不同。
 */
function anonHeaders() {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Client-Name': 'raccoon-work',
    'X-Client-Platform': 'desktop-windows',
    'X-Client-Version': '1.3.0',
    'X-Client-Page': 'local-agent',
    Origin: 'raccoon-desktop://shell',
    'User-Agent': LOGIN_USER_AGENT_WIRE,
  }
}

async function postJson(path, body, headers, { signal } = {}) {
  const combined = signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(`${RACCOON_API_BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
    signal: combined,
  })
  const text = await response.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* 非 JSON */ }
  return { response, parsed, text }
}

/**
 * 错误分类。
 *
 * 商汤的错误码体系：
 * - `402` 或文案含积分不足 → 限流类，换号
 * - HTTP 401/403 → 鉴权类，换号
 * - 5xx → 服务端类，换号
 * - 其余 → 请求类，不换号
 */
const RISK_CONTROL_CODES = new Set([200108, 200109])
const RISK_CONTROL_PATTERN = /异常调用|非官方客户端/

/** 模型级 429 冷却（018）：实测 5 并发可过、6 并发返回 429 user_model_rate_limited；中位 25 分钟、封顶 30 分钟。 */
export const MODEL_RATE_LIMIT_MS = 25 * 60 * 1000
const MODEL_RATE_LIMIT_PATTERN = /user_model_rate_limited/i

/**
 * 区分「模型级 429」（可换号，长冷却）与普通 429。
 *
 * 上游可能把标记放在 `error.code`、顶层 `code` 或 `message` 文案里；也有可能是
 * OpenAI 兼容响应里的 `error.type = 'rate_limit_error'` 仅在文案中带该标记。
 */
export function isRaccoonModelRateLimited(bodyText) {
  if (MODEL_RATE_LIMIT_PATTERN.test(String(bodyText ?? ''))) return true
  let body = null
  try { body = JSON.parse(bodyText) } catch { return false }
  const fields = [
    body?.code,
    body?.error?.code,
    body?.error?.type,
    body?.type,
    body?.details,
    body?.message,
    body?.error?.message,
  ]
  return fields.some(value => typeof value === 'string' && MODEL_RATE_LIMIT_PATTERN.test(value))
}

/** 019：上游排队（模型繁忙）错误识别。业务码 10605 或带 isQueued/serviceAvailable 的节点。 */
export const QUEUE_BUSINESS_CODE = 10605
export const QUEUE_MAX_DELAY_MS = 10_000
export const QUEUE_DEFAULT_DELAY_MS = 1_000

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 从错误体（JSON 或字符串）里找排队信息。
 * 返回 null 表示不是排队错误。形状参考 channel-pack 的 parseQueueError：
 * 遍历 data/result/message/body 节点，找含 isQueued/serviceAvailable 的节点，
 * 要求命中业务码 10605 或节点带 isQueued 字段。
 */
export function parseQueuedError(body) {
  let root = body
  if (typeof body === 'string') {
    try { root = JSON.parse(body) } catch { return null }
  }
  if (root === null || typeof root !== 'object') return null
  const seen = new Set()
  const nodes = []
  const queue = [root]
  while (queue.length > 0) {
    const node = queue.shift()
    if (node === null || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    nodes.push(node)
    for (const key of ['data', 'result', 'message', 'body', 'error']) {
      const value = node[key]
      if (value !== null && typeof value === 'object') queue.push(value)
      else if (typeof value === 'string' && value.length > 0) {
        try { queue.push(JSON.parse(value)) } catch { /* 非 JSON 文本 */ }
      }
    }
  }
  const startNode = nodes.find(node => node.isQueued !== undefined || node.serviceAvailable !== undefined)
  const codeHit = nodes.some(node => Number(node.code) === QUEUE_BUSINESS_CODE)
  if (startNode === undefined && !codeHit) return null
  const retryNode = nodes.find(node => node.retry_after_ms !== undefined || node.retryAfterMs !== undefined || node.retryAfterSeconds !== undefined)
  const out = { info: startNode ?? retryNode ?? { code: QUEUE_BUSINESS_CODE } }
  if (codeHit) out.code = QUEUE_BUSINESS_CODE
  return out
}

/** 从 parseQueuedError 结果算等待时长（毫秒），上限 QUEUE_MAX_DELAY_MS，缺省 QUEUE_DEFAULT_DELAY_MS。 */
export function queuedDelayMs(parsed) {
  const info = parsed?.info ?? parsed
  if (info === null || typeof info !== 'object') return QUEUE_DEFAULT_DELAY_MS
  const ms = finiteNumber(info.retry_after_ms) ?? finiteNumber(info.retryAfterMs)
  const seconds = finiteNumber(info.retryAfterSeconds)
  const raw = ms ?? (seconds === undefined ? undefined : seconds * 1000)
  if (raw === undefined || raw < 0) return QUEUE_DEFAULT_DELAY_MS
  return Math.min(Math.trunc(raw), QUEUE_MAX_DELAY_MS)
}

/**
 * 推理档位：上游不认 OpenAI 的 reasoning_effort，认的是私有字段
 * `raccoon_thinking_level`（level_1..level_5），每个模型可用的档位由模型目录的
 * `params.raccoon_thinking` 给出。以下 normalize/levelForEffort/apply 逻辑对齐
 * 官方客户端（magpie raccoon 插件 0.1.34）的 normalizeRaccoonThinking /
 * levelForEffort / applyThinkingLevel。
 */
const EFFORT_LEVEL = { minimal: 1, low: 2, medium: 3, high: 4, max: 5, xhigh: 5 }

/** level_N → 对外标准档位名（供 /v1/models 的 efforts 列表）。 */
const EFFORT_NAME_BY_LEVEL = { 1: 'minimal', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' }

function levelNumber(value) {
  const m = /^level[_-]?(\d+)$/i.exec(String(value ?? '').trim())
  return m ? Number(m[1]) : NaN
}

/** 归一化模型目录里的 params.raccoon_thinking；无有效档位返回 null。 */
export function normalizeRaccoonThinking(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const levels = (Array.isArray(raw.display_levels) ? raw.display_levels : [])
    .map((l) => {
      const value = String(l?.value ?? l?.level ?? '').trim()
      const label = String(l?.label ?? '').trim()
      return value ? { value, label } : null
    })
    .filter(Boolean)
  const supported = raw.supported === true
  const canDisable = raw.can_disable === true
  const defaultLevel = String(raw.default_level ?? '').trim()
  if (!supported && !levels.length) return null
  return { supported, canDisable, defaultLevel, levels }
}

function levelsOf(thinking) {
  return [...(thinking?.levels ?? [])].sort(
    (a, b) => (levelNumber(a.value) || 0) - (levelNumber(b.value) || 0),
  )
}

/**
 * 模型目录声明的 thinking → 客户端可见的 effort 档位列表（升序）。
 * 仅 supported === true 时输出；canDisable === true 时把 off 放在最前。
 */
export function effortsForRaccoonThinking(thinking) {
  if (!thinking || thinking.supported !== true) return undefined
  const names = []
  for (const level of levelsOf(thinking)) {
    const mapped = EFFORT_NAME_BY_LEVEL[levelNumber(level.value)]
    if (mapped && !names.includes(mapped)) names.push(mapped)
  }
  if (names.length === 0) return undefined
  return thinking.canDisable === true ? ['off', ...names] : names
}

/**
 * effort 名 → 该模型发布的 level 值；模型没发布档位返回 null。
 * 缺档时取更高的下一档，没有更高档则取最高档；off/none 仅在 canDisable 时返回 'off'。
 */
export function levelForEffort(effort, thinking) {
  if (!thinking || !levelsOf(thinking).length) return null
  const name = String(effort ?? '').trim().toLowerCase()
  if (!name) return null
  if (name === 'off' || name === 'none' || name === 'disabled') return thinking.canDisable ? 'off' : null
  const ordered = levelsOf(thinking)
  const byName = ordered.find(
    (l) =>
      l.value.toLowerCase() === name ||
      (l.label && l.label.toLowerCase() === name) ||
      levelNumber(l.value) === Number(name),
  )
  if (byName) return byName.value
  const target = EFFORT_LEVEL[name]
  if (target === undefined) return null
  const numbers = ordered.map((l) => levelNumber(l.value))
  if (numbers.every((n) => Number.isFinite(n))) {
    const above = ordered.find((l) => levelNumber(l.value) >= target)
    if (above) return above.value
    return ordered[ordered.length - 1].value
  }
  const index = Math.round(((ordered.length - 1) * (target - 1)) / 4)
  return ordered[index]?.value ?? null
}

/**
 * 把请求体里的 reasoning_effort 改写成 raccoon_thinking_level；无论有没有匹配到档位，
 * 只要模型有档位发布就删掉 reasoning_effort（上游认它作另一个旋钮，见到会少想）。
 * 模型没有档位信息时原样返回（不改入参）。
 */
export function applyRaccoonThinking(body, thinking) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body
  if (!thinking || !levelsOf(thinking).length) return body
  const next = { ...body }
  const level = levelForEffort(next.reasoning_effort, thinking)
  if (level === 'off') {
    delete next.raccoon_thinking_level
  } else if (level && next.raccoon_thinking_level !== level) {
    next.raccoon_thinking_level = level
  }
  delete next.reasoning_effort
  return next
}

/**
 * 会话头：官方客户端每条对话请求带 X-RACCOON-Session-ID / X-RACCOON-Turn-ID。
 * 无宿主会话头时，session 由「账号 + 首条用户消息」派生（后续轮次复用同一 session），
 * turn 为 `<session>-turn-<用户消息数>`。
 */
function uuidish(seed) {
  const b = Buffer.from(crypto.createHash('sha256').update(seed).digest().subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
}

/** 由账号 + 首条用户消息派生对话的 sessionId / turnId；无用户消息时返回空串。 */
export function raccoonSessionContext(credential, body) {
  const account = String(credential?.user_id ?? '').trim()
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const first = contentText(messages.find((m) => m?.role === 'user')?.content).trim()
  const users = messages.filter((m) => m?.role === 'user').length
  if (account === '' || first === '' || users === 0) return { sessionId: '', turnId: '' }
  const sessionId = uuidish(`raccoon-session|${account}\0${first}`)
  return { sessionId, turnId: `${sessionId}-turn-${users}` }
}

/** 模型目录里的 thinking 缓存（id → thinking），供对话请求查档位。 */
const catalogThinking = new Map()

export function setRaccoonCatalogThinking(rows) {
  catalogThinking.clear()
  for (const row of rows ?? []) {
    if (row?.id && row.thinking) catalogThinking.set(String(row.id).toLowerCase(), row.thinking)
  }
}

function thinkingForModel(model) {
  const id = String(model ?? '').trim()
  if (id === '') return null
  const bare = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/-p$/, '')
  return catalogThinking.get(norm(bare)) ?? null
}

export function classifyRaccoonError(status, bodyText, { modelRateLimitMs = MODEL_RATE_LIMIT_MS } = {}) {
  const raw = String(bodyText ?? '').slice(0, 1000)
  let body = null
  try { body = JSON.parse(bodyText) } catch { /* 非 JSON */ }

  const code = Number(body?.code ?? body?.error?.code ?? 0)
  const message = String(body?.message ?? body?.error?.message ?? body?.details ?? bodyText ?? '').slice(0, 300)

  // 019：排队（10605 / isQueued）优先识别，属于可等待重试的临时状态。
  const queued = parseQueuedError(body ?? bodyText)
  if (queued !== null) {
    const error = new RaccoonError(message || '上游排队中', {
      status, code: QUEUE_BUSINESS_CODE, kind: 'queued', retryable: true, rawBody: raw,
    })
    error.queued = true
    error.retryAfterMs = queuedDelayMs(queued)
    return error
  }

  const quotaLike = code === 402
    || /积分不足|余额不足|insufficient[_\s]*(?:points|balance|credits)/i.test(message)
  if (quotaLike) {
    const error = new RaccoonError(message || 'quota exhausted', {
      status: status || 402,
      code,
      kind: 'rate_limited',
      retryable: true,
      resetAtMs: Date.now() + 24 * 3600 * 1000,
      rawBody: raw,
    })
    // HTTP 状态可能是 400 而业务码是 402；上层据此识别「额度耗尽」而不是普通限流。
    error.quota = true
    return error
  }

  // 风控受限（200108 / 200109 或固定文案）：账号级临时限制，不是渠道级。
  // 200109 基准 3h、200108 基准 12h（Coding2API 实测分布），倍数由 pool 维护。
  if (RISK_CONTROL_CODES.has(code) || RISK_CONTROL_PATTERN.test(message)) {
    const baseMs = code === 200108 ? 12 * 3600 * 1000 : 3 * 3600 * 1000
    return new RaccoonError(message || '账号被风控限制', {
      status,
      code,
      kind: 'restricted',
      retryable: true,
      resetAtMs: Date.now() + baseMs,
      rawBody: raw,
    })
  }

  // 036：200114 是账号级永久限制（实测 403「当前请求无权访问模型服务」）——
  // 走 restricted（账号级）而不是 forbidden（渠道级 403 守卫），由上层停用该号 + 熔断渠道。
  if (code === 200114) {
    return new RaccoonError(message || '当前请求无权访问模型服务', {
      status,
      code: 200114,
      kind: 'restricted',
      retryable: true,
      resetAtMs: null,
      rawBody: raw,
    })
  }

  if (status === 401 || status === 403) {
    return new RaccoonError(message || `HTTP ${status}`, {
      status, code,
      kind: status === 401 ? 'auth' : 'forbidden',
      retryable: true,
      rawBody: raw,
    })
  }

  // 429 + user_model_rate_limited：模型级限流，冷却较长（默认 25 分钟），只影响账号×模型。
  // 必须放在风控码/文案判断之后、普通 429 之前（018 D5）。
  if (status === 429 && isRaccoonModelRateLimited(bodyText)) {
    const cooldown = Number.isFinite(modelRateLimitMs) && modelRateLimitMs > 0 ? modelRateLimitMs : MODEL_RATE_LIMIT_MS
    const error = new RaccoonError(message || 'user_model_rate_limited', {
      status, code, kind: 'rate_limited', retryable: true,
      resetAtMs: Date.now() + cooldown,
      rawBody: raw,
    })
    error.modelRateLimited = true
    return error
  }

  // 其它 429（普通频率限制）也可换号
  if (status === 429) {
    return new RaccoonError(message || 'HTTP 429', {
      status, code, kind: 'rate_limited', retryable: true,
      resetAtMs: Date.now() + 60_000,
      rawBody: raw,
    })
  }

  if (status >= 500) {
    return new RaccoonError(message || `upstream ${status}`, { status, code, kind: 'server', retryable: true, rawBody: raw })
  }
  return new RaccoonError(message || `HTTP ${status}`, { status, code, kind: 'request', retryable: false })
}

/** 发一次对话请求（OpenAI 兼容 SSE）。 */
export async function raccoonChat(credential, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS, llmContext = null } = {}) {
  const controller = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  // 官方 Box-Agent 流式请求会带 include_usage；推理档位用 raccoon_thinking_level。
  const mappedBody = applyRaccoonThinking(body, thinkingForModel(body?.model))
  const upstreamBody = {
    ...mappedBody,
    stream: true,
    stream_options: { ...(body?.stream_options ?? {}), include_usage: true },
  }
  const session = llmContext ?? raccoonSessionContext(credential, body)

  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}${LLM_PREFIX}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(credential, { llmContext: session }),
      body: JSON.stringify(upstreamBody),
      signal: controller,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const queued = parseQueuedError(text)
    if (queued !== null) throw classifyRaccoonError(response.status, text)
    throw classifyRaccoonError(response.status, text)
  }
  // 019：上游排队可能以 HTTP 200 + JSON（非 SSE）返回。读出来识别后再还原响应体。
  const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('text/event-stream')) {
    const text = await response.text().catch(() => '')
    const queued = parseQueuedError(text)
    if (queued !== null) {
      const error = new RaccoonError('上游排队中', { status: response.status, code: QUEUE_BUSINESS_CODE, kind: 'queued', retryable: true, rawBody: text.slice(0, 1000) })
      error.queued = true
      error.retryAfterMs = queuedDelayMs(queued)
      throw error
    }
    return new Response(text, { status: response.status, headers: response.headers })
  }
  return response
}

/**
 * 拉模型目录。
 *
 * ## 接口
 *
 * `GET /api/web/llm/v2/model_catalog` —— 这个路径是**从 dsh-raccoon-connect
 * 项目的实测文档里找到的**，我此前探的 `/api/web/desktop/v1/models`、
 * `/api/web/llm/v2/models` 等全部 404，唯独漏了 `model_catalog` 这一个。
 *
 * ## 返回结构
 *
 * ```json
 * {"code":0,"data":{"categories":[
 *   {"type":"chat","default_model":"raccoon-090dd3","models":[
 *     {"name":"sn-glm-5-3","description":"GLM-5.3","visible":true,
 *      "tags":["general","code","vision"],
 *      "params":{"context_window":1000000,"max_tokens":100000},
 *      "billing_multiplier":0.75,"billing_effective_multiplier":0.75,
 *      "billing_status":"normal"}
 *   ]}]}}
 * ```
 *
 * ## 过滤规则
 *
 * - 只取 `type === "chat"` 的类别
 * - `visible === false` 的行丢弃：那是客户端内部 agent 的路由位
 *   （`raccoon-xxxxxx` 这类名字，对话时用不了）
 * - 解析后为空视为失败，退回内置清单——不能用空列表冒充目录
 *
 * ## 参考项目
 *
 * 模型目录路径与解析规则来自 https://github.com/zhlcba/dsh-raccoon-connect
 * 的 `docs/upstream-protocol.md`（实测文档）。那个项目只做对话不做签到，
 * 但它对模型目录、鉴权、刷新令牌的记录比我们自己摸的完整。
 *
 * 它还记录了一件事：客户端把登录态写成**普通 JSON** 文件
 * `~/.box-agent/config/auth.json`（字段 `access_token` / `refresh_token` /
 * `office_identity`）。本机这个文件不存在，所以没采用，但值得记着——
 * 比从加密 cookie 里抠 token 干净得多。
 *
 * ## 能力字段的坑

 *
 * `tags` 里的 `vision` **不可信**。dsh-raccoon-connect 的实测记录写得很清楚：
 * 它对 `sn-glm-5-3` 标了 vision 但实测看不见图，对 `sn-glm-5-3-flash` 没标
 * 却能看图。所以这里只把 tags 当参考，不据此宣称支持图片。
 */

/** 目录解析失败时的兜底。这些是 2026-12-10 从真实目录里读到的值。 */
const FALLBACK_MODELS = [
  { id: 'sn-sensenova-6-8-flash', name: 'SenseNova-6.8-Flash', rate: 0, contextWindow: 256000, maxOutputTokens: 63999 },
  { id: 'sn-sensenova-6-8-flash-lite', name: 'SenseNova-6.8-Flash-Lite', rate: 0, contextWindow: 256000, maxOutputTokens: 63999 },
  { id: 'sn-qwen4-max', name: 'Qwen4-Max', rate: 0.75, contextWindow: 1000000, maxOutputTokens: 100000 },
  { id: 'sn-minimax-m4', name: 'MiniMax-M4', rate: 0.8, contextWindow: 1000000, maxOutputTokens: 262144 },
  { id: 'sn-glm-5-3', name: 'GLM-5.3', rate: 0.75, contextWindow: 1000000, maxOutputTokens: 100000 },
  { id: 'sn-kimi-k3-1-pro', name: 'Kimi-K3.1-Pro', rate: 1, contextWindow: 1000000, maxOutputTokens: 100000 },
  { id: 'sn-glm-5-3-flash', name: 'GLM-5.3-Flash', rate: 0.2, contextWindow: 1000000, maxOutputTokens: 100000 },
  { id: 'sn-deepseek-v4-1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017', rate: 0.25, contextWindow: 1000000, maxOutputTokens: 100000 },
]

/** 把目录里的一个 model 行归一成我们的形状。 */
function normalizeCatalogRow(row) {
  const id = typeof row?.name === 'string' ? row.name : ''
  if (id === '') return null

  const params = row?.params ?? {}
  const rawRate = Number(row?.billing_effective_multiplier ?? row?.billing_multiplier)
  const rate = Number.isFinite(rawRate) && rawRate >= 0 ? rawRate : undefined
  // 模型目录的 params.raccoon_thinking 若声明了推理档位，按它判断是否支持推理；
  // 未声明时保持旧行为（声称支持）。
  const rawThinking = params.raccoon_thinking
  const thinking = normalizeRaccoonThinking(rawThinking)
  const declaresThinking = !!rawThinking && typeof rawThinking === 'object' && !Array.isArray(rawThinking)
  const efforts = effortsForRaccoonThinking(thinking)

  return {
    id,
    name: typeof row?.description === 'string' && row.description !== '' ? row.description : id,
    contextWindow: Number.isFinite(params.context_window) ? params.context_window : undefined,
    maxOutputTokens: Number.isFinite(params.max_tokens) ? params.max_tokens : undefined,
    // ⚠️ 不据此声称支持图片：tags 里的 vision 实测两个方向都错过
    supportsImages: undefined,
    supportsToolCall: true,
    supportsReasoning: declaresThinking ? thinking?.supported === true : true,
    ...(thinking ? { thinking } : {}),
    ...(efforts ? { efforts } : {}),
    creditsRate: rate === undefined ? undefined : `x${rate}`,
    vendor: 'sensenova',
  }
}

export async function raccoonFetchModels(credential) {
  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}${LLM_PREFIX}/model_catalog`, {
      method: 'GET',
      headers: minimalAuthHeaders(credential),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return FALLBACK_MODELS.map(fromFallback)
  }

  if (!response.ok) return FALLBACK_MODELS.map(fromFallback)

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code ?? -1) !== 0) return FALLBACK_MODELS.map(fromFallback)

  const categories = body?.data?.categories
  if (!Array.isArray(categories)) return FALLBACK_MODELS.map(fromFallback)

  const chatCategory = categories.find(c => c?.type === 'chat')
  const rows = chatCategory?.models
  if (!Array.isArray(rows)) return FALLBACK_MODELS.map(fromFallback)

  const parsed = rows
    // visible === false 是客户端内部 agent 的路由位（raccoon-xxxxxx），对话用不了
    .filter(row => row?.visible !== false)
    .map(normalizeCatalogRow)
    .filter(row => row !== null)

  // 解析后为空视为失败，不能拿空列表冒充目录
  if (parsed.length > 0) setRaccoonCatalogThinking(parsed)
  return parsed.length > 0 ? parsed : FALLBACK_MODELS.map(fromFallback)
}

function fromFallback(m) {
  return {
    id: m.id,
    name: m.rate === 0 ? `${m.name} · 免费` : m.name,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    supportsToolCall: true,
    supportsReasoning: true,
    creditsRate: `x${m.rate}`,
    vendor: 'sensenova',
  }
}

/**
 * 查积分余额。失败返回 null（不抛）。
 *
 * ⚠️ 这个端点是 **GET**，不是 POST —— 实测 POST 返回 404。
 *
 * 返回结构（实测）：
 * ```json
 * {"code":0,"data":{
 *   "available_points":3950,   // 可用总额，用它
 *   "daily_points":0,          // 当日获得
 *   "monthly_points":0,
 *   "reward_points":3950,      // 奖励积分
 *   "topup_points":0,          // 充值积分
 *   "enterprise_topup_points":0
 * }}
 * ```
 *
 * 商汤只有一个总额，没有 CodeBuddy 那种「积分包 + 到期时间」结构，
 * 所以归一化成相同形状时全部算 permanent —— 它的积分没有到期概念。
 */
export async function raccoonFetchBalance(credential) {
  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}/api/web/points/v1/balance`, {
      method: 'GET',
      headers: minimalAuthHeaders(credential),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (!response.ok) return null

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code ?? -1) !== 0) return null

  const data = body.data
  if (data === null || typeof data !== 'object') return null

  // available_points 是可用总额；缺失时退回几个可能的字段名。
  const total = Number(data.available_points ?? data.reward_points ?? data.points ?? 0)
  if (!Number.isFinite(total)) return null

  // 商汤的余额接口是按来源分栏的：
  //   daily_points   —— 每日领取的积分，有效期 7 天，属于「快过期」
  //   monthly_points —— 月度额度
  //   reward_points  —— 注册/活动奖励，有效期以年计
  // 之前这里写死 expiring:0、把全部余额当 permanent，所以账号页看不出
  // 商汤有多少积分即将过期，选号时也拿不到正确的余额档次。
  const daily = Math.max(0, Number(data.daily_points ?? 0) || 0)
  const monthly = Math.max(0, Number(data.monthly_points ?? 0) || 0)
  const expiring = Math.min(total, daily + monthly)
  const permanent = Math.max(0, total - expiring)

  return {
    total: Math.round(total * 100) / 100,
    expiring: Math.round(expiring * 100) / 100,
    permanent: Math.round(permanent * 100) / 100,
    expiredTotal: 0,
    packageCount: 1,
    activePackageCount: total > 0 ? 1 : 0,
    packages: [],
    // 细分项留着，将来若要展示「奖励 vs 充值」可以取用
    breakdown: {
      reward: Number(data.reward_points ?? 0) || 0,
      topup: Number(data.topup_points ?? 0) || 0,
      daily: Number(data.daily_points ?? 0) || 0,
      monthly: Number(data.monthly_points ?? 0) || 0,
    },
    fetchedAt: Date.now(),
  }
}

/**
 * 发起微信扫码登录。
 *
 * 返回的 authUrl 就是二维码里编码的 URL —— 前端把它画成二维码给用户扫。
 * state 是服务端下发的 qrcode_code，轮询时原样带回。
 *
 * 同时保留了 pollIntervalMs / expiresInMs：上游明确告知这两个值，
 * 用它比自己拍一个 2 秒/5 分钟更可靠。
 */
export async function raccoonBeginLogin() {
  const result = await postJson(QR_CREATE_PATH, {}, anonHeaders())
  if (!result.response.ok) {
    throw classifyRaccoonError(result.response.status, result.text)
  }

  const data = result.parsed?.data
  if (data === null || typeof data !== 'object') {
    throw new RaccoonError('二维码创建响应缺少 data', { kind: 'server', retryable: true })
  }

  const code = String(data.qrcode_code ?? '')
  if (code === '') throw new RaccoonError('二维码创建响应缺少 qrcode_code', { kind: 'server', retryable: true })

  const scanPath = String(data.scan_path ?? '/login/mp')
  const params = new URLSearchParams({ code, appname: QR_APP_NAME, source: 'platform' })
  const authUrl = `${RACCOON_API_BASE}${scanPath}?${params.toString()}`

  return {
    state: code,
    authUrl,
    expiresInMs: (Number(data.expires_in) || 300) * 1000,
    pollIntervalMs: (Number(data.poll_interval) || 2) * 1000,
  }
}

/**
 * 轮询扫码结果。
 *
 * 返回凭据表示成功，null 表示「还没扫」——不是错误。
 * 只有明确的取消/过期才抛。
 */
export async function raccoonPollLogin(code) {
  let result
  try {
    result = await postJson(QR_POLL_PATH, { qrcode_code: code }, anonHeaders())
  } catch {
    return null
  }

  if (!result.response.ok) return null
  const parsed = result.parsed
  if (parsed === null || String(parsed.code ?? '') !== 'OK') return null

  const data = parsed.data
  if (data === null || typeof data !== 'object') return null

  const status = String(data.status ?? '')
  if (status === 'canceled' || status === 'expired') {
    throw new RaccoonError(`登录已${status === 'canceled' ? '取消' : '过期'}`, { kind: 'login' })
  }
  if (status !== 'success') return null

  // 字段名按上游惯例推测为 access_token / refresh_token。
  // 实测这一步需要真人扫码才能确认——如果上游用了别的字段名，
  // 这里会返回 null 而不报错，界面上表现为「一直等待」。
  const accessToken = String(data.access_token ?? data.accessToken ?? '')
  if (accessToken === '') return null

  const credential = {
    access_token: accessToken,
    refresh_token: String(data.refresh_token ?? data.refreshToken ?? ''),
    expires_at: jwtExpiryMs(accessToken),
    nickname: jwtNickname(accessToken) || String(data.nickname ?? ''),
    domain: 'www.xiaohuanxiong.com',
  }

  // ⚠️ JWT 的 payload 只有 sid/sub/jti，**没有**昵称也没有 user_id。
  // 不补 user_id 会导致 identityOf 退化成用 token 判断，
  // 于是同一个人重新登录会被当成新账号（实测扫两次产生两条记录）。
  //
  // 优先用 JWT 的 sub 兜底，它本身就是稳定的用户标识（pu-...）；
  // 再查 user_info 拿昵称与数字 id。
  credential.user_id = jwtSubject(accessToken)

  // 设备 ID 不再随机生成。
  //
  // 我此前按账号随机造 UUID，理由是"多账号共用同一 deviceId 会被关联"。
  // 但 dsh-raccoon-connect 的做法是读客户端真实的 desktop-device-identity.json——
  // 如果上游校验的是「这个 token 属于这个设备」，随机值会被判不匹配。
  //
  // 现在改为：由 resolveClientIdentity 按「环境变量 → 客户端真实文件」解析，
  // 都拿不到时才不发这个头（而不是随便编一个）。

  try {
    const info = await raccoonFetchUserInfo(credential)
    if (info !== null) {
      if (info.nickname !== '') credential.nickname = info.nickname
      if (info.userId !== '') credential.user_id = info.userId
    }
  } catch {
    /* 昵称与 id 只是显示/去重用，查不到不该让登录失败 */
  }

  // 登录成功后把稳定设备 ID 落盘，后续 reload 不再依赖本机文件/uid 兜底顺序。
  if (typeof credential.client_device_id !== 'string' || credential.client_device_id === '') {
    const deviceId = deriveDeviceId(credential.user_id)
    if (deviceId !== '') credential.client_device_id = deviceId
  }

  return credential
}

/**
 * 查用户信息（昵称、手机号）。
 *
 * 实测：`GET /api/web/auth/v1/user_info`
 * → `{"code":0,"data":{"name":"示例用户","phone":"13800000000","id":"0000000",...}}`
 *
 * access_token 是纯 JWT，payload 里**没有**昵称或手机号（只有 sid/sub/jti），
 * 所以必须查这个接口才能给出可读的账号名。查不到时返回空串，
 * 让上层的「未命名账号」兜底生效。
 */
export async function raccoonFetchUserInfo(credential) {
  let response
  try {
    response = await fetch(`${RACCOON_API_BASE}/api/web/auth/v1/user_info`, {
      method: 'GET',
      headers: minimalAuthHeaders(credential),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (!response.ok) return null

  const body = await response.json().catch(() => null)
  if (body === null || Number(body.code ?? -1) !== 0) return null

  const data = body.data
  if (data === null || typeof data !== 'object') return null

  const name = typeof data.name === 'string' ? data.name : ''
  const phone = typeof data.phone === 'string' ? data.phone : ''
  return {
    name,
    phone,
    userId: String(data.id ?? ''),
    uuid: String(data.uuid ?? ''),
    // 展示名手机号优先（与 buddy 一致）：账号列表要能对上真人，英文昵称认不出
    nickname: maskPhone(phone) !== '' ? maskPhone(phone) : name,
  }
}


/** 用 refresh_token 换新凭据。 */
export async function raccoonRefreshCredential(credential) {
  if (typeof credential?.refresh_token !== 'string' || credential.refresh_token === '') {
    throw new RaccoonError('没有 refresh_token，请重新登录', { kind: 'relogin' })
  }
  let result
  try {
    // 官方 callRefreshApi：POST /api/web/auth/v1/refresh，仅 Accept/Content-Type，无 Authorization。
    result = await postJson('/api/web/auth/v1/refresh', { refresh_token: credential.refresh_token }, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    })
  } catch (error) {
    throw new RaccoonError(`transport: ${error?.message ?? error}`, { kind: 'transport', retryable: true })
  }
  if (!result.response.ok) {
    const classified = classifyRaccoonError(result.response.status, result.text)
    if (classified.kind === 'auth' || classified.kind === 'forbidden') {
      throw new RaccoonError(classified.message, { kind: 'relogin' })
    }
    throw classified
  }

  const data = result.parsed?.data
  if (data === null || typeof data !== 'object') {
    throw new RaccoonError('刷新响应缺少 data', { kind: 'server', retryable: true })
  }
  const accessToken = String(data.access_token ?? credential.access_token)
  return {
    ...credential,
    access_token: accessToken,
    refresh_token: String(data.refresh_token ?? credential.refresh_token),
    expires_at: jwtExpiryMs(accessToken) ?? credential.expires_at,
  }
}

/**
 * AES-128-CFB 加密手机号（短信路径备用）。
 *
 * 实测正确：用这个密钥能解密真实抓包。
 * 注意上游用的是**不带 padding 的 base64**，直接用 `toString('base64')`
 * 会多出 `=`，虽然多数情况无碍，但按实测格式去掉更稳妥。
 */
export function encryptRaccoonPhone(phone, iv) {
  const key = Buffer.from(PHONE_CIPHER_SECRET, 'utf8')
  const nonce = iv ?? crypto.randomBytes(16)
  const cipher = crypto.createCipheriv('aes-128-cfb', key, nonce)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(phone, 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ciphertext]).toString('base64').replace(/=+$/, '')
}


function jwtExpiryMs(token) {
  const payload = jwtPayload(token)
  return typeof payload?.exp === 'number' ? String(payload.exp * 1000) : undefined
}

function jwtSubject(token) {
  const payload = jwtPayload(token)
  const sub = payload?.sub
  return typeof sub === 'string' ? sub : ''
}

function jwtNickname(token) {
  const payload = jwtPayload(token)
  const name = payload?.nickname ?? payload?.preferred_username ?? payload?.name
  return typeof name === 'string' ? name : ''
}

export const raccoonProvider = {
  id: 'raccoon',
  displayName: 'Raccoon (商汤)',
  modelPrefixes: ['sn-'],
  endpoint: RACCOON_API_BASE,
  userAgent: RACCOON_USER_AGENT,

  // 签到接口共用这套头构造——商汤对签到与对话的身份校验一致，
  // 缺 X-Client-* 会被判非官方客户端。
  headerBuilder: (credential, options = {}) => {
    const { Authorization: _ignored, ...rest } = authHeaders(credential, options)
    return rest
  },

  chat: raccoonChat,
  // 用量记录：上游认 raccoon_thinking_level（level_1..level_5）；把 reasoning_effort
  // 按该模型的档位表折算成真实下发的 level 值，删除字段（off）时记 'off'。
  reasoningOf(body) {
    if (body === null || typeof body !== 'object') return null
    const level = body.raccoon_thinking_level
    if (typeof level === 'string' && level !== '') return level
    const thinking = thinkingForModel(body.model)
    if (!thinking) return null
    const mapped = levelForEffort(body.reasoning_effort, thinking)
    if (mapped === null) return null
    return mapped === 'off' ? 'off' : mapped
  },
  fetchModels: raccoonFetchModels,
  fetchBalance: raccoonFetchBalance,
  fetchUserInfo: raccoonFetchUserInfo,
  beginLogin: raccoonBeginLogin,
  pollLogin: raccoonPollLogin,
  refreshCredential: raccoonRefreshCredential,
  classifyError: classifyRaccoonError,
  UpstreamError: RaccoonError,
}
