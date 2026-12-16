// CodeArts 模型清单：`GET /v1/model/builtin` 的宽容解析。
//
// 出处：.tmp/ref/twa_src-tauri_src_tasks_codearts_catalog.rs。
// 上游字段漂移过好几次（id/model_id/model/name 都出现过），所以这里对每个字段
// 都按候选顺序取首个非空值，解析不出来就跳过该条——**一条坏条目不能让整表失效**。

import { signRequest } from './sign.js'
import { clientHeaders } from './fingerprint.js'
import { reasoningLevelsOf } from './reasoning.js'

export const SNAP_HOST = 'snap-access.cn-north-4.myhuaweicloud.com'
export const MODEL_BUILTIN_PATH = '/v1/model/builtin'

export function modelBuiltinUrl() {
  return `https://${SNAP_HOST}${MODEL_BUILTIN_PATH}`
}

/** 归一：小写 + trim + 连续空白折叠（大小写/空格差异不该导致匹配失败） */
export function canonicalName(s) {
  return String(s ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')
}

function pickStr(v, names) {
  for (const n of names) {
    const x = v?.[n]
    if (typeof x === 'string' && x.trim() !== '') return x.trim()
  }
  return ''
}

function pickNum(v, names) {
  for (const n of names) {
    const x = Number(v?.[n])
    if (Number.isFinite(x) && x > 0) return x
  }
  return 0
}

/** `speed`（官网「智速模式」）是产品包装不是可推理模型，目录里要剔掉 */
export function isExcludedEntry(entry) {
  return canonicalName(entry?.id) === 'speed' || canonicalName(entry?.name) === '智速模式'
}

/** 单条目归一；无 id 且无 name 视为无效，返回 null */
export function normalizeEntry(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const id = pickStr(v, ['id', 'model_id', 'model', 'modelId', 'name'])
  if (id === '') return null
  const name = pickStr(v, ['name', 'model_name']) || id
  const upstreamKey = pickStr(v, ['upstreamKey', 'upstream_key']) || id

  const contextLength = pickNum(v, ['context_window', 'context_length', 'contextLength', 'maxInputTokens', 'max_input_tokens'])
  const maxTokens = pickNum(v, ['max_tokens', 'maxTokens'])

  // 倍率：credit[0].ratio_display（"0.7x"）优先，其次 rate，其次 credit[0].ratio
  let rate
  const creditFirst = Array.isArray(v.credit) ? v.credit[0] : null
  const display = creditFirst && typeof creditFirst.ratio_display === 'string'
    ? Number.parseFloat(creditFirst.ratio_display.replace(/x$/i, ''))
    : NaN
  const numOf = x => (x === null || x === undefined || x === '' || typeof x === 'boolean' ? NaN : Number(x))
  if (Number.isFinite(display) && display >= 0) rate = display
  else {
    const flat = numOf(v.rate)
    if (Number.isFinite(flat) && flat >= 0) rate = flat
    else if (creditFirst) {
      const r = numOf(creditFirst.ratio)
      if (Number.isFinite(r) && r >= 0) rate = r
    }
  }

  const entry = { id, name, upstreamKey }
  // 对外契约与 buddy/raccoon 对齐：管理页与 /v1/models 读的是
  // contextWindow / maxOutputTokens / creditsRate / supportsReasoning。
  if (contextLength > 0) {
    entry.contextLength = contextLength
    entry.contextWindow = contextLength
  }
  if (maxTokens > 0) {
    entry.maxTokens = maxTokens
    entry.maxOutputTokens = maxTokens
  }
  if (rate !== undefined) {
    entry.rate = rate
    entry.creditsRate = `x${rate}`
    entry.effectiveCreditsRate = `x${rate}`
    entry.free = rate === 0
  }

  const supportsImages = v.supports_images ?? v.supportsImages
  if (typeof supportsImages === 'boolean') {
    entry.supportsImage = supportsImages
    entry.supportsImages = supportsImages
  }

  let efforts = Array.isArray(v.efforts) ? v.efforts.filter(x => typeof x === 'string' && x) : []
  if (efforts.length === 0) {
    const measured = reasoningLevelsOf(upstreamKey)
    const byId = measured.length > 0 ? measured : reasoningLevelsOf(id)
    if (byId.length > 0) efforts = [...byId]
    else if (v.supportsReasoning === true || v.supports_reasoning === true) {
      efforts = ['low', 'medium', 'high']
    }
  }
  if (efforts.length > 0) {
    entry.efforts = efforts
    entry.supportsReasoning = true
  }

  return entry
}

/**
 * 解析 `/v1/model/builtin` 响应。
 * 兼容：顶层数组 / data 数组 / models 数组 / builtinModels / data.builtinModels /
 * data.models / result 数组。真实上游是顶层 `builtinModels`（2026-11 实测）。
 */
export function parseModels(payload) {
  let arr = null
  if (Array.isArray(payload)) arr = payload
  else if (payload && typeof payload === 'object') {
    const d = payload.data
    const candidates = [
      payload.data,
      payload.models,
      payload.builtinModels,
      d && d.builtinModels,
      d && d.models,
      payload.result,
    ]
    for (const c of candidates) {
      if (Array.isArray(c)) {
        arr = c
        break
      }
    }
  }
  if (!arr) return []
  const out = []
  for (const raw of arr) {
    const entry = normalizeEntry(raw)
    if (entry && !isExcludedEntry(entry)) out.push(entry)
  }
  return out
}

/** canonical 名 / id / upstreamKey 任一命中 */
export function resolveModel(models, model) {
  const target = canonicalName(model)
  if (target === '') return null
  for (const m of models || []) {
    if (canonicalName(m.id) === target
      || canonicalName(m.name) === target
      || canonicalName(m.upstreamKey) === target) {
      return m
    }
  }
  return null
}

/** 签名拉取模型清单（一次请求）；失败抛错交给上层决定冷却 */
export async function fetchModels(credential, fingerprint, { fetchImpl, timeoutMs = 20000 } = {}) {
  const doFetch = fetchImpl || globalThis.fetch
  const url = modelBuiltinUrl()
  const signed = signRequest({
    ak: credential.ak,
    sk: credential.sk,
    securityToken: credential.securityToken,
    method: 'GET',
    url,
    body: '',
    // 出处：.tmp/ref/twa_src-tauri_src_tasks_codearts_catalog.rs:310-312。
    // 缺此头上游返回 400 TM.00001001「请求头Agent-Type为空」；须小写参与签名。
    extraHeaders: { 'agent-type': 'PromptCenter' },
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { ...signed.headers, ...clientHeaders(fingerprint) },
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      const err = new Error(`模型清单 HTTP ${res.status}`)
      err.status = res.status
      err.rawBody = text.slice(0, 300)
      throw err
    }
    const body = text ? JSON.parse(text) : null
    return parseModels(body)
  } finally {
    clearTimeout(timer)
  }
}
