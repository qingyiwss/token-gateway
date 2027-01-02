/**
 * CodeBuddy 渠道适配器。
 *
 * ⚠️ 这个文件**不重新实现协议**——它只是把 upstream.js 里已经过实测验证的
 * 逻辑包装成 providers 统一接口。协议常量与请求头一个字都没改。
 *
 * 为什么这样包而不是搬代码：upstream.js 里的常量（UA、协议头、NEUTRAL_SYSTEM）
 * 是逐字节实测出来的，搬动过程最容易出错。包装一层风险最低。
 */

import {
  chat,
  fetchModels,
  fetchCreditBalance,
  beginLogin,
  pollLogin,
  refreshCredential,
  classifyError,
  normalizeCodebuddyReasoningEffort,
  UpstreamError,
  ENDPOINT,
  API_DOMAIN,
  USER_AGENT,
} from '../upstream.js'

import { nicknameOf, phoneFromCredential } from '../upstream.js'

/**
 * 取账号信息。展示名规则完全复用 upstream 的 nicknameOf —— 手机号优先。
 *
 * 这里不自己拼手机号，因为 buddy 的手机号还承担"判断有没有手机号"的职责：
 * 没有手机号时要退回昵称，而那个判断只该有一份实现。
 */
async function fetchUserInfo(credential) {
  const nickname = nicknameOf(credential)
  const payload = (() => {
    try {
      const token = String(credential?.access_token ?? '')
      if (token.split('.').length < 2) return null
      return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    } catch {
      return null
    }
  })()

  return {
    nickname,
    phone: phoneFromCredential(credential, payload),
    name: typeof payload?.nickname === 'string' ? payload.nickname : '',
    userId: String(credential?.user_id ?? payload?.sub ?? ''),
  }
}

export const buddyProvider = {
  id: 'buddy',
  displayName: 'CodeBuddy',

  // 签到接口用的产品标识。与对话请求同一套（上游对两者的校验一致）。
  apiDomain: API_DOMAIN,
  productCode: 'codebuddy',
  deploymentType: 'SaaS',
  // 该渠道的模型 ID 不带统一前缀，靠模型目录判断归属，这里留空
  modelPrefixes: [],
  endpoint: ENDPOINT,
  userAgent: USER_AGENT,

  chat(credential, body, opts) {
    return chat(credential, body, opts)
  },

  async fetchModels(credential) {
    return fetchModels(credential)
  },

  async fetchBalance(credential, opts) {
    return fetchCreditBalance(credential, opts)
  },

  /**
   * 取账号信息，用于展示名。
   *
   * 只依赖 JWT 里已有的字段，不发额外请求——`preferred_username` 就是手机号，
   * 而打码与优先级规则统一在 upstream 的 nicknameOf 里，避免两处各写一遍
   * 然后分叉（展示名不一致比拿不到名字更难排查）。
   */
  async fetchUserInfo(credential) {
    return fetchUserInfo(credential)
  },

  beginLogin() {
    return beginLogin()
  },

  pollLogin(state) {
    return pollLogin(state)
  },

  refreshCredential(credential) {
    return refreshCredential(credential)
  },

  classifyError(status, bodyText) {
    return classifyError(status, bodyText)
  },

  // 用量记录与 Responses 回显：记实际下发到上游的档位（minimal→low、xhigh→max）。
  reasoningOf(body) {
    if (body === null || typeof body !== 'object') return null
    if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim() !== '') {
      return normalizeCodebuddyReasoningEffort(body.reasoning_effort.trim().toLowerCase())
    }
    // 没有档位时按开关态记录（与网关无 reasoningOf 渠道的默认判定一致）：
    // thinking: { type: 'disabled' } / thinking: false / enable_thinking: false → 'off'。
    const offWords = ['off', 'none', 'disabled']
    if (typeof body.enable_thinking === 'boolean') return body.enable_thinking ? 'on' : 'off'
    const thinking = body.thinking
    if (typeof thinking === 'string' && thinking.trim() !== '') {
      return offWords.includes(thinking.trim().toLowerCase()) ? 'off' : thinking.trim().toLowerCase()
    }
    if (thinking !== null && typeof thinking === 'object') {
      const type = String(thinking.type ?? '').trim().toLowerCase()
      if (type !== '') return offWords.includes(type) ? 'off' : type
      if (typeof thinking.enabled === 'boolean') return thinking.enabled ? 'on' : 'off'
    }
    return null
  },

  // 供 provider 层做错误判断用
  UpstreamError,
}
