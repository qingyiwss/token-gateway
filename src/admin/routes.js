/**
 * 管理接口的路由表。
 *
 * 每个分支只做「解析参数 → 调对应模块 → 回 JSON」。其中「串行 + 间隔」的
 * 处理（续期、签到、查状态）是刻意的：这些请求打到共享账号上，瞬时并发
 * 会被上游判成异常调用。
 */

import {
  queryUsage, latencyPercentiles, listRecent, usageStats, flowEvents,
} from '../usage.js'
import {
  listTenants, createTenant, getTenant, rotateKey, setTenantEnabled, updateTenant,
  deleteTenant, TenantError,
} from '../tenant.js'
import { validateCombo } from '../combo.js'
import { toAccountEntry } from '../store.js'
import { normalizeCombo } from '../combo-store.js'
import { getProvider, hasProvider, listProviders } from '../providers/registry.js'
import { isRefreshable } from '../upstream.js'
import { notifyWebhook } from '../breaker.js'
import { prepareRaccoonClaim, claimRaccoonPoints } from '../claim/raccoon.js'
import { runCheckin } from '../checkin/runner.js'
import { corsHeaders, json, readJson } from '../shared/http.js'
import { maskWebhook } from '../shared/webhook.js'
import { identityOf } from '../shared/identity.js'
import { accounts } from './accounts.js'
import { collectClaimStatus } from './claims.js'
import { applyChannelSettings, readChannelSettings } from '../settings/channel-schema.js'
import { applySessionSettings, readSessionSettings } from '../settings/session-schema.js'

/** 登录会话多久后过期（毫秒）。上游没给有效期时也用这个值。 */
export const LOGIN_TTL_MS = 5 * 60 * 1000

// 以下三个管理操作会串行打共享账号（签到 / 全局续期 / 导出），同一时刻只允许
// 一个在跑：重复点击或并发请求会让同一账号被瞬时连打多次，触发上游风控。
let claimsRunInFlight = false
let refreshAllInFlight = false
let exportInFlight = false

