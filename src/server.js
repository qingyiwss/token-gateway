/**
 * HTTP 层：对外 OpenAI 兼容接口 + 管理接口 + 管理台页面。
 *
 * 换号重试在这里完成，不在下游——调用方（别的 agent、别的项目）应该像用
 * 一个普通 OpenAI 端点那样用它，不该知道背后有几个账号、哪个被限流了。
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import { keyEquals } from './config.js'
import { UpstreamError } from './upstream.js'
import { toAccountEntry, newAccountId } from './store.js'
import {
  recordUsage, queryUsage, latencyPercentiles, listRecent, usageStats, maybePrune,
  todayCreditsByAccount, todayAccountKey, latestQuotaSnapshot, flowEvents,
  DEFAULT_MAX_ROWS,
} from './usage.js'
import {
  resolveByKey, checkModelAllowed, checkQuota, listTenants, createTenant, getTenant,
  rotateKey, setTenantEnabled, updateTenant, deleteTenant, TenantError,
} from './tenant.js'
import { isComboModel, comboNameOf, planComboAttempts, validateCombo } from './combo.js'
import { normalizeCombo } from './combo-store.js'
import { getProvider, hasProvider, listProviders } from './providers/registry.js'
import { classifyHighRisk, notifyWebhook } from './breaker.js'
import { parseQueuedError, queuedDelayMs, QUEUE_BUSINESS_CODE, QUEUE_MAX_DELAY_MS } from './providers/raccoon.js'

/** 019：排队耗尽时 429 Retry-After 的缺省秒数（上游未给 retry-after 时用）。 */
const QUEUE_DEFAULT_RETRY_AFTER_MS = 1_000
import {
  fetchBuddyCheckinStatus, claimBuddyCheckin,
  signInRaccoon, fetchRaccoonClaimStatus, prepareRaccoonClaim, claimRaccoonPoints, billItems,
} from './claim.js'

/** 账单页的 TTL：管理台一次刷新最多打一次上游，避免反复点击把共享账号打风控。 */
const RACCOON_SPEND_TTL_MS = 60 * 1000
const RACCOON_SPEND_ERROR_TTL_MS = 5 * 1000
const RACCOON_BILLS_PATH = '/api/web/points/v1/bills?paging.limit=50&paging.offset=0&type=all'

// 账单消耗只给管理台展示；缓存与在途去重确保一次刷新最多打每个账号一次上游。
const raccoonSpendCache = new Map()
const raccoonSpendInflight = new Map()

/**
 * 商汤账单里的「今日消耗」= 北京时间当天、负 points 的绝对值之和。
 * daily_grant 等正向入账不算消耗；rate-limited 被拒的请求本来也扣 0 分，不会出现在账单里。
 */
export function todaySpendFromBills(body, day, now = Date.now()) {
  const startMs = Date.parse(`${day}T00:00:00+08:00`)
  const endMs = startMs + 24 * 3600 * 1000
  let spend = 0
  for (const item of billItems(body)) {
    if (item === null || typeof item !== 'object') continue
    const points = Number(item.points ?? 0)
    if (!Number.isFinite(points) || points >= 0) continue
    const createdMs = Date.parse(String(item.created_at ?? ''))
    if (!Number.isFinite(createdMs) || createdMs < startMs || createdMs >= endMs) continue
    spend += -points
  }
  return Math.round(spend * 100) / 100
}

/** 账单查询的同步预算：超过就让 /accounts 先返回（billsPending），查询在后台继续。 */
const RACCOON_BILLS_BUDGET_MS = 4_000
/** 账单请求本身的超时：后台查询可以慢一点，但不该无限挂着。 */
const RACCOON_BILLS_TIMEOUT_MS = 8_000
/** settleWithin 的未完成标记（null 是合法的「值为空」）。 */
const PENDING = Symbol('pending')

/**
 * 最多等 budgetMs：已完成的取结果，未完成的标记为 PENDING（调用方继续在后台跑）。
 */
export async function settleWithin(promises, budgetMs) {
  const states = promises.map(() => ({ done: false, value: undefined }))
  const settled = promises.map((promise, index) => promise.then(
    value => { states[index] = { done: true, value } },
    () => { states[index] = { done: true, value: undefined } },
  ))
  let timer = null
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, budgetMs)) })
  try {
    await Promise.race([Promise.all(settled), timeout])
  } finally {
    clearTimeout(timer)
  }
  return states.map(state => (state.done ? state.value : PENDING))
}
/**
 * 单个商汤账号的今日账单消耗，带缓存与在途去重；失败不抛，管理台仍能显示本地 usage。
 *
 * defer=true 时调用方只拿到「已完成的」（未完成返回 PENDING），
 * 查询本身继续在后台跑，下一次请求就能命中缓存。
 */
async function raccoonTodaySpend(account, day, now, { defer = false } = {}) {
  const cached = raccoonSpendCache.get(account.id)
  if (cached && cached.day === day && now - cached.at < (cached.error ? RACCOON_SPEND_ERROR_TTL_MS : RACCOON_SPEND_TTL_MS)) {
    return cached.value ?? 0
  }
  let pending = raccoonSpendInflight.get(account.id)
  if (pending === undefined) {
    pending = fetchBillSpend(account, day, now)
    raccoonSpendInflight.set(account.id, pending)
    pending.finally(() => raccoonSpendInflight.delete(account.id)).catch(() => {})
  }
  if (!defer) return pending
  return settleWithin([pending], 0).then(([value]) => value)
}

async function fetchBillSpend(account, day, now) {
  const credential = account.credential
  const provider = getProvider('raccoon')
  const headers = {
    ...provider.headerBuilder(credential),
    Authorization: `Bearer ${credential.access_token}`,
    Accept: 'application/json',
  }
  if (credential.user_id) headers['X-User-Id'] = credential.user_id
  try {
    const response = await fetch(`${provider.endpoint}${RACCOON_BILLS_PATH}`, {
      headers,
      signal: AbortSignal.timeout(RACCOON_BILLS_TIMEOUT_MS),
    })
    const body = response.ok ? await response.json() : null
    const value = response.ok && body?.code === 0 ? todaySpendFromBills(body, day, now) : 0
    raccoonSpendCache.set(account.id, { at: now, day, value, error: false })
    return value
  } catch {
    raccoonSpendCache.set(account.id, { at: now, day, value: 0, error: true })
    return 0
  }
}
const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 登录会话有效期：5 分钟没完成就作废，避免 state 被无限期持有。 */
const LOGIN_TTL_MS = 5 * 60 * 1000

/**
 * 网关对外声明的推理档位。
 *
 * 只列上游确实认的三个：low / medium / high。
 * `max` 与 `minimal` 上游也接受，但前者是另一个生态的档位名、后者在
 * reasoning_effort 里通常指「关掉思考」，两者都容易让用户误解，所以不声明。
 * 底层不改写——客户端发什么就发什么，这里只影响选择器显示哪些选项。
 */
const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high'])

