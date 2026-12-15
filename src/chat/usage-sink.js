/**
 * 上游 usage 的累加入口。流式 usage 可能分帧到达，所以是累加而非覆盖。
 */

/**
 * 把上游的 usage 对象累加进统计桶。
 *
 * 上游字段名不完全统一：`prompt_tokens` / `completion_tokens` 是 OpenAI 口径，
 * 缓存命中在 `prompt_tokens_details.cached_tokens`（商汤等 OpenAI 兼容上游），
 * 顶层 `prompt_cache_hit_tokens` 是 buddy 形状；计费叫 `credit`。
 * 用累加而非覆盖 —— 流式的 usage 可能分帧到达。
 */
export function absorbUsage(bucket, usage) {
  if (usage === null || typeof usage !== 'object') return
  bucket.promptTokens += Number(usage.prompt_tokens ?? 0) || 0
  bucket.completionTokens += Number(usage.completion_tokens ?? 0) || 0
  // OpenAI 兼容上游（含商汤）把缓存命中放在 prompt_tokens_details.cached_tokens；
  // 顶层 prompt_cache_hit_tokens / cached_tokens 是 buddy 与旧实现的形状，保留兜底。
  bucket.cacheHitTokens += Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0) || 0
  bucket.credit += Number(usage.credit ?? 0) || 0

  // 上游的额度快照：只有免费模型会下发非 null 的 quota，付费模型是 null。
  // 形如 { model, percent, reset_at, shared_models }。
  // ⚠️ percent 的语义（已用还是剩余）尚未验证，因此**只入库不展示**（spec A1）。
  const quota = usage.quota
  if (quota !== null && typeof quota === 'object') {
    if (typeof quota.model === 'string' && quota.model !== '') bucket.quotaModel = quota.model
    const percent = Number(quota.percent)
    if (Number.isFinite(percent)) bucket.quotaPercent = percent
    const resetAt = Number(quota.reset_at)
    if (Number.isFinite(resetAt) && resetAt > 0) {
      // 上游给的是 unix 秒
      bucket.quotaResetAt = resetAt > 1e12 ? resetAt : resetAt * 1000
    }
  }
}
