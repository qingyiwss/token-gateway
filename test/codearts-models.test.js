import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseModels,
  normalizeEntry,
  resolveModel,
  isExcludedEntry,
  canonicalName,
  fetchModels,
} from '../src/providers/codearts/models.js'

// 2026-11 实测形态：顶层 builtinModels
test('解析：真实上游形态 builtinModels + 关键字段', () => {
  const models = parseModels({
    builtinModels: [
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        context_window: 1000000,
        max_tokens: 65536,
        credit: [{ ratio: 0.7, ratio_display: '0.7x' }],
        supports_images: true,
        supportsReasoning: true,
      },
    ],
  })
  assert.equal(models.length, 1)
  const m = models[0]
  assert.equal(m.id, 'glm-5.3')
  assert.equal(m.name, 'GLM-5.3')
  assert.equal(m.upstreamKey, 'glm-5.3')
  assert.equal(m.contextLength, 1000000)
  assert.equal(m.contextWindow, 1000000)
  assert.equal(m.maxTokens, 65536)
  assert.equal(m.maxOutputTokens, 65536)
  assert.equal(m.rate, 0.7)
  assert.equal(m.creditsRate, 'x0.7')
  assert.equal(m.effectiveCreditsRate, 'x0.7')
  assert.equal(m.free, false)
  assert.equal(m.supportsImage, true)
  assert.equal(m.supportsImages, true)
  assert.equal(m.supportsReasoning, true)
  // 内置实测表优先于对 supportsReasoning 的默认三档：glm-5.3 接受 none..max 六档
  assert.deepEqual(m.efforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
})

test('推理档位：未在实测表里的模型仍按 supportsReasoning 给三档，未知模型不给', () => {
  const known = normalizeEntry({ id: 'glm-5.3-flash', supportsReasoning: true })
  assert.deepEqual(known.efforts, ['none', 'low', 'high', 'max'])
  const kimi = normalizeEntry({ id: 'Kimi-K3', supportsReasoning: true })
  assert.deepEqual(kimi.efforts, ['low', 'medium', 'high', 'xhigh', 'max'], 'kimi 没有 none 档')
  const unknown = normalizeEntry({ id: 'openpangu-2.1-pro', supportsReasoning: true })
  assert.deepEqual(unknown.efforts, ['low', 'medium', 'high'])
  const silent = normalizeEntry({ id: 'openpangu-2.1-pro' })
  assert.equal(silent.supportsReasoning, undefined)
  // 上游显式给了 efforts 就用上游的，不被实测表覆盖
  const explicit = normalizeEntry({ id: 'glm-5.3', efforts: ['low'] })
  assert.deepEqual(explicit.efforts, ['low'])
})

test('倍率 0（免费模型）保留，不被当成缺失', () => {
  const m = normalizeEntry({ id: 'free-1', context_window: 128000, max_tokens: 8192, credit: [{ ratio: 0 }] })
  assert.equal(m.rate, 0)
  assert.equal(m.creditsRate, 'x0')
  assert.equal(m.effectiveCreditsRate, 'x0')
  assert.equal(m.free, true)
  const m2 = normalizeEntry({ id: 'free-2', credit: [{ ratio_display: '0x' }] })
  assert.equal(m2.rate, 0)
  assert.equal(m2.free, true)
  // 没有倍率信息 → 不写 rate/creditsRate（前端显示 —），也不是「免费」
  const m3 = normalizeEntry({ id: 'unknown-rate' })
  assert.equal('rate' in m3, false)
  assert.equal('creditsRate' in m3, false)
  assert.equal('free' in m3, false)
  assert.equal(m3.supportsReasoning, undefined)
})

test('解析：多种包裹形态（数组 / data / models / data.builtinModels / result）', () => {
  const one = [{ id: 'a' }]
  assert.equal(parseModels(one).length, 1)
  assert.equal(parseModels({ data: [{ id: 'a' }] }).length, 1)
  assert.equal(parseModels({ models: [{ id: 'a' }] }).length, 1)
  assert.equal(parseModels({ data: { builtinModels: [{ id: 'a' }] } }).length, 1)
  assert.equal(parseModels({ data: { models: [{ id: 'a' }] } }).length, 1)
  assert.equal(parseModels({ result: [{ id: 'a' }] }).length, 1)
})