export async function handleAdmin(ctx, req, res, sub, url) {
  const method = req.method ?? 'GET'
  const {
    config, pool, store, usageDb, comboStore, channelStore, scheduler, log, modelsCache,
    runtime, loginSessions, claimStatusCache, models, billing, affinity = null,
  } = ctx
  const { listModels } = models
  const { raccoonTodaySpend } = billing
  // 签到状态查询很慢（逐账号串行 + 间隔），但结果在几分钟内不会变：
  // 缓存 30 秒，并发请求合并成一次；force=1 绕过缓存。
  const CLAIM_STATUS_TTL_MS = 30_000

  if (sub === '/accounts' && method === 'GET') {
    await accounts(ctx, req, res)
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
  // 038：一个账号多把 key——{ provider:'sensenova', group:'账号名', keys:['sk1','sk2'] }
  // 会被展开成多条同 groupId 的账号；单条 { api_key } 保持原样。
  const expanded = []
  for (const item of items) {
    if (Array.isArray(item?.keys) && item.keys.length > 0) {
      const providerId = String(item?.provider ?? body?.provider ?? 'sensenova')
      const groupId = String(item?.group ?? item?.groupId ?? item?.nickname ?? providerId)
      for (const key of item.keys) {
        if (typeof key !== 'string' || key.trim() === '') continue
        expanded.push({
          provider: providerId,
          // 039：表单里填的「账号名」就是 group；没单独给 nickname 时用它当展示名，
          // 否则导入出来全是「未命名账号」，看不出属于哪个账号。
          nickname: item?.nickname ?? groupId,
          groupId,
          credential: { api_key: key.trim() },
        })
      }
      continue
    }
    expanded.push(item)
  }
  for (const item of expanded) {
    const credential = item?.credential ?? item
    // 只给 api_key、没写 provider 的条目按 sensenova 处理（其它渠道不用 api_key）。
    const providerId = String(item?.provider ?? body?.provider
      ?? (typeof credential?.api_key === 'string' && credential.api_key !== '' ? 'sensenova' : 'buddy'))
    // 渠道不同，凭据形态不同：Buddy/Raccoon 是 access_token，CodeArts 是 AK/SK。
    // 认不出任何可用凭据的条目跳过，不静默导入一条永远调不通的账号。
    const hasToken = typeof credential?.access_token === 'string' && credential.access_token !== ''
    const hasAkSk = typeof credential?.ak === 'string' && credential.ak !== ''
      && typeof credential?.sk === 'string' && credential.sk !== ''
    const hasApiKey = typeof credential?.api_key === 'string' && credential.api_key !== ''
    if (!hasToken && !hasAkSk && !hasApiKey) {
      continue
    }
    if (!hasProvider(providerId)) continue
    // 去重：同一个上游账号（按 user_id，缺失时退到 access_token）重复导入
    // 应该**更新**已有条目，而不是再加一条。否则同一账号在池里出现两次，
    // pick() 会把它当成两个独立账号交替使用，等于对上游把并发翻倍；
    // 重新登录一个已 needsRelogin 的账号也会留下永久死条目。
    const adapter = getProvider(providerId)
    const identity = typeof adapter.identityOf === 'function'
      ? String(adapter.identityOf(credential) ?? '')
      : identityOf(credential, providerId)
    const existing = await pool.findByIdentity(identity)
    if (existing !== null) {
      await pool.replaceCredential(existing.id, credential)
      // 039：重复导入时如果之前没有展示名（或仍是占位名），用本次的账号名补上。
      const groupName = item?.groupId ?? item?.group
      let displayName = existing.nickname
      if (typeof groupName === 'string' && groupName !== ''
          && (existing.nickname === '未命名账号' || existing.nickname === '' || existing.nickname === undefined)) {
        await pool.renameAccount(existing.id, groupName)
        displayName = groupName
      }
      // 039：组的归属以本次导入为准（旧条目可能没有 groupId）。
      if (typeof groupName === 'string' && groupName !== '') {
        await pool.setGroupId(existing.id, groupName)
      }
      updated.push({ id: existing.id, nickname: displayName })
      continue
    }
    const entry = toAccountEntry(credential, {
      nickname: item?.nickname ?? item?.groupId ?? item?.group,
      provider: providerId,
      groupId: item?.groupId ?? null,
    })
    await pool.add(entry)
    added.push({ id: entry.id, nickname: entry.nickname })
  }
  json(res, 200, { imported: added.length, updated: updated.length, accounts: [...added, ...updated] })
  return
}

const enableMatch = /^\/accounts\/([^/]+)\/enabled$/.exec(sub)
if (enableMatch !== null && method === 'POST') {
  const body = await readJson(req)
  if (body === null) {
    json(res, 400, { error: '请求体不是合法 JSON' })
    return
  }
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
    loginSessions.set(started.state, {
      at: Date.now(),
      done: false,
      provider: providerId,
      // 渠道自己的会话期：CodeArts 的粘贴式登录给 10 分钟，Buddy/Raccoon 用默认 5 分钟。
      expiresInMs: started.expiresInMs ?? LOGIN_TTL_MS,
    })
    for (const [key, value] of loginSessions) {
      const ttl = Number(value.expiresInMs) > 0 ? Number(value.expiresInMs) : LOGIN_TTL_MS
      if (Date.now() - value.at > ttl) loginSessions.delete(key)
    }
    json(res, 200, {
      state: started.state,
      authUrl: started.authUrl,
      provider: providerId,
      // 上游若明确告知有效期与轮询节奏就透传，否则用我们的默认值。
      // 商汤会说 expires_in=300 / poll_interval=2，buddy 不说。
      expiresInMs: started.expiresInMs ?? LOGIN_TTL_MS,
      pollIntervalMs: started.pollIntervalMs ?? null,
      // 前端据此决定展示二维码还是「粘贴回调链接」输入框。
      loginMode: typeof getProvider(providerId).loginMode === 'string' ? getProvider(providerId).loginMode : 'poll',
    })
  } catch (error) {
    json(res, 502, { error: String(error?.message ?? error) })
  }
  return
}

