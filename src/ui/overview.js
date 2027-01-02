// ── 总览（047 新增：默认首页）────────────────────────────
// 三块内容：一体式 KPI 条、渠道健康条、活跃会话粘性/占槽表。
// 数据都复用已有接口（/accounts、/channels、/usage、/sessions），
// 不新增后端端点；各块互相独立，任一失败只影响自己那一块。

const OVERVIEW_EXPIRING_WINDOW_MS = 3 * 86400000
const OVERVIEW_ALERT_EXPIRING_WINDOW_MS = 2 * 86400000

/** 会话 token 千分位格式化（不依赖 locale）。 */
function ovFmtTokens(n) {
  const value = Math.max(0, Math.round(Number(n) || 0))
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 北京时间 YYYY-MM-DD。 */
function ovDayKey(ms = Date.now()) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
}

/** 剩余 TTL：毫秒 →「2 小时 5 分」这类短文本。 */
function fmtTtl(ms) {
  const abs = Math.max(0, Number(ms) || 0)
  if (abs < 60000) return '<1 分钟'
  const mins = Math.floor(abs / 60000)
  if (mins < 60) return mins + ' 分钟'
  const hours = Math.floor(mins / 60)
  if (hours < 24) return hours + ' 小时 ' + (mins % 60) + ' 分'
  return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时'
}

/**
 * 3 天内到期的积分。
 *
 * 只统计「启用中」且「余额存在」的账号：停用号的余额不参与选号，
 * 放进提醒只会制造噪音；查不到余额的也不猜。buddy 看余额包 nextExpireAt，
 * 商汤看台账 nextExpireAt，两者取其一（与账号页展示一致）。
 */
function ovExpiringSummary(list, windowMs = OVERVIEW_EXPIRING_WINDOW_MS) {
  const now = Date.now()
  const limit = now + windowMs
  let accounts = 0
  let points = 0
  for (const account of list) {
    if (account.enabled === false) continue
    const ledgerAt = Number(account.ledger?.nextExpireAt ?? 0)
    const balanceAt = Number(account.balance?.nextExpireAt ?? 0)
    const at = ledgerAt > 0 ? ledgerAt : balanceAt
    if (!(at > 0) || at > limit || at < now) continue
    const amount = ledgerAt > 0
      ? Number(account.ledger?.expiringPoints ?? 0)
      : Number(account.balance?.expiring ?? 0)
    accounts += 1
    points += Number.isFinite(amount) ? amount : 0
  }
  return { accounts, points }
}

/**
 * 总览顶部条件告警：48h 内到期积分 + 启用账号异常（需重登 / 受限）+ 熔断渠道。
 */
function ovAlertSummary() {
  const now = Date.now()
  const accounts = state.accounts || []
  const channels = state.channels || []
  const expiring = ovExpiringSummary(accounts, OVERVIEW_ALERT_EXPIRING_WINDOW_MS)
  const trippedChannels = channels.filter(c => c.disabled === true).length
  let relogin = 0
  let restricted = 0
  for (const account of accounts) {
    if (account.enabled === false) continue
    if (account.needsRelogin === true) relogin += 1
    if (Number(account.restrictedUntil ?? 0) > now || account.restricted === true) restricted += 1
  }
  return { expiring, trippedChannels, relogin, restricted }
}

function renderOverviewAlert() {
  const banner = $('ovAlertBanner')
  if (!banner) return
  const summary = ovAlertSummary()
  const parts = []
  if (summary.expiring.accounts > 0) {
    parts.push('即将到期：' + summary.expiring.accounts + ' 个账号（约 ' + summary.expiring.points.toFixed(0) + ' 积分，48h 内）')
  }
  const abnormal = []
  if (summary.trippedChannels > 0) abnormal.push(summary.trippedChannels + ' 个渠道熔断')
  if (summary.restricted > 0) abnormal.push(summary.restricted + ' 个账号受限')
  if (summary.relogin > 0) abnormal.push(summary.relogin + ' 个账号需重登')
  if (abnormal.length > 0) parts.push('异常：' + abnormal.join(' · '))
  if (parts.length === 0) {
    banner.hidden = true
    banner.innerHTML = ''
    return
  }
  banner.hidden = false
  banner.innerHTML = `<span class="ov-alert-text">${escapeHtml(parts.join(' · '))}</span><button type="button" class="ov-alert-go" data-ov-go-accounts>前往账号池</button>`
  const go = banner.querySelector('[data-ov-go-accounts]')
  if (go) go.onclick = () => showView('accounts')
}

/**
 * 今日请求与缓存命中率。
 *
 * 用 /usage?groupBy=day&from=<今天北京时间 0 点> 只拿今天那一行，
 * 不依赖 usage 页当前选的时间范围。
 */
