/**
 * HTTP 层装配：对外 OpenAI 兼容接口 + 管理接口 + 管理台页面。
 *
 * 换号重试在这里完成，不在下游——调用方（别的 agent、别的项目）应该像用
 * 一个普通 OpenAI 端点那样用它，不该知道背后有几个账号、哪个被限流了。
 *
 * 本文件只做**装配**：创建共享状态、把请求分派到各域模块。具体逻辑在
 * chat/（对话与流式转发）、admin/（管理接口）下，按域分文件，改一处不必读全部。
 */

import http from 'node:http'

import { keyEquals } from './config.js'
import { checkModelAllowed, resolveByKey } from './tenant.js'
import { createBillingContext } from './billing.js'
import { bearerOf, corsHeaders, json, openAiError, readJson } from './shared/http.js'
import { createModelCatalog } from './chat/models.js'
import { handleChat } from './chat/chat.js'
import { handleResponses } from './chat/responses.js'
import { SessionAffinity } from './session-affinity.js'
import { handleAdmin } from './admin/routes.js'
import { serveAdminPage, serveVendorAsset, serveAdminAsset } from './admin/static.js'

/** 推理强度档位：上游接受 reasoning_effort，档位越高思考 token 越多。 */
const REASONING_EFFORTS = ['low', 'medium', 'high']

export function createServer({ config, pool, store, usageDb, comboStore = null, channelStore = null, scheduler = null, ledgerScheduler = null, billing = null, affinity = null, log = () => {} }) {
  const loginSessions = new Map()
  const modelsCache = { at: 0, value: null }
  const runtime = { enabled: true }
  // 签到状态查询很慢（逐账号串行 + 间隔），但结果在几分钟内不会变：
  // 缓存 30 秒，并发请求合并成一次；force=1 绕过缓存。
  const claimStatusCache = { at: 0, value: null, pending: null }
  const models = createModelCatalog({ pool, store, config, comboStore, log, modelsCache })
  // 030：入口会把自己的 billing 注入进来（台账与选号共用同一份缓存），
  // 测试/嵌入式直接调 createServer 时仍自建一份，行为不变。
  const billingCtx = billing ?? createBillingContext()
  const sessionAffinity = affinity ?? new SessionAffinity()

  // 各域模块共用的上下文。显式传 ctx 而不是靠闭包捕获，模块才可单独测试。
  const ctx = {
    config, pool, store, usageDb, comboStore, channelStore, scheduler, ledgerScheduler, log,
    modelsCache, runtime, loginSessions, claimStatusCache, models, billing: billingCtx,
    affinity: sessionAffinity,
  }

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
        sessions: sessionAffinity.stats(),
        uptimeSec: Math.floor(process.uptime()),
      })
      return
    }

    // ── 对外 OpenAI 兼容 ─────────────────────────────────────
    if (routePath === '/v1/models') {
      const tenant = requireTenant(req, res)
      if (tenant === null) return
      const all = await models.listModels()
      // 租户白名单外的不列出来——否则调用方会选一个必然 403 的模型。
      // 白名单存的是按渠道分组的对象（或旧扁平数组），必须用 checkModelAllowed 判，
      // 直接 .includes 在对象形态上会 TypeError（500）。combo 模型走自己的 ID。
      const visible = tenant.allowedModels === null
        ? all
        : all.filter(model => model.isCombo === true || checkModelAllowed(tenant, model.id))
      json(res, 200, { object: 'list', data: visible.map(publicModel) })
      return
    }

    if (routePath === '/v1/chat/completions' || routePath === '/v1/responses') {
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
      if (routePath === '/v1/responses') {
        await handleResponses(ctx, req, res, body, tenant)
      } else {
        await handleChat(ctx, req, res, body, tenant)
      }
      return
    }

    // ── 管理台页面与静态资源 ─────────────────────────────────
    if (routePath === '/admin' || routePath === '/') {
      await serveAdminPage(res)
      return
    }
    if (routePath.startsWith('/admin/vendor/')) {
      await serveVendorAsset(req, res, routePath.slice('/admin/vendor/'.length))
      return
    }
    if (routePath.startsWith('/admin/assets/')) {
      await serveAdminAsset(req, res, routePath.slice('/admin/assets/'.length))
      return
    }

    // ── 管理 API ────────────────────────────────────────────
    if (routePath.startsWith('/admin/api/')) {
      if (!requireAdmin(req, res)) return
      await handleAdmin(ctx, req, res, routePath.slice('/admin/api'.length), url)
      return
    }

    openAiError(res, 404, 'not_found_error', `没有这个路由：${req.method} ${routePath}`)
  }

  /** 对外的模型条目形状。与管理台内部形状分开，避免内部字段外泄。 */
  function publicModel(model) {
    return {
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
      // 上游（codebuddy / 商汤）都接受 `reasoning_effort`，实测档位越高
      // 思考 token 越多（low 13 → max 33），说明这个字段真的生效而不是被忽略。
      ...(model.supportsReasoning === true
        ? {
            reasoning: {
              efforts: (Array.isArray(model.efforts) && model.efforts.length > 0 ? model.efforts : REASONING_EFFORTS).map(id => ({
                id,
                name: id.charAt(0).toUpperCase() + id.slice(1),
                canonical: id,
              })),
              default: 'medium',
              openai_efforts: [...(Array.isArray(model.efforts) && model.efforts.length > 0 ? model.efforts : REASONING_EFFORTS)],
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
        ? { is_combo: true, provider: 'combo', description: model.description }
        : {}),
    }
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
    affinity: sessionAffinity,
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