if (sub === '/login/poll' && (method === 'GET' || method === 'POST')) {
  const state = url.searchParams.get('state') ?? ''
  // 粘贴式登录（CodeArts）不是轮询上游，而是「用户把回调链接贴回来」，
  // 所以它需要带上一次 POST。GET 只有 state 也能工作，靠 ?code=… 兜底。
  const pasted = method === 'POST'
    ? String((await readJson(req))?.code ?? '')
    : (url.searchParams.get('code') ?? '')
  const session = loginSessions.get(state)
  if (session === undefined) {
    json(res, 404, { error: '登录会话不存在或已过期，请重新点击登录' })
    return
  }
  // 渠道可以自己给更长的会话期（CodeArts 的真实轮询在进程内，给 10 分钟）。
  const sessionTtlMs = Number(session.expiresInMs) > 0 ? Number(session.expiresInMs) : LOGIN_TTL_MS
  if (Date.now() - session.at > sessionTtlMs) {
    loginSessions.delete(state)
    json(res, 410, { error: `登录超时（${Math.round(sessionTtlMs / 60000)} 分钟），请重新点击登录` })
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
    // 绑定在渠道上的失败（粘贴内容解析失败、换票被拒）不该杀掉整个会话——
    // 用户要能改一个字重贴。只有换票成功才结束会话。
    const credential = await provider.pollLogin(state, pasted)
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
    // 身份键必须带渠道（CodeArts 的 user_id 与 Buddy 的无关）。
    const identity = typeof provider.identityOf === 'function'
      ? String(provider.identityOf(credential) ?? '')
      : identityOf(credential, providerId)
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
    // 绑定在粘贴/换票上的失败（如过期 code、上游 400）保留会话，让用户能重新粘贴；
    // 只有会话不存在/超时才清（上面的两个分支）。
    json(res, 502, { done: false, error: String(error?.message ?? error) })
  }
  return
}

  // ── 服务开关 ─────────────────────────────────────────────
if (sub === '/service/enabled' && method === 'POST') {
  const body = await readJson(req)
  if (body === null) {
    json(res, 400, { error: '请求体不是合法 JSON' })
    return
  }
  runtime.enabled = body?.enabled === true
  log(`[admin] 服务已${runtime.enabled ? '启用' : '停用'}`)
  json(res, 200, { ok: true, enabled: runtime.enabled })
  return
}

if (sub === '/service/state' && method === 'GET') {
  json(res, 200, { enabled: runtime.enabled })
  return
}

  // ── 模型目录 ─────────────────────────────────────────────
if (sub === '/models' && method === 'GET') {
  const models = await listModels()
  json(res, 200, { models })
  return
}

if (sub === '/models/refresh' && method === 'POST') {
  modelsCache.at = 0
  modelsCache.value = null
  // 024：按渠道缓存一并清空，强制重新拉取。
  modelsCache.byProvider = {}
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
  if (body === null) {
    json(res, 400, { error: '请求体不是合法 JSON' })
    return
  }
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
    provider: url.searchParams.get('provider') ?? undefined,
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
      provider: url.searchParams.get('provider') ?? undefined,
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
  const pendingClaim = collectClaimStatus(ctx)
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
  if (claimsRunInFlight) {
    json(res, 409, { error: '签到正在进行中，请稍后再试' })
    return
  }
  claimsRunInFlight = true
  try {
    // 037：执行逻辑收敛到 src/checkin/runner.js（与定时任务共用一份）。
    // force=1 绕过「每日 3 次 / 两次间隔 1 小时」的限流，用于用户明确要求重试。
    const force = url.searchParams.get('force') === '1'
    const { skipped, reason, results } = await runCheckin(
      { store, channelStore, log },
      { trigger: 'manual', force },
    )
    if (skipped && reason === 'busy') {
      json(res, 409, { error: '签到正在进行中，请稍后再试' })
      return
    }
    const claimed = results.filter(r => r.kind === 'claimed')
    const totalCredit = claimed.reduce((sum, r) => sum + (r.credit ?? 0), 0)
    log(`[claim] 签到完成：${claimed.length}/${results.length} 成功，共 ${totalCredit} credit`)
    json(res, 200, { results, claimedCount: claimed.length, totalCredit })
    return
  } finally {
    claimsRunInFlight = false
  }
}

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

  // ── 渠道参数（031：槽位步长与各渠道节流）───────────────
