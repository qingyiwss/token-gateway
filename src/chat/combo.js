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
import { comboNameOf, planComboAttempts, pickWeighted } from '../combo.js'
import { getProvider, hasProvider } from '../providers/registry.js'
import { QUEUE_MAX_DELAY_MS } from '../providers/raccoon.js'
import { checkModelAllowed } from '../tenant.js'
import { capabilitiesOf } from '../settings/channel-capabilities.js'
import { notifyWebhook } from '../breaker.js'
import { isClientAbort, openAiError, sleepAbortable } from '../shared/http.js'
import { relay } from './relay.js'
import { withDefaultReasoning, effectiveReasoning, displayReasoningEffort } from './reasoning.js'
import { createSessionTracker } from './session-lifecycle.js'
import { memberKeyOf } from '../session-affinity.js'
import {
  capacityRetryDelaysOf,
  observeSuspect,
} from './channel-guard.js'

/**
 * 044：同一会话的成员排序使用稳定随机种子，避免并发首轮各自 Math.random
 * 选出不同主成员；不同会话仍按权重均匀分布。
 */
function sessionRandom(seed) {
  if (typeof seed !== 'string' || seed === '') return Math.random
  let state = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i)
    state = Math.imul(state, 16777619)
  }
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 044/046：按「免费且有可用账号 → 最快过期渠道 → 活跃会话占用少 → 同档按权重」对成员排序（同步读缓存）。
 */
function orderMembersByPriority(members, catalog, pool, options = {}) {
  const { activeCounts = null, now = Date.now(), random = Math.random } = options
  const catalogEntries = Array.isArray(catalog) ? catalog : []
  const rows = members.map(member => {
    const entry = catalogEntries.find(item =>
      String(item?.id ?? '') === member.model && String(item?.provider ?? '') === member.provider)
    const free = entry?.free === true
    const usable = pool?.hasUsableAccount?.(member.provider, member.model, now) === true
    const expireAt = typeof pool?.earliestExpireAt === 'function'
      ? pool.earliestExpireAt(member.provider, member.model, now)
      : Infinity
    return {
      member,
      freeRank: free && usable ? 0 : 1,
      expireAt: usable && Number.isFinite(expireAt) ? expireAt : Infinity,
      active: Number(activeCounts?.get?.(memberKeyOf(member.provider, member.model)) ?? 0),
    }
  })
  rows.sort((a, b) => a.freeRank - b.freeRank || a.expireAt - b.expireAt || a.active - b.active)
  const ordered = []
  for (let i = 0; i < rows.length;) {
    let j = i + 1
    while (j < rows.length
      && rows[j].freeRank === rows[i].freeRank
      && rows[j].expireAt === rows[i].expireAt
      && rows[j].active === rows[i].active) j += 1
    const group = rows.slice(i, j).map(row => row.member)
    while (group.length > 0) {
      const chosen = pickWeighted(group, random)
      ordered.push({ provider: chosen.provider, model: chosen.model })
      group.splice(group.indexOf(chosen), 1)
    }
    i = j
  }
  return ordered
}

/**
 * 044：新会话的主通道排序（同步读缓存，不发网络请求）。
 * 免费且渠道内有可用账号 → 最快过期渠道 → 活跃会话占用少 → 同档按权重。
 * 老会话不走这里（它们由绑定直接排前）。
 */
export function orderPrimaryMembers(combo, catalog, pool, options = {}) {
  const members = (Array.isArray(combo?.members) ? combo.members : []).filter(m =>
    m !== null && typeof m === 'object' && m.enabled !== false
    && m.fallbackOnly !== true
    && typeof m.provider === 'string' && m.provider !== ''
    && typeof m.model === 'string' && m.model !== '')
  return orderMembersByPriority(members, catalog, pool, options)
}

/**
 * 046：兜底通道（fallbackOnly: true）同样按最快过期 → 活跃占用少 → 权重排序。
 */
