/**
 * 推理档位默认值（网关层，覆盖所有调用方）。
 *
 * 客户端没指定推理档位时（没有 reasoning_effort / thinking / enable_thinking /
 * extra_body.thinking），网关默认按「中档」下发 reasoning_effort: 'medium'。
 * 三个渠道各自的适配器再把这个字段翻译成上游认的形态：
 * - buddy：原样透传 reasoning_effort
 * - codearts：实测表内转发 reasoning_effort，表外丢弃（只开思考）
 * - raccoon：按模型目录的档位表映射为 raccoon_thinking_level（并删掉 reasoning_effort）
 *
 * 调用方显式指定了档位（含 none/off/disabled 关闭思考）时一律以调用方为准。
 * 模型目录明确标了不支持推理（supportsReasoning === false）时不注入，
 * 否则可能让上游 400。
 */
export const DEFAULT_REASONING_EFFORT = 'medium'

function hasExplicitReasoning(body) {
  if (body === null || typeof body !== 'object') return false
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim() !== '') return true
  if (body.thinking !== undefined && body.thinking !== null) return true
  if (body.enable_thinking !== undefined) return true
  const extra = body.extra_body
  if (extra !== null && typeof extra === 'object' && !Array.isArray(extra)
    && extra.thinking !== undefined && extra.thinking !== null) return true
  return false
}

/**
 * 给一次出站请求补默认推理档位。纯函数：不改入参，返回新对象。
 * `entry` 是模型目录里命中的条目（可为 undefined）。
 */
export function withDefaultReasoning(body, entry) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body
  if (hasExplicitReasoning(body)) return body
  if (entry !== undefined && entry !== null && entry.supportsReasoning === false) return body
  return { ...body, reasoning_effort: DEFAULT_REASONING_EFFORT }
}

/**
 * 「真实发往上游的思考强度」——记进用量表的那一维，不是调用方原始输入。
 *
 * 渠道有自带的 `reasoningOf(body)` 时以渠道为准（raccoon 记实际下发的 level 值，
 * codearts 按实测档位表决定是否转发）；没有的渠道（buddy 原样透传）直接看
 * reasoning_effort，否则看 thinking / enable_thinking 的开关态。
 */
export function effectiveReasoning(provider, wireBody) {
  if (provider !== null && typeof provider === 'object' && typeof provider.reasoningOf === 'function') {
    return provider.reasoningOf(wireBody)
  }
  if (wireBody === null || typeof wireBody !== 'object') return null
  if (typeof wireBody.reasoning_effort === 'string' && wireBody.reasoning_effort.trim() !== '') {
    return wireBody.reasoning_effort.trim().toLowerCase()
  }
  const offWords = ['off', 'none', 'disabled']
  if (typeof wireBody.enable_thinking === 'boolean') return wireBody.enable_thinking ? 'on' : 'off'
  const thinking = wireBody.thinking
  if (typeof thinking === 'string' && thinking.trim() !== '') {
    return offWords.includes(thinking.trim().toLowerCase()) ? 'off' : thinking.trim().toLowerCase()
  }
  if (thinking !== null && typeof thinking === 'object') {
    const type = String(thinking.type ?? '').trim().toLowerCase()
    if (type !== '') return offWords.includes(type) ? 'off' : type
    if (typeof thinking.enabled === 'boolean') return thinking.enabled ? 'on' : 'off'
  }
  return null
}

/** 对外可见的标准推理档位名（与 /v1/models 宣告的 efforts 同一套值域）。 */
const STANDARD_REASONING_EFFORTS = new Set(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const LEVEL_TO_STANDARD_EFFORT = { 1: 'minimal', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' }

/**
 * Responses 响应 `reasoning.effort` 回显用的档位名。
 *
 * 与 effectiveReasoning 分开：后者是「用量列的真实值」（渠道私有口径，如 raccoon 的
 * level_N、codearts 的 on），不能直接回给 Responses 客户端。这里把实际生效值折算成
 * 对外标准档位名：未指定/模型不支持思考/无法折算（如 'on'）时返回 null。
 */
export function displayReasoningEffort(provider, wireBody) {
  const raw = effectiveReasoning(provider, wireBody)
  if (typeof raw !== 'string') return null
  const name = raw.trim().toLowerCase()
  if (name === '') return null
  const level = /^level[_-]?(\d+)$/.exec(name)
  if (level !== null) return LEVEL_TO_STANDARD_EFFORT[Number(level[1])] ?? null
  return STANDARD_REASONING_EFFORTS.has(name) ? name : null
}