if (sub === '/settings/channels' && method === 'GET') {
  json(res, 200, await readChannelSettings(config))
  return
}

if (sub === '/settings/channels' && method === 'POST') {
  const body = await readJson(req)
  if (body === null) {
    json(res, 400, { error: '请求体不是合法 JSON' })
    return
  }
  // 原子性：任何一项校验失败都不落盘，避免「改了一半」的配置。
  const outcome = await applyChannelSettings(config, body.values ?? body)
  if (outcome.ok !== true) {
    json(res, 400, { error: '参数不合法，未保存', errors: outcome.errors })
    return
  }
  log(`[settings] 渠道参数已更新：${Object.keys(body.values ?? body).join(', ')}`)
  // 台账采集时刻存在调度器自己的文件里（不在 config）：只改 config 的话页面显示已生效、
  // 运行中的定时器还是旧时刻（评审 #3）。这里立刻重配，失败不影响已保存的配置。
  const ledgerScheduler = ctx.ledgerScheduler ?? null
  if (ledgerScheduler !== null) {
    try {
      const next = await config.load()
      await ledgerScheduler.configure({
        enabled: next.raccoonLedgerEnabled !== false,
        hour: Number(next.raccoonLedgerHour ?? 8),
        minute: Number(next.raccoonLedgerMinute ?? 0),
      })
    } catch (error) {
      log(`[settings] 台账定时器重配失败：${error?.message ?? error}`)
    }
  }
  json(res, 200, outcome.snapshot)
  return
}

  // ── 会话粘性参数（044）─────────────────────────────────
if (sub === '/settings/session' && method === 'GET') {
  json(res, 200, await readSessionSettings(config))
  return
}

if (sub === '/settings/session' && method === 'POST') {
  const body = await readJson(req)
  if (body === null) {
    json(res, 400, { error: '请求体不是合法 JSON' })
    return
  }
  const outcome = await applySessionSettings(config, body.values ?? body)
  if (outcome.ok !== true) {
    json(res, 400, { error: '参数不合法，未保存', errors: outcome.errors })
    return
  }
  try {
    ctx.affinity?.configureFromSettings(await config.load())
  } catch (error) {
    log(`[settings] 会话粘性热更新失败：${error?.message ?? error}`)
  }
  log(`[settings] 会话粘性参数已更新：${Object.keys(body.values ?? body).join(', ')}`)
  json(res, 200, outcome.snapshot)
  return
}

  // ── 活跃会话粘性（047）─────────────────────────────────
if (sub === '/sessions' && method === 'GET') {
  if (affinity === null) {
    json(res, 200, { stats: { activeSessions: 0, stickySessions: 0 }, sessions: [] })
    return
  }
  const now = Date.now()
  json(res, 200, { stats: affinity.stats(now), sessions: affinity.list(now) })
  return
}

