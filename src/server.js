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

import { keyEquals } from './config.js'
import { chat, beginLogin, pollLogin, isFreeRate, UpstreamError, expiresAtMs, isRefreshable } from './upstream.js'
import { toAccountEntry, newAccountId } from './store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 登录会话有效期：5 分钟没完成就作废，避免 state 被无限期持有。 */
const LOGIN_TTL_MS = 5 * 60 * 1000

export function createServer({ config, pool, store, log = () => {} }) {
  const loginSessions = new Map()
  const modelsCache = { at: 0, value: null }
  const runtime = { enabled: true }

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
      if (!requireAccess(req, res)) return
      const models = await listModels()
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
        })),
      })
      return
    }

    if (routePath === '/v1/chat/completions') {
      if (!requireAccess(req, res)) return
      if (!runtime.enabled) {
        openAiError(res, 503, 'service_unavailable', '网关已被管理员停用')
        return
      }
      const body = await readJson(req)
      if (body === null) {
        openAiError(res, 400, 'invalid_request_error', '请求体不是合法 JSON')
        return
      }
      await handleChat(req, res, body)
      return
    }

    // ── 管理台页面 ───────────────────────────────────────────
    if (routePath === '/admin' || routePath === '/') {
      const html = await fs.readFile(path.join(HERE, 'ui.html'), 'utf8')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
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
  // ⚠️ 这里有一条不可动摇的约定：**模型由调用方决定，服务端绝不改写、绝不降级、
  // 绝不因为某个模型限流就偷偷换成另一个**。换号是允许的（同一模型、不同账号），
  // 换模型不是——那会让调用方以为自己在用 A，实际在用 B，并破坏其可复现性。
  // 某个模型全池限流时，正确行为是返回 429 + 解禁时间，不是换一个能跑的。

  async function handleChat(req, res, body) {
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (model === '') {
      openAiError(res, 400, 'invalid_request_error', '缺少 model 字段')
      return
    }

    const settings = await config.load()
    const wantsStream = body.stream === true
    const signal = abortSignalOf(req, res)
    const tried = new Set()
    let lastError = null

    // 模型名必须命中目录白名单。
    // 它会被写进限流记忆（`limits[model]`）并渲染到管理台，接受任意字符串等于
    // 让调用方控制一个会被 innerHTML 渲染的键。白名单是最省事的根治。
    // 目录拉取失败（比如没有可用账号）时放行，否则会把「没账号」误报成「模型非法」。
    const known = await listModels().catch(() => [])
    if (known.length > 0 && !known.some(entry => entry.id === model)) {
      openAiError(
        res,
        404,
        'model_not_found',
        `没有这个模型：${model}。可用模型见 ${'/v1/models'}（共 ${known.length} 个）`,
      )
      return
    }
    for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
      const picked = await pool.pick(model, tried)
      if (picked === null) break
      tried.add(picked.account.id)

      try {
        const response = await chat(picked.credential, body, {
          signal,
          timeoutMs: settings.upstreamTimeoutMs,
        })
        // ⚠️ 先把响应交给下游，成功再记成功。
        // 反过来（旧实现）会在磁盘写失败时把「上游已生成且已计费」的请求报成
        // 502，下游据此重试 → 再烧一次额度；而且 relay 从未执行，上游响应体
        // 既不消费也不取消，连接悬空。
        await relay(response, res, wantsStream, model)
        await pool
          .reportSuccess(picked.account.id, model)
          .catch(error => log(`[chat] 记成功失败（不影响本次响应）：${error?.message ?? error}`))
        log(`[chat] model=${model} account=${picked.account.nickname} stream=${wantsStream}`)
        return
      } catch (error) {
        lastError = error
        if (!(error instanceof UpstreamError) || !error.retryable) break
        if (error.kind === 'rate_limited') {
          await pool.reportLimited(picked.account.id, model, error.resetAtMs)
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

    // 走到这里说明一个成功的都没有。优先给「全限流」这个最有解释力的答案。
    const limited = await pool.allLimitedFor(model)
    if (limited !== null && limited.empty) {
      openAiError(res, 503, 'no_account', '没有任何启用中的账号，请到管理台添加或启用账号')
      return
    }
    if (limited !== null) {
      rateLimited(res, model, limited)
      return
    }

    // 无法确认真的是「全部限流」（可能是重试次数少于账号数，或账号都在冷却）。
    // 这种情况仍按 429 + rate_limit_error 回，并尽量给出解禁时间——调用方
    // 需要知道「等一会儿再来」而不是「服务坏了」。
    if (lastError instanceof UpstreamError && lastError.kind === 'rate_limited') {
      rateLimited(res, model, await pool.limitedSummary(model))
      return
    }

    const status = lastError instanceof UpstreamError && lastError.status === 429 ? 429 : 502
    openAiError(
      res,
      status,
      lastError?.kind === 'template_blocked' ? 'template_blocked' : 'upstream_error',
      lastError?.message ?? '上游没有返回可用响应',
    )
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
  async function relay(response, res, wantsStream, model) {
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...corsHeaders(),
      })
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let sawDone = false
      let failed = null
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const text = decoder.decode(value, { stream: true })
          if (text.includes('[DONE]')) sawDone = true
          // 上游可能把错误塞进 200 的正文里（灰度改协议、模板拦截都可能）。
          // 帧内错误必须让下游看见，不能当成正常内容流过去。
          const inband = detectInbandError(text)
          if (inband !== null && failed === null) failed = inband
          if (!res.writableEnded) res.write(text)
        }
      } catch (error) {
        failed = failed ?? { message: String(error?.message ?? error), code: 'stream_interrupted' }
        throw error
      } finally {
        // ⚠️ 流被中途掐断时**不许**补 `[DONE]`。
        // 旧实现无条件补，于是「上游挂了、内容只出了一半」在下游看起来是一次
        // 完整成功的回复 —— 对 agent 来说半截代码比报错危险得多。
        if (!res.writableEnded) {
          if (failed !== null && !sawDone) {
            // 明确告知失败，而不是伪造正常结束。
            res.write(`data: ${JSON.stringify({ error: { message: failed.message, code: failed.code ?? 'stream_error', type: 'upstream_error' } })}\n\n`)
          } else if (!sawDone) {
            res.write('data: [DONE]\n\n')
          }
          res.end()
        }
      }
      return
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

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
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
        if (inband !== null) throw new UpstreamError(inband.message, {
          status: 429,
          code: inband.code,
          kind: inband.code === 6004 ? 'rate_limited' : 'server',
          retryable: true,
          resetAtMs: inband.resetAtMs ?? Date.now() + 3600_000,
        })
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
  }

  // ── 管理接口 ───────────────────────────────────────────────

  async function handleAdmin(req, res, sub, url) {
    const method = req.method ?? 'GET'

    if (sub === '/accounts' && method === 'GET') {
      json(res, 200, { accounts: await pool.list() })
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
        const identity = identityOf(credential)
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
      try {
        const { state, authUrl } = await beginLogin()
        loginSessions.set(state, { at: Date.now(), done: false })
        // 顺手清理过期会话，避免 Map 无限长。
        for (const [key, value] of loginSessions) {
          if (Date.now() - value.at > LOGIN_TTL_MS) loginSessions.delete(key)
        }
        json(res, 200, { state, authUrl, expiresInMs: LOGIN_TTL_MS })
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
        const credential = await pollLogin(state)
        if (credential === null) {
          json(res, 200, { done: false })
          return
        }
        const entry = toAccountEntry(credential, { nickname: credential.nickname })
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

    json(res, 404, { error: `未知管理接口：${method} ${sub}` })
  }

  /** 模型目录：按 TTL 缓存，用一个可用账号去拉。 */
  async function listModels() {
    const settings = await config.load()
    if (modelsCache.value !== null && Date.now() - modelsCache.at < settings.modelsTtlMs) {
      return modelsCache.value
    }
    const picked = await pool.pick('')
    if (picked === null) {
      // 没账号时退回缓存（哪怕过期），至少让 /v1/models 不至于 500。
      return modelsCache.value ?? []
    }
    try {
      const { fetchModels } = await import('./upstream.js')
      const models = await fetchModels(picked.credential)
      modelsCache.value = models
      modelsCache.at = Date.now()
      return models
    } catch (error) {
      log(`[models] 拉取失败：${error?.message ?? error}`)
      return modelsCache.value ?? []
    }
  }

  // ── 工具 ──────────────────────────────────────────────────

  function requireAccess(req, res) {
    const presented = bearerOf(req)
    // 用启动时注入的副本做同步校验；`primeKeys` 是唯一写入点。
    if (!keyEquals(presented, loadedAccessKey)) {
      openAiError(res, 401, 'invalid_request_error', '缺少或错误的 API key')
      return false
    }
    return true
  }

  function requireAdmin(req, res) {
    const expected = loadedAdminKey
    const presented = bearerOf(req) || String(req.headers['x-admin-key'] ?? '')
    if (!keyEquals(presented, expected)) {
      json(res, 401, { error: '缺少或错误的 admin key' })
      return false
    }
    return true
  }

  // 这两个在 index.js 启动时注入，供同步校验读取。
  let loadedAccessKey = ''
  let loadedAdminKey = ''

  return {
    server,
    /** 启动前把配置好的 key 注入，供同步 auth 使用。 */
    primeKeys(settings) {
      loadedAccessKey = settings.accessKey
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
function identityOf(credential) {
  const userId = typeof credential?.user_id === 'string' ? credential.user_id.trim() : ''
  if (userId !== '') return `uid:${userId}`
  const token = typeof credential?.access_token === 'string' ? credential.access_token : ''
  return token === '' ? '' : `tok:${token}`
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
