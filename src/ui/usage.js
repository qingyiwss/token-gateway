// ── 用量 ────────────────────────────────────────────────
/** 渠道 id → 展示名；渠道列表还没到或未知 id 时退回 id 本身。 */
function channelName(id) {
  const pid = String(id || 'buddy')
  return (state.channels || []).find(c => c.id === pid)?.displayName
    ?? (state.providers || []).find(p => p.id === pid)?.displayName
    ?? pid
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
  ])
  if (summaryResult.status === 'fulfilled') renderUsage(summaryResult.value)
  else $('usageGroups').innerHTML = `<div class="empty">查询失败：${escapeHtml(summaryResult.reason?.message ?? summaryResult.reason)}</div>`
  if (recentResult.status === 'fulfilled') renderRecent(recentResult.value.rows || [])
}

function renderUsage(data) {
  const s = data.summary || {}
  const lat = data.latency || {}
  const rate = s.requests > 0 ? ((s.ok / s.requests) * 100).toFixed(1) : '—'
  $('usageKpi').innerHTML = `
    <div><b>${s.requests ?? 0}</b><span>请求数</span></div>
    <div><b>${rate}${s.requests ? '%' : ''}</b><span>成功率</span></div>
    <div><b>${Number(s.credit ?? 0).toFixed(2)}</b><span>credit</span></div>
    <div><b>${lat.p95 === null || lat.p95 === undefined ? '—' : lat.p95 + 'ms'}</b><span>P95 延迟</span></div>`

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
    return `<tr>
      <td class="mono">${escapeHtml(label)}</td>
      <td>${g.requests}</td>
      <td>${g.ok}</td>
      <td>${g.failed > 0 ? `<span class="tag bad">${g.failed} (${failRate.toFixed(0)}%)</span>` : '0'}</td>
      <td class="muted">${Number(g.credit).toFixed(2)}</td>
      <td style="width:130px"><div style="background:var(--accent);height:6px;border-radius:3px;width:${barWidth}%"></div></td>
    </tr>`
  }).join('')
  $('usageGroups').innerHTML = `<table>
    <tr><th>分组</th><th>请求</th><th>成功</th><th>失败</th><th>credit</th><th></th></tr>
    ${rows}</table>`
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
    <td class="muted mono" style="font-size:11.5px">${new Date(r.ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</td>
    <td>${escapeHtml(r.tenantId)}</td>
    <td class="muted">${escapeHtml(r.client)}</td>
    <td><span class="tag" style="font-size:10.5px">${escapeHtml(channelName(r.provider))}</span></td>
    <td class="muted">${escapeHtml(r.account)}</td>
    <td class="mono">${escapeHtml(r.model)}</td>
    <td class="muted">${escapeHtml(r.reasoning ?? '—')}</td>
    <td>${resultCell(r)}</td>
    <td class="muted">${r.ms}ms</td>
    <td class="muted">${r.promptTokens}+${r.completionTokens}</td>
    <td class="muted">${Number(r.credit).toFixed(2)}</td>
  </tr>`).join('')
  $('usageRecent').innerHTML = `<table>
    <tr><th>时间</th><th>租户</th><th>调用方</th><th>渠道</th><th>账号</th><th>模型</th><th>思考强度</th><th>结果</th><th>耗时</th><th>tokens</th><th>credit</th></tr>
    ${html}</table>`
}
