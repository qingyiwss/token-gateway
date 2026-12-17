/**
 * CodeArts（华为云码道）渠道适配器：把协议模块装配成 registry 要求的七件套。
 *
 * 协议细节在 chat/sign/credential/oauth/identity/credit/checkin/models 里，
 * 这里只做两件事：
 *   1. **形状适配**——pool.js 与 chat.js 只看 `retryable` 与少数几个 kind 名，
 *      CodeArts 的内部 kind（rate/concurrency/risk/upstream…）必须在这里映射成
 *      上层认得的名字，否则限流不会被记进 limits、并发错误也不会换号重试。
 *   2. **登录会话**——OAuth 是两步（授权 → 粘贴回调码），state 到 PKCE/DPoP
 *      的对应关系存在进程内 Map 里，10 分钟过期。
 *
 * 登录只走「浏览器授权 + 粘贴回调链接」一条路：回调端口 17389 可能被占用，
 * 而自定义协议 `codearts-agent://` 只有 Tauri 客户端能注册。
 */

import {
  CHAT_PATH,
  SNAP_HOST,
  buildChatBody,
  classifyCodeartsError,
  codeartsChat,
  CodeartsError,
} from './chat.js'
import {
  REFRESH_LEAD_MS,
  CodeartsReloginError,
  expiresAtMs as credentialExpiresAtMs,
  needsRefresh,
  refreshCredential as refreshCodeartsCredential,
  usableNow,
} from './credential.js'
import {
  OAUTH_CALLBACK_PORT,
  OAUTH_REDIRECT_URI,
  buildAuthorizeUrl,
  exchangeCode,
  makeDpopKey,
  makePkce,
  makeTicketId,
  parsePastedCode,
} from './oauth.js'
import {
  accountIdFor,
  displayNameOf,
  identityFromSecurityToken,
  identityKeyOf,
  isOauthCredential,
  nicknameFromRefreshToken,
} from './identity.js'
import { fetchCredit } from './credit.js'
import { fetchModels as fetchCodeartsModels } from './models.js'
import { runCheckin } from './checkin.js'
import { fetchAccountPhone } from './phone.js'

export const CODEARTS_PROVIDER_ID = 'codearts'
export const CODEARTS_DISPLAY_NAME = 'CodeArts（华为云码道）'

/** model id 前缀特征。没有前缀——CodeArts 的模型名不带渠道标记。 */
export const CODEARTS_MODEL_PREFIXES = []

const DEFAULT_TIMEOUT_MS = 15_000
/** 登录会话存活时间：与参考实现的「手动会话 600 秒」一致。 */
export const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000

/**
 * 进程内登录会话：state → {codeVerifier, dpopKey, ticketId, createdAt}。
 *
 * 不入持久化存储——一次登录十秒到几分钟就结束，重启后重来一遍即可。
 */
const loginSessions = new Map()

function sweepLoginSessions(now = Date.now()) {
  for (const [state, session] of loginSessions) {
    if (now - session.createdAt > LOGIN_SESSION_TTL_MS) loginSessions.delete(state)
  }
}

/** 仅测试用：清空登录会话。 */
export function __clearCodeartsLoginSessions() {
  loginSessions.clear()
}

/**
 * 把 CodeArts 内部 kind 映射成上层认得的 kind。
 *
 * chat.js / pool.js 只对这四个名字有专门分支：
 *   rate_limited → pool.reportLimited（记 limits，429 时给 reset_at）
 *   restricted   → pool.reportRestricted（账号级风控冷却）
 *   auth         → pool.reportAuthFailure
 *   relogin      → 标记需要重新登录
 * 其余一律保持原 kind，只靠 retryable 决定换号与否。
 */
export function toGatewayKind(kind) {
  switch (kind) {
    case 'rate':
    case 'concurrency':
      return 'rate_limited'
    case 'risk':
      return 'restricted'
    case 'relogin':
      return 'relogin'
    default:
      return kind
  }
}

/**
 * 把任意 CodeArts 错误包装成 UpstreamError（带 retryable 契约字段）。
 *
 * 上层不认 CodeartsReloginError（它不继承 UpstreamError），所以这里统一换皮：
 * 续期需要重新登录 → kind 'relogin'，其余按 status/消息分类。
 */
function toUpstreamError(error) {
  if (error instanceof CodeartsError) {
    const mapped = toGatewayKind(error.kind)
    if (mapped === error.kind) return error
    return new CodeartsError(error.message, {
      status: error.status,
      code: error.code,
      kind: mapped,
      retryable: error.retryable,
      resetAtMs: error.resetAtMs,
      rawBody: error.rawBody,
    })
  }
  if (error instanceof CodeartsReloginError) {
    return new CodeartsError(error.message, { kind: 'relogin', retryable: false })
  }
  const status = Number(error?.status) || 0
  if (status !== 0) return classifyCodeartsError(status, String(error?.rawBody ?? error?.message ?? ''))
  const message = String(error?.message ?? error)
  return new CodeartsError(message, { kind: 'transport', retryable: true })
}

