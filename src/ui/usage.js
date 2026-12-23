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
    <td>${r.ok ? '<span class="tag ok">OK</span>' : `<span class="tag bad">${escapeHtml(r.errorKind || r.status)}</span>`}</td>
    <td class="muted">${r.ms}ms</td>
    <td class="muted">${r.promptTokens}+${r.completionTokens}</td>
    <td class="muted">${Number(r.credit).toFixed(2)}</td>
  </tr>`).join('')
  $('usageRecent').innerHTML = `<table>
    <tr><th>时间</th><th>租户</th><th>调用方</th><th>渠道</th><th>账号</th><th>模型</th><th>思考强度</th><th>结果</th><th>耗时</th><th>tokens</th><th>credit</th></tr>
    ${html}</table>`
}
