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
  UpstreamError,
  ENDPOINT,
  API_DOMAIN,
  USER_AGENT,
} from '../upstream.js'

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

  async fetchBalance(credential) {
    return fetchCreditBalance(credential)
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

  // 供 provider 层做错误判断用
  UpstreamError,
}
