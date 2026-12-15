// ── 流转大屏数据轮询（WORKS 组件只消费这些数据） ──────────
const FLOW_METER_MS = 5000

function syncFlowWall() {
  if (!state.flowWall || typeof state.flowWall.ingest !== 'function') return
  state.flowWall.ingest({
    accounts: state.accounts,
    events: state.flow.log,
    usage: { summary: state.flow.summary, groups: state.flow.groupsByModel },
  })
}

// 首屏回填：/flow/events 的 latest 只给游标不给行，历史必须走 /usage/recent
async function bootstrapFlow() {
  const f = state.flow
  const data = await api('/usage/recent?limit=40')
  const rows = (data.rows || []).slice().reverse()
  const seen = new Set(f.log.map(r => r.id))
  for (const row of rows) {
    f.cursor = Math.max(f.cursor, row.id)
    if (seen.has(row.id)) continue
    f.log.unshift({ ...row, stage: 0, activeStage: null })
  }
  f.log = f.log.slice(0, 200)
  f.bootstrapped = true
}

async function pollFlow() {
  const f = state.flow
  if (f.polling) return
  f.polling = true
  try {
    if (!f.bootstrapped) {
      await bootstrapFlow()
      syncFlowWall()
      return
    }
    const params = new URLSearchParams({ limit: '40', cursor: String(f.cursor) })
    const data = await api(`/flow/events?${params}`)
    f.lastSuccessAt = data.lastSuccessAt || null
    f.lagMs = data.lagMs
    f.failedCount = data.failedCount || 0
    f.queryErrorCount = 0
    f.truncated = data.truncated === true
    f.latestId = data.latestId || f.latestId
    for (const row of data.rows || []) {
      f.cursor = Math.max(f.cursor, row.id)
      f.log.unshift({ ...row, stage: 0, activeStage: null })
    }
    f.log = f.log.slice(0, 200)
    if (f.lagMs !== null && f.lagMs >= 600000 && f.status === 'online') f.status = 'stale'
    if (f.lagMs !== null && f.lagMs < 600000 && f.status === 'stale') f.status = 'online'
    syncFlowWall()
  } catch (error) {
    f.queryErrorCount += 1
    if (/密钥|admin key|HTTP 401/i.test(error.message)) leave()
  } finally {
    f.polling = false
  }
}

async function loadFlowMeters() {
  const f = state.flow
  if (f.meterLoading) return
  f.meterLoading = true
  try {
    const usage = await api('/usage?groupBy=model')
    f.summary = usage.summary || null
    f.groupsByModel = usage.groups || []
    syncFlowWall()
  } catch { /* 计量失败不阻断流转动画 */ }
  finally { f.meterLoading = false }
}

async function startFlowPolling() {
  stopFlowPolling()
  if (!state.adminKey) return
  loadFlowMeters()
  void pollFlow()
  state.flow.pollTimer = setInterval(() => void pollFlow(), 2000)
  state.flow.meterTimer = setInterval(() => void loadFlowMeters(), FLOW_METER_MS)
  syncFlowWall()
}

function stopFlowPolling() {
  const f = state.flow
  if (f.pollTimer) clearInterval(f.pollTimer)
  f.pollTimer = null
  if (f.meterTimer) clearInterval(f.meterTimer)
  f.meterTimer = null
  f.bootstrapped = false
}
