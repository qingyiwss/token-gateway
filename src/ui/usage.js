// ── 用量 ────────────────────────────────────────────────
/** 渠道 id → 展示名；渠道列表还没到或未知 id 时退回 id 本身。 */
function channelName(id) {
  const pid = String(id || 'buddy')
  return (state.channels || []).find(c => c.id === pid)?.displayName
    ?? (state.providers || []).find(p => p.id === pid)?.displayName
    ?? pid
}

/** 千分位格式化。手写而不用 toLocaleString：数字分组不该依赖运行环境的 locale。 */
function fmtTokens(n) {
  const value = Math.max(0, Math.round(Number(n) || 0))
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function usageRangeMs() {
  const days = Number($('usageRange').value)
  if (days === 0) return {}
  return { from: Date.now() - days * 86400000 }
}

async function loadUsage() {
  const params = new URLSearchParams()
  const range = usageRangeMs()
  if (range.from) params.set('from', String(range.from))
  params.set('groupBy', $('usageGroup').value)

  // 汇总与明细互不依赖：并行发，各自到达各自渲染。
  const [summaryResult, recentResult] = await Promise.allSettled([
    api(`/usage?${params}`),
    api('/usage/recent?limit=20'),
    loadUsageWindow(),
  ])
  if (summaryResult.status === 'fulfilled') renderUsage(summaryResult.value)
  else $('usageGroups').innerHTML = `<div class="empty">查询失败：${escapeHtml(summaryResult.reason?.message ?? summaryResult.reason)}</div>`
  if (recentResult.status === 'fulfilled') renderRecent(recentResult.value.rows || [])
}

function renderUsage(data) {
  const s = data.summary || {}
  const lat = data.latency || {}
  const rate = s.requests > 0 ? ((s.ok / s.requests) * 100).toFixed(1) : '—'
  const promptTokens = Number(s.promptTokens ?? 0)
  const totalTokens = promptTokens + Number(s.completionTokens ?? 0)
  const hitRate = promptTokens > 0 ? ((Number(s.cacheHitTokens ?? 0) / promptTokens) * 100).toFixed(0) : null
  $('usageKpi').innerHTML = `
    <div class="metric"><span class="metric-label">请求数</span><b class="metric-value">${s.requests ?? 0}</b></div>
    <div class="metric"><span class="metric-label">成功率</span><b class="metric-value">${rate}${s.requests ? '%' : ''}</b></div>
    <div class="metric"><span class="metric-label">tokens</span><b class="metric-value">${fmtTokens(totalTokens)}</b></div>
    <div class="metric"><span class="metric-label">缓存命中率</span><b class="metric-value">${hitRate === null ? '—' : hitRate + '%'}</b></div>
    <div class="metric"><span class="metric-label">credit</span><b class="metric-value">${Number(s.credit ?? 0).toFixed(2)}</b></div>
    <div class="metric"><span class="metric-label">P95 延迟</span><b class="metric-value">${lat.p95 === null || lat.p95 === undefined ? '—' : lat.p95 + 'ms'}</b></div>`

  const groups = data.groups || []
  if (groups.length === 0) {
    $('usageGroups').innerHTML = '<div class="empty">这个范围内没有记录</div>'
    return
  }
  const max = Math.max(...groups.map(g => g.requests), 1)
  const groupBy = $('usageGroup').value
  const rows = groups.map(g => {
    const failRate = g.requests > 0 ? ((g.failed / g.requests) * 100) : 0
    const barWidth = Math.round((g.requests / max) * 100)
    // 按渠道分组时把 provider id 换成人能看懂的渠道名
    const label = groupBy === 'provider' ? channelName(g.key) : (g.key || '(空)')
    const tokens = Number(g.promptTokens ?? 0) + Number(g.completionTokens ?? 0)
    const promptTokens = Number(g.promptTokens ?? 0)
    const cacheHitRate = promptTokens > 0 ? Math.round((Number(g.cacheHitTokens ?? 0) / promptTokens) * 100) + '%' : '—'
    return `<tr>
      <td class="mono">${escapeHtml(label)}</td>
      <td>${g.requests}</td>
      <td>${g.ok}</td>
      <td>${g.failed > 0 ? `<span class="tag bad">${g.failed} (${failRate.toFixed(0)}%)</span>` : '0'}</td>
      <td class="muted">${fmtTokens(tokens)}</td>
      <td class="muted">${cacheHitRate}</td>
      <td class="muted">${Number(g.credit).toFixed(2)}</td>
      <td class="bar-cell"><div class="bar-track"><div class="bar-fill" style="width:${barWidth}%"></div></div></td>
    </tr>`
  }).join('')
  $('usageGroups').innerHTML = `<table>
    <thead><tr><th>分组</th><th>请求</th><th>成功</th><th>失败</th><th>tokens</th><th>缓存命中</th><th>credit</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`
}

// ── SenseNova 滚动窗口 ──────────────────────────────────
// 官方「每 5 小时刷新」不是滑动窗口：按固定时刻切换，锚点 08:47（用户实测）。
// 边界 = 08:47 + k×5h，本窗口从「最近一个边界」算起，到下次边界重置。
const WINDOW_5H_CAP = 120000
const WINDOW_7D_CAP = 1200000
const WINDOW_ANCHOR_MINUTES = 8 * 60 + 47
const WINDOW_STEP_MS = 5 * 3600_000

function windowStartMs(now = Date.now()) {
  const MS = 3600_000
  // 北京时间当天零点（+08:00，无夏令时）
  const dayStart = Math.floor((now + 8 * MS) / 86400000) * 86400000 - 8 * MS
  let anchor = dayStart + WINDOW_ANCHOR_MINUTES * 60_000
  while (anchor + WINDOW_STEP_MS <= now) anchor += WINDOW_STEP_MS
  while (anchor > now) anchor -= WINDOW_STEP_MS
  return anchor
}

function tokensOfSummary(summary) {
  return Number(summary?.promptTokens ?? 0) + Number(summary?.completionTokens ?? 0)
}

async function loadUsageWindow() {
  const panel = $('usageWindowPanel')
  if (!panel) return
  const now = Date.now()
  const start = windowStartMs(now)
  // 两个窗口各查一次：不从「范围」下拉继承，窗口口径是固定的。
  const [winRes, weekRes] = await Promise.allSettled([
    api(`/usage?provider=sensenova&from=${start}&to=${now}&groupBy=model`),
    api(`/usage?provider=sensenova&from=${now - 7 * 86400000}&to=${now}&groupBy=model`),
  ])
  if (winRes.status !== 'fulfilled' || weekRes.status !== 'fulfilled') { panel.hidden = true; return }
  const win = winRes.value
  const week = weekRes.value
  if ((win.summary?.requests ?? 0) === 0 && (week.summary?.requests ?? 0) === 0) { panel.hidden = true; return }
  panel.hidden = false
  renderUsageWindow(win, week, start)
}

function windowBar(label, used, cap) {
  const pct = Math.min(100, (used / cap) * 100)
  return `<div class="bar-row">
    <div class="muted bar-label">${escapeHtml(label)} · 已用 ${fmtTokens(used)} / ${fmtTokens(cap)}（${pct.toFixed(1)}%）</div>
    <div class="bar-track bar-track-lg"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
  </div>`
}

function renderUsageWindow(win, week, start) {
  const fmt = ms => new Date(ms).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' })
  const winTokens = tokensOfSummary(win.summary)
  const weekTokens = tokensOfSummary(week.summary)
  const promptTokens = Number(win.summary?.promptTokens ?? 0)
  const hitRate = promptTokens > 0 ? ((Number(win.summary?.cacheHitTokens ?? 0) / promptTokens) * 100).toFixed(0) + '%' : '—'
  $('usageWindowKpi').innerHTML = `
    <div class="metric"><span class="metric-label">本窗口 tokens</span><b class="metric-value">${fmtTokens(winTokens)}</b></div>
    <div class="metric"><span class="metric-label">近 7 天 tokens</span><b class="metric-value">${fmtTokens(weekTokens)}</b></div>
    <div class="metric"><span class="metric-label">本窗口缓存命中率</span><b class="metric-value">${hitRate}</b></div>
    <div class="metric"><span class="metric-label">下次重置（北京）</span><b class="metric-value">${fmt(start + WINDOW_STEP_MS)}</b></div>`
  $('usageWindowBars').innerHTML =
    windowBar(`本 5 小时窗口（自 ${fmt(start)} 起）`, winTokens, WINDOW_5H_CAP)
    + windowBar('近 7 天（滚动近似）', weekTokens, WINDOW_7D_CAP)

  // 模型贡献：两次查询按模型合并。
  const models = new Map()
  for (const g of win.groups ?? []) models.set(g.key, { win: tokensOfSummary(g), week: 0 })
  for (const g of week.groups ?? []) {
    const row = models.get(g.key) ?? { win: 0, week: 0 }
    row.week = tokensOfSummary(g)
    models.set(g.key, row)
  }
  const rows = [...models.entries()]
    .sort((a, b) => (b[1].week - a[1].week) || (b[1].win - a[1].win))
    .slice(0, 8)
  $('usageWindowModels').innerHTML = rows.length === 0 ? '' : `<table>
    <thead><tr><th>模型</th><th>本窗口 tokens</th><th>近 7 天 tokens</th></tr></thead>
    <tbody>${rows.map(([model, row]) => `<tr>
      <td class="mono">${escapeHtml(model)}</td>
      <td class="muted">${fmtTokens(row.win)}</td>
      <td class="muted">${fmtTokens(row.week)}</td>
    </tr>`).join('')}</tbody></table>`
}


/**
 * 036：明细结果列。失败时标签本身保持原样（点开才看详情）：
 * - client_aborted → 中性 info 标签（客户端自己断开，不是上游失败）
 * - 其它失败 → bad 标签，外层 <details> 展开显示错误码与描述
 */
function resultCell(r) {
  // client_aborted 虽然 ok=1 记账，但展示用中性 info 标签（不是绿 OK）。
  const aborted = r.errorKind === 'client_aborted'
  if (r.ok && !aborted) return '<span class="tag ok">OK</span>'
  const kind = r.errorKind || String(r.status)
  const tag = aborted
    ? `<span class="tag info">${escapeHtml(kind)}</span>`
    : `<span class="tag bad">${escapeHtml(kind)}</span>`
  const code = r.errorCode === null || r.errorCode === undefined || r.errorCode === '' ? '' : String(r.errorCode)
  const message = r.errorMessage === null || r.errorMessage === undefined ? '' : String(r.errorMessage)
  const hasDetail = code !== '' || message !== ''
  if (!hasDetail) return tag
  const lines = []
  if (code !== '') lines.push(`<div>错误码：<span class="err-code">${escapeHtml(code)}</span></div>`)
  if (message !== '') lines.push(`<div>描述：${escapeHtml(message)}</div>`)
  return `<details class="err-detail"><summary>${tag}</summary><div class="err-detail-body">${lines.join('')}</div></details>`
}

function renderRecent(rows) {
  if (rows.length === 0) {
    $('usageRecent').innerHTML = '<div class="empty">暂无记录</div>'
    return
  }
  const html = rows.map(r => `<tr>
    <td class="muted mono cell-sub">${new Date(r.ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</td>
    <td>${escapeHtml(r.tenantId)}</td>
    <td class="muted">${escapeHtml(r.client)}</td>
    <td><span class="tag sm">${escapeHtml(channelName(r.provider))}</span></td>
    <td class="muted">${escapeHtml(r.account)}</td>
    <td class="mono">${escapeHtml(r.model)}</td>
    <td class="muted">${escapeHtml(r.reasoning ?? '—')}</td>
    <td>${resultCell(r)}</td>
    <td class="muted">${r.ms}ms</td>
    <td class="muted">${r.promptTokens}+${r.completionTokens}</td>
    <td class="muted">${Number(r.credit).toFixed(2)}</td>
  </tr>`).join('')
  $('usageRecent').innerHTML = `<table>
    <thead><tr><th>时间</th><th>租户</th><th>调用方</th><th>渠道</th><th>账号</th><th>模型</th><th>思考强度</th><th>结果</th><th>耗时</th><th>tokens</th><th>credit</th></tr></thead>
    <tbody>${html}</tbody></table>`
}