export function orderBackupMembers(combo, catalog, pool, options = {}) {
  const members = (Array.isArray(combo?.members) ? combo.members : []).filter(m =>
    m !== null && typeof m === 'object' && m.enabled !== false
    && m.fallbackOnly === true
    && typeof m.provider === 'string' && m.provider !== ''
    && typeof m.model === 'string' && m.model !== '')
  return orderMembersByPriority(members, catalog, pool, options)
}
import {
  capacityLimited,
  capacityTight,
  errorFieldsOf,
  queuedExhausted as queuedExhaustedResponse,
  unavailable,
  unavailableMessage,
} from './errors.js'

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
  log(`[breaker] 渠道 ${id} 全部账号受限，自动暂停至 ${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`)
  const settingsForNotify = await config.load().catch(() => ({}))
  void notifyWebhook(settingsForNotify.wecomWebhookUrl, {
    title: `渠道自动暂停：${id}`,
    lines: [
      `**原因**：全部账号在 10 分钟内被上游风控受限`,
      `**错误码**：${Number(error?.code ?? 0) || '(无)'}`,
      `**暂停至**：${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（到期自动恢复）`,
    ],
  })
}

/**
 * 027：raccoon 首个风控受限即暂停整条渠道 `raccoonRestrictedPauseMs`（默认 30 分钟，0 = 关闭），
 * 并向企业微信推送一条告警。返回暂停截止时刻（毫秒），未暂停时返回 0。
 * 其它渠道保持 maybePauseChannelForBurst 旧行为，不经过这里。
 */
export async function pauseChannelOnRestricted(ctx, channelId, error) {
  const { pool, channelStore, config, log } = ctx
  if (channelStore === null) return 0
  const id = String(channelId)
  const settings = await config.load().catch(() => ({}))
  const pauseMs = Number(settings?.raccoonRestrictedPauseMs)
  if (!Number.isFinite(pauseMs) || pauseMs <= 0) {
    // 暂停关闭时仍按 R2 推送告警，但本次请求退回按账号 restrictedUntil 报 429。
    void notifyWebhook(settings.wecomWebhookUrl, {
      title: `渠道账号风控受限：${id}`,
      lines: [
        `**原因**：账号被上游风控受限（本次不换号；渠道自动暂停已关闭）`,
        `**错误码**：${Number(error?.code ?? 0) || '(无)'}`,
      ],
    })
    return 0
  }
  const now = Date.now()
  let until = now + pauseMs
  // 已有更长的自动暂停时不缩短；人工永久熔断（until=0）不被自动暂停覆盖。
  const before = typeof channelStore.read === 'function'
    ? await channelStore.read().catch(() => null)
    : null
  const existing = before?.channels?.[id]
  if (existing?.disabled === true) {
    const existingUntil = Number(existing.until ?? 0)
    if (existingUntil === 0) return 0
    if (existingUntil > until) until = existingUntil
  }
  try {
    await channelStore.trip(id, {
      reason: '渠道账号被上游风控受限，首个即自动暂停',
      errorCode: Number(error?.code ?? 0),
      sample: String(error?.rawBody ?? error?.message ?? '').slice(0, 500),
      until,
    })
  } catch (tripError) {
    // 027：写暂停状态失败时不能谎称已暂停——返回 0，让调用方退回按账号 restrictedUntil 报 429。
    log(`[breaker] 写自动暂停状态失败：${tripError?.message ?? tripError}`)
    return 0
  }
  await pool.refreshTripped().catch(() => null)
  log(`[breaker] 渠道 ${id} 风控受限，自动暂停至 ${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`)
  void notifyWebhook(settings.wecomWebhookUrl, {
    title: `渠道自动暂停：${id}`,
    lines: [
      `**原因**：账号被上游风控受限（首个即暂停，不再换号）`,
      `**错误码**：${Number(error?.code ?? 0) || '(无)'}`,
      `**暂停至**：${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（到期自动恢复）`,
    ],
  })
  return until
}