/** 对话：协议层抛什么就抛什么，但 kind 先映射成上层认得的名字。 */
export async function codeartsProviderChat(credential, body, opts = {}) {
  try {
    return await codeartsChat(credential, body, opts)
  } catch (error) {
    throw toUpstreamError(error)
  }
}

/** 模型清单。失败抛 UpstreamError（调用方按 retryable 决定是否重试）。 */
export async function codeartsProviderFetchModels(credential) {
  try {
    return await fetchCodeartsModels(credential, accountIdFor(credential))
  } catch (error) {
    throw toUpstreamError(error)
  }
}

/**
 * 余额：把积分统计归一成 pool.js 认的形状
 * `{total, expiring, permanent, activePackageCount, fetchedAt}`。
 *
 * 失败返回 null（registry 契约：查余额不抛）。
 *   total      剩余积分（remain 优先，其次 total - used）
 *   permanent  永久部分（基础套餐剩余）——到期清零的只有福利积分
 *   expiring   即将到期（上游给的 expiring 字段）
 */
export async function codeartsProviderFetchBalance(credential) {
  let result
  try {
    result = await fetchCredit(credential)
  } catch {
    return null
  }
  if (!result?.ok) return null
  const remainDirect = Number.isFinite(result.remain) ? result.remain : undefined
  const total = remainDirect
    ?? (Number.isFinite(result.total) && Number.isFinite(result.used) ? Math.max(0, result.total - result.used) : undefined)
  if (total === undefined) return null
  return {
    total,
    expiring: Number.isFinite(result.expiring) ? result.expiring : undefined,
    permanent: Number.isFinite(result.basicRemain) ? result.basicRemain : undefined,
    activePackageCount: 1,
    fetchedAt: Date.now(),
  }
}

/**
 * 用户信息：展示名手机号优先（IAM 读，已打码）→ 原昵称 → refresh_token 解出的名字。
 * 手机号是 best-effort：读不到就退回原昵称，不抛。
 */
export async function codeartsProviderFetchUserInfo(credential) {
  const phone = await fetchAccountPhone(credential).catch(() => '')
  return {
    nickname: phone || displayNameOf(credential),
    phone: phone || (typeof credential?.user_phone === 'string' ? credential.user_phone : ''),
    accountId: accountIdFor(credential),
  }
}

/**
 * 发起登录。
 *
 * 返回 `{state, authUrl, port, redirectUri, expiresInMs}`：
 * 用户点开 authUrl 授权 → 浏览器跳到 `http://127.0.0.1:17389/oauth/callback?code=…`
 * （本机没有监听器，页面打不开是正常的）→ 把地址栏整段粘贴回来。
 */
export async function codeartsBeginLogin() {
  sweepLoginSessions()
  const pkce = makePkce()
  const dpopKey = makeDpopKey()
  const ticketId = makeTicketId()
  const state = ticketId
  loginSessions.set(state, { codeVerifier: pkce.verifier, dpopKey, ticketId, createdAt: Date.now() })
  const authUrl = buildAuthorizeUrl({ ticketId, codeChallenge: pkce.challenge, port: OAUTH_CALLBACK_PORT })
  return { state, authUrl, port: OAUTH_CALLBACK_PORT, redirectUri: OAUTH_REDIRECT_URI, expiresInMs: LOGIN_SESSION_TTL_MS }
}

/**
 * 凭据补全：把身份字段落到凭据上。
 *
 * OAuth 凭据的 AK/SK 每次续期都变，**必须**有 user_id/domain_id 才能算出稳定的
 * 账号 id（identity.js:accountIdFor），否则每次续期都会生成一个新账号。
 * 解不出来时保留空串——至少不会崩，但账号 id 会按 AK/SK 规则走。
 *
 * 另外把 `expires_at`（毫秒）也写一份：store.toAccountEntry 与 pool 的
 * list/health 用的是 buddy 的字段名，凭据里只写 `expiresAt`（秒）会被当成「没有有效期」。
 */
export function completeCredential(credential) {
  if (!credential || typeof credential !== 'object') return credential
  const out = { ...credential }
  if (isOauthCredential(out)) {
    const identity = identityFromSecurityToken(out.securityToken)
    if (typeof out.userId !== 'string' || out.userId === '') out.userId = identity.userId
    if (typeof out.domainId !== 'string' || out.domainId === '') out.domainId = identity.domainId
  }
  if (typeof out.nickname !== 'string' || out.nickname === '') {
    const name = nicknameFromRefreshToken(out.refreshToken)
    if (name !== '') out.nickname = name
  }
  const at = credentialExpiresAtMs(out)
  if (at > 0) {
    out.expires_at = at
    if (!(Number(out.expiresAt) > 0)) out.expiresAt = Math.floor(at / 1000)
  }
  return out
}

