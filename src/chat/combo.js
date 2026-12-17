/**
*
 * combo 请求：把 `combo/<name>` 展开成一串「渠道 + 真实模型」的尝试。
 *
 * 与普通请求的区别：普通请求的 model 是上游模型 ID；combo 的 model 是
 * `combo/<name>`，网关展开成一串「渠道 + 真实模型」的尝试。
 *
 * 关键设计：
 * - 每次尝试**按 provider 过滤账号**，所以「从 combo 里选了 sensenova」
 *   不会落到一个 CodeBuddy 账号上
 * - 消耗记在**真实使用的渠道与模型**上，不是记在 combo 名下——
 *   否则用量页看不出钱花在哪
 * - 全部失败才报错，且错误里说明试过哪些
 */
import { comboNameOf, planComboAttempts } from '../combo.js'
import { getProvider, hasProvider } from '../providers/registry.js'
import { QUEUE_MAX_DELAY_MS } from '../providers/raccoon.js'
import { checkModelAllowed } from '../tenant.js'
import { notifyWebhook } from '../breaker.js'
import { openAiError, sleepAbortable } from '../shared/http.js'
import { relay } from './relay.js'
import { withDefaultReasoning, effectiveReasoning } from './reasoning.js'
import { randomUUID } from 'node:crypto'
import { capacityLimited, queuedExhausted as queuedExhaustedResponse, unavailable } from './errors.js'

/**
 * 全渠道账号在 10 分钟内全部进入 restricted 时，自动暂停该渠道 1 小时。
 * 单账号中招只冷却该账号；buddy 等其它渠道不受影响（它们不会产生 restricted 错误）。
 */
export async function maybePauseChannelForBurst(ctx, channelId, error) {
  const { pool, channelStore, config, log } = ctx
  if (channelStore === null) return
  const id = String(channelId)
  const now = Date.now()
  const burst = await pool.allRestrictedFor(id, 10 * 60 * 1000, now)
  if (!burst.all) return
  const until = now + 3600 * 1000
  await channelStore.trip(id, {
    reason: '渠道全部账号在 10 分钟内被上游风控受限，自动暂停 1 小时',
    errorCode: Number(error?.code ?? 0),
    sample: String(error?.rawBody ?? error?.message ?? '').slice(0, 500),
    until,
  }).catch(tripError => {
    log(`[breaker] 写自动暂停状态失败：${tripError?.message ?? tripError}`)
  })
  await pool.refreshTripped().catch(() => null)
  log(`[breaker] 渠道 ${id} 全部账号受限，自动暂停至 ${new Date(until).toLocaleString('zh-CN')}`)
  const settingsForNotify = await config.load().catch(() => ({}))
  void notifyWebhook(settingsForNotify.wecomWebhookUrl, {
    title: `渠道自动暂停：${id}`,
    lines: [
      `**原因**：全部账号在 10 分钟内被上游风控受限`,
      `**错误码**：${Number(error?.code ?? 0) || '(无)'}`,
      `**暂停至**：${new Date(until).toLocaleString('zh-CN')}（到期自动恢复）`,
    ],
  })
}