export async function handleComboChat(ctx, req, res, body, tenant, chatCtx) {
  const { model, clientName, requestId, startedAt, track, wantsStream, signal, settings, relay: relayFn = relay, affinity = null, sessionKey = null } = chatCtx
  const { pool, comboStore, channelStore, config, log, models, store } = ctx
  const name = comboNameOf(model)
  // 036：客户端主动断开（任何阶段）统一记 client_aborted：ok=1、status=499，不算上游失败。
  const trackClientAborted = (fields = {}) => track({
    ...fields,
    ok: true,
    status: 499,
    errorKind: 'client_aborted',
    errorCode: 'client_aborted',
    errorMessage: String(fields.errorMessage ?? '客户端已断开').slice(0, 300),
  })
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

  const catalog = await models?.listModels?.().catch(() => []) ?? []
  // 044：频控之外的会话粘性。老会话把绑定成员排最前；新会话按
  // 免费可用 → 最快过期 → 活跃占用少 → 权重排序主通道。
  const tracker = createSessionTracker(affinity, { sessionKey, tenantId: tenant.id, routeTarget: model })
  const orderRandom = sessionRandom(`${sessionKey ?? ''}:primary-order`)
  const planRandom = sessionRandom(`${sessionKey ?? ''}:combo-plan`)
  const currentBinding = () => affinity?.preferredTarget?.(sessionKey) ?? tracker?.binding ?? null
  const buildPlan = (binding) => {
    const now = Date.now()
    const activeCounts = affinity !== null
      ? affinity.activeMemberCounts(name, now, sessionKey)
      : null
    const planOptions = {
      backupOrder: orderBackupMembers(combo, catalog, pool, {
        activeCounts,
        now,
        random: orderRandom,
      }),
    }
    if (binding === null) {
      planOptions.primaryOrder = orderPrimaryMembers(combo, catalog, pool, {
        activeCounts,
        now,
        random: orderRandom,
      })
    }
    const built = planComboAttempts(combo, planRandom, planOptions)
    if (binding !== null) {
      const boundIndex = built.findIndex(step => step.provider === binding.provider && step.model === binding.model)
      if (boundIndex > 0) {
        const [boundStep] = built.splice(boundIndex, 1)
        built.unshift(boundStep)
      }
    }
    return built
  }
  let plan
  if (affinity !== null && sessionKey !== null) {
    // 044：Combo 新会话排序只读缓存；先异步预热渠道设置/账号快照，排序本身仍同步。
    const providers = [...new Set((combo.members ?? []).map(m => String(m.provider ?? '')))]
    await pool.prepareExpiryCache?.(providers).catch(() => null)
    const claim = () => {
      const current = currentBinding()
      const enabledMembers = (combo.members ?? [])
        .filter(m => m?.enabled !== false)
        .map(m => `${m.provider}/${m.model}/${m.weight}/${m.fallbackOnly === true}`)
        .sort()
        .join('|')
      return affinity.claimPlan(
        sessionKey,
        `${current?.provider ?? ''}/${current?.model ?? ''}|${enabledMembers}`,
        () => buildPlan(current),
      )
    }
    plan = claim()
    if (plan.length === 0) plan = buildPlan(currentBinding())
  } else {
    plan = buildPlan(currentBinding())
  }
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
  // 024：最后一次尝试的真实渠道/账号，供失败出口 track 使用（不再默认 buddy / -）。
  let lastProvider = null
  let lastAccount = null
  // 027：首个风控受限——本次请求整个停止，不再尝试后续成员/账号（是否连渠道一起暂停由能力表决定）。
  let restrictedStop = false
  let restrictedBlockUntil = 0
  /** 触发整渠道暂停的渠道 id，失败出口按它回报（不再写死 raccoon）。 */
  let pausedChannel = ''
  // 034：14003 容量紧张原地重试用尽；疑似渠道级错误（按 渠道:类别 计数，跨成员共享）。
  let capacityExhausted = false
  const suspectCounts = new Map()
  const capacityDelays = capacityRetryDelaysOf(settings)

  for (const step of plan) {
    if (restrictedStop) break
    if (signal?.aborted) {
      trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
      return
    }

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
    // 031：排队预算按成员渠道取（此前写死读 raccoonQueueTimeoutMs，buddy 成员会用商汤的预算）。
    const comboQueueTimeoutMs = (await pool.queueTimeoutMsFor?.(step.provider)) || 30_000
    let comboQueuedRetries = 0
    let comboQueuedWaitedMs = 0
    let comboWaitBeforeNext = 0
    let comboQueuedExhausted = false

    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      if (signal?.aborted) {
        trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
        return
      }
      if (comboWaitBeforeNext > 0) {
        if (signal?.aborted) {
          trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
          return
        }
        await sleepAbortable(comboWaitBeforeNext, signal)
        comboWaitBeforeNext = 0
      }

      const pickOpts = { signal }
      if (tracker !== null) {
        pickOpts.sessionAffinity = tracker.pickOptions({
          tried,
          provider: step.provider,
        })
      }
      const picked = await pool.pick(step.model, tried, step.provider, pickOpts)
      if (picked === null) {
        // 036：等号期间客户端断开 → client_aborted，不是 502。
        if (isClientAbort(signal, null)) {
          trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
          return
        }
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
      if (tracker !== null) tracker.adopt(picked)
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
        // 034：14003 容量紧张——同一账号原地短暂等待后重试，不换号、不动账号状态。
        let response
        for (let capacityAttempt = 0; ; capacityAttempt += 1) {
          try {
            response = await provider.chat(picked.credential, memberBody, {
              signal,
              timeoutMs: settings.upstreamTimeoutMs,
            })
            break
          } catch (capacityError) {
            const delay = capacityDelays[capacityAttempt]
            if (capacityError?.kind !== 'capacity' || delay === undefined || signal?.aborted === true) {
              throw capacityError
            }
            log(`[combo] ${name} 账号 ${picked.account.nickname} 上游容量紧张（14003），等待 ${delay}ms 后重试（第 ${capacityAttempt + 1} 次）`)
            if (delay > 0) await sleepAbortable(delay, signal)
          }
        }
        // 上游已接受请求：在向下游输出前先落粘性绑定，避免客户端收到响应后
        // 立刻发下一轮时早于 bind。真实消耗结束后补记。
        if (tracker !== null) {
          tracker.bind({ provider: step.provider, model: step.model, accountId: picked.account.id })
        }
        let outcome
        try {
          outcome = await relayFn(response, res, wantsStream, step.model, {
            startedAt,
            // 036：客户端断开时 relay 记 client_aborted，不再写 502 upstream_error。
            signal,
            reasoningEffort: displayReasoningEffort(provider, memberBody),
            ...(step.provider === 'raccoon' ? {
              firstTokenTimeoutMs: settings.raccoonFirstTokenTimeoutMs,
              chunkTimeoutMs: settings.raccoonChunkTimeoutMs,
            } : {}),
          })
        } catch (error) {
          if (tracker !== null) tracker.abandon()
          throw error
        }
        await pool.reportSuccess(picked.account.id, step.model).catch(() => null)

        // 031：把这次真实消耗记进槽位的 spent（buddy 的 SSE 带 usage.credit）。
        pool.noteSpend(picked.account.id, outcome.credit ?? 0)
        if (tracker !== null) {
          if (outcome.ok === true) {
            const totalTokens = (Number(outcome.promptTokens ?? 0) || 0) + (Number(outcome.completionTokens ?? 0) || 0)
            tracker.succeed(outcome.credit ?? 0, totalTokens)
          }
          else if (outcome.clientAborted !== true) tracker.abandon()
        }
        log(`[combo] ${name} -> ${step.provider}/${step.model} account=${picked.account.nickname}`)
        // 036：客户端主动断开记 client_aborted（ok=1、status 499），不算上游失败。
        const clientAborted = outcome.clientAborted === true
        track({
          ok: outcome.ok === true,
          status: clientAborted ? 499 : 200,
          account: picked.account.nickname,
          provider: step.provider,          // 记真实渠道
          model: step.model,                // 记真实模型，不是 combo 名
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
          reasoning: effectiveReasoning(provider, memberBody),
        })
        pool.release(picked.account.id)
        if (tracker !== null) tracker.finish()
        return
      } catch (error) {
        pool.release(picked.account.id)
        if (tracker !== null) tracker.finish()
        // 036：客户端在上游返回响应头之前断开（provider.chat 的 fetch 被 abort，抛裸 AbortError）
        // → client_aborted，不进 restricted / observeSuspect / classifyHighRisk。
        if (isClientAbort(signal, error)) {
          trackClientAborted({
            provider: step.provider,
            model: step.model,
            account: picked.account.nickname,
            errorMessage: error?.message ?? '客户端已断开',
          })
          return
        }
        lastError = error
        attempted.push(`${step.provider}/${step.model}@${picked.account.nickname}(${error?.kind ?? 'error'})`)
        log(`[combo] ${name} ${step.provider}/${step.model} 账号 ${picked.account.nickname} 失败：${error?.kind ?? 'error'} ${String(error?.message ?? '').slice(0, 80)}`)

        // 账号级风控受限：账号冷却而非整渠道永久熔断；只有全渠道账号都在 10 分钟内
        // 陆续受限，才自动暂停该渠道 1 小时（到期自动恢复）。
        if (error?.kind === 'restricted') {
          const restrictedChannel = String(picked.account.provider ?? 'buddy')
          // 036：200114 = 账号级永久限制 → 停用该号 + 整条渠道永久熔断（until=0），本次请求不再尝试
          // 任何成员/账号；恢复需管理台手动「启用」该号并「解除熔断」。
          if (Number(error?.code) === 200114) {
            await pool.disableRestricted(picked.account.id, { errorCode: 200114, reason: error?.message ?? '' }).catch(() => null)
            if (channelStore !== null) {
              await channelStore.trip(restrictedChannel, {
                reason: '账号级永久限制（200114：当前请求无权访问模型服务），该号已停用',
                errorCode: 200114,
                sample: String(error?.rawBody ?? error?.message ?? '').slice(0, 500),
              }).catch(tripError => {
                log(`[breaker] 写熔断状态失败：${tripError?.message ?? tripError}`)
              })
              await pool.refreshTripped().catch(() => null)
              log(`[breaker] 渠道 ${restrictedChannel} 已永久熔断（200114，账号 ${picked.account.nickname} 已停用）`)
              const settingsForNotify = await config.load().catch(() => ({}))
              void notifyWebhook(settingsForNotify.wecomWebhookUrl, {
                title: `渠道熔断：${restrictedChannel}`,
                lines: [
                  '**原因**：账号级永久限制（200114：当前请求无权访问模型服务）',
                  '**错误码**：200114',
                  `**影响**：账号 ${picked.account.nickname} 已停用，渠道 ${restrictedChannel} 全部账号停止使用`,
                  '**处理**：确认上游状态后到管理台手动启用账号并解除熔断',
                ],
              })
            }
            const permanent = { reason: 'account_restricted', resetAt: null, count: 0, provider: restrictedChannel, errorCode: 200114 }
            track({
              ok: false,
              status: 429,
              errorKind: 'rate_limited',
              model,
              provider: restrictedChannel,
              account: picked.account.nickname,
              errorCode: 'account_restricted',
              errorMessage: unavailableMessage(name, permanent),
            })
            unavailable(res, name, permanent)
            return
          }
          await pool.reportRestricted(picked.account.id, {
            errorCode: Number(error?.code ?? 200109),
            reason: error?.message ?? '',
          }).catch(() => null)
          if (capabilitiesOf(restrictedChannel).channelPauseOnRestricted) {
            // 027：商汤首个受限即停渠道、本次不换号
            pausedChannel = restrictedChannel
            const pausedUntil = await pauseChannelOnRestricted(ctx, restrictedChannel, error).catch(() => 0)
            const accountState = (await store?.read?.().catch(() => null))?.accounts
              ?.find(entry => entry.id === picked.account.id)
            restrictedBlockUntil = pausedUntil > 0
              ? pausedUntil
              : Number(accountState?.restrictedUntil ?? Date.now())
            restrictedStop = true
            break
          }
          // 034：非暂停型渠道的受限（buddy 11140）第 1 个号再试 1 个号；第 2 个号同样受限 → 暂停渠道。
          const verdict = await observeSuspect(ctx, suspectCounts, {
            channelId: restrictedChannel,
            error,
            account: picked.account.nickname,
          })
          if (verdict.action === 'retry') continue
          break
        }

        // 034：14003 容量紧张原地重试用尽 → 不换号，直接试下一个组合成员。
        if (error?.kind === 'capacity') {
          capacityExhausted = true
          log(`[combo] ${name} 账号 ${picked.account.nickname} 上游容量紧张（14003），原地重试用尽，试下一个成员`)
          break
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
          await pool.reportLimited(picked.account.id, step.model, resetAtMs, error.status ?? null, error.quota === true).catch(() => null)
          log(`[combo] ${name} 账号 ${picked.account.nickname} 对 ${step.model} 限流，换号重试`)
          continue
        }

        // 不可重试的错误（模板拦截等）换号也没意义，放弃整个渠道
        if (error?.retryable === false) break
        // 034：疑似渠道级错误（403 / 5xx / 网络层）——最多再试 1 个号，第 2 个号同类 → 暂停渠道。
        const verdict = await observeSuspect(ctx, suspectCounts, {
          channelId: step.provider,
          error,
          account: picked.account.nickname,
        })
        if (verdict.action === 'retry') continue
        break
        // 否则继续试本渠道的下一个号
      }
    }

    if (comboQueuedExhausted) {
      track({
        ok: false,
        status: 429,
        errorKind: 'queued',
        model,
        provider: lastProvider ?? undefined,
        account: lastAccount ?? undefined,
        ...errorFieldsOf(lastError),
      })
      queuedExhaustedResponse(res, name, lastError)
      return
    }

    if (restrictedStop) break
    if (signal?.aborted) {
      trackClientAborted({ provider: lastProvider ?? undefined, account: lastAccount ?? undefined })
      return
    }
  }

  if (capacityTimedOut) {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      model,
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: 'queue_timeout',
      errorMessage: '组合内账号全部在并发上限上，排队等待超时',
    })
    capacityLimited(res, settings, name)
    return
  }

  // 034：全部成员失败且最后是 14003 容量紧张 → 429 upstream_capacity + Retry-After: 10。
  if (lastError?.kind === 'capacity' && capacityExhausted) {
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      model,
      provider: lastProvider ?? undefined,
      account: lastAccount ?? undefined,
      errorCode: 'upstream_capacity',
      errorMessage: `模型 ${name} 上游容量紧张（14003），请 10 秒后重试`,
    })
    capacityTight(res, name)
    return
  }

  // 027：raccoon 首个受限 → 429 account_restricted（与直连路径一致），reset_at 为暂停截止时刻
  if (restrictedStop) {
    const accounts = (await store?.read?.().catch(() => null))?.accounts ?? []
    const stoppedChannel = pausedChannel || 'raccoon'
    const stoppedCount = accounts.filter(a => a.enabled !== false && String(a.provider ?? 'buddy') === stoppedChannel).length
    track({
      ok: false,
      status: 429,
      errorKind: 'rate_limited',
      model,
      provider: stoppedChannel,
      account: lastAccount ?? undefined,
      errorCode: 'account_restricted',
      errorMessage: `${stoppedChannel} 账号被上游风控受限，渠道暂停至 ${new Date(restrictedBlockUntil).toISOString()}`,
    })
    unavailable(res, name, {
      reason: 'account_restricted',
      resetAt: restrictedBlockUntil,
      count: stoppedCount,
      provider: stoppedChannel,
    })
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
      errorCode: summary.reason,
      errorMessage: unavailableMessage(name, summary),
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
    errorCode: limited !== null ? 'rate_limited' : (lastError?.code ?? lastError?.kind ?? null),
    errorMessage: limited !== null
      ? `组合 ${name} 全部成员限流`
      : `组合 ${name} 全部尝试失败：${attempted.join('; ')}`,
  })
  openAiError(
    res,
    status,
    limited !== null ? 'rate_limit_error' : 'combo_exhausted',
    `组合 ${name} 全部尝试失败：${attempted.join('; ')}` +
      (lastError?.message === undefined ? '' : `。最后错误：${lastError.message}`),
  )
}