/**
 * 轮询登录结果。
 *
 * `pasted` 是用户粘贴回来的回调链接（或裸 code）。没有 pasted 时返回 null——
 * 这条渠道没有可轮询的上游端点，登录必须由粘贴推进。
 *
 * 失败时抛 Error（带 status/rawBody），不会静默吞掉——用户要看到为什么换票失败。
 */
export async function codeartsPollLogin(state, pasted) {
  sweepLoginSessions()
  const sessionKey = String(state)
  const session = loginSessions.get(sessionKey)
  if (session === undefined) return null
  if (typeof pasted !== 'string' || pasted.trim() === '') return null
  const parsed = parsePastedCode(pasted)
  if (parsed.ticketId && session.ticketId && parsed.ticketId !== session.ticketId) {
    throw new Error('回调校验失败（ticket_id 不匹配），请重新发起登录')
  }
  const { credential } = await exchangeCode({
    code: parsed.code,
    codeVerifier: session.codeVerifier,
    dpopKey: session.dpopKey,
  })
  loginSessions.delete(sessionKey)
  // 上层（admin/routes.js）把 pollLogin 的返回值直接当凭据用
  //（toAccountEntry / identityOf / credentials 字段），所以只返回凭据本身。
  const completed = completeCredential(credential)
  const phone = await fetchAccountPhone(completed).catch(() => '')
  if (phone !== '') {
    completed.user_phone = phone
    completed.nickname = phone
  }
  return completed
}

/** 续期。失败抛 UpstreamError；旧凭据仍有效时按协议层规则返回旧凭据（带 stale 标记）。 */
export async function codeartsRefreshCredential(credential, opts = {}) {
  try {
    const refreshed = await refreshCodeartsCredential(credential, opts)
    const completed = completeCredential(refreshed)
    if (typeof completed.user_phone !== 'string' || completed.user_phone === '') {
      const phone = await fetchAccountPhone(completed).catch(() => '')
      if (phone !== '') {
        completed.user_phone = phone
        completed.nickname = phone
      }
    }
    return completed
  } catch (error) {
    throw toUpstreamError(error)
  }
}

/** 分类错误：上游状态码 + 响应文本 → UpstreamError。 */
export function codeartsClassifyError(status, bodyText) {
  return toUpstreamError(classifyCodeartsError(status, bodyText))
}

/** 签到（供 admin/claims 使用；不在 registry 契约里）。 */
export async function codeartsRunCheckin(credential, opts = {}) {
  return runCheckin(credential, { uid: accountIdFor(credential), ...opts })
}

/**
 * 有效期与续期判定的宿主侧接口（pool.js 用，避免 pool 硬编码渠道字段名）。
 * 返回值一律是毫秒时间戳；0 表示未知。
 */
export function codeartsExpiresAtMs(credential) {
  return credentialExpiresAtMs(completeCredential(credential))
}

export function codeartsNeedsRefresh(credential) {
  return needsRefresh(completeCredential(credential), REFRESH_LEAD_MS)
}

export function codeartsUsableNow(credential) {
  return usableNow(completeCredential(credential))
}

export const codeartsProvider = {
  id: CODEARTS_PROVIDER_ID,
  displayName: CODEARTS_DISPLAY_NAME,
  modelPrefixes: CODEARTS_MODEL_PREFIXES,
  endpoint: `https://${SNAP_HOST}${CHAT_PATH}`,
  userAgent: '',

  chat: codeartsProviderChat,
  fetchModels: codeartsProviderFetchModels,
  fetchBalance: codeartsProviderFetchBalance,
  fetchUserInfo: codeartsProviderFetchUserInfo,
  beginLogin: codeartsBeginLogin,
  pollLogin: codeartsPollLogin,
  refreshCredential: codeartsRefreshCredential,
  classifyError: codeartsClassifyError,
  runCheckin: codeartsRunCheckin,
  // 登录是「粘贴回调码」两步，不是轮询：UI 据此渲染输入框。
  loginMode: 'paste',
  // 定时巡检只捞「进入续期窗口」的账号，窗口宽度与续期钩子保持一致。
  renewalWindowMs: REFRESH_LEAD_MS,
  // 渠道自己提供身份键与有效期判定，pool.js 不再硬编码 provider 分支。
  identityOf: identityKeyOf,
  expiresAtMs: codeartsExpiresAtMs,
  needsRefresh: codeartsNeedsRefresh,
  UpstreamError: CodeartsError,
  buildChatBody,
  // 用量记录：真实上传的思考强度（有 reasoning_effort 记档位，关闭记 off，否则不开思考记 null）。
  reasoningOf(body) {
    const out = buildChatBody(body)
    if (typeof out.reasoning_effort === 'string' && out.reasoning_effort !== '') return out.reasoning_effort
    if (out.thinking?.type === 'disabled' || out.enable_thinking === false) return 'off'
    if (out.enable_thinking === true) return 'on'
    return null
  },
  completeCredential,
}

export default codeartsProvider