test('解析：认不出的响应返回空数组而不是抛错', () => {
  assert.deepEqual(parseModels(null), [])
  assert.deepEqual(parseModels('oops'), [])
  assert.deepEqual(parseModels({ message: 'no models' }), [])
})

test('剔除「智速模式」：id=speed / name=智速模式，大小写与空格容忍', () => {
  const models = parseModels({
    builtinModels: [
      { id: 'speed' },
      { id: 'x1', name: ' 智速模式 ' },
      { id: 'glm-5.3', name: 'GLM-5.3' },
    ],
  })
  assert.deepEqual(models.map(m => m.id), ['glm-5.3'])
  assert.equal(isExcludedEntry({ id: 'SPEED' }), true)
  assert.equal(isExcludedEntry({ id: 'x', name: '智速模式' }), true)
  assert.equal(isExcludedEntry({ id: 'glm' }), false)
})

test('单条目：字段别名（model_id / model / modelId；contextLength / maxInputTokens）', () => {
  const a = normalizeEntry({ model_id: 'm1', model_name: 'M One', contextLength: 128000 })
  assert.equal(a.id, 'm1')
  assert.equal(a.name, 'M One')
  assert.equal(a.contextLength, 128000)

  const b = normalizeEntry({ model: 'm2', maxInputTokens: 256000, upstreamKey: 'up-2' })
  assert.equal(b.id, 'm2')
  assert.equal(b.name, 'm2')
  assert.equal(b.upstreamKey, 'up-2')

  const c = normalizeEntry({ modelId: 'm3', supports_images: false })
  assert.equal(c.id, 'm3')
  assert.equal(c.supportsImage, false)
})

test('单条目：无 id / name、非对象都返回 null（一条坏条目不能拖垮整表）', () => {
  assert.equal(normalizeEntry({}), null)
  assert.equal(normalizeEntry(null), null)
  assert.equal(normalizeEntry('str'), null)
  assert.equal(normalizeEntry([]), null)
})

test('倍率：ratio_display 优先，其次 rate，其次 credit[0].ratio', () => {
  assert.equal(normalizeEntry({ id: 'a', credit: [{ ratio: 0.5, ratio_display: '0.7x' }] }).rate, 0.7)
  assert.equal(normalizeEntry({ id: 'a', rate: 1.5, credit: [{ ratio: 0.5 }] }).rate, 1.5)
  assert.equal(normalizeEntry({ id: 'a', credit: [{ ratio: 0.5 }] }).rate, 0.5)
  assert.equal(normalizeEntry({ id: 'a' }).rate, undefined)
})

test('resolveModel：id / name / upstreamKey 任一命中，canonical 归一', () => {
  const models = parseModels({ builtinModels: [{ id: 'glm-5.3', name: 'GLM 5.3', upstreamKey: 'up-a' }] })
  assert.equal(resolveModel(models, 'GLM-5.3').id, 'glm-5.3')
  assert.equal(resolveModel(models, 'glm 5.3').id, 'glm-5.3')
  assert.equal(resolveModel(models, '  UP-A ').id, 'glm-5.3')
  assert.equal(resolveModel(models, 'nope'), null)
  assert.equal(resolveModel(models, ''), null)
  assert.equal(canonicalName(' A   B '), 'a b')
})

test('fetchModels：签名头带小写 agent-type 参与签名（缺此头上游 400 TM.00001001）', async () => {
  let captured = null
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers }
    return new Response(JSON.stringify({ builtinModels: [{ id: 'glm-5.3' }] }), { status: 200 })
  }
  const out = await fetchModels({ ak: 'AK_X', sk: 'SK_X' }, 'acct-1', { fetchImpl })
  assert.equal(out.length, 1)
  assert.equal(captured.headers['agent-type'], 'PromptCenter')
  assert.match(captured.headers.authorization, /SignedHeaders=agent-type;content-type;host;x-sdk-date/)
})