const sessionMatch = /^\/sessions\/(.+)$/.exec(sub)
if (sessionMatch !== null && method === 'DELETE') {
  let key
  try {
    key = decodeURIComponent(sessionMatch[1])
  } catch {
    json(res, 400, { error: '会话键编码不合法' })
    return
  }
  affinity?.unbind?.(key)
  affinity?.dropBinding?.(key)
  json(res, 200, { ok: true, key })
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
  // 037：自动签到早于 08:00 会被 runner 跳过（上游按北京 0 点重置），
  // 这里把时刻夹到 08:00，避免存一个永远不会执行的配置。
  const requestedHour = Number(body.hour)
  const schedule = await scheduler.configure({
    enabled: body.enabled,
    hour: Number.isInteger(requestedHour) ? Math.max(8, requestedHour) : body.hour,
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
  const shiftHolders = new Map()
  for (const account of state.accounts) {
    const id = String(account.provider ?? 'buddy')
    accountCount.set(id, (accountCount.get(id) ?? 0) + 1)
  }
  // 031：两渠道的槽位只读观测（不含凭据）
  if (pool !== null && typeof pool.shiftHolder === 'function') {
    for (const provider of listProviders()) {
      const holder = await pool.shiftHolder(provider.id).catch(() => null)
      if (holder !== null) shiftHolders.set(provider.id, holder)
    }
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
        lastSeenAt: hit?.lastSeenAt ?? null,
        sample: hit?.sample ?? null,
        occurrences: hit?.occurrences ?? 0,
        until: Number(hit?.until ?? 0) || null,
        autoPaused: Number(hit?.until ?? 0) > 0,
        shift: shiftHolders.get(provider.id) ?? null,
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
  if (refreshAllInFlight) {
    json(res, 409, { error: '全局续期正在进行中，请稍后再试' })
    return
  }
  refreshAllInFlight = true
  try {
  const state = await store.read()
  const candidates = state.accounts.filter(a => a.enabled !== false)
  const results = []

  for (const account of candidates) {
    const providerId = String(account.provider ?? 'buddy')
    try {
      // 续期的判据按渠道来：Buddy/Raccoon 看 refresh_token，CodeArts 看 AK/SK
      //（AK/SK 没有 refresh_token 这个字段，用 isRefreshable 会全部误判为不可续期）。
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
      const adapter = getProvider(providerId)
      const canRefresh = providerId === 'buddy' || providerId === 'raccoon'
        ? isRefreshable(account.credential)
        : typeof adapter.refreshCredential === 'function'
      if (!canRefresh) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          ok: false,
          reason: '没有 refresh_token，需要重新登录',
        })
        continue
      }
      // 走 pool.forceRefresh：带单飞（同一账号不会并发续期烧掉 refresh_token）与
      // 冷却/重登判定，和单个手动续期同一路径。
      const fresh = await pool.forceRefresh(account.id)
      if (fresh === null) {
        results.push({
          id: account.id,
          nickname: account.nickname,
          provider: providerId,
          ok: false,
          reason: '续期未返回新凭据（可能处于冷却或上游失败）',
        })
      } else {
        results.push({ id: account.id, nickname: account.nickname, provider: providerId, ok: true })
      }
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
  } finally {
    refreshAllInFlight = false
  }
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
  if (exportInFlight) {
    json(res, 409, { error: '导出正在进行中，请稍后再试' })
    return
  }
  exportInFlight = true
  try {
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
    // 只有「还有下一页可读」才算截断；最后一页恰好取满 PAGE 行不是截断。
    if (page === MAX_PAGES - 1) {
      const more = listRecent(usageDb, { limit: 1, beforeId: cursor, filter })
      truncated = more.length > 0
    }
  }

  const header = 'ts,rid,tenant,client,provider,model,account,stream,ok,status,ms,prompt_tokens,completion_tokens,cache_hit_tokens,credit,error_kind,reasoning'
  const csv = [header]
  for (const row of rows) {
    csv.push([
      new Date(row.ts).toISOString(), row.rid, row.tenantId, row.client, row.provider, row.model, row.account,
      row.stream ? 1 : 0, row.ok ? 1 : 0, row.status, row.ms,
      row.promptTokens, row.completionTokens, row.cacheHitTokens, row.credit,
      row.errorKind ?? '', row.reasoning ?? '',
    ].map(value => {
      // CSV 公式注入防护：= + - @ 开头的单元格在 Excel 里会被当公式执行（如 error_message、
      // 模型名被上游/账号昵称污染）。前置换单引号只影响展示，不改变数据语义。
      let text = String(value ?? '')
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
      return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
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
  } finally {
    exportInFlight = false
  }
}

json(res, 404, { error: `未知管理接口：${method} ${sub}` })
}