export function createServer({ config, pool, store, usageDb, comboStore = null, channelStore = null, scheduler = null, log = () => {} }) {
  const loginSessions = new Map()
  const modelsCache = { at: 0, value: null }
  const runtime = { enabled: true }
  // 签到状态查询很慢（逐账号串行 + 间隔），但结果在几分钟内不会变：
  // 缓存 30 秒，并发请求合并成一次；force=1 绕过缓存。
  const CLAIM_STATUS_TTL_MS = 30_000
  const claimStatusCache = { at: 0, value: null, pending: null }

  const server = http.createServer((req, res) => {
    void route(req, res).catch(error => {
      log(`[http] ${req.method} ${req.url} 失败：${error?.stack ?? error}`)
      if (!res.headersSent) {
        json(res, 500, { error: { message: String(error?.message ?? error), type: 'server_error' } })
      } else {
        res.end()
      }
    })
  })

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const routePath = url.pathname.replace(/\/+$/, '') || '/'

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders())
      res.end()
      return
    }

    // ── 公开 ────────────────────────────────────────────────
    if (routePath === '/health') {
      const health = await pool.health()
      json(res, 200, {
        ok: runtime.enabled,
        service: runtime.enabled ? 'running' : 'stopped',
        accounts: health,
        uptimeSec: Math.floor(process.uptime()),
      })
      return
    }

    // ── 对外 OpenAI 兼容 ─────────────────────────────────────
    if (routePath === '/v1/models') {
      const tenant = requireTenant(req, res)
      if (tenant === null) return
      const all = await listModels()
      // 租户白名单外的不列出来——否则调用方会选一个必然 403 的模型。
      const models = tenant.allowedModels === null
        ? all
        : all.filter(model => tenant.allowedModels.includes(model.id))
      json(res, 200, {
        object: 'list',
        data: models.map(model => ({
          id: model.id,
          object: 'model',
          created: 0,
          owned_by: 'token-gateway',
          name: model.name,
          context_window: model.contextWindow,
          max_output_tokens: model.maxOutputTokens,
          supports_reasoning: model.supportsReasoning,
          // 推理强度：DSH 这类客户端要的是**结构化的档位清单**，只给一个
          // `supports_reasoning: true` 它没法渲染选择器，于是「无法选择推理强度」。
          //
          // 上游（codebuddy / 商汤）都接受 `reasoning_effort`，实测档位越高
          // 思考 token 越多（low 13 → max 33），说明这个字段真的生效而不是被忽略。
          // 所以这里把三个档位声明出去。canonical 用官方常用名，
          // 客户端发回来时就是 `reasoning_effort: "high"` 这种形式。

          ...(model.supportsReasoning === true
            ? {
                reasoning: {
                  efforts: REASONING_EFFORTS.map(id => ({
                    id,
                    name: id.charAt(0).toUpperCase() + id.slice(1),
                    canonical: id,
                  })),
                  default: 'high',
                  openai_efforts: [...REASONING_EFFORTS],
                },
              }
            : {}),
          // 倍率：base 是上游标价，credits_rate 是**此刻实际生效**的（含促销）
          credits_rate: model.effectiveCreditsRate ?? model.creditsRate ?? null,
          base_credits_rate: model.creditsRate ?? null,
          ...(model.promotion === null || model.promotion === undefined
            ? {}
            : {
                promotion: {
                  id: model.promotion.id,
                  label: model.promotion.label,
                  display_mode: model.promotion.displayMode,
                },
              }),
          free: model.free === true,
          // 组合条目要让调用方认得出来：它不是一个上游模型，而是网关自己
          // 展开的路由。不标出来的话，用户看到 `combo/xxx` 会以为上游有这么个
          // 模型，然后在别处找不到对应的计费倍率。
          ...(model.isCombo === true
            ? {
                is_combo: true,
                provider: 'combo',
                description: model.description,
              }
            : {}),
        })),
      })
      return
    }

    if (routePath === '/v1/chat/completions') {
      const tenant = requireTenant(req, res)
      if (tenant === null) return
      if (!runtime.enabled) {
        openAiError(res, 503, 'service_unavailable', '网关已被管理员停用')
        return
      }
      const body = await readJson(req)
      if (body === null) {
        openAiError(res, 400, 'invalid_request_error', '请求体不是合法 JSON')
        return
      }
      await handleChat(req, res, body, tenant)
      return
    }

    // ── 管理台页面 ───────────────────────────────────────────
    if (routePath === '/admin' || routePath === '/') {
      const html = await fs.readFile(path.join(HERE, 'ui.html'), 'utf8')
      // 页面本身随部署变化：每次都向服务器确认（no-cache），但允许 304 省流量。
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(html)
      return
    }

    // ── 管理台静态资源 ───────────────────────────────────────
    //
    // 只允许 vendor 目录下的 .js，且文件名白名单化——不做通用静态服务。
    // 通用静态服务一旦路径没校验好就是目录穿越，这里根本不给机会。
    if (routePath.startsWith('/admin/vendor/')) {
      const name = routePath.slice('/admin/vendor/'.length)
      if (!/^[a-z0-9][a-z0-9._-]*\.js$/i.test(name)) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('bad asset name')
        return
      }
      try {
        const asset = await fs.readFile(path.join(HERE, 'vendor', name))
        // 文件名不带 hash，按内容算 ETag：内容没变就 304，变了浏览器立刻拿到新版本。
        const etag = `"${createHash('sha1').update(asset).digest('hex').slice(0, 16)}"`
        const headers = {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          etag,
        }
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, headers)
          res.end()
          return
        }
        res.writeHead(200, headers)
        res.end(asset)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('asset not found')
      }
      return
    }

    // ── 管理 API ────────────────────────────────────────────
    if (routePath.startsWith('/admin/api/')) {
      if (!requireAdmin(req, res)) return
      await handleAdmin(req, res, routePath.slice('/admin/api'.length), url)
      return
    }

    openAiError(res, 404, 'not_found_error', `没有这个路由：${req.method} ${routePath}`)
  }

  // ── 对外对话：选号 → 调上游 → 换号重试 → 透传 ──────────────
  //
  /**
   * 处理 combo 请求。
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
  /**
   * 全渠道账号在 10 分钟内全部进入 restricted 时，自动暂停该渠道 1 小时。
   * 单账号中招只冷却该账号；buddy 等其它渠道不受影响（它们不会产生 restricted 错误）。
   */
  async function maybePauseChannelForBurst(channelId, error) {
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

  async function handleComboChat(req, res, body, tenant, ctx) {
    const { model, clientName, requestId, startedAt, track, wantsStream, signal, settings } = ctx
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

        try {
          // ⚠️ 必须把 body.model 换成成员的真实模型 ID。
          //
          // 调用方传的是 `combo/deepseek_flash_4_1`，那是网关自己的命名空间，
          // 上游不认识。之前直接透传 body，CodeBuddy 严格校验模型名，于是每个
          // buddy 成员都报 `service info not found`；商汤那边校验宽松，碰巧能过。
          // 结果就是「组合看起来能用，实际永远只走商汤」——而且日志里只有成功
          // 那一条，看不出另一侧全在失败。
          const memberBody = body !== null && typeof body === 'object'
            ? { ...body, model: step.model }
            : body
          const response = await provider.chat(picked.credential, memberBody, {
            signal,
            timeoutMs: settings.upstreamTimeoutMs,
            llmContext: {
              sessionId: requestId,
              turnId: `${requestId}:${attempt + 1}`,
              callKind: 'combo',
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
            await maybePauseChannelForBurst(step.provider, error).catch(() => null)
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
        track({ ok: false, status: 429, errorKind: 'queued', model })
        const retryAfterSec = Math.max(1, Math.ceil((Number(lastError?.retryAfterMs) || QUEUE_DEFAULT_RETRY_AFTER_MS) / 1000))
        if (!res.headersSent) {
          res.writeHead(429, {
            'content-type': 'application/json; charset=utf-8',
            'retry-after': String(retryAfterSec),
            ...corsHeaders(),
          })
        }
        res.end(JSON.stringify({
          error: {
            message: `组合 ${name} 上游繁忙排队中，请 ${retryAfterSec} 秒后重试`,
            type: 'rate_limit_error',
            code: 'rate_limited',
          },
        }))
        return
      }

      if (signal?.aborted) break
    }

    if (capacityTimedOut) {
      track({ ok: false, status: 429, errorKind: 'rate_limited' })
      capacityLimited(res, settings, name)
      return
    }

    // 全部失败
    const limited = await pool.allLimitedFor((lastError?.modelHint) ?? '')
    const status = limited !== null ? 429 : 502
    track({
      ok: false,
      status,
      errorKind: limited !== null ? 'rate_limited' : 'combo_exhausted',
      model,
    })
    openAiError(
      res,
      status,
      limited !== null ? 'rate_limit_error' : 'combo_exhausted',
      `组合 ${name} 全部尝试失败：${attempted.join('; ')}` +
        (lastError?.message === undefined ? '' : `。最后错误：${lastError.message}`),
    )
  }

  // ⚠️ 这里有一条不可动摇的约定：**模型由调用方决定，服务端绝不改写、绝不降级、
  // 绝不因为某个模型限流就偷偷换成另一个**。换号是允许的（同一模型、不同账号），
  // 换模型不是——那会让调用方以为自己在用 A，实际在用 B，并破坏其可复现性。
  // 某个模型全池限流时，正确行为是返回 429 + 解禁时间，不是换一个能跑的。

  async function handleChat(req, res, body, tenant) {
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
        })
        maybePrune(usageDb, DEFAULT_MAX_ROWS)
      } catch (error) {
        // 记账失败不能影响已经成功的响应。
        log(`[usage] 记录失败：${error?.message ?? error}`)
      }
    }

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
    const wantsStream = body.stream === true
    const signal = abortSignalOf(req, res)

    // ── combo 请求：展开成「渠道 + 模型」的尝试序列 ──────────────
    //
    // combo 用独立命名空间 `combo/xxx`，不覆盖普通模型 ID。
    // 选了 combo 就等于声明「同意在这组成员里选一个」，因此这里的跨模型
    // 切换是被允许的——它与「直接指定模型时绝不偷换」并不冲突。
    if (isComboModel(model)) {
      await handleComboChat(req, res, body, tenant, { model, clientName, requestId, startedAt, track, wantsStream, signal, settings })
      return
    }

    const tried = new Set()
    let lastError = null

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
    // 019：排队（10605/isQueued）等待重试：最多 3 次，不占 maxRetries，总等待受 raccoonQueueTimeoutMs 限制。
    const queueTimeoutMs = Number(settings.raccoonQueueTimeoutMs) > 0 ? Number(settings.raccoonQueueTimeoutMs) : 30_000
    let queuedRetries = 0
    let queuedWaitedMs = 0
    let queuedExhausted = false
    let waitBeforeNextAttempt = 0
    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      if (waitBeforeNextAttempt > 0) {
        if (signal?.aborted) break
        await sleepAbortable(waitBeforeNextAttempt, signal)
        waitBeforeNextAttempt = 0
      }
      // ⚠️ 必须用 pickForModel 而不是 pick。
      //
      // pick(model, tried) 是全局混排，会让商汤的模型落到 CodeBuddy 账号上
      // （模型 ID 跨渠道不通用，上游必然报 "service info not found"）。
      // pickForModel 先按模型目录定渠道，再在渠道内选号。
      const pickOpts = { signal }
      const picked = await pool.pickForModel(
        model,
        tried,
        channelsForModel.length > 0 ? channelsForModel : null,
        pickOpts,
      )
      if (picked === null) {
        if (pickOpts.capacityTimedOut === true) capacityTimedOut = true
        break
      }
      tried.add(picked.account.id)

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

      try {
        const response = await accountProvider.chat(picked.credential, body, {
          signal,
          timeoutMs: settings.upstreamTimeoutMs,
          llmContext: {
            sessionId: requestId,
            turnId: `${requestId}:${attempt + 1}`,
            callKind: 'chat',
          },
        })
        // ⚠️ 先把响应交给下游，成功再记成功。
        // 反过来（旧实现）会在磁盘写失败时把「上游已生成且已计费」的请求报成
        // 502，下游据此重试 → 再烧一次额度；而且 relay 从未执行，上游响应体
        // 既不消费也不取消，连接悬空。
        const outcome = await relay(response, res, wantsStream, model, {
          startedAt,
          ...(accountProviderId === 'raccoon' ? {
            firstTokenTimeoutMs: settings.raccoonFirstTokenTimeoutMs,
            chunkTimeoutMs: settings.raccoonChunkTimeoutMs,
          } : {}),
        })
        await pool
          .reportSuccess(picked.account.id, model)
          .catch(error => log(`[chat] 记成功失败（不影响本次响应）：${error?.message ?? error}`))
        log(`[chat] model=${model} account=${picked.account.nickname} stream=${wantsStream}`)
        track({
          ok: outcome.ok === true,
          status: 200,
          account: picked.account.nickname,
          provider: accountProviderId,
          promptTokens: outcome.promptTokens ?? 0,
          completionTokens: outcome.completionTokens ?? 0,
          cacheHitTokens: outcome.cacheHitTokens ?? 0,
          credit: outcome.credit ?? 0,
          errorKind: outcome.ok === true ? null : (outcome.errorKind ?? 'stream_interrupted'),
          quotaModel: outcome.quotaModel ?? null,
          quotaPercent: outcome.quotaPercent ?? null,
          quotaResetAt: outcome.quotaResetAt ?? null,
          ttftMs: outcome.ttftMs ?? null,
        })
        return
      } catch (error) {
        lastError = error
        // 各渠道的错误类型不同（buddy 的 UpstreamError / raccoon 的 RaccoonError），
        // ── 高危错误：先判断要不要熔断整条渠道 ──────────────
        //
        // 有些错误不是「这个号不行」，而是「这个渠道的协议特征被识破了」。
        // 这时候换号继续试只会让更多号被封（实测商汤 200109 就是这样）。
        // 所以先看是不是渠道级问题：是的话整条渠道停下来，等人处理。
        // raccoon 的 200108/200109 等风控：账号级 restricted 冷却，换号重试；
        // 不再把整个渠道永久熔断（旧行为会让其他正常账号一起下线）。
        if (error?.kind === 'restricted') {
          const channelId = String(picked.account.provider ?? 'buddy')
          await pool.reportRestricted(picked.account.id, {
            errorCode: Number(error?.code ?? 200109),
            reason: error?.message ?? '',
          }).catch(() => null)
          await maybePauseChannelForBurst(channelId, error).catch(() => null)
          log(`[chat] 账号 ${picked.account.nickname} 风控受限，账号级冷却后换号重试`)
          continue
        }

        const risk = classifyHighRisk(Number(error?.status ?? 0), String(error?.rawBody ?? error?.message ?? ''))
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
          })
          openAiError(res, 502, 'channel_tripped',
            `渠道 ${channelId} 触发高危错误已停止使用：${risk.reason.slice(0, 200)}`)
          return
        }

        // 019：排队不算失败，释放账号等待一会儿再试（不占 maxRetries）。
        if (error?.kind === 'queued') {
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
        if (error?.retryable !== true) break
        if (error.kind === 'rate_limited') {
          let resetAtMs = error.resetAtMs
          if (error?.modelRateLimited === true) {
            const configured = Number(settings.raccoonModelRateLimitMs)
            if (Number.isFinite(configured) && configured > 0) resetAtMs = Date.now() + configured
          }
          await pool.reportLimited(picked.account.id, model, resetAtMs)
          log(`[chat] 账号 ${picked.account.nickname} 对 ${model} 限流，换号重试`)
          continue
        }
        if (error.kind === 'auth') {
          // 只有 401（token 真失效）才累计「需重新登录」。
          await pool.reportAuthFailure(picked.account.id, error.message)
          log(`[chat] 账号 ${picked.account.nickname} 鉴权失败，换号重试`)
          continue
        }
        log(`[chat] 上游 ${error.kind} 错误，换号重试：${error.message}`)
      } finally {
        pool.release(picked.account.id)
      }
    }

    if (capacityTimedOut) {
      track({ ok: false, status: 429, errorKind: 'rate_limited' })
      capacityLimited(res, settings, model)
      return
    }

    if (queuedExhausted) {
      track({ ok: false, status: 429, errorKind: 'queued' })
      const retryAfterSec = Math.max(1, Math.ceil((Number(lastError?.retryAfterMs) || QUEUE_DEFAULT_RETRY_AFTER_MS) / 1000))
      if (!res.headersSent) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(retryAfterSec),
          ...corsHeaders(),
        })
      }
      res.end(JSON.stringify({
        error: {
          message: `模型 ${model} 上游繁忙排队中，请 ${retryAfterSec} 秒后重试`,
          type: 'rate_limit_error',
          code: 'rate_limited',
        },
      }))
      return
    }

    // 走到这里说明一个成功的都没有。优先给「全限流」这个最有解释力的答案。
    const limited = await pool.allLimitedFor(model)
    if (limited !== null && limited.empty) {
      track({ ok: false, status: 503, errorKind: 'no_account' })
      openAiError(res, 503, 'no_account', '没有任何启用中的账号，请到管理台添加或启用账号')
      return
    }
    if (limited !== null) {
      track({ ok: false, status: 429, errorKind: 'rate_limited' })
      rateLimited(res, model, limited)
      return
    }

    // 无法确认真的是「全部限流」（可能是重试次数少于账号数，或账号都在冷却）。
    // 这种情况仍按 429 + rate_limit_error 回，并尽量给出解禁时间——调用方
    // 需要知道「等一会儿再来」而不是「服务坏了」。
    if (lastError instanceof UpstreamError && lastError.kind === 'rate_limited') {
      track({ ok: false, status: 429, errorKind: 'rate_limited' })
      rateLimited(res, model, await pool.limitedSummary(model))
      return
    }

    const status = lastError instanceof UpstreamError && lastError.status === 429 ? 429 : 502
    const errorKind = lastError?.kind === 'template_blocked' ? 'template_blocked' : 'upstream_error'
    track({ ok: false, status, errorKind })
    openAiError(
      res,
      status,
      errorKind,
      lastError?.message ?? '上游没有返回可用响应',
    )
  }

  /** 018：所有可用账号都在并发上限上，等待槽位超时。429 + Retry-After，不返回 no_account。 */
  function capacityLimited(res, settings, model) {
    const queueMs = Number(settings?.raccoonQueueTimeoutMs)
    const retryAfterSec = Math.max(1, Math.ceil((Number.isFinite(queueMs) && queueMs > 0 ? queueMs : 30_000) / 1000))
    const payload = {
      error: {
        message: `模型 ${model} 当前所有账号都在处理中（并发已满），请 ${retryAfterSec} 秒后重试`,
        type: 'rate_limit_error',
        code: 'rate_limited',
      },
    }
    if (res.headersSent) {
      res.end()
      return
    }
    res.writeHead(429, {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': String(retryAfterSec),
      ...corsHeaders(),
    })
    res.end(JSON.stringify(payload))
  }

  /** 统一 429 响应：一定带 reset_at，让调用方能决定何时重试。 */
  function rateLimited(res, model, summary) {
    const resetAt = summary?.resetAt ?? null
    const count = summary?.count ?? 0
    const message = resetAt === null
      ? `模型 ${model} 当前没有可用账号（均在限流或冷却中），请稍后重试`
      : `模型 ${model} 的 ${count} 个启用账号均在限流中，` +
        `最早 ${new Date(resetAt).toLocaleString('zh-CN')} 解禁`
    json(res, 429, {
      error: {
        message,
        type: 'rate_limit_error',
        code: 'rate_limited',
        ...(resetAt === null ? {} : { reset_at: new Date(resetAt).toISOString() }),
      },
    })
  }

  /**
   * 把上游 SSE 转成调用方要的形态。
   *
   * 流式：逐帧透传（只补 `[DONE]`，因为有些客户端认这个）。
   * 非流式：把 SSE 累积成一个 chat.completion 对象再回，
   * 顺带把 `reasoning_content` 折进 message，避免思考内容丢失。
   */
  async function relay(response, res, wantsStream, model, opts = {}) {
    const firstTokenTimeoutMs = Number(opts.firstTokenTimeoutMs) > 0 ? Number(opts.firstTokenTimeoutMs) : 0
    const chunkTimeoutMs = Number(opts.chunkTimeoutMs) > 0 ? Number(opts.chunkTimeoutMs) : 0
    const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now()
    const readChunk = async (reader, ms, code) => {
      if (!(ms > 0)) return reader.read()
      let timer = null
      try {
        return await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(code === 'first_token_timeout' ? '上游首字超时' : '上游流式分块空闲超时')
              error.code = code
              reject(error)
            }, ms)
          }),
        ])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }
    if (wantsStream) {
      let headersWritten = false
      let abortedBeforeHeaders = false
      const ensureHeaders = () => {
        if (headersWritten || res.headersSent) return
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          ...corsHeaders(),
        })
        headersWritten = true
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let sawDone = false
      let failed = null
      let ttftMs = null
      let first = true
      // 流式是逐块透传，但用量统计仍要拿到——边转边从帧里摘 usage。
      // 上游在最后一帧给 usage（含 credit），提早返回就统计不到。
      let frameBuffer = ''
      const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
      try {
        for (;;) {
          let chunkResult
          const timeoutCode = first ? 'first_token_timeout' : 'chunk_timeout'
          const timeoutMs = first ? firstTokenTimeoutMs : chunkTimeoutMs
          try {
            chunkResult = await readChunk(reader, timeoutMs, timeoutCode)
          } catch (readError) {
            if (readError?.code === 'first_token_timeout' || readError?.code === 'chunk_timeout') {
              failed = { message: readError.message, code: readError.code }
              await reader.cancel().catch(() => {})
              break
            }
            throw readError
          }
          const { done, value } = chunkResult
          if (done) break
          const text = decoder.decode(value, { stream: true })
          if (ttftMs === null && text.length > 0) ttftMs = Math.max(0, Math.round(Date.now() - startedAt))
          if (first) {
            first = false
            // 019：首帧若是排队帧，此时还未写响应头，抛给上层换号/等待重试。
            const queued = queuedErrorFrom(text.replace(/^data:\s*/gm, ''), 429)
            if (queued !== null) {
              abortedBeforeHeaders = true
              await reader.cancel().catch(() => {})
              throw queued
            }
          }
          if (text.includes('[DONE]')) sawDone = true
          // 上游可能把错误塞进 200 的正文里（灰度改协议、模板拦截都可能）。
          // 帧内错误必须让下游看见，不能当成正常内容流过去。
          const inband = detectInbandError(text)
          if (inband !== null && failed === null) failed = inband
          ensureHeaders()

          // 摘 usage（不改变转发的字节）
          frameBuffer += text
          const lines = frameBuffer.split('\n')
          frameBuffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const payload = line.slice(6).trim()
            if (payload === '' || payload === '[DONE]') continue
            try {
              const chunk = JSON.parse(payload)
              if (chunk.usage) absorbUsage(captured, chunk.usage)
            } catch {
              /* 非 JSON 帧忽略 */
            }
          }

          if (!res.writableEnded) res.write(text)
        }
      } catch (error) {
        if (abortedBeforeHeaders) throw error
        const isTimeout = error?.code === 'first_token_timeout' || error?.code === 'chunk_timeout' || failed !== null && (failed.code === 'first_token_timeout' || failed.code === 'chunk_timeout')
        if (!isTimeout) failed = failed ?? { message: String(error?.message ?? error), code: 'stream_interrupted' }
        throw error
      } finally {
        // ⚠️ 流被中途掐断时**不许**补 `[DONE]`。
        // 旧实现无条件补，于是「上游挂了、内容只出了一半」在下游看起来是一次
        // 完整成功的回复 —— 对 agent 来说半截代码比报错危险得多。
        if (!abortedBeforeHeaders && !res.writableEnded) {
          ensureHeaders()
          if (failed !== null && !sawDone) {
            // 明确告知失败，而不是伪造正常结束。
            res.write(`data: ${JSON.stringify({ error: { message: failed.message, code: failed.code ?? 'stream_error', type: 'upstream_error' } })}\n\n`)
          } else if (!sawDone) {
            res.write('data: [DONE]\n\n')
          }
          res.end()
        }
      }
      const timedOut = failed !== null && (failed.code === 'first_token_timeout' || failed.code === 'chunk_timeout')
      const ok = failed === null || sawDone
      return {
        ok,
        ...captured,
        ttftMs,
        errorKind: ok ? null : (timedOut ? failed.code : 'stream_interrupted'),
      }
    }

    // 非流式：把上游 SSE 折叠成单个响应。
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let reasoning = ''
    let usage = null
    let finishReason = null
    const toolCalls = new Map()

    let ttftMs = null
    let first = true
    try {
      for (;;) {
      const timeoutCode = first ? 'first_token_timeout' : 'chunk_timeout'
      const timeoutMs = first ? firstTokenTimeoutMs : chunkTimeoutMs
      let chunkResult
      try {
        chunkResult = await readChunk(reader, timeoutMs, timeoutCode)
      } catch (readError) {
        if (readError?.code === 'first_token_timeout' || readError?.code === 'chunk_timeout') {
          await reader.cancel().catch(() => {})
          throw new UpstreamError(readError.message, { status: 502, kind: readError.code, retryable: false })
        }
        throw readError
      }
      const { done, value } = chunkResult
      if (done) break
      const text = decoder.decode(value, { stream: true })
      if (ttftMs === null && text.length > 0) ttftMs = Math.max(0, Math.round(Date.now() - startedAt))
      first = false
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const payload = line.slice(6).trim()
        if (payload === '' || payload === '[DONE]') continue
        let chunk
        try {
          chunk = JSON.parse(payload)
        } catch {
          continue
        }
        if (chunk.usage !== undefined && chunk.usage !== null) usage = chunk.usage
        // 帧内错误：上游可能用 200 回一个 `{code:6004,...}` 或 `{error:{...}}`，
        // 直接折叠会变成一个「finish_reason: stop 的空回复」——静默错误最难查。
        const inband = inbandOfObject(chunk)
        if (inband !== null) {
          const queued = inband.code === QUEUE_BUSINESS_CODE ? queuedErrorFrom(chunk, 429) : null
          if (queued !== null) throw queued
          throw new UpstreamError(inband.message, {
            status: 429,
            code: inband.code,
            kind: inband.code === 6004 ? 'rate_limited' : 'server',
            retryable: true,
            resetAtMs: inband.resetAtMs ?? Date.now() + 3600_000,
          })
        }
        const choice = chunk.choices?.[0]
        if (choice === undefined) continue
        const delta = choice.delta ?? {}
        if (typeof delta.content === 'string') content += delta.content
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            const index = Number(call.index ?? 0)
            const existing = toolCalls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
            if (typeof call.id === 'string' && call.id !== '') existing.id = call.id
            if (typeof call.function?.name === 'string') existing.function.name += call.function.name
            if (typeof call.function?.arguments === 'string') existing.function.arguments += call.function.arguments
            toolCalls.set(index, existing)
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          finishReason = choice.finish_reason
        }
      }
      }
    } catch (error) {
      throw error
    }

    const message = { role: 'assistant', content }
    if (reasoning !== '') message.reasoning_content = reasoning
    if (toolCalls.size > 0) {
      message.tool_calls = [...toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, call]) => call)
      if (content === '') message.content = null
    }

    json(res, 200, {
      id: `chatcmpl-${Date.now().toString(36)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason ?? 'stop' }],
      usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })

    const captured = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, credit: 0 }
    if (usage !== null) absorbUsage(captured, usage)
    return { ok: true, ...captured, ttftMs }
  }

  // ── 管理接口 ───────────────────────────────────────────────

  /**
   * 逐个账号查签到状态。
   *
   * 与续期、领取一样**串行**并留间隔：这是只读查询，但仍是对上游账号发请求，
   * 瞬时并发容易踩风控。结果由 /claims/status 做 30 秒缓存，不会因为管理台刷新反复打。
   */
  async function collectClaimStatus() {
    const state = await store.read()
    const results = []

    for (const account of state.accounts) {
      if (account.enabled === false) continue
      const providerId = String(account.provider ?? 'buddy')
      if (!hasProvider(providerId)) continue

      const provider = getProvider(providerId)

      // 商汤：读 setting_info 的 daily_point_claim，只报告状态不尝试领取。
      // 领取要过阿里云 TRACELESS 验证码，无头环境会被拒，只能人工在浏览器完成。
      if (providerId === 'raccoon') {
        try {
          const status = await fetchRaccoonClaimStatus(account.credential)
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: providerId,
            supported: true,
            manualOnly: true,
            ok: status.claimable !== null,
            claimable: status.claimable === true,
            points: status.points ?? 0,
            claimedPoints: status.claimedPoints ?? 0,
            ...(status.reason === undefined ? {} : { reason: status.reason }),
            note: '领取需在浏览器中手动完成（上游有验证码）',
          })
        } catch (error) {
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: providerId,
            supported: true,
            manualOnly: true,
            ok: false,
            claimable: null,
            reason: String(error?.message ?? error).slice(0, 120),
          })
        }
        await new Promise(resolve => setTimeout(resolve, 300))
        continue
      }

      if (providerId !== 'buddy') {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: false,
          reason: '该渠道暂不支持自动签到',
        })
        continue
      }

      try {
        const status = await fetchBuddyCheckinStatus(account.credential, provider)
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: true,
          ...(status === null
            ? { ok: false, reason: '查询失败' }
            : {
              ok: true,
              claimable: status.active && !status.todayCheckedIn,
              todayCheckedIn: status.todayCheckedIn,
              dailyCredit: status.dailyCredit,
              streakDays: status.streakDays,
              totalCredits: status.totalCredits,
              activityName: status.activityName,
              endTime: status.endTime,
            }),
        })
      } catch (error) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          supported: true,
          ok: false,
          reason: String(error?.message ?? error).slice(0, 150),
        })
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }

    return { results }
  }

  async function handleAdmin(req, res, sub, url) {
    const method = req.method ?? 'GET'

    if (sub === '/accounts' && method === 'GET') {
      const accounts = await pool.list()
      // 附上余额、今日消耗与额度快照。
      //
      // 余额来自上游 /v2/billing/meter/get-user-resource（带 60 秒缓存），
      // 是**真实可用积分**，按「15 天内到期 / 永久」分级——选号也用它决定先烧哪个。
      const today = todayCreditsByAccount(usageDb)
      const raw = (await store.read()).accounts
      const balances = await pool.balances(raw.filter(a => a.enabled !== false))
      // 只有商汤的 SSE usage 不带 credit；这里按需向权威账单取今日真实扣分。
      // 账单是第三方接口，慢到秒级，不能挡住首屏：有缓存先用缓存，没有就在预算内
      // 等一次（默认 4 秒），仍不回来就返回 billsPending，让查询在后台继续，
      // 前端稍后再拉一次即可拿到结果。
      const billSpendById = new Map()
      const needsBills = raw.filter(account => {
        if (account.provider !== 'raccoon' || account.enabled === false) return false
        const spend = today.byAccount.get(todayAccountKey('raccoon', account.nickname))
        return !spend || spend.credit === 0
      })
      const settings = await config.load().catch(() => ({}))
      const billJobs = needsBills.map(account => raccoonTodaySpend(account, today.day, Date.now(), { defer: true }))
      const settled = await settleWithin(billJobs, settings.raccoonBillsBudgetMs ?? RACCOON_BILLS_BUDGET_MS)
      settled.forEach((value, index) => {
        if (value !== null && value !== undefined && value !== PENDING) billSpendById.set(needsBills[index].id, value)
      })
      const enriched = accounts.map(account => {
        const spend = today.byAccount.get(todayAccountKey(account.provider, account.nickname)) ?? null
        const balance = balances.get(account.id) ?? null
        const credit = spend?.credit || 0
        // 本地已上报 credit 时不覆盖；只给 0 的商汤账号用账单扣分兜底。
        const billSpend = billSpendById.get(account.id)
        const todayCredit = credit === 0 && account.provider === 'raccoon' && billSpend !== undefined
          ? billSpend
          : credit
        return {
          ...account,
          todayCredit,
          todayCreditSource: credit === 0 && account.provider === 'raccoon' && todayCredit > 0 ? 'bills' : 'usage',
          todayTokens: spend === null ? 0 : spend.tokens,
          todayRequests: spend === null ? 0 : spend.requests,
          quotaSnapshot: latestQuotaSnapshot(usageDb, account.nickname),
          balance: balance === null ? null : {
            total: balance.total,
            expiring: balance.expiring,
            permanent: balance.permanent,
            activePackageCount: balance.activePackageCount,
            fetchedAt: balance.fetchedAt,
          },
        }
      })
      json(res, 200, { accounts: enriched, today: today.day, billsPending: settled.some(value => value === PENDING) })
      return
    }

    if (sub === '/accounts/import' && method === 'POST') {
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }
      // 接受三种形态：单条凭据、{ accounts: [...] }、或裸数组。
      const items = Array.isArray(body) ? body : Array.isArray(body?.accounts) ? body.accounts : [body]
      const added = []
      const updated = []
      for (const item of items) {
        const credential = item?.credential ?? item
        if (typeof credential?.access_token !== 'string' || credential.access_token === '') {
          continue
        }
        // 去重：同一个上游账号（按 user_id，缺失时退到 access_token）重复导入
        // 应该**更新**已有条目，而不是再加一条。否则同一账号在池里出现两次，
        // pick() 会把它当成两个独立账号交替使用，等于对上游把并发翻倍；
        // 重新登录一个已 needsRelogin 的账号也会留下永久死条目。
        const identity = identityOf(credential, providerId)
        const existing = await pool.findByIdentity(identity)
        if (existing !== null) {
          await pool.replaceCredential(existing.id, credential)
          updated.push({ id: existing.id, nickname: existing.nickname })
          continue
        }
        const entry = toAccountEntry(credential, { nickname: item?.nickname })
        await pool.add(entry)
        added.push({ id: entry.id, nickname: entry.nickname })
      }
      json(res, 200, { imported: added.length, updated: updated.length, accounts: [...added, ...updated] })
      return
    }

    const enableMatch = /^\/accounts\/([^/]+)\/enabled$/.exec(sub)
    if (enableMatch !== null && method === 'POST') {
      const body = await readJson(req)
      const enabled = body?.enabled === true
      const ok = await pool.setEnabled(enableMatch[1], enabled)
      json(res, ok ? 200 : 404, ok ? { ok: true, enabled } : { error: '账号不存在' })
      return
    }

    const deleteMatch = /^\/accounts\/([^/]+)$/.exec(sub)
    if (deleteMatch !== null && method === 'DELETE') {
      const ok = await pool.remove(deleteMatch[1])
      json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '账号不存在' })
      return
    }

    const resetMatch = /^\/accounts\/([^/]+)\/reset-auth$/.exec(sub)
    if (resetMatch !== null && method === 'POST') {
      const ok = await pool.resetAuth(resetMatch[1])
      json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '账号不存在' })
      return
    }

    const refreshMatch = /^\/accounts\/([^/]+)\/refresh$/.exec(sub)
    if (refreshMatch !== null && method === 'POST') {
      // 手动续期：用户看到「可续期」就想自己点一下，不等定时巡检。
      const account = (await pool.list()).find(entry => entry.id === refreshMatch[1])
      if (account === undefined) {
        json(res, 404, { error: '账号不存在' })
        return
      }
      if (!account.refreshable) {
        json(res, 400, { error: '这个账号没有 refresh_token，无法续期，请重新登录' })
        return
      }
      try {
        const credential = await pool.forceRefresh(refreshMatch[1])
        if (credential === null) {
          // forceRefresh 返回 null 表示续期没成功（冷却中 / 上游失败 / 已判需重登）。
          const latest = (await pool.list()).find(entry => entry.id === refreshMatch[1])
          json(res, 502, {
            error: latest?.lastError ?? '续期失败，上游没有返回新的凭证',
            needsRelogin: latest?.needsRelogin === true,
          })
          return
        }
        const after = (await pool.list()).find(entry => entry.id === refreshMatch[1])
        log(`[admin] 手动续期成功：${account.nickname}`)
        json(res, 200, {
          ok: true,
          expiresAt: after?.expiresAt ?? null,
          expiresInMs: after?.expiresInMs ?? null,
        })
      } catch (error) {
        json(res, 502, { error: String(error?.message ?? error) })
      }
      return
    }

    if (sub === '/login/start' && method === 'POST') {
      // 登录要指定渠道：每个渠道的登录流程完全不同（buddy 是 OAuth 回调，
      // raccoon 是自生成二维码）。默认 buddy 保持旧调用方无需改动。
      const body = await readJson(req)
      const providerId = String(body?.provider ?? 'buddy')

      if (!hasProvider(providerId)) {
        json(res, 400, {
          error: `不支持的渠道：${providerId}`,
          providers: listProviders().map(p => ({ id: p.id, displayName: p.displayName })),
        })
        return
      }

      try {
        const provider = getProvider(providerId)
        const started = await provider.beginLogin()
        // 会话里记住渠道——轮询时要用同一个适配器去问结果，
        // 否则拿 raccoon 的 code 去问 buddy 会一直是 pending。
        loginSessions.set(started.state, { at: Date.now(), done: false, provider: providerId })
        for (const [key, value] of loginSessions) {
          if (Date.now() - value.at > LOGIN_TTL_MS) loginSessions.delete(key)
        }
        json(res, 200, {
          state: started.state,
          authUrl: started.authUrl,
          provider: providerId,
          // 上游若明确告知有效期与轮询节奏就透传，否则用我们的默认值。
          // 商汤会说 expires_in=300 / poll_interval=2，buddy 不说。
          expiresInMs: started.expiresInMs ?? LOGIN_TTL_MS,
          pollIntervalMs: started.pollIntervalMs ?? null,
        })
      } catch (error) {
        json(res, 502, { error: String(error?.message ?? error) })
      }
      return
    }

    if (sub === '/login/poll' && method === 'GET') {
      const state = url.searchParams.get('state') ?? ''
      const session = loginSessions.get(state)
      if (session === undefined) {
        json(res, 404, { error: '登录会话不存在或已过期，请重新点击登录' })
        return
      }
      if (Date.now() - session.at > LOGIN_TTL_MS) {
        loginSessions.delete(state)
        json(res, 410, { error: '登录超时（5 分钟），请重新点击登录' })
        return
      }
      try {
        // 用发起时记录的渠道去轮询，而不是硬编码某个适配器。
        const providerId = session.provider ?? 'buddy'
        if (!hasProvider(providerId)) {
          loginSessions.delete(state)
          json(res, 400, { error: `登录会话对应的渠道 ${providerId} 已不可用` })
          return
        }
        const provider = getProvider(providerId)
        const credential = await provider.pollLogin(state)
        if (credential === null) {
          json(res, 200, { done: false })
          return
        }
        // 账号要记到对应渠道上，否则会全部变成 buddy 号
        const entry = toAccountEntry(credential, {
          nickname: credential.nickname,
          provider: providerId,
        })
        // 与导入路径同一去重规则：重新登录一个已有的上游账号应更新原条目。
        const identity = identityOf(credential)
        const existing = await pool.findByIdentity(identity)
        let accountId
        let nickname
        if (existing !== null) {
          await pool.replaceCredential(existing.id, credential)
          accountId = existing.id
          nickname = credential.nickname || existing.nickname
        } else {
          await pool.add(entry)
          accountId = entry.id
          nickname = entry.nickname
        }
        loginSessions.delete(state)
        log(`[login] 新账号已入库：${nickname}（${accountId}）`)
        json(res, 200, { done: true, account: { id: accountId, nickname } })
      } catch (error) {
        loginSessions.delete(state)
        json(res, 502, { done: false, error: String(error?.message ?? error) })
      }
      return
    }

    if (sub === '/service/enabled' && method === 'POST') {
      const body = await readJson(req)
      runtime.enabled = body?.enabled === true
      log(`[admin] 服务已${runtime.enabled ? '启用' : '停用'}`)
      json(res, 200, { ok: true, enabled: runtime.enabled })
      return
    }

    if (sub === '/service/state' && method === 'GET') {
      json(res, 200, { enabled: runtime.enabled })
      return
    }

    if (sub === '/models' && method === 'GET') {
      const models = await listModels()
      json(res, 200, { models })
      return
    }

    if (sub === '/models/refresh' && method === 'POST') {
      modelsCache.at = 0
      modelsCache.value = null
      const models = await listModels()
      json(res, 200, { ok: true, count: models.length })
      return
    }

    // ── 租户 ────────────────────────────────────────────────
    if (sub === '/tenants' && method === 'GET') {
      json(res, 200, { tenants: listTenants(usageDb) })
      return
    }

    if (sub === '/tenants' && method === 'POST') {
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }
      try {
        // 返回的 key 是明文，**只有这一次**。之后只能轮换不能查回。
        const created = createTenant(usageDb, body)
        log(`[tenant] 已创建租户 ${created.tenant.id}`)
        json(res, 201, { tenant: created.tenant, key: created.key })
      } catch (error) {
        json(res, error instanceof TenantError ? error.status : 500, {
          error: String(error?.message ?? error),
          code: error instanceof TenantError ? error.code : 'server_error',
        })
      }
      return
    }

    const tenantKeyMatch = /^\/tenants\/([^/]+)\/rotate-key$/.exec(sub)
    if (tenantKeyMatch !== null && method === 'POST') {
      try {
        const rotated = rotateKey(usageDb, decodeURIComponent(tenantKeyMatch[1]))
        log(`[tenant] 已轮换租户 ${tenantKeyMatch[1]} 的 key`)
        json(res, 200, { tenant: rotated.tenant, key: rotated.key })
      } catch (error) {
        json(res, error instanceof TenantError ? error.status : 500, { error: String(error?.message ?? error) })
      }
      return
    }

    const tenantEnableMatch = /^\/tenants\/([^/]+)\/enabled$/.exec(sub)
    if (tenantEnableMatch !== null && method === 'POST') {
      const body = await readJson(req)
      try {
        const tenant = setTenantEnabled(usageDb, decodeURIComponent(tenantEnableMatch[1]), body?.enabled === true)
        json(res, 200, { ok: true, tenant })
      } catch (error) {
        json(res, error instanceof TenantError ? error.status : 500, { error: String(error?.message ?? error) })
      }
      return
    }

    const tenantMatch = /^\/tenants\/([^/]+)$/.exec(sub)
    if (tenantMatch !== null) {
      const id = decodeURIComponent(tenantMatch[1])
      if (method === 'GET') {
        const tenant = getTenant(usageDb, id)
        json(res, tenant === null ? 404 : 200, tenant === null ? { error: '租户不存在' } : { tenant })
        return
      }
      if (method === 'PATCH') {
        const body = await readJson(req)
        try {
          json(res, 200, { tenant: updateTenant(usageDb, id, body ?? {}) })
        } catch (error) {
          json(res, error instanceof TenantError ? error.status : 500, { error: String(error?.message ?? error) })
        }
        return
      }
      if (method === 'DELETE') {
        try {
          deleteTenant(usageDb, id)
          json(res, 200, { ok: true })
        } catch (error) {
          json(res, error instanceof TenantError ? error.status : 500, {
            error: String(error?.message ?? error),
            code: error instanceof TenantError ? error.code : 'server_error',
          })
        }
        return
      }
    }

    // ── 用量 ────────────────────────────────────────────────
    if (sub === '/usage' && method === 'GET') {
      const filter = {
        tenantId: url.searchParams.get('tenant') ?? undefined,
        model: url.searchParams.get('model') ?? undefined,
        account: url.searchParams.get('account') ?? undefined,
        client: url.searchParams.get('client') ?? undefined,
        from: url.searchParams.has('from') ? Number(url.searchParams.get('from')) : undefined,
        to: url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined,
        groupBy: url.searchParams.get('groupBy') ?? undefined,
        failOnly: url.searchParams.get('failOnly') === '1',
      }
      const result = queryUsage(usageDb, filter)
      json(res, 200, {
        ...result,
        latency: latencyPercentiles(usageDb, filter),
        storage: usageStats(usageDb),
      })
      return
    }

    if (sub === '/usage/recent' && method === 'GET') {
      const rows = listRecent(usageDb, {
        limit: Number(url.searchParams.get('limit') ?? 50),
        beforeId: url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null,
        filter: {
          tenantId: url.searchParams.get('tenant') ?? undefined,
          model: url.searchParams.get('model') ?? undefined,
          failOnly: url.searchParams.get('failOnly') === '1',
        },
      })
      json(res, 200, { rows, nextCursor: rows.length > 0 ? rows[rows.length - 1].id : null })
      return
    }

    if (sub === '/flow/events' && method === 'GET') {
      const cursorParam = url.searchParams.get('cursor')
      const result = flowEvents(usageDb, {
        cursor: cursorParam === 'latest' ? 'latest' : (cursorParam !== null ? Number(cursorParam) : 0),
        limit: Number(url.searchParams.get('limit') ?? 50),
      })
      json(res, 200, result)
      return
    }

    // ── 每日签到 / 领取积分 ─────────────────────────────────
    //
    // 与续期一样：**串行**处理，账号之间留间隔。
    // 签到是写操作，瞬时并发容易触发风控。
    if (sub === '/claims/status' && method === 'GET') {
      const force = url.searchParams.get('force') === '1'
      const cached = claimStatusCache
      if (!force && Date.now() - cached.at < CLAIM_STATUS_TTL_MS && (cached.value !== null || cached.pending !== null)) {
        // 缓存或上一次仍在查：都不再多打一轮上游
        json(res, 200, cached.value ?? await cached.pending)
        return
      }
      const pendingClaim = collectClaimStatus()
      cached.pending = pendingClaim
      const payload = await pendingClaim.finally(() => {
        if (cached.pending === pendingClaim) cached.pending = null
      })
      cached.at = Date.now()
      cached.value = payload
      json(res, 200, payload)
      return
    }

    if (sub === '/claims/run' && method === 'POST') {
      const state = await store.read()
      const results = []

      // 各渠道的签到语义不同，逐个分派。
      // codebuddy 是"领新积分"，商汤是"续期已有的"——都归到 kind 里让前端统一展示。
      for (const account of state.accounts) {
        if (account.enabled === false) continue
        const providerId = String(account.provider ?? 'buddy')
        if (!hasProvider(providerId)) continue

        try {
          if (providerId === 'buddy') {
            const outcome = await claimBuddyCheckin(account.credential, getProvider(providerId))
            results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })
            if (outcome.kind === 'claimed') {
              log(`[claim] ${account.nickname} 领到 ${outcome.credit} credit（连续 ${outcome.streakDays} 天）`)
            }
          } else if (providerId === 'raccoon') {
            // 商汤不能自动领，只查状态。可领时把「待领取」记进结果，
            // 让前端能提醒用户去浏览器点一下。
            const status = await fetchRaccoonClaimStatus(account.credential)
            const outcome = status.claimable === true
              ? { kind: 'needs-manual', points: status.points, message: `今日 ${status.points || 300} 积分待手动领取` }
              : status.claimable === false
                ? { kind: 'already', points: status.claimedPoints ?? 0, message: '今天已领取' }
                : { kind: 'failed', message: status.reason ?? '查询失败' }
            results.push({ id: account.id, nickname: account.nickname, provider: providerId, ...outcome })
            if (outcome.kind === 'needs-manual') {
              log(`[claim] ${account.nickname} 商汤：${outcome.message}`)
            }
          }
        } catch (error) {
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: providerId,
            kind: 'failed',
            message: String(error?.message ?? error).slice(0, 150),
          })
        }
        // 签到是写操作，账号之间留足够间隔
        await new Promise(resolve => setTimeout(resolve, 800))
      }

      const claimed = results.filter(r => r.kind === 'claimed')
      const totalCredit = claimed.reduce((sum, r) => sum + (r.credit ?? 0), 0)
      log(`[claim] 签到完成：${claimed.length}/${results.length} 成功，共 ${totalCredit} credit`)
      json(res, 200, { results, claimedCount: claimed.length, totalCredit })
      return
    }

    // 商汤：只申请令牌，不领取（安全，不消耗额度）
    const prepareMatch = /^\/claims\/prepare\/([^/]+)$/.exec(sub)
    if (prepareMatch !== null && method === 'POST') {
      const accountId = decodeURIComponent(prepareMatch[1])
      const state = await store.read()
      const account = state.accounts.find(a => a.id === accountId)
      if (account === undefined) {
        json(res, 404, { error: '账号不存在' })
        return
      }
      if (account.provider !== 'raccoon') {
        json(res, 400, { error: '该渠道不需要 prepare 步骤' })
        return
      }

      const prepared = await prepareRaccoonClaim(account.credential, getProvider('raccoon'))
      json(res, prepared.ok ? 200 : 502, prepared)
      return
    }

    // 商汤：带滑块结果提交领取
    if (sub === '/claims/raccoon' && method === 'POST') {
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }
      const accountId = String(body.accountId ?? '')
      const state = await store.read()
      const account = state.accounts.find(a => a.id === accountId)
      if (account === undefined) {
        json(res, 404, { error: '账号不存在' })
        return
      }

      const outcome = await claimRaccoonPoints(account.credential, getProvider('raccoon'), {
        claimToken: String(body.claimToken ?? ''),
        captchaParam: String(body.captchaParam ?? ''),
      })
      if (outcome.kind === 'claimed') {
        log(`[claim] ${account.nickname} 领到 ${outcome.points} points`)
        // 余额变了，清缓存让下次查询拿到新值
        pool.invalidateBalance(account.id)
      }
      json(res, outcome.kind === 'claimed' ? 200 : 400, outcome)
      return
    }

    // ── 通知设置（企业微信）─────────────────────────────────
    if (sub === '/settings/notify' && method === 'GET') {
      const settings = await config.load()
      json(res, 200, {
        // 不回显完整 webhook：它含 key，等同于凭据。
        // 只给是否已配置 + 打码后的尾巴，够用户确认配的是哪一条。
        wecomConfigured: typeof settings.wecomWebhookUrl === 'string' && settings.wecomWebhookUrl !== '',
        wecomHint: maskWebhook(settings.wecomWebhookUrl),
      })
      return
    }

    if (sub === '/settings/notify' && method === 'POST') {
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }

      const raw = String(body.wecomWebhookUrl ?? '').trim()

      // 空串 = 清空配置。
      // 非空时必须是企微官方域名 —— 这个字段会被 POST，不做校验等于开了个
      // SSRF 口子：谁都能让网关往任意地址发请求。
      if (raw !== '' && !/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9-]+$/.test(raw)) {
        json(res, 400, {
          error: '地址格式不对。应以 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key= 开头',
        })
        return
      }

      await config.patch({ wecomWebhookUrl: raw })
      log(raw === '' ? '[notify] 已清空企微 webhook' : '[notify] 企微 webhook 已更新')
      json(res, 200, { ok: true, wecomConfigured: raw !== '', wecomHint: maskWebhook(raw) })
      return
    }

    // 发一条测试消息，确认地址与网络都通
    if (sub === '/settings/notify/test' && method === 'POST') {
      const settings = await config.load()
      if (typeof settings.wecomWebhookUrl !== 'string' || settings.wecomWebhookUrl === '') {
        json(res, 400, { error: '还没配置 webhook' })
        return
      }
      const ok = await notifyWebhook(settings.wecomWebhookUrl, {
        title: 'Token Gateway 测试消息',
        lines: [
          '**来源**：管理台手动测试',
          '**含义**：收到这条说明 webhook 地址与网络都正常',
          '**接下来**：渠道熔断与商汤待领取会推到这里',
        ],
      })
      log(`[notify] 测试推送${ok ? '成功' : '失败'}`)
      json(res, ok ? 200 : 502, ok
        ? { ok: true }
        : { error: '推送失败。检查 webhook 地址是否有效、该消息推送是否还在群里' })
      return
    }

    // ── 定时签到任务 ────────────────────────────────────────
    if (sub === '/schedule' && method === 'GET') {
      if (scheduler === null) {
        json(res, 503, { error: '定时任务未启用' })
        return
      }
      const state = await scheduler.read()
      json(res, 200, {
        schedule: state.schedule,
        nextRunAt: await scheduler.nextRunAt(),
        lastRunAt: state.lastRunAt,
        history: state.history.slice(0, 10),
      })
      return
    }

    if (sub === '/schedule' && method === 'POST') {
      if (scheduler === null) {
        json(res, 503, { error: '定时任务未启用' })
        return
      }
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }
      const schedule = await scheduler.configure({
        enabled: body.enabled,
        hour: body.hour,
        minute: body.minute,
      })
      log(`[scheduler] 配置更新：${schedule.enabled ? '启用' : '停用'}，每天 ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}（北京时间）`)
      json(res, 200, { schedule, nextRunAt: await scheduler.nextRunAt() })
      return
    }

    if (sub === '/schedule/run' && method === 'POST') {
      if (scheduler === null) {
        json(res, 503, { error: '定时任务未启用' })
        return
      }
      // 直接复用 scheduler 的 runNow，保证「立即执行」与定时执行走同一条路
      const entry = await scheduler.runNow('manual')
      json(res, 200, entry)
      return
    }

    // ── 渠道状态与熔断 ──────────────────────────────────────
    if (sub === '/channels' && method === 'GET') {
      const tripped = channelStore === null ? [] : await channelStore.list()
      const state = await store.read()
      const accountCount = new Map()
      for (const account of state.accounts) {
        const id = String(account.provider ?? 'buddy')
        accountCount.set(id, (accountCount.get(id) ?? 0) + 1)
      }
      json(res, 200, {
        channels: listProviders().map(provider => {
          const hit = tripped.find(t => t.id === provider.id)
          return {
            id: provider.id,
            displayName: provider.displayName,
            accountCount: accountCount.get(provider.id) ?? 0,
            disabled: hit !== undefined,
            reason: hit?.reason ?? null,
            errorCode: hit?.errorCode ?? null,
            triggeredAt: hit?.triggeredAt ?? null,
            sample: hit?.sample ?? null,
            occurrences: hit?.occurrences ?? 0,
            until: Number(hit?.until ?? 0) || null,
            autoPaused: Number(hit?.until ?? 0) > 0,
          }
        }),
      })
      return
    }

    const channelClearMatch = /^\/channels\/([^/]+)\/clear$/.exec(sub)
    if (channelClearMatch !== null && method === 'POST') {
      if (channelStore === null) {
        json(res, 503, { error: '熔断功能未启用' })
        return
      }
      const channelId = decodeURIComponent(channelClearMatch[1])
      await channelStore.clear(channelId)
      await pool.refreshTripped().catch(() => null)
      log(`[breaker] 渠道 ${channelId} 已人工解除熔断`)
      json(res, 200, { ok: true })
      return
    }

    if (sub === '/channels/clear-all' && method === 'POST') {
      if (channelStore === null) {
        json(res, 503, { error: '熔断功能未启用' })
        return
      }
      await channelStore.clearAll()
      await pool.refreshTripped().catch(() => null)
      log('[breaker] 全部渠道熔断已解除')
      json(res, 200, { ok: true })
      return
    }

    // ── 全局续期 ────────────────────────────────────────────
    //
    // 逐个账号续，**串行**且每个之间留间隔：并发续期等于对上游瞬时打一堆
    // token 刷新请求，容易触发风控。
    if (sub === '/accounts/refresh-all' && method === 'POST') {
      const state = await store.read()
      const candidates = state.accounts.filter(a => a.enabled !== false)
      const results = []

      for (const account of candidates) {
        const providerId = String(account.provider ?? 'buddy')
        try {
          if (!isRefreshable(account.credential)) {
            results.push({
              id: account.id,
              nickname: account.nickname,
              provider: providerId,
              ok: false,
              reason: '没有 refresh_token，需要重新登录',
            })
            continue
          }
          if (!hasProvider(providerId)) {
            results.push({
              id: account.id,
              nickname: account.nickname,
              provider: providerId,
              ok: false,
              reason: `渠道 ${providerId} 未注册`,
            })
            continue
          }
          const fresh = await getProvider(providerId).refreshCredential(account.credential)
          await pool.updateCredential(account.id, fresh)
          results.push({ id: account.id, nickname: account.nickname, provider: providerId, ok: true })
        } catch (error) {
          results.push({
            id: account.id,
            nickname: account.nickname,
            provider: providerId,
            ok: false,
            reason: String(error?.message ?? error).slice(0, 200),
          })
        }
        // 账号之间留间隔，避免瞬时并发刷新
        await new Promise(resolve => setTimeout(resolve, 300))
      }

      const okCount = results.filter(r => r.ok).length
      log(`[refresh] 全局续期完成：成功 ${okCount}/${results.length}`)
      json(res, 200, { results, okCount, total: results.length })
      return
    }

    // ── 回填昵称 ────────────────────────────────────────────
    if (sub === '/accounts/fill-nicknames' && method === 'POST') {
      const state = await store.read()
      // 不只看空昵称：展示名改成手机号优先后，已存的英文昵称也该刷新。
      // 停用的账号也要处理——它在列表里照样显示，名字错了同样看不懂。
      // 用户手改过的名字也一并刷新：这个接口由用户主动点按钮触发。
      const targets = state.accounts
      const results = []

      for (const account of targets) {
        const providerId = String(account.provider ?? 'buddy')
        try {
          const provider = hasProvider(providerId) ? getProvider(providerId) : null
          if (provider === null || typeof provider.fetchUserInfo !== 'function') {
            results.push({ id: account.id, ok: false, reason: '该渠道不支持查询昵称' })
            continue
          }
          const info = await provider.fetchUserInfo(account.credential)
          if (info === null || String(info.nickname ?? '') === '') {
            results.push({ id: account.id, ok: false, reason: '上游没有返回昵称' })
            continue
          }
          await pool.renameAccount(account.id, info.nickname)
          results.push({ id: account.id, ok: true, nickname: info.nickname })
        } catch (error) {
          results.push({ id: account.id, ok: false, reason: String(error?.message ?? error).slice(0, 150) })
        }
        await new Promise(resolve => setTimeout(resolve, 300))
      }

      log(`[nickname] 回填完成：${results.filter(r => r.ok).length}/${results.length}`)
      json(res, 200, { results })
      return
    }

    // ── 组合路由 ────────────────────────────────────────────
    if (sub === '/combos' && method === 'GET') {
      if (comboStore === null) {
        json(res, 200, { combos: [], providers: [] })
        return
      }
      const state = await comboStore.read()
      json(res, 200, {
        combos: state.combos,
        // 顺带返回已注册渠道，前端配成员时用
        providers: listProviders().map(p => ({ id: p.id, displayName: p.displayName })),
      })
      return
    }

    if (sub === '/combos' && method === 'POST') {
      if (comboStore === null) {
        json(res, 503, { error: '组合路由未启用' })
        return
      }
      const body = await readJson(req)
      if (body === null) {
        json(res, 400, { error: '请求体不是合法 JSON' })
        return
      }
      const errors = validateCombo(body)
      if (errors.length > 0) {
        json(res, 400, { error: errors.join('；'), errors })
        return
      }

      const combo = normalizeCombo(body)
      const state = await comboStore.read()
      if (state.combos.some(c => c.name === combo.name)) {
        json(res, 409, { error: `组合 ${combo.name} 已存在` })
        return
      }
      await comboStore.mutate(s => ({ ...s, combos: [...s.combos, combo] }))
      log(`[combo] 已创建 ${combo.name}（${combo.members.length} 个成员）`)
      json(res, 201, { combo })
      return
    }

    const comboMatch = /^\/combos\/([^/]+)$/.exec(sub)
    if (comboMatch !== null) {
      if (comboStore === null) {
        json(res, 503, { error: '组合路由未启用' })
        return
      }
      const name = decodeURIComponent(comboMatch[1])

      if (method === 'GET') {
        const state = await comboStore.read()
        const combo = state.combos.find(c => c.name === name)
        json(res, combo === undefined ? 404 : 200,
          combo === undefined ? { error: '组合不存在' } : { combo })
        return
      }

      if (method === 'PUT') {
        const body = await readJson(req)
        if (body === null) {
          json(res, 400, { error: '请求体不是合法 JSON' })
          return
        }
        const errors = validateCombo({ ...body, name })
        if (errors.length > 0) {
          json(res, 400, { error: errors.join('；'), errors })
          return
        }
        const combo = normalizeCombo({ ...body, name })
        const state = await comboStore.mutate(s => {
          const idx = s.combos.findIndex(c => c.name === name)
          if (idx === -1) return undefined
          const next = [...s.combos]
          next[idx] = combo
          return { ...s, combos: next }
        })
        const found = state.combos.some(c => c.name === name)
        json(res, found ? 200 : 404, found ? { combo } : { error: '组合不存在' })
        return
      }

      if (method === 'DELETE') {
        const before = (await comboStore.read()).combos.length
        const state = await comboStore.mutate(s => {
          const next = s.combos.filter(c => c.name !== name)
          return next.length === s.combos.length ? undefined : { ...s, combos: next }
        })
        const deleted = state.combos.length < before
        log(`[combo] ${deleted ? '已删除' : '删除失败'} ${name}`)
        json(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: '组合不存在' })
        return
      }
    }

    if (sub === '/usage/export' && method === 'GET') {
      const filter = {
        tenantId: url.searchParams.get('tenant') ?? undefined,
        model: url.searchParams.get('model') ?? undefined,
        from: url.searchParams.has('from') ? Number(url.searchParams.get('from')) : undefined,
        to: url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined,
      }
      // ⚠️ 导出必须能覆盖全部匹配行，否则对账会丢数据。
      // 用游标翻页把所有页取完；上限 20 页（1 万行）是为了防单次请求失控，
      // 超出时在响应里明确告知，而不是静默截断。
      const PAGE = 500
      const MAX_PAGES = 20
      const rows = []
      let cursor = null
      let truncated = false
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const batch = listRecent(usageDb, { limit: PAGE, beforeId: cursor, filter })
        rows.push(...batch)
        if (batch.length < PAGE) break
        cursor = batch[batch.length - 1].id
        if (page === MAX_PAGES - 1) truncated = true
      }

      const header = 'ts,rid,tenant,client,model,account,stream,ok,status,ms,prompt_tokens,completion_tokens,cache_hit_tokens,credit,error_kind'
      const csv = [header]
      for (const row of rows) {
        csv.push([
          new Date(row.ts).toISOString(), row.rid, row.tenantId, row.client, row.model, row.account,
          row.stream ? 1 : 0, row.ok ? 1 : 0, row.status, row.ms,
          row.promptTokens, row.completionTokens, row.cacheHitTokens, row.credit,
          row.errorKind ?? '',
        ].map(value => {
          const text = String(value)
          return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
        }).join(','))
      }
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="usage.csv"',
        // 明确告知是否取全，别让对账的人以为拿到的是全部
        'x-export-rows': String(rows.length),
        'x-export-truncated': truncated ? '1' : '0',
        ...corsHeaders(),
      })
      res.end(`${csv.join('\n')}\n`)
      return
    }

    json(res, 404, { error: `未知管理接口：${method} ${sub}` })
  }

  /**
   * 模型目录：按 TTL 缓存，**聚合所有已注册渠道**。
   *
   * 每个渠道拉一次，挑该渠道一个可用账号。某个渠道拉不到不影响其它渠道——
   * 它只会少几个模型，而不是让整个目录为空。
   *
   * 不合并同名模型：渠道之间的模型 ID 并不通用（buddy 的 deepseek-v4.1-flash
   * 与 raccoon 的 sn-deepseek-v4-1-flash 是两个字符串）。想跨渠道分流用 combo。
   */
  async function listModels() {
    const settings = await config.load()
    if (modelsCache.value !== null && Date.now() - modelsCache.at < settings.modelsTtlMs) {
      // 缓存里只有上游模型。组合是本地数据、不发上游请求，所以即使模型缓存
      // 命中也要现拼——否则新建的组合要等 TTL 过期才出现，用户会以为没保存。
      return withCombos(modelsCache.value)
    }

    const state = await store.read()
    const providerIds = [...new Set(
      state.accounts
        .filter(a => a.enabled !== false)
        .map(a => String(a.provider ?? 'buddy')),
    )].filter(id => hasProvider(id))

    if (providerIds.length === 0) {
      // 没账号时退回缓存（哪怕过期），至少让 /v1/models 不至于 500。
      return modelsCache.value ?? []
    }

    const collected = []
    for (const providerId of providerIds) {
      try {
        const picked = await pool.pick('', new Set(), providerId, { queueTimeoutMs: 0 })
        if (picked === null) {
          log(`[models] ${providerId} 无可用账号，跳过`)
          continue
        }
        try {
          const models = await getProvider(providerId).fetchModels(picked.credential)
          for (const m of models ?? []) {
            collected.push({ ...m, provider: providerId })
          }
        } finally {
          pool.release(picked.account.id)
        }
      } catch (error) {
        // 单个渠道失败只记日志，不影响其它渠道
        log(`[models] ${providerId} 拉取失败：${error?.message ?? error}`)
      }
    }

    collected.sort((a, b) =>
      String(a.provider).localeCompare(String(b.provider)) || String(a.id).localeCompare(String(b.id)))


    if (collected.length > 0) {
      modelsCache.value = collected
      modelsCache.at = Date.now()
      return withCombos(collected)
    }
    return withCombos(modelsCache.value ?? [])
  }

    /**
     * 把组合拼进模型列表。
     *
     * **不进缓存**：组合是本地数据，读它不发上游请求；而缓存会让刚建好的组合
     * 消失到 TTL 过期，用户会以为没保存成功。
     *
     * 组合的服务端名字是 `combo/<name>`。列表里必须给出这个完整形式——只给
     * `<name>` 会让人直接拿它去调然后 404。
     */
    async function withCombos(models) {
      if (comboStore === null) return models
      const list = Array.isArray(models) ? [...models] : []
      if (list.some(m => m.isCombo === true)) return list

      try {
        const comboState = await comboStore.read()
        for (const combo of comboState.combos ?? []) {
          if (combo.enabled === false) continue
          const members = (combo.members ?? [])
            .filter(m => m.enabled !== false)
            .map(m => `${m.provider}/${m.model}`)
            .join(' → ')
          list.push({
            id: `combo/${combo.name}`,
            name: combo.description || combo.name,
            object: 'model',
            owned_by: 'combo',
            provider: 'combo',
            isCombo: true,
            description: members === '' ? '组合路由' : `组合：${members}`,
            // 组合也要声明推理档位，否则在客户端里选不了强度。
            // 判据是「全部主成员都支持」——混一个不支持的进来，抽到它时
            // reasoning_effort 会被忽略，用户以为选了强度实际没生效。
            supportsReasoning: comboSupportsReasoning(combo, list),
          })
        }
      } catch (error) {
        log(`[models] 读取组合失败：${error?.message ?? error}`)
      }
      return list
    }

  /**
   * 组合是否整体支持推理强度。
   *
   * 只有全部主成员（非兜底）都支持才算——混一个不支持的进来，
   * 抽到它时 `reasoning_effort` 会被忽略，用户选了强度却没生效，
   * 这比干脆不给选项更糟。
   */
  function comboSupportsReasoning(combo, catalog) {
    const primary = (combo.members ?? [])
      .filter(m => m !== null && typeof m === 'object' && m.enabled !== false && m.fallbackOnly !== true)
    if (primary.length === 0) return false

    return primary.every(member => {
      const row = catalog.find(entry =>
        String(entry.id) === String(member.model)
        && String(entry.provider ?? '') === String(member.provider),
      )
      return row?.supportsReasoning === true
    })
  }

  // ── 工具 ──────────────────────────────────────────────────

  /**
   * 用请求带来的 key 解析租户。
   *
   * 返回 tenant 对象或 null。null 时已经回好 401 —— 此时**不记 usage**，
   * 因为还不知道请求属于谁（spec §4）。
   */
  function requireTenant(req, res) {
    const presented = bearerOf(req)
    const tenant = resolveByKey(usageDb, presented)
    if (tenant === null) {
      openAiError(res, 401, 'invalid_request_error', '缺少或错误的 API key')
      return null
    }
    return tenant
  }

  /** 管理接口的 key 校验保持原样：它与租户体系无关。 */
  function requireAdmin(req, res) {
    const expected = loadedAdminKey
    const presented = bearerOf(req) || String(req.headers['x-admin-key'] ?? '')
    if (!keyEquals(presented, expected)) {
      json(res, 401, { error: '缺少或错误的 admin key' })
      return false
    }
    return true
  }

  // 管理密钥在 index.js 启动时注入，供同步校验读取。
  let loadedAdminKey = ''

  return {
    server,
    /**
     * 启动前注入管理密钥。
     *
     * 调用密钥不再注入 —— 租户 key 存在 usage.db 里、按请求实时解析，
     * 这样轮换 key 无需重启服务。
     */
    primeKeys(settings) {
      loadedAdminKey = settings.adminKey
    },
    async listen() {
      const settings = await config.load()
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(settings.port, settings.host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      return server.address()
    },
    async close() {
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections?.()
      })
    },
  }
}

// ── 通用工具 ─────────────────────────────────────────────────

function bearerOf(req) {
  const header = String(req.headers.authorization ?? '')
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return String(req.headers['x-api-key'] ?? '')
}

/** 上游账号身份：优先 user_id（登录时下发），缺失时退到 access_token。 */
/**
 * 上游账号身份。
 *
 * ⚠️ 必须带渠道前缀：buddy 的 user_id 与 raccoon 的 user_id 是两套命名空间，
 * 不加前缀会把两个不同渠道的同名账号误判成同一个，导致登录时覆盖掉另一个。
 */
function identityOf(credential, provider = 'buddy') {
  const userId = typeof credential?.user_id === 'string' ? credential.user_id.trim() : ''
  if (userId !== '') return `${provider}|uid:${userId}`
  const token = typeof credential?.access_token === 'string' ? credential.access_token : ''
  return token === '' ? '' : `${provider}|tok:${token}`
}

/**
 * 打码 webhook，只露出足以辨认的尾巴。
 *
 * webhook 里的 key 等同于凭据——拿到它就能往群里发消息。所以接口不回显完整值，
 * 用户看到 `…a1b2c3d4` 能确认"这是我建的那条"，但拿不到可用的 key。
 */
function maskWebhook(url) {
  if (typeof url !== 'string' || url === '') return ''
  const match = /key=([A-Za-z0-9-]+)$/.exec(url)
  if (match === null) return '（已配置）'
  const key = match[1]
  return key.length <= 8 ? `…${key}` : `…${key.slice(-8)}`
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-admin-key',
  }
}

function json(res, status, payload) {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...corsHeaders() })
  res.end(JSON.stringify(payload))
}

function openAiError(res, status, code, message) {
  json(res, status, { error: { message, type: code, code } })
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    // 图片 base64 可能很大，给到 64MB；再大就拒绝，避免把内存吃穿。
    if (size > 64 * 1024 * 1024) return null
    chunks.push(chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 调用方断开时中止上游请求，别让上游继续烧积分。
 *
 * ⚠️ 必须监听 **res**，不是 req。`handleChat` 之前已经 readJson(req) 把请求体
 * 读完，`req` 的 close 早已触发、`readableEnded` 恒为 true，所以用
 * `req.once('close')` + `!req.readableEnded` 守卫的写法**永远不成立**——
 * 客户端走了，上游照样生成全额计费。正确信号是响应的 close 且未正常写完。
 */
function abortSignalOf(req, res) {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  return controller.signal
}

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

/** 019：可被 AbortSignal 中断的等待。 */
function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (!(ms > 0)) { resolve(); return }
    let timer = null
    const done = () => {
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

/** 019：把 in-band/JSON 错误体里的排队信息转成可重试的 queued 错误。 */
function queuedErrorFrom(value, status) {
  const parsed = parseQueuedError(value)
  if (parsed === null) return null
  const error = new UpstreamError('上游排队中', {
    status: status ?? 429,
    code: QUEUE_BUSINESS_CODE,
    kind: 'queued',
    retryable: true,
  })
  error.queued = true
  error.retryAfterMs = queuedDelayMs(parsed)
  return error
}

/** 从一坨 SSE 文本里找 in-band 错误帧。 */
function detectInbandError(text) {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (payload === '' || payload === '[DONE]') continue
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    const found = inbandOfObject(chunk)
    if (found !== null) return found
  }
  return null
}

/**
 * 判断一个 SSE 帧/JSON 对象是不是「伪装成正常响应的错误」。
 *
 * 已知形态：`{code: 6004, msg: '...', resetAt: <unix秒>}`（限流）、
 * `{error: {message, code}}`（通用错误）。正常帧一定带 `choices`，所以
 * 只要没有 choices 又有 code/error，就按错误处理。
 */
function inbandOfObject(chunk) {
  if (chunk === null || typeof chunk !== 'object') return null
  if (Array.isArray(chunk.choices) && chunk.choices.length > 0) return null
  const hasError = chunk.error !== undefined && chunk.error !== null
  const code = Number(chunk.code ?? chunk.error?.code ?? 0)
  if (!hasError && !(Number.isFinite(code) && code !== 0)) return null

  const message = String(
    chunk.msg ?? chunk.message ?? chunk.error?.message ?? `上游返回错误 code=${code || '?'}`,
  )
  let resetAtMs = null
  const raw = Number(chunk.resetAt ?? chunk.extra?.resetAt ?? 0)
  if (Number.isFinite(raw) && raw > 0) resetAtMs = raw > 1e12 ? raw : raw * 1000
  return { message, code: Number.isFinite(code) ? code : 0, resetAtMs }
}
