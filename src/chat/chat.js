import { recordUsage, maybePrune, DEFAULT_MAX_ROWS } from '../usage.js'
import { checkModelAllowed, checkQuota } from '../tenant.js'
import { isComboModel } from '../combo.js'
import { getProvider, hasProvider } from '../providers/registry.js'
import { classifyHighRisk, notifyWebhook } from '../breaker.js'
import { QUEUE_MAX_DELAY_MS } from '../providers/raccoon.js'
import { abortSignalOf, isClientAbort, json, openAiError, sleepAbortable } from '../shared/http.js'
import { relay } from './relay.js'
import {
  capacityLimited,
  capacityTight,
  errorFieldsOf,
  queuedExhausted as queuedExhaustedResponse,
  rateLimited,
  rateLimitedMessage,
  unavailable,
  unavailableMessage,
} from './errors.js'
import { handleComboChat, maybePauseChannelForBurst, pauseChannelOnRestricted } from './combo.js'
import { capabilitiesOf } from '../settings/channel-capabilities.js'
import {
  capacityRetryDelaysOf,
  observeSuspect,
} from './channel-guard.js'
import { withDefaultReasoning, effectiveReasoning } from './reasoning.js'
import { deriveSessionKey } from '../session-affinity.js'

// ⚠️ 这里有一条不可动摇的约定：**模型由调用方决定，服务端绝不改写、绝不降级、
// 绝不因为某个模型限流就偷偷换成另一个**。换号是允许的（同一模型、不同账号），
// 换模型不是——那会让调用方以为自己在用 A，实际在用 B，并破坏其可复现性。
// 某个模型全池限流时，正确行为是返回 429 + 解禁时间，不是换一个能跑的。

/**
 * 处理一次对话：找模型归属渠道 → 选号 → 调上游 → 出错换号重试 → relay 透传。
 */
