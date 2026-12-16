import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyCodeartsError, CodeartsError, buildChatBody, lastUserPrompt } from '../src/providers/codearts/chat.js'

function classify(status, text) {
  // 分类函数**返回**错误对象（不抛），由调用方 dispatch。
  return classifyCodeartsError(status, text)
}

test('TM.00000001：WAF 拒发，不可重试（不能当成「繁忙」去换号重刷）', () => {
  const error = classify(403, JSON.stringify({ error_code: 'TM.00000001', error_msg: '网络繁忙，请稍后重试' }))
  assert.ok(error instanceof CodeartsError)
  assert.equal(error.kind, 'risk')
  assert.equal(error.retryable, false)
  assert.equal(error.status, 403)
  assert.match(error.message, /网络繁忙/)
})

test('TM.00001041：账号并发上限，可重试', () => {
  const error = classify(400, JSON.stringify({ error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)' }))
  assert.equal(error.kind, 'concurrency')
  assert.equal(error.retryable, true)
})

test('TM.000010051：模型未开通，不可重试', () => {
  const error = classify(403, '{"error_code":"TM.000010051","error_msg":"模型未开通"}')
  assert.equal(error.kind, 'no_entitlement')
  assert.equal(error.retryable, false)
})

test('业务码判据必须带数字边界：TM.000010411 不能被判成 TM.00001041', () => {
  const error = classify(400, '{"error_code":"TM.000010411","error_msg":"其它问题"}')
  assert.equal(error.kind, 'bad_request')
  assert.equal(error.retryable, false)
})

test('401/403 无业务码 → auth，不可重试', () => {
  assert.equal(classify(401, '{"error_msg":"签名错误"}').kind, 'auth')
  assert.equal(classify(403, 'forbidden').retryable, false)
})

test('429 → rate 且解析 resetAtMs', () => {
  const resetAt = Math.floor(Date.now() / 1000) + 120
  const error = classify(429, JSON.stringify({ error_msg: '限流', resetAt }))
  assert.equal(error.kind, 'rate')
  assert.equal(error.retryable, true)
  assert.equal(error.resetAtMs, resetAt * 1000)
})

test('5xx → upstream 可重试；其它 4xx → bad_request 不可重试；网络 0 → transport', () => {
  assert.equal(classify(500, '').kind, 'upstream')
  assert.equal(classify(503, 'busy').retryable, true)
  assert.equal(classify(404, '').kind, 'bad_request')
  assert.equal(classify(404, '').retryable, false)
  assert.equal(classify(0, 'ECONNRESET').kind, 'transport')
  assert.equal(classify(0, '').retryable, true)
})

test('出站请求体：11 个顶层键，且一定带 stream:true / stream_options.include_usage', () => {
  const body = buildChatBody({
    model: 'glm-5.3',
    messages: [{ role: 'user', content: 'hi' }],
  })
  const keys = Object.keys(body).sort()
  assert.deepEqual(keys, [
    'enable_thinking', 'max_tokens', 'messages', 'model', 'stream', 'stream_options', 'temperature', 'user_prompt',
  ])
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.temperature, 0)
  assert.equal(body.max_tokens, 32000)
  assert.equal(body.enable_thinking, false)
  assert.equal(body.user_prompt, 'hi')
})

test('出站请求体：max_tokens 钳制到 65536 上界，小于等于 0 时退回默认 32000', () => {
  assert.equal(buildChatBody({ model: 'm', messages: [], max_tokens: 999999 }).max_tokens, 65536)
  assert.equal(buildChatBody({ model: 'm', messages: [], max_tokens: 0 }).max_tokens, 32000)
  assert.equal(buildChatBody({ model: 'm', messages: [], max_tokens: 1234 }).max_tokens, 1234)
})

test('出站请求体：带工具时补 tool_choice=auto 与 tool_stream=true', () => {
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }]
  const body = buildChatBody({ model: 'm', messages: [], tools })
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.tool_stream, true)
  assert.deepEqual(body.tools, tools)
})

test('出站请求体：thinking / reasoning_effort 映射 enable_thinking', () => {
  assert.equal(buildChatBody({ model: 'm', messages: [], reasoning_effort: 'high' }).enable_thinking, true)
  assert.equal(buildChatBody({ model: 'm', messages: [], thinking: { type: 'enabled' } }).enable_thinking, true)
  assert.equal(buildChatBody({ model: 'm', messages: [], thinking: { type: 'disabled' } }).enable_thinking, false)
})

test('出站请求体：实测表内档位原样转发 reasoning_effort，表外档位丢弃', () => {
  const high = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: 'xhigh' })
  assert.equal(high.reasoning_effort, 'xhigh')
  assert.equal(high.enable_thinking, true)
  assert.equal('thinking' in high, false)

  const bad = buildChatBody({ model: 'glm-5.3-flash', messages: [], reasoning_effort: 'medium' })
  assert.equal('reasoning_effort' in bad, false, 'glm-5.3-flash 不接受 medium，丢弃而不是让上游 400')
  assert.equal(bad.enable_thinking, true)

  const kimiNone = buildChatBody({ model: 'kimi-k3', messages: [], reasoning_effort: 'none' })
  assert.equal(kimiNone.thinking.type, 'disabled')
  assert.equal(kimiNone.enable_thinking, false)
})

test('出站请求体：none/off/disabled 不发 reasoning_effort，改发 thinking disabled', () => {
  for (const level of ['none', 'off', 'disabled', ' NONE ']) {
    const body = buildChatBody({ model: 'glm-5.3', messages: [], reasoning_effort: level })
    assert.equal('reasoning_effort' in body, false, `${level} 不应作为档位发出`)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.enable_thinking, false)
  }
})

test('出站请求体：剔除调用方塞进来的未知字段（密钥/注入字段不往上游带）', () => {
  const body = buildChatBody({
    model: 'm',
    messages: [],
    api_key: 'sk-should-not-leak',
    metadata: { x: 1 },
    prompt_cache_key: 'sess',
  })
  assert.equal(body.api_key, undefined)
  assert.equal(body.metadata, undefined)
  assert.equal(body.prompt_cache_key, undefined)
})

test('user_prompt：取最后一条真正的用户发言，末尾是工具结果时回退', () => {
  assert.equal(lastUserPrompt([{ role: 'user', content: '第一句' }]), '第一句')
  assert.equal(
    lastUserPrompt([
      { role: 'user', content: '第一句' },
      { role: 'assistant', content: '答' },
      { role: 'user', content: '第二句' },
    ]),
    '第二句',
  )
  // 工具结果是 role=tool，不能当成用户发言
  assert.equal(
    lastUserPrompt([
      { role: 'user', content: '真的问题' },
      { role: 'assistant', content: '' },
      { role: 'tool', content: '一大坨工具结果' },
    ]),
    '真的问题',
  )
  // 多段 content 取文本段
  assert.equal(
    lastUserPrompt([{ role: 'user', content: [{ type: 'text', text: '带图的问题' }, { type: 'image_url', image_url: { url: 'x' } }] }]),
    '带图的问题',
  )
  assert.equal(lastUserPrompt([]), '')
})
