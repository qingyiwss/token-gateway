import test from 'node:test'
import assert from 'node:assert/strict'

import { absorbUsage } from '../src/chat/usage-sink.js'

function emptyBucket() {
  return { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
}

test('absorbUsage 读取 OpenAI 嵌套 prompt_tokens_details.cached_tokens（商汤形状）', () => {
  const bucket = emptyBucket()
  absorbUsage(bucket, {
    completion_tokens: 3,
    prompt_tokens: 12,
    total_tokens: 15,
    completion_tokens_details: { reasoning_tokens: 0, text_tokens: 3 },
    prompt_tokens_details: { cached_tokens: 8, text_tokens: 4, image_tokens: 0 },
  })
  assert.equal(bucket.promptTokens, 12)
  assert.equal(bucket.completionTokens, 3)
  assert.equal(bucket.cacheHitTokens, 8)
})

test('absorbUsage 保留顶层 prompt_cache_hit_tokens 兜底（buddy 形状）', () => {
  const bucket = emptyBucket()
  absorbUsage(bucket, { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60 })
  assert.equal(bucket.cacheHitTokens, 60)
})

test('absorbUsage 嵌套字段优先于顶层字段，缺失时回落', () => {
  const nested = emptyBucket()
  absorbUsage(nested, { prompt_tokens: 10, prompt_cache_hit_tokens: 1, prompt_tokens_details: { cached_tokens: 7 } })
  assert.equal(nested.cacheHitTokens, 7)
  const zero = emptyBucket()
  absorbUsage(zero, { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } })
  assert.equal(zero.cacheHitTokens, 0)
})

test('absorbUsage 对 null/非对象 usage 不做修改', () => {
  const bucket = emptyBucket()
  absorbUsage(bucket, null)
  absorbUsage(bucket, undefined)
  assert.deepEqual(bucket, emptyBucket())
})