/**
 * 渠道（provider）注册表与统一接口。
 *
 * 二期之前只有 CodeBuddy 一家，所有协议逻辑写在 upstream.js 里。加入商汤后
 * 需要按账号的 `provider` 字段分发到不同适配器。
 *
 * 这里只定义**接口形状**与**查找方式**，不放任何具体协议——
 * 协议在 providers/<id>.js 里，各自独立演进（一个渠道改协议不影响其它）。
 *
 * ⚠️ 统一接口不是抽象艺术，它有具体作用：pool.js 只管"按账号选一个渠道去调用"，
 * 不需要知道对方是 CodeBuddy 还是商汤。
 */

/**
 * 一个渠道适配器应当提供的方法。
 *
 * @typedef {object} Provider
 * @property {string} id                    渠道标识，与 accounts.provider 对应
 * @property {string} displayName           展示名
 * @property {string[]} modelPrefixes       该渠道模型 ID 的前缀特征（用于辅助判断）
 * @property {(credential, body, opts) => Promise<Response>} chat
 *   发一次对话请求。返回原始 Response（SSE），由调用方消费。
 * @property {(credential) => Promise<object[]>} fetchModels
 *   拉模型目录，返回归一化后的模型数组。
 * @property {(credential, opts) => Promise<object|null>} fetchBalance
 *   查余额。失败返回 null，不抛。可选读 `opts.onError(detail)` 报告失败原因
 *   `{ status?, code?, message }`（仅供管理台展示）；不调用它也不会出错。
 * @property {() => Promise<{state: string, authUrl: string}>} beginLogin
 *   发起登录，返回可展示给用户的 URL/二维码内容与轮询用的 state。
 * @property {(state) => Promise<object|null>} pollLogin
 *   轮询登录结果。未完成返回 null。
 * @property {(credential) => Promise<object>} refreshCredential
 *   用 refresh_token 换新凭据。
 * @property {(status, bodyText) => Error} classifyError
 *   把上游错误归类（限流/鉴权/风控/服务端），决定是否换号。
 */

const registry = new Map()

/**
 * 注册一个渠道。
 *
 * 重复注册同一个 id 会覆盖——这是有意的：测试里可以换实现，
 * 生产里只有启动时注册一次，不存在意外覆盖。
 */
export function registerProvider(provider) {
  if (typeof provider?.id !== 'string' || provider.id === '') {
    throw new Error('provider 必须有非空的 id')
  }
  for (const method of ['chat', 'fetchModels', 'fetchBalance', 'beginLogin', 'pollLogin', 'refreshCredential', 'classifyError']) {
    if (typeof provider[method] !== 'function') {
      throw new Error(`provider ${provider.id} 缺少方法 ${method}`)
    }
  }
  registry.set(provider.id, provider)
  return provider
}

/**
 * 按 id 取渠道。
 *
 * 找不到时**抛错而不是返回 null**：账号表里存了一个不存在的 provider，
 * 说明数据坏了（降级插件后删了渠道），静默跳过会让账号"消失"且无提示。
 */
export function getProvider(id) {
  const provider = registry.get(String(id))
  if (provider === undefined) {
    throw new Error(
      `未知渠道 ${id}。已注册：${[...registry.keys()].join(', ') || '（无）'}`,
    )
  }
  return provider
}

export function hasProvider(id) {
  return registry.has(String(id))
}

export function listProviders() {
  return [...registry.values()]
}

/** 测试用：清空注册表。 */
export function __clearProviders() {
  registry.clear()
}