export async function handleChat(ctx, req, res, body, tenant, options = {}) {
  const { config, pool, usageDb, store, channelStore, log } = ctx
  const { listModels } = ctx.models
  const relayFn = typeof options?.relay === 'function' ? options.relay : relay
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  const clientName = String(req.headers['x-client-name'] ?? '').slice(0, 64) || 'unknown'
  const requestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()

  // 响应头带上请求 ID，便于调用方拿它来查这一条的明细。
  if (!res.headersSent) res.setHeader('x-request-id', requestId)

  // 记一次用量。所有出口（成功/各类拒绝）都走这里，避免漏记。
  const track = (fields) => {
    try {
      recordUsage(usageDb, {
        ts: Date.now(),
        rid: requestId,
        tenantId: tenant.id,
        client: clientName,
        // combo 请求要在 fields 里指定真实渠道与真实模型，
        // 否则用量页会把它们记成 combo 名，看不出钱花在哪。
        provider: fields.provider ?? 'buddy',
        model: fields.model ?? (model || '(none)'),
        account: fields.account ?? '-',
        stream: body?.stream === true,
        ok: fields.ok === true,
        status: fields.status ?? 0,
        ms: Date.now() - startedAt,
        promptTokens: fields.promptTokens ?? 0,
        completionTokens: fields.completionTokens ?? 0,
        cacheHitTokens: fields.cacheHitTokens ?? 0,
        credit: fields.credit ?? 0,
        errorKind: fields.errorKind ?? null,
        quotaModel: fields.quotaModel ?? null,
        quotaPercent: fields.quotaPercent ?? null,
        quotaResetAt: fields.quotaResetAt ?? null,
        ttftMs: fields.ttftMs ?? null,
        reasoning: fields.reasoning ?? null,
        errorCode: fields.errorCode ?? null,
        errorMessage: fields.errorMessage ?? null,
      })
      maybePrune(usageDb, DEFAULT_MAX_ROWS)
    } catch (error) {
      // 记账失败不能影响已经成功的响应。
      log(`[usage] 记录失败：${error?.message ?? error}`)
    }
  }

  // 036：客户端主动断开（任何阶段）统一记 client_aborted：ok=1、status=499，
  // 不算上游失败、不动账号状态、不写 502 upstream_error。
  const trackClientAborted = (fields = {}) => track({
    ...fields,
    ok: true,
    status: 499,
    errorKind: 'client_aborted',
    errorCode: 'client_aborted',
    errorMessage: String(fields.errorMessage ?? '客户端已断开').slice(0, 300),
  })

  if (model === '') {
    track({ ok: false, status: 400, errorKind: 'invalid_request' })
    openAiError(res, 400, 'invalid_request_error', '缺少 model 字段')
    return
  }

  // ── 准入顺序：白名单 → 配额（spec R1.6）────────────────────
  // 越权请求不该消耗额度，也不该让租户误以为额度被用了。
  if (!checkModelAllowed(tenant, model)) {
    track({ ok: false, status: 403, errorKind: 'model_not_allowed' })
    openAiError(
      res,
      403,
      'model_not_allowed',
      `租户 ${tenant.id} 无权使用模型 ${model}`,
    )
    return
  }

  const quota = checkQuota(usageDb, tenant)
  if (!quota.ok) {
    // 三种拒绝的语义与状态码各不同：
    //   停用        → 403（权限）
    //   credit 超限 → 429（额度用尽，等重置）
    //   tokens 超限 → 402（额度用尽，但「量」而非「钱」；用户选择用 402 区分）
    const status = quota.code === 'tenant_disabled' ? 403
      : quota.code === 'token_quota_exceeded' ? 402
      : 429
    track({ ok: false, status, errorKind: quota.code })

    if (quota.code === 'tenant_disabled') {
      json(res, 403, {
        error: {
          message: `租户 ${tenant.id} 已被停用`,
          type: 'tenant_disabled',
          code: 'tenant_disabled',
        },
      })
      return
    }

    const resetAt = quota.resetAt === null ? null : new Date(quota.resetAt).toISOString()
    const scopeText = quota.scope === 'monthly' ? '月' : '日'
    const metricText = quota.metric === 'tokens' ? 'token' : 'credit'
    const usedText = quota.metric === 'tokens'
      ? String(Math.round(Number(quota.used)))
      : Number(quota.used).toFixed(2)
    json(res, status, {
      error: {
        message:
          `租户 ${tenant.id} 的${scopeText}${metricText}配额已用尽` +
          `（已用 ${usedText} / 上限 ${quota.limit}）` +
          (resetAt === null ? '' : `，${resetAt} 重置`),
        type: quota.code,
        code: quota.code,
        metric: quota.metric,
        scope: quota.scope,
        ...(resetAt === null ? {} : { reset_at: resetAt }),
      },
    })
    return
  }

  const settings = await config.load()
  const affinity = ctx.affinity ?? null
  if (affinity !== null) {
    try {
      affinity.configureFromSettings(settings)
    } catch (error) {
      log(`[session] 会话粘性参数热更新失败：${error?.message ?? error}`)
    }
  }
  const sessionKey = Object.hasOwn(options ?? {}, 'sessionKey')
    ? options.sessionKey
    : (affinity !== null
        ? deriveSessionKey({ headers: req.headers, body, tenantId: tenant.id, routeTarget: model })
        : null)
  const wantsStream = body.stream === true
  const signal = abortSignalOf(req, res)

  // ── combo 请求：展开成「渠道 + 模型」的尝试序列 ──────────────
  //
  // combo 用独立命名空间 `combo/xxx`，不覆盖普通模型 ID。
  // 选了 combo 就等于声明「同意在这组成员里选一个」，因此这里的跨模型
  // 切换是被允许的——它与「直接指定模型时绝不偷换」并不冲突。
  if (isComboModel(model)) {
    await handleComboChat(ctx, req, res, body, tenant, { model, clientName, requestId, startedAt, track, wantsStream, signal, settings, relay: relayFn, affinity, sessionKey })
    return
  }
  // ── 普通请求：选号 → 换号重试 ────────────────────────────
  const tried = new Set()
  let lastError = null
  // 024：最后一次尝试的真实渠道/账号，供最终出口 track 使用（不再默认 buddy / -）。
  let lastProvider = null
  let lastAccount = null

  // 模型名必须命中目录白名单。
  // 它会被写进限流记忆（`limits[model]`）并渲染到管理台，接受任意字符串等于
  // 让调用方控制一个会被 innerHTML 渲染的键。白名单是最省事的根治。
  // 目录拉取失败（比如没有可用账号）时放行，否则会把「没账号」误报成「模型非法」。
  const known = await listModels().catch(() => [])
  if (known.length > 0 && !known.some(entry => entry.id === model)) {
    track({ ok: false, status: 404, errorKind: 'model_not_found' })
    openAiError(
      res,
      404,
      'model_not_found',
      `没有这个模型：${model}。可用模型见 ${'/v1/models'}（共 ${known.length} 个）`,
    )
    return
  }
  // 该模型归属哪些渠道：查模型目录。目录里没有时退回「所有渠道」，
  // 让 pickForModel 自己去筛——这样即使目录拉取失败也不会彻底不可用。
  const modelCatalog = await listModels().catch(() => [])
  const channelsForModel = [...new Set(
    modelCatalog.filter(m => String(m.id) === String(model)).map(m => String(m.provider ?? 'buddy')),
  )]

  let capacityTimedOut = false
  // 027：raccoon 首个风控受限后，本次请求不再换号重试，记录暂停截止时刻供 429 出口使用。
  let restrictedBlockUntil = 0
  /** 触发整渠道暂停的渠道 id（027 的商汤止损；由能力表决定，出口按它回报）。 */
  let restrictedChannel = ''
  // 019：排队（10605/isQueued）等待重试：最多 3 次，不占 maxRetries，总等待受该渠道的排队预算限制
  // （031 起按 picked 账号所属渠道取，buddy 与商汤可以分别配；进排队分支时刷新）。
  let queueTimeoutMs = 30_000
  let queuedRetries = 0
  let queuedWaitedMs = 0
  let queuedExhausted = false
  let waitBeforeNextAttempt = 0
  // 034：14003 容量紧张原地重试用尽；疑似渠道级错误触发自动暂停后的响应时刻与渠道。
  let capacityExhausted = false
  let channelPausedUntil = 0
  let channelPaused = ''
  const suspectCounts = new Map()
  const capacityDelays = capacityRetryDelaysOf(settings)
  let binding = affinity !== null && sessionKey !== null ? affinity.get(sessionKey) : null
  let overLimitAvoidId = null
  if (binding !== null && affinity.isOverLimit(binding)) {
    overLimitAvoidId = binding.accountId
    affinity.unbind(sessionKey)
    binding = null
  }
  for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
    if (waitBeforeNextAttempt > 0) {
      if (signal?.aborted) {
        trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
        return
      }
      await sleepAbortable(waitBeforeNextAttempt, signal)
      waitBeforeNextAttempt = 0
    }
    // ⚠️ 必须用 pickForModel 而不是 pick。
    //
    // pick(model, tried) 是全局混排，会让商汤的模型落到 CodeBuddy 账号上
    // （模型 ID 跨渠道不通用，上游必然报 "service info not found"）。
    // pickForModel 先按模型目录定渠道，再在渠道内选号。
    const pickOpts = { signal }
    if (affinity !== null && sessionKey !== null) {
      pickOpts.sessionAffinity = {
        preferredAccountId: binding !== null && !tried.has(binding.accountId) ? binding.accountId : null,
        avoidAccountId: overLimitAvoidId,
        activeAccountCounts: affinity.activeAccountCounts(null, Date.now(), sessionKey),
      }
    }
    const picked = await pool.pickForModel(
      model,
      tried,
      channelsForModel.length > 0 ? channelsForModel : null,
      pickOpts,
    )
    if (picked === null) {
      // 036：等号期间客户端断开（pickForModel 见 signal.aborted 直接返回 null）→ client_aborted，不是 502。
      if (isClientAbort(signal, null)) {
        trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
        return
      }
      if (pickOpts.capacityTimedOut === true) capacityTimedOut = true
      break
    }
    tried.add(picked.account.id)
    lastProvider = String(picked.account.provider ?? 'buddy')
    lastAccount = picked.account.nickname

    // 按这个账号实际归属的渠道发请求。
    // 之前这里硬编码走 buddy，导致商汤账号会用 CodeBuddy 的协议去调——
    // 必然失败，且错误信息看不出原因。
    const accountProviderId = String(picked.account.provider ?? 'buddy')
    if (!hasProvider(accountProviderId)) {
      lastError = new Error(`账号 ${picked.account.nickname} 的渠道 ${accountProviderId} 未注册`)
      tried.add(picked.account.id)
      pool.release(picked.account.id)
      continue
    }
    const accountProvider = getProvider(accountProviderId)
    if (affinity !== null && sessionKey !== null) {
      affinity.reserve(sessionKey, {
        tenantId: tenant.id,
        routeTarget: model,
        provider: accountProviderId,
        model,
        accountId: picked.account.id,
      })
    }
    // 调用方没指定推理档位时默认按中档下发（见 reasoning.js）。
    const catalogEntry = modelCatalog.find(m =>
      String(m.id) === String(model) && String(m.provider ?? 'buddy') === accountProviderId)
    const wireBody = withDefaultReasoning(body, catalogEntry)

    try {
      // 034：14003 容量紧张——同一账号原地短暂等待后重试，不换号、不动账号状态。
      let response
      for (let capacityAttempt = 0; ; capacityAttempt += 1) {
        try {
          response = await accountProvider.chat(picked.credential, wireBody, {
            signal,
            timeoutMs: settings.upstreamTimeoutMs,
          })
          break
        } catch (capacityError) {
          const delay = capacityDelays[capacityAttempt]
          if (capacityError?.kind !== 'capacity' || delay === undefined || signal?.aborted === true) {
            throw capacityError
          }
          log(`[chat] 账号 ${picked.account.nickname} 上游容量紧张（14003），等待 ${delay}ms 后重试（第 ${capacityAttempt + 1} 次）`)
          if (delay > 0) await sleepAbortable(delay, signal)
        }
      }
      // ⚠️ 先把响应交给下游，成功再记成功。
      // 反过来（旧实现）会在磁盘写失败时把「上游已生成且已计费」的请求报成
      // 502，下游据此重试 → 再烧一次额度；而且 relay 从未执行，上游响应体
      // 既不消费也不取消，连接悬空。
      // 上游已接受本次请求：先落粘性绑定，再开始向下游输出（否则客户端收到
      // 响应后立刻发下一轮时，可能早于响应结束后的 bind 执行）。真实消耗在
      // relay 结束后补记，不重复计请求轮数。
      if (affinity !== null && sessionKey !== null) {
        affinity.bind(sessionKey, {
          provider: accountProviderId,
          model,
          accountId: picked.account.id,
          creditDelta: 0,
          tenantId: tenant.id,
          routeTarget: model,
        })
      }
      let outcome
      try {
        outcome = await relayFn(response, res, wantsStream, model, {
          startedAt,
          // 036：客户端断开（res close）要让 relay 知道，才能记 client_aborted 而不是 502。
          signal,
          ...(accountProviderId === 'raccoon' ? {
            firstTokenTimeoutMs: settings.raccoonFirstTokenTimeoutMs,
            chunkTimeoutMs: settings.raccoonChunkTimeoutMs,
          } : {}),
        })
      } catch (error) {
        if (affinity !== null && sessionKey !== null) affinity.unbind(sessionKey)
        throw error
      }
      await pool
        .reportSuccess(picked.account.id, model)
        .catch(error => log(`[chat] 记成功失败（不影响本次响应）：${error?.message ?? error}`))
      // 031：把这次真实消耗记进槽位的 spent（buddy 的 SSE 带 usage.credit）。
      pool.noteSpend(picked.account.id, outcome.credit ?? 0)
      if (affinity !== null && sessionKey !== null) {
        if (outcome.ok === true) affinity.addSpend(sessionKey, outcome.credit ?? 0)
        else if (outcome.clientAborted !== true) affinity.unbind(sessionKey)
      }
      log(`[chat] model=${model} account=${picked.account.nickname} stream=${wantsStream}`)
      // 036：客户端主动断开记 client_aborted：ok=1（不算失败）、status 499，
      // 与「上游失败」区分开，避免 502 upstream_error 污染账本与排查。
      const clientAborted = outcome.clientAborted === true
      track({
        ok: outcome.ok === true,
        status: clientAborted ? 499 : 200,
        account: picked.account.nickname,
        provider: accountProviderId,
        promptTokens: outcome.promptTokens ?? 0,
        completionTokens: outcome.completionTokens ?? 0,
        cacheHitTokens: outcome.cacheHitTokens ?? 0,
        credit: outcome.credit ?? 0,
        errorKind: clientAborted ? 'client_aborted' : (outcome.ok === true ? null : (outcome.errorKind ?? 'stream_interrupted')),
        errorCode: clientAborted ? 'client_aborted' : (outcome.ok === true ? null : (outcome.errorKind ?? 'stream_interrupted')),
        errorMessage: clientAborted ? (outcome.errorMessage ?? null) : (outcome.ok === true ? null : (outcome.errorMessage ?? null)),
        quotaModel: outcome.quotaModel ?? null,
        quotaPercent: outcome.quotaPercent ?? null,
        quotaResetAt: outcome.quotaResetAt ?? null,
        ttftMs: outcome.ttftMs ?? null,
        reasoning: effectiveReasoning(accountProvider, wireBody),
      })
      return
    } catch (error) {
      // 036：客户端在「上游返回响应头之前」断开（provider.chat 的 fetch 被 abort，
      // 抛出裸 AbortError）——同样记 client_aborted，不进 classifyHighRisk、不写 502。
      if (isClientAbort(signal, error)) {
        trackClientAborted({
          provider: String(picked.account.provider ?? 'buddy'),
          account: picked.account.nickname,
          errorMessage: error?.message ?? '客户端已断开',
        })
        return
      }
      lastError = error
      // 各渠道的错误类型不同（buddy 的 UpstreamError / raccoon 的 RaccoonError），
      // ── 高危错误：先判断要不要熔断整条渠道 ──────────────
      //
      // 有些错误不是「这个号不行」，而是「这个渠道的协议特征被识破了」。
      // 这时候换号继续试只会让更多号被封（实测商汤 200109 就是这样）。
      // 所以先看是不是渠道级问题：是的话整条渠道停下来，等人处理。
      // raccoon 的 200108/200109 等风控：027 起首个受限即止损——账号记 restricted 冷却，
      // 暂停整条 raccoon 渠道 30 分钟，本次请求不再换号；其它渠道仍冷却该账号并换号重试。
      if (error?.kind === 'restricted') {
        const channelId = String(picked.account.provider ?? 'buddy')
        // 036：200114 = 账号级永久限制（实测商汤 403「当前请求无权访问模型服务」）：
        // 直接停用该号 + 整条渠道永久熔断（until=0），本次请求不再换号；恢复需管理台手动
        // 「启用」该号并「解除熔断」。不走 reportRestricted、不进 034 守卫。
        if (Number(error?.code) === 200114) {
          await pool.disableRestricted(picked.account.id, { errorCode: 200114, reason: error?.message ?? '' }).catch(() => null)
          if (channelStore !== null) {
            await channelStore.trip(channelId, {
              reason: '账号级永久限制（200114：当前请求无权访问模型服务），该号已停用',
              errorCode: 200114,
              sample: String(error?.rawBody ?? error?.message ?? '').slice(0, 500),
            }).catch(tripError => {
              log(`[breaker] 写熔断状态失败：${tripError?.message ?? tripError}`)
            })
            await pool.refreshTripped().catch(() => null)
            log(`[breaker] 渠道 ${channelId} 已永久熔断（200114，账号 ${picked.account.nickname} 已停用）`)
            const settingsForNotify = await config.load().catch(() => ({}))
            void notifyWebhook(settingsForNotify.wecomWebhookUrl, {
              title: `渠道熔断：${channelId}`,
              lines: [
                '**原因**：账号级永久限制（200114：当前请求无权访问模型服务）',
                `**错误码**：200114`,
                `**影响**：账号 ${picked.account.nickname} 已停用，渠道 ${channelId} 全部账号停止使用`,
                '**处理**：确认上游状态后到管理台手动启用账号并解除熔断',
              ],
            })
          }
          const summary = { reason: 'account_restricted', resetAt: null, count: 0, provider: channelId, errorCode: 200114 }
          track({
            ok: false,
            status: 429,
            errorKind: 'rate_limited',
            provider: channelId,
            account: picked.account.nickname,
            errorCode: 'account_restricted',
            errorMessage: unavailableMessage(model, summary),
          })
          unavailable(res, model, summary)
          return
        }
        await pool.reportRestricted(picked.account.id, {
          errorCode: Number(error?.code ?? 200109),
          reason: error?.message ?? '',
        }).catch(() => null)
        if (capabilitiesOf(channelId).channelPauseOnRestricted) {
          // 027：商汤首个 200109/200108 立即止损——暂停整条渠道、本次不换号。
          restrictedChannel = channelId
          const pausedUntil = await pauseChannelOnRestricted(ctx, channelId, error).catch(() => 0)
          const accountState = (await store.read().catch(() => null))?.accounts
            ?.find(entry => entry.id === picked.account.id)
          restrictedBlockUntil = pausedUntil > 0
            ? pausedUntil
            : Number(accountState?.restrictedUntil ?? Date.now())
          log(`[chat] 账号 ${picked.account.nickname} 风控受限，${channelId} 暂停至 ${new Date(restrictedBlockUntil).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}，本次不换号`)
          break
        }
        // 034：非暂停型渠道的受限（buddy 11140）也计入疑似渠道级错误：
        // 第 1 个号再试 1 个号；第 2 个号同样受限 → 自动暂停整条渠道。
        const verdict = await observeSuspect(ctx, suspectCounts, {
          channelId,
          error,
          account: picked.account.nickname,
        })
        if (verdict.action === 'retry') continue
        if (verdict.action === 'paused' && verdict.until > 0) {
          channelPaused = channelId
          channelPausedUntil = verdict.until
        }
        break
      }

      // 034：14003 容量紧张原地重试用尽 → 不换号、不写账号状态，直接 429 + Retry-After: 10。
      if (error?.kind === 'capacity') {
        capacityExhausted = true
        log(`[chat] 账号 ${picked.account.nickname} 上游容量紧张（14003），原地重试用尽`)
        break
      }

      // 041：适配器已判定为「滚动窗口软限流」（SensenovaError.softRate）时，不能走
      // classifyHighRisk 的「429 无重置时间 → 渠道级永久熔断」兜底——那条规则是给
      // 「说不清多久的硬限制」用的，软限流交给下面的 rate_limited 分支做组级冷却。
      const risk = error?.softRate === true
        ? { highRisk: false, reason: '', code: Number(error?.code ?? 0) }
        : classifyHighRisk(Number(error?.status ?? 0), String(error?.rawBody ?? error?.message ?? ''))
      if (risk.highRisk && channelStore !== null) {
        const channelId = String(picked.account.provider ?? 'buddy')
        await channelStore.trip(channelId, {
          reason: risk.reason,
          errorCode: risk.code,
          sample: String(error?.rawBody ?? error?.message ?? '').slice(0, 500),
        }).catch(tripError => {
          log(`[breaker] 写熔断状态失败：${tripError?.message ?? tripError}`)
        })
        await pool.refreshTripped().catch(() => null)

        log(`[breaker] 渠道 ${channelId} 已熔断：${risk.reason}`)

        // 推企业微信（未配置则静默跳过）
        const settingsForNotify = await config.load().catch(() => ({}))
        void notifyWebhook(settingsForNotify.wecomWebhookUrl, {
          title: `渠道熔断：${channelId}`,
          lines: [
            `**原因**：${risk.reason.slice(0, 200)}`,
            `**错误码**：${risk.code || '(无)'}`,
            `**影响**：该渠道全部账号已停止使用`,
            `**处理**：确认上游状态后到管理台手动解除`,
          ],
        })

        track({
          ok: false,
          status: 502,
          account: picked.account.nickname,
          provider: channelId,
          errorKind: 'channel_tripped',
          ...errorFieldsOf(error),
        })
        openAiError(res, 502, 'channel_tripped',
          `渠道 ${channelId} 触发高危错误已停止使用：${risk.reason.slice(0, 200)}`)
        return
      }

      // 019：排队不算失败，释放账号等待一会儿再试（不占 maxRetries）。
      if (error?.kind === 'queued') {
        queueTimeoutMs = (await pool.queueTimeoutMsFor?.(picked.account.provider)) || 30_000
        const waitMs = Math.max(0, Math.min(Number(error.retryAfterMs) || 0, QUEUE_MAX_DELAY_MS))
        if (queuedRetries < 3 && queuedWaitedMs + waitMs <= queueTimeoutMs && signal?.aborted !== true) {
          queuedRetries += 1
          queuedWaitedMs += waitMs
          waitBeforeNextAttempt = waitMs
          tried.delete(picked.account.id)
          attempt -= 1
          log(`[chat] 上游排队，等待 ${waitMs}ms 后重试（第 ${queuedRetries} 次）`)
          continue
        }
        queuedExhausted = true
        lastError = error
        break
      }

      // 不能只认一种。统一看 retryable 这个契约字段。
      if (error?.retryable !== true) {
        // 这一行是「502 查不出原因」的根因：以前不可重试的错误直接 break，
        // 上游的 kind/code/status/message 既没进日志也没进库。
        log(
          `[chat] 上游不可重试错误，停止换号：kind=${error?.kind ?? 'unknown'} ` +
          `code=${error?.code ?? '-'} status=${error?.status ?? '-'} ` +
          `account=${picked.account.nickname} model=${model} ` +
          `${String(error?.message ?? '').slice(0, 200)}`,
        )
        break
      }
      if (error.kind === 'rate_limited') {
        let resetAtMs = error.resetAtMs
        if (error?.modelRateLimited === true) {
          const configured = Number(settings.raccoonModelRateLimitMs)
          if (Number.isFinite(configured) && configured > 0) resetAtMs = Date.now() + configured
        }
        await pool.reportLimited(picked.account.id, model, resetAtMs, error.status ?? null, error.quota === true)
        // 038：组级限流（同账号多 key 共享 RPS/额度）——冷却写到同组所有 key。
        if (error?.scope === 'group') {
          await pool.reportGroupLimited(
            picked.account.id,
            error?.accountRateLimited === true ? '' : model,
            resetAtMs,
            error.status ?? null,
            error.quota === true,
          ).catch(() => null)
        }
        log(`[chat] 账号 ${picked.account.nickname} 对 ${model} 限流，换号重试`)
        continue
      }
      if (error.kind === 'auth') {
        // 只有 401（token 真失效）才累计「需重新登录」。
        await pool.reportAuthFailure(picked.account.id, error.message)
        log(`[chat] 账号 ${picked.account.nickname} 鉴权失败，换号重试`)
        continue
      }
      // 034：疑似渠道级错误（403 / 5xx / 网络层）——最多再试 1 个号，第 2 个号同类 → 暂停渠道。
      {
        const channelId = String(picked.account.provider ?? 'buddy')
        const verdict = await observeSuspect(ctx, suspectCounts, {
          channelId,
          error,
          account: picked.account.nickname,
        })
        if (verdict.action === 'paused' && verdict.until > 0) {
          channelPaused = channelId
          channelPausedUntil = verdict.until
          break
        }
        if (verdict.action === 'paused' || verdict.action === 'break') break
      }
      log(`[chat] 上游 ${error.kind} 错误，换号重试：${error.message}`)
    } finally {
      pool.release(picked.account.id)
      if (affinity !== null && sessionKey !== null) affinity.release(sessionKey)
    }
  }

  // 036：循环因客户端断开而退出（比如排队等待中 abort）→ 统一记 client_aborted，不落失败出口。
  if (isClientAbort(signal, null)) {
    trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
    return
  }

  if (capacityExhausted) {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: 'upstream_capacity',
      errorMessage: `模型 ${model} 上游容量紧张（14003），请 10 秒后重试`,
    })
    capacityTight(res, model)
    return
  }

  if (channelPausedUntil > 0) {
    const state = await store.read().catch(() => null)
    const pausedCount = (state?.accounts ?? []).filter(a => a.enabled !== false && String(a.provider ?? 'buddy') === channelPaused).length
    const summary = {
      reason: 'channel_tripped',
      resetAt: channelPausedUntil,
      count: pausedCount,
      provider: channelPaused,
    }
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: channelPaused,
      account: lastAccount ?? undefined,
      errorCode: 'channel_tripped',
      errorMessage: unavailableMessage(model, summary),
    })
    unavailable(res, model, summary)
    return
  }

  if (capacityTimedOut) {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: 'queue_timeout',
      errorMessage: `排队 ${queueTimeoutMs}ms 未取到空闲账号（全部账号在并发上限上）`,
    })
    capacityLimited(res, settings, model)
    return
  }

  if (restrictedBlockUntil > 0) {
    const state = await store.read().catch(() => null)
    const pausedChannel = restrictedChannel || 'raccoon'
    const pausedCount = (state?.accounts ?? []).filter(a => a.enabled !== false && String(a.provider ?? 'buddy') === pausedChannel).length
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: pausedChannel,
      account: lastAccount ?? undefined,
      errorCode: 'account_restricted',
      errorMessage: `${pausedChannel} 账号被上游风控受限，渠道暂停至 ${new Date(restrictedBlockUntil).toISOString()}`,
    })
    unavailable(res, model, {
      reason: 'account_restricted',
      resetAt: restrictedBlockUntil,
      count: pausedCount,
      provider: pausedChannel,
    })
    return
  }

  if (queuedExhausted) {
    track({
      ok: false,
      status: 429,
      errorKind: 'queued',
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      ...errorFieldsOf(lastError),
    })
    queuedExhaustedResponse(res, model, lastError)
    return
  }

  // 走到这里说明一个成功的都没有。优先给「全限流」这个最有解释力的答案。
  const limited = await pool.allLimitedFor(model)
  if (limited !== null && limited.empty) {
    track({ ok: false, status: 503, errorKind: 'no_account', errorCode: 'no_account' })
    openAiError(res, 503, 'no_account', '没有任何启用中的账号，请到管理台添加或启用账号')
    return
  }
  if (limited !== null) {
    // 024：区分熔断 / 风控受限 / 模型限流 / 节流 / 重新登录冷却，给 429 + reason + reset_at。
    const summary = await pool.unavailableSummary(model, channelsForModel).catch(() => null)
    if (summary !== null && summary.reason !== 'no_account') {
      track({
        ok: false,
        status: 429,
        errorKind: 'rate_limited',
        provider: summary.provider ?? lastProvider ?? undefined,
        account: lastAccount ?? undefined,
        errorCode: summary.reason,
        errorMessage: unavailableMessage(model, summary),
      })
      unavailable(res, model, summary)
      return
    }
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: 'rate_limited',
      errorMessage: rateLimitedMessage(model, limited),
    })
    rateLimited(res, model, limited)
    return
  }

  // 无法确认真的是「全部限流」（可能是重试次数少于账号数，或账号都在冷却）。
  // 这种情况仍按 429 + rate_limit_error 回，并尽量给出解禁时间——调用方
  // 需要知道「等一会儿再来」而不是「服务坏了」。
  // 024：本轮一个号都没尝试到（渠道熔断/全部受限/全部节流）时，lastError 为 null，
  // 以前会落到 502 upstream_error；现在先看 unavailableSummary 给出 429 + reset_at。
  if (lastError === null) {
    const summary = await pool.unavailableSummary(model, channelsForModel).catch(() => null)
    if (summary !== null) {
      // 包括该模型所属渠道当前没有启用账号（no_account）：429 + reason，而不是 502。
      track({
        ok: false,
        status: 429,
        errorKind: 'rate_limited',
        provider: summary.provider ?? undefined,
        account: lastAccount ?? undefined,
        errorCode: summary.reason,
        errorMessage: unavailableMessage(model, summary),
      })
      unavailable(res, model, summary)
      return
    }
  }

  // 各渠道错误类不同（UpstreamError / RaccoonError / CodeartsError），只按契约字段判断。
  if (lastError?.kind === 'rate_limited') {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: lastError.code ?? 'rate_limited',
      errorMessage: lastError.message ?? null,
    })
    rateLimited(res, model, await pool.limitedSummary(model))
    return
  }

  const status = lastError?.status === 429 ? 429 : 502
  const errorKind = lastError?.kind === 'template_blocked' ? 'template_blocked' : 'upstream_error'
  track({
    ok: false,
    status,
    errorKind,
    provider: lastProvider ?? undefined,
    account: lastAccount ?? undefined,
    ...errorFieldsOf(lastError),
  })
  openAiError(
    res,
    status,
    errorKind,
    lastError?.message ?? '上游没有返回可用响应',
  )
}
