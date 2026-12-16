// 各模型实测接受的 reasoning_effort 档位（出处：.tmp/ref/flashzzw-index.mjs 的
// REASONING_LEVELS，2026-11-04 实测）。档位是因模型而异的：传了该模型不接受的
// 档位，上游返回 400 InferHub.ModelArts.81001.400。
//
// "none" 是「不思考」的档位；不接受的模型（kimi-k3 / kimi-k3.1-pro）不给——传了
// 也照样思考，列出来只会误导。键统一小写（模型 id 大小写不作为区分）。
export const REASONING_LEVELS = Object.freeze({
  'deepseek-v4.1-flash-1017': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'deepseek-v4.1-flash': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'glm-5.3-flash': Object.freeze(['none', 'low', 'high', 'max']),
  'glm-5.3': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'glm-5.2': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'glm-5.2-sft-harmony': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'openpangu-2.0-pro': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'openpangu-2.0-flash': Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  speed: Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  'kimi-k3': Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  'kimi-k3.1-pro': Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
})

/** 表示「不思考」的调用方用词；单独传 reasoning_effort: none 上游仍会思考，
 * 真正关闭要靠 thinking: { type: "disabled" }。 */
export const NO_THINKING = Object.freeze(new Set(['none', 'off', 'disabled']))

export function reasoningLevelsOf(model) {
  const key = String(model ?? '').trim().toLowerCase()
  return key === '' ? [] : (REASONING_LEVELS[key] ?? [])
}