export async function handleComboChat(ctx, req, res, body, tenant, chatCtx) {
  const { model, clientName, requestId, startedAt, track, wantsStream, signal, settings } = chatCtx
  const { pool, comboStore, channelStore, config, log, models } = ctx
  const name = comboNameOf(model)
  if (comboStore === null) {
    track({ ok: false, status: 500, errorKind: 'combo_unavailable', model })
    openAiError(res, 500, 'combo_unavailable', '组合路由未启用')
    return
  }

  // 找组合定义
  const state = await comboStore.read()
  const combo = state.combos.find(c => c.name === name)
  if (combo === undefined) {
    track({ ok: false, status: 404, errorKind: 'combo_not_found', model })
    openAiError(res, 404, 'combo_not_found',
      `没有这个组合：${name}。用 /admin/api/combos 查看已有组合`)
    return
  }

  // 租户白名单校验：combo 名也要在名单里，否则等于绕过白名单
  if (!checkModelAllowed(tenant, model)) {
    track({ ok: false, status: 403, errorKind: 'model_not_allowed', model })
    openAiError(res, 403, 'model_not_allowed', `租户 ${tenant.id} 无权使用组合 ${model}`)
    return
  }

  const plan = planComboAttempts(combo)
  if (plan.length === 0) {
    track({ ok: false, status: 503, errorKind: 'combo_empty', model })
    openAiError(res, 503, 'combo_empty_from_upstream',
      `组合 ${name} 没有可用成员（全部被禁用或配置不完整）`)
    return
  }

  const attempted = []
  let lastError = null
  let capacityTimedOut = false
  // 推理档位默认值：成员模型若不接受档位，withDefaultReasoning 会按目录条目的
  // supportsReasoning === false 跳过注入。目录取不到时退回不跳过（与无档位渠道兼容）。
  const catalog = await models?.listModels?.().catch(() => []) ?? []
  // 024：最后一次尝试的真实渠道/账号，供失败出口 track 使用（不再默认 buddy / -）。
  let lastProvider = null
  let lastAccount = null

  for (const step of plan) {
    if (signal?.aborted) break

    // 该渠道是否已注册
    if (!hasProvider(step.provider)) {
      attempted.push(`${step.provider}/${step.model}(渠道未注册)`)
      continue
    }

    // ── 渠道内换号（第 1 层），耗尽后才换渠道（第 2 层）──
    //
    // 这里原来是「只调一次 pool.pick，失败就进下一个 step」。但组合的成员
    // 往往指向**不同模型**（buddy/deepseek-v4.1-flash 与
    // raccoon/sn-deepseek-v4-1-flash-1017 是两个模型），一跳就等于换了模型，
    // 输出质量与上下文窗口都变了。
    //
    // 所以先在本渠道内把号试完：b1 限流时应该试 b2、b3，而不是换渠道。
    const provider = getProvider(step.provider)
    const tried = new Set()
    const comboQueueTimeoutMs = Number(settings.raccoonQueueTimeoutMs) > 0 ? Number(settings.raccoonQueueTimeoutMs) : 30_000
    let comboQueuedRetries = 0
    let comboQueuedWaitedMs = 0
    let comboWaitBeforeNext = 0
    let comboQueuedExhausted = false

    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      if (signal?.aborted) break
      if (comboWaitBeforeNext > 0) {
        if (signal?.aborted) break
        await sleepAbortable(comboWaitBeforeNext, signal)
        comboWaitBeforeNext = 0
      }

      const pickOpts = { signal }
      const picked = await pool.pick(step.model, tried, step.provider, pickOpts)
      if (picked === null) {
        if (pickOpts.capacityTimedOut === true) {
          // 018：所有可用账号都满载，等待槽位超时 → 429 + Retry-After。
          capacityTimedOut = true
          break
        }
        // 本渠道没有更多可用账号，进下一个 step。
        // ⚠️ 这里必须打日志：否则「组合总是落到某个渠道」时，
        // 运维只能看到成功那侧，看不到另一侧是被跳过了还是失败了。
        if (attempt === 0) {
          attempted.push(`${step.provider}/${step.model}(无可用账号)`)
          log(`[combo] ${name} 跳过 ${step.provider}/${step.model}：无可用账号`)
        } else {
          log(`[combo] ${name} 跳过 ${step.provider}/${step.model}：已试 ${attempt} 个账号，无更多可用`)
        }
        break
      }
      tried.add(picked.account.id)
      lastProvider = step.provider
      lastAccount = picked.account.nickname

      try {
        // ⚠️ 必须把 body.model 换成成员的真实模型 ID。
        //
        // 调用方传的是 `combo/deepseek_flash_4_1`，那是网关自己的命名空间，
        // 上游不认识。之前直接透传 body，CodeBuddy 严格校验模型名，于是每个
        // buddy 成员都报 `service info not found`；商汤那边校验宽松，碰巧能过。
        // 结果就是「组合看起来能用，实际永远只走商汤」——而且日志里只有成功
        // 那一条，看不出另一侧全在失败。
        const memberBody = body !== null && typeof body === 'object'
          ? withDefaultReasoning(
            { ...body, model: step.model },
            catalog.find(entry =>
              String(entry.id) === String(step.model)
              && String(entry.provider ?? '') === String(step.provider)),
          )
          : body
        const response = await provider.chat(picked.credential, memberBody, {
          signal,
          timeoutMs: settings.upstreamTimeoutMs,
          // 024：每请求 / 每尝试独立随机 UUID；不再发送 Call-Kind=combo（上游可识别）。
          llmContext: {
            sessionId: randomUUID(),
            turnId: randomUUID(),
          },
        })
        const outcome = await relay(response, res, wantsStream, step.model, {
          startedAt,
          ...(step.provider === 'raccoon' ? {
            firstTokenTimeoutMs: settings.raccoonFirstTokenTimeoutMs,
            chunkTimeoutMs: settings.raccoonChunkTimeoutMs,
          } : {}),
        })
        await pool.reportSuccess(picked.account.id, step.model).catch(() => null)

        log(`[combo] ${name} -> ${step.provider}/${step.model} account=${picked.account.nickname}`)
        track({
          ok: outcome.ok === true,
          status: 200,
          account: picked.account.nickname,
          provider: step.provider,          // 记真实渠道
          model: step.model,                // 记真实模型，不是 combo 名
          promptTokens: outcome.promptTokens ?? 0,
          completionTokens: outcome.completionTokens ?? 0,
          cacheHitTokens: outcome.cacheHitTokens ?? 0,
          credit: outcome.credit ?? 0,
          errorKind: outcome.ok === true ? null : (outcome.errorKind ?? 'stream_interrupted'),
          quotaModel: outcome.quotaModel ?? null,
          quotaPercent: outcome.quotaPercent ?? null,
          quotaResetAt: outcome.quotaResetAt ?? null,
          ttftMs: outcome.ttftMs ?? null,
          reasoning: effectiveReasoning(provider, memberBody),
        })
        pool.release(picked.account.id)
        return
      } catch (error) {
        pool.release(picked.account.id)
        lastError = error
        attempted.push(`${step.provider}/${step.model}@${picked.account.nickname}(${error?.kind ?? 'error'})`)
        log(`[combo] ${name} ${step.provider}/${step.model} 账号 ${picked.account.nickname} 失败：${error?.kind ?? 'error'} ${String(error?.message ?? '').slice(0, 80)}`)

        // 账号级风控受限：账号冷却而非整渠道永久熔断；只有全渠道账号都在 10 分钟内
        // 陆续受限，才自动暂停该渠道 1 小时（到期自动恢复）。
        if (error?.kind === 'restricted') {
          await pool.reportRestricted(picked.account.id, {
            errorCode: Number(error?.code ?? 200109),
            reason: error?.message ?? '',
          }).catch(() => null)
          await maybePauseChannelForBurst(ctx, step.provider, error).catch(() => null)
        }

        if (error?.kind === 'queued') {
          const waitMs = Math.max(0, Math.min(Number(error.retryAfterMs) || 0, QUEUE_MAX_DELAY_MS))
          if (comboQueuedRetries < 3 && comboQueuedWaitedMs + waitMs <= comboQueueTimeoutMs && signal?.aborted !== true) {
            comboQueuedRetries += 1
            comboQueuedWaitedMs += waitMs
            comboWaitBeforeNext = waitMs
            tried.delete(picked.account.id)
            attempt -= 1
            log(`[combo] ${name} 上游排队，等待 ${waitMs}ms 后重试（第 ${comboQueuedRetries} 次）`)
            continue
          }
          comboQueuedExhausted = true
          break
        }

        if (error?.kind === 'rate_limited') {
          let resetAtMs = error.resetAtMs
          if (error?.modelRateLimited === true) {
            const configured = Number(settings.raccoonModelRateLimitMs)
            if (Number.isFinite(configured) && configured > 0) resetAtMs = Date.now() + configured
          }
          await pool.reportLimited(picked.account.id, step.model, resetAtMs).catch(() => null)
          log(`[combo] ${name} 账号 ${picked.account.nickname} 对 ${step.model} 限流，换号重试`)
          continue
        }

        // 不可重试的错误（模板拦截等）换号也没意义，放弃整个渠道
        if (error?.retryable === false) break
        // 否则继续试本渠道的下一个号
      }
    }

    if (comboQueuedExhausted) {
      track({ ok: false, status: 429, errorKind: 'queued', model, provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
      queuedExhaustedResponse(res, name, lastError)
      return
    }

    if (signal?.aborted) break
  }

  if (capacityTimedOut) {
    track({ ok: false, status: 429, errorKind: 'rate_limited', model, provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
    capacityLimited(res, settings, name)
    return
  }

  // 全部失败
  // 024：组合内所有成员渠道都不可用（熔断/受限/限流/节流）→ 429 + reason + reset_at。
  const comboChannels = [...new Set(plan.map(step => String(step.provider)))]
  const summary = await pool.unavailableSummary(lastError?.modelHint ?? '', comboChannels).catch(() => null)
  if (summary !== null && summary.reason !== 'no_account') {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      model,
      provider: summary.provider ?? lastProvider ?? undefined,
      account: lastAccount ?? undefined,
    })
    unavailable(res, name, summary)
    return
  }
  const limited = await pool.allLimitedFor((lastError?.modelHint) ?? '')
  const status = limited !== null ? 429 : 502
  track({
    ok: false,
    status,
    errorKind: limited !== null ? 'rate_limited' : 'combo_exhausted',
    model,
    provider: limited !== null ? (lastProvider ?? undefined) : (plan[0]?.provider ?? undefined),
    account: lastAccount ?? undefined,
  })
  openAiError(
    res,
    status,
    limited !== null ? 'rate_limit_error' : 'combo_exhausted',
    `组合 ${name} 全部尝试失败：${attempted.join('; ')}` +
      (lastError?.message === undefined ? '' : `。最后错误：${lastError.message}`),
  )
}