function ovTodayStartMs() {
  const dayStart = Math.floor((Date.now() + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000
  return dayStart
}

async function ovLoadTodayUsage() {
  const from = ovTodayStartMs()
  const data = await api('/usage?from=' + from + '&groupBy=day')
  const s = data.summary || data.today || {}
  const requests = Number(s.requests ?? 0)
  const promptTokens = Number(s.promptTokens ?? 0)
  const cacheHit = Number(s.cacheHitTokens ?? 0)
  // 与用量页同口径：命中率 = cacheHitTokens / promptTokens
  const hitRate = promptTokens > 0 ? Math.round((cacheHit / promptTokens) * 100) : null
  return { requests, hitRate }
}

async function loadOverview() {
  if (!state.adminKey) return
  await Promise.allSettled([
    loadOverviewSessions(),
    loadOverviewToday(),
  ])
  renderOverviewKpis()
  renderOverviewAlert()
}

async function loadOverviewToday() {
  try {
    state.overview.today = await ovLoadTodayUsage()
  } catch {
    state.overview.today = null
  }
}

async function loadOverviewSessions() {
  try {
    const payload = await api('/sessions')
    state.overview.sessions = Array.isArray(payload?.sessions) ? payload.sessions : []
    state.overview.stats = payload?.stats ?? { activeSessions: 0, stickySessions: 0 }
    state.overview.sessionsError = null
  } catch (error) {
    state.overview.sessions = []
    state.overview.stats = { activeSessions: 0, stickySessions: 0 }
    state.overview.sessionsError = error.message
  }
  state.overview.loaded = true
  renderOverviewSessions()
  renderOverviewKpis()
}

function renderOverviewKpis() {
  const host = $('ovKpis')
  if (!host) return
  const accounts = state.accounts || []
  const enabled = accounts.filter(a => a.enabled !== false).length
  const stats = state.overview.stats || { activeSessions: 0, stickySessions: 0 }
  const expiring = ovExpiringSummary(accounts)
  const today = state.overview.today
  const todayValue = today ? String(today.requests) : '—'
  const todaySub = today
    ? (today.hitRate === null ? '缓存命中率 —' : '缓存命中率 ' + today.hitRate + '%')
    : '今日用量读取中或不可用'
  const expiringTone = expiring.accounts > 0 ? ' tone-warn' : ''
  host.innerHTML = `
    <div class="metric">
      <span class="metric-label">可用账号</span>
      <b class="metric-value">${enabled}<span class="metric-of"> / ${accounts.length}</span></b>
      <span class="metric-sub">启用中 / 账号总数</span>
    </div>
    <div class="metric">
      <span class="metric-label">活跃与粘性会话</span>
      <b class="metric-value">${Number(stats.activeSessions ?? 0)}<span class="metric-of"> / ${Number(stats.stickySessions ?? 0)}</span></b>
      <span class="metric-sub">活跃窗口内 / 粘性绑定</span>
    </div>
    <div class="metric">
      <span class="metric-label">今日请求</span>
      <b class="metric-value">${todayValue}</b>
      <span class="metric-sub">${todaySub}</span>
    </div>
    <div class="metric${expiringTone}">
      <span class="metric-label">3 天内到期积分</span>
      <b class="metric-value">${expiring.accounts}</b>
      <span class="metric-sub">${expiring.accounts > 0 ? '涉及 ' + expiring.points.toFixed(0) + ' 积分 · ' + expiring.accounts + ' 个账号' : '暂无即将到期积分'}</span>
    </div>`
  renderOverviewAlert()
}

function renderOverviewChannels() {
  const host = $('ovChannels')
  if (!host) return
  const channels = state.channels || []
  const hint = $('ovChannelsHint')
  if (channels.length === 0) {
    if (hint) hint.textContent = ''
    host.innerHTML = '<div class="empty">尚未读取到渠道信息</div>'
    renderOverviewAlert()
    return
  }
  const tripped = channels.filter(c => c.disabled === true)
  if (hint) {
    hint.textContent = tripped.length > 0
      ? channels.length + ' 个渠道 · ' + tripped.length + ' 个熔断'
      : channels.length + ' 个渠道 · 全部正常'
  }
  host.innerHTML = channels.map(c => {
    const disabled = c.disabled === true
    const count = Number(c.accountCount ?? 0)
    const statusTag = disabled
      ? '<span class="tag bad">' + (c.until ? '自动暂停至 ' + escapeHtml(new Date(c.until).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })) : '已熔断') + '</span>'
      : '<span class="tag ok">在线</span>'
    return `<div class="health-item${disabled ? ' tripped' : ''}">
      <div class="health-main">
        <b>${escapeHtml(c.displayName || c.id)}</b>
        ${statusTag}
      </div>
      <div class="health-meta">${count} 个账号${c.errorCode ? ' · 错误码 ' + escapeHtml(String(c.errorCode)) : ''}</div>
      ${disabled ? `<div class="health-reason">${escapeHtml(String(c.reason || '触发高危错误').slice(0, 160))}</div>` : ''}
      ${disabled ? '<button class="health-action" data-ov-clear="' + escapeHtml(c.id) + '">去账号池处理</button>' : ''}
    </div>`
  }).join('')
  host.querySelectorAll('button[data-ov-clear]').forEach(button => {
    button.onclick = () => {
      showView('accounts')
      const target = $('channelWarning')
      if (target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest' })
    }
  })
  renderOverviewAlert()
}

function renderOverviewSessions() {
  const host = $('ovSessions')
  if (!host) return
  const sessions = state.overview.sessions || []
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const hint = $('ovSessionsHint')
  if (hint) {
    hint.textContent = sessions.length > 0
      ? sessions.length + ' 条绑定 · 活跃 ' + Number(state.overview.stats?.activeSessions ?? 0)
      : ''
  }
  if (state.overview.sessionsError) {
    host.innerHTML = '<div class="empty">会话列表拉取失败：' + escapeHtml(state.overview.sessionsError) + '</div>'
    return
  }
  if (sessions.length === 0) {
    host.innerHTML = '<div class="empty">当前没有活跃会话。开启会话粘性后，同一会话的多轮请求会锁定到同一账号，这里会显示它们的粘性与占槽情况。</div>'
    return
  }
  const rows = sessions.map(s => {
    const badges = []
    if (s.active) badges.push('<span class="tag ok">活跃</span>')
    if (Number(s.ttlRemainingMs ?? 0) > 0) badges.push('<span class="tag info">粘性</span>')
    if (!s.active && !(Number(s.ttlRemainingMs ?? 0) > 0)) badges.push('<span class="tag off">已过期</span>')
    const target = String(s.routeTarget || s.model || '—')
    const provider = String(s.provider || '—')
    const model = String(s.model || '—')
    const acc = accounts.find(item => String(item?.id ?? '') === String(s.accountId ?? ''))
    const nickname = String(acc?.nickname ?? '').trim()
    const accountLabel = nickname ? `${s.provider || acc?.provider || 'buddy'} · ${nickname}` : String(s.accountId || '—')
    const requestCells = Number(s.requests ?? 0) + ' 次 / ' + Number(s.spend ?? 0).toFixed(2) + ' 分' + (Number(s.tokens ?? 0) > 0 ? ' · ' + ovFmtTokens(s.tokens) + ' tok' : '')
    return `<tr>
      <td><span class="mono" title="${escapeHtml(String(s.sessionKey || ''))}">${escapeHtml(String(s.keyPreview || s.sessionKey || ''))}</span></td>
      <td><span class="mono">${escapeHtml(target)}</span></td>
      <td>${escapeHtml(provider)}<div class="muted cell-sub mono">${escapeHtml(model)}</div></td>
      <td class="muted" title="${escapeHtml(String(s.accountId || ''))}"><span class="mono">${escapeHtml(accountLabel)}</span></td>
      <td>${badges.join(' ')}</td>
      <td class="num" title="${s.expiresAt ? escapeHtml(new Date(s.expiresAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })) : ''}">${escapeHtml(fmtTtl(s.ttlRemainingMs))}</td>
      <td class="num">${escapeHtml(requestCells)}</td>
      <td class="cell-actions"><button data-session-unbind="${escapeHtml(String(s.sessionKey || ''))}">解绑</button></td>
    </tr>`
  }).join('')
  host.innerHTML = `<table>
    <thead><tr><th>会话</th><th>路由目标</th><th>绑定渠道 / 模型</th><th>绑定账号</th><th>状态</th><th>剩余 TTL</th><th>请求 / 消耗</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`
  host.querySelectorAll('button[data-session-unbind]').forEach(button => {
    button.onclick = () => void unbindSession(button.dataset.sessionUnbind, button)
  })
}

async function unbindSession(key, button) {
  if (!key) return
  if (button) button.disabled = true
  try {
    await api('/sessions/' + encodeURIComponent(key), { method: 'DELETE' })
    toast('已解绑会话', 'ok')
  } catch (error) {
    toast('解绑失败：' + error.message, 'bad')
    if (button) button.disabled = false
  }
  await loadOverviewSessions()
}
