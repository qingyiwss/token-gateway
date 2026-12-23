/**
 * 031：渠道能力的单一真源。
 *
 * pool.js 里「按渠道名 if/else」的判断一律从这里查表：新增一个渠道 = 表里加一行
 * （外加 providers/<id>.js），不再把字符串比较散落在选号路径上。
 *
 * 表只描述**能力**，不放数值——数值仍由 config.js / channel-schema.js 提供，
 * 键名带渠道前缀（buddy* / raccoon*），所以 configPrefix 同时决定读哪组键与默认值。
 *
 * - slot：是否走「粘性槽位 + 重评步长」
 * - counter：槽位内消耗的计数来源（usage=SSE credit，billDelta=账单差，none=不计数）
 * - recovery：额度耗尽(402)后的恢复时刻（midnight=次日北京 0 点，ledger=下一次台账采集点）
 * - throttle：被「最小间隔」挡住时的语义（queue=排队等到能发，reject=本次不选，none=不限）
 * - restrictedBase：风控受限时长基准（channel=读渠道配置的 RestrictedPauseMs，code=按错误码）
 * - channelPauseOnRestricted：首个风控受限时是否连整条渠道一起暂停（027 的商汤止损策略）
 */
export const CHANNEL_CAPABILITIES = {
  buddy: {
    slot: true,
    counter: 'usage',
    recovery: 'midnight',
    throttle: 'queue',
    configPrefix: 'buddy',
    restrictedBase: 'channel',
    channelPauseOnRestricted: false,
  },
  raccoon: {
    slot: true,
    counter: 'billDelta',
    recovery: 'ledger',
    throttle: 'reject',
    configPrefix: 'raccoon',
    restrictedBase: 'code',
    channelPauseOnRestricted: true,
  },
  // codearts 不在 031 范围内：保持「无节流、无并发上限、不启用槽位」。
  // 参数前缀沿用 raccoon（既有默认值不变），随后被 Pool#channelSettings 中性化。
  codearts: {
    slot: false,
    counter: 'none',
    recovery: 'midnight',
    throttle: 'none',
    configPrefix: 'raccoon',
    restrictedBase: 'code',
    channelPauseOnRestricted: false,
  },
}

/** 未登记渠道的兜底：不做槽位、不限流，行为与 031 之前一致。 */
const UNKNOWN_CHANNEL = {
  slot: false,
  counter: 'none',
  recovery: 'midnight',
  throttle: 'none',
  configPrefix: 'raccoon',
  restrictedBase: 'code',
  channelPauseOnRestricted: false,
}

export function capabilitiesOf(providerId) {
  return CHANNEL_CAPABILITIES[String(providerId)] ?? UNKNOWN_CHANNEL
}

/** 走槽位的渠道 id（混合选号时用来载入各自的参数）。 */
export function slotChannelIds() {
  return Object.keys(CHANNEL_CAPABILITIES).filter(id => CHANNEL_CAPABILITIES[id].slot)
}
