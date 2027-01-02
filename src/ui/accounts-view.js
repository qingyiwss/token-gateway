/**
 * 拉账号列表。
 *
 * 商汤的今日消耗要查上游账单，服务端在同步预算内拿不到就先返回 billsPending，
 * 让列表先出来。这里拿到 pending 时安排一次后台重拉——用户通常还在看这一屏，
 * 几秒后账单结果会自己补上，不用手动刷新。
 */
async function loadAccounts() {
  let payload
  try {
    payload = await api('/accounts')
  } catch (error) {
    state.accounts = []
    $('accounts').innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
    $('kpi').innerHTML = ''
    syncClaimButtons()
    throw error
  }
  state.accounts = payload.accounts || []
  state.shiftReason = payload.shiftReason || null
  state.shiftReasons = payload.shiftReasons || { buddy: null, raccoon: null }
  renderAccounts()
  renderKpi()
  syncClaimButtons()
  paintNavCounts()
  // 049：账号行「N 活跃会话」徽章复用 /sessions，静默刷新、失败忽略，不阻塞账号表。
  void refreshActiveSessions()
  // 总览页 KPI 里的「可用账号」也来自这份账号列表，数据到了要重绘一次
  if (typeof renderOverviewKpis === 'function') renderOverviewKpis()
  if (typeof renderOverviewSessions === 'function') renderOverviewSessions()
  if (payload.billsPending === true) {
    scheduleBillsRecheck()
  } else {
    state.billsRetries = 0
  }
}

/** 049：最近一次拉到的活跃会话指纹——只有活跃绑定变化时才重绘账号表，避免无谓刷新。 */
let activeSessionsKey = null

/** 049：并行静默拉一次 /sessions，统计每个账号的活跃会话数（失败静默忽略）。 */
async function refreshActiveSessions() {
  if (!state.overview) return
  try {
    const payload = await api('/sessions')
    const sessions = Array.isArray(payload?.sessions) ? payload.sessions : []
    state.overview.sessions = sessions
    state.overview.stats = payload?.stats ?? { activeSessions: 0, stickySessions: 0 }
    state.overview.loaded = true
    const key = sessions.filter(s => s.active === true).map(s => `${s.accountId}\u0000${s.sessionKey}`).join('\u0001')
    if (key !== activeSessionsKey) {
      activeSessionsKey = key
      if (state.adminKey) renderAccounts()
    }
  } catch {
    // 静默忽略：账号表本身不依赖会话列表
  }
}

/** 049：当前账号的活跃会话数（active === true）。 */
function activeSessionCount(account) {
  let count = 0
  for (const session of state.overview?.sessions || []) {
    if (session.active === true && session.accountId === account.id) count += 1
  }
  return count
}

/**
 * 签到按钮只在真有该渠道的账号时出现。
 * 之前不分渠道一律显示——只有商汤号的人也会看到「每日签到」（那是 buddy 的动作），点了只会报错。
 * 按钮上带 data-claim-channel，按当前账号列表里出现过的渠道决定显示。
 */
function syncClaimButtons() {
  const providers = new Set((state.accounts || []).map(a => a.provider))
  let any = false
  for (const button of document.querySelectorAll('[data-claim-channel]')) {
    const show = providers.has(button.dataset.claimChannel)
    button.hidden = !show
    if (show) any = true
  }
  const hint = $('claimHint')
  if (hint) hint.hidden = !any
}

/** 账单在后台查完前的重拉上限：超过就不再自动拉，避免上游异常时每 5 秒无限打账单接口。 */
const BILLS_RECHECK_MAX = 5

/** 服务端账单还在查：几秒后重拉一次（同一时刻只排一次，且有次数上限）。 */
function scheduleBillsRecheck() {
  if (state.billsTimer) return
  if ((state.billsRetries || 0) >= BILLS_RECHECK_MAX) return
  state.billsRetries = (state.billsRetries || 0) + 1
  state.billsTimer = setTimeout(() => {
    state.billsTimer = null
    if (!state.adminKey) return
    void loadAccounts().catch(() => {})
  }, 5000)
}

function renderKpi() {
  const list = state.accounts
  const enabled = list.filter(a => a.enabled).length
  const relogin = list.filter(a => a.needsRelogin).length
  const limited = list.filter(a => (a.activeLimits || []).length > 0).length
  $('kpi').innerHTML = `
    <div class="metric">
      <span class="metric-label">账号总数</span>
      <b class="metric-value">${list.length}</b>
    </div>
    <div class="metric">
      <span class="metric-label">启用中</span>
      <b class="metric-value">${enabled}</b>
    </div>
    <div class="metric${limited > 0 ? ' tone-warn' : ''}">
      <span class="metric-label">限流中</span>
      <b class="metric-value">${limited}</b>
    </div>
    <div class="metric${relogin > 0 ? ' tone-bad' : ''}">
      <span class="metric-label">需重新登录</span>
      <b class="metric-value">${relogin}</b>
    </div>`
}

/** 账号页「详情」小字：统一类，避免在模板里堆内联样式。 */
function cellSub(text, extra = '') {
  return `<div class="muted cell-sub${extra ? ' ' + extra : ''}">${text}</div>`
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—'
  const abs = Math.abs(ms)
  const days = Math.floor(abs / 86400000)
  const hours = Math.floor((abs % 86400000) / 3600000)
  const mins = Math.floor((abs % 3600000) / 60000)
  const text = days > 0 ? days + '天' + hours + '小时' : hours > 0 ? hours + '小时' + mins + '分' : mins + '分钟'
  return ms < 0 ? '已过期 ' + text : text + '后'
}

/** 030：把服务端给的交班原因翻成人话——管理台要能回答「为什么换号了」。 */
const SHIFT_REASON_LABELS = {
  quota: '额度耗尽',
  rate_limited: '频率限制',
  restricted: '风控受限',
  unavailable: '账号不可用',
  reorder: '重新排序',
  initial: '首次选定',
}

function fmtShiftReason(entry) {
  if (entry === null || typeof entry !== 'object' || !entry.reason) return ''
  const label = SHIFT_REASON_LABELS[entry.reason] || entry.reason
  const at = entry.at ? new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : ''
  return `${label}${at ? ` · ${at}` : ''}`
}

/** 031：槽位进度文案——「本步 37.00 / 100」（两位小数，避免浮点累加出现 15.129999999999999）。 */
function fmtStepNumber(value) {
  return Number(value).toFixed(2)
}

function fmtStep(slot) {
  if (slot === null || slot === undefined) return ''
  const spent = Number(slot.spent ?? 0)
  const step = Number(slot.step ?? 0)
  if (!(step > 0)) return ''
  return `本步 ${fmtStepNumber(Math.min(spent, step))} / ${step}`
}

/** 049：迷你进度条的百分比（0–100，夹取），用于内联 width。 */
function slotWidthPct(spent, step) {
  if (!(step > 0)) return 0
  const pct = (Number(spent ?? 0) / step) * 100
  return Math.max(0, Math.min(100, pct))
}

/** 049：紧凑数字——整数步长显示 37/100，有小数时保留一位。 */
function fmtSlotNum(spent, step) {
  const limit = Number(step ?? 0)
  const used = Math.min(Number(spent ?? 0), limit)
  const text = Number.isInteger(used) ? String(used) : used.toFixed(1)
  return `${text}/${limit}`
}

/** 余额低于这个数时标红——快用完了，该充或该换号。 */
const LOW_BALANCE_THRESHOLD = 1000

/**
 * 「余额」单元格。
 *
 * 显示上游真实可用积分。有 15 天内到期部分时单独标出来——那部分不用会作废，
 * 选号也会优先烧它（见 pool.js 的余额分级）。
 *
 * 颜色按可用余额分档：≥1000 绿、<1000 红。分界线取整千，是因为这里要回答的
 * 是"这个号还能不能撑住"，不是精确对账——具体数字就在旁边，颜色只做扫视用。
 */
function balanceCell(account) {
  const b = account.balance
  if (!b) {
    const failure = account.balanceError
    const reason = typeof failure?.message === 'string' ? failure.message : ''
    if (reason === '') return '<span class="muted">查询失败</span>'
    const parts = []
    if (failure.status !== undefined && failure.status !== null) parts.push(`HTTP ${failure.status}`)
    if (failure.code !== undefined && failure.code !== null) parts.push(`code ${failure.code}`)
    parts.push(reason)
    const detail = parts.join(' · ')
    return `<span class="muted" title="${escapeHtml(detail)}">查询失败</span>`
      + `<div class="muted cell-sub cell-fail">${escapeHtml(detail)}</div>`
  }
  const total = Number(b.total ?? 0)

  // 0 也走红色档，但额外标出「0」更醒目
  const tone = total >= LOW_BALANCE_THRESHOLD ? 'ok' : 'bad'
  const amount = total <= 0
    ? '<span class="tag bad">0</span>'
    : `<span class="mono balance-amount-${tone}">${total.toFixed(0)}</span>`

  const lines = [amount]
  if (Number(b.expiring) > 0) {
    lines.push(`<span class="tag warn sm">${Math.round(b.expiring)} 即将过期</span>`)
  }
  lines.push(cellSub(`${b.activePackageCount} 个包`))
  return `<div class="stack-cell">${lines.join('')}</div>`
}

/**
 * 「今日消耗」单元格。
 *
 * 只显示上游真有的数据：credit 与 token。
 * **不显示** quota.percent —— 上游那个字段的语义（已用还是剩余）还没验证，
 * 显示错的百分比比不显示更糟（spec A1，用户决定先观察）。
 */
function spendCell(account) {
  const credit = Number(account.todayCredit ?? 0)
  const tokens = Number(account.todayTokens ?? 0)
  const requests = Number(account.todayRequests ?? 0)
  if (requests === 0 && credit === 0) return '<span class="muted">今日无调用</span>'
  const parts = []
  if (credit > 0) {
    const unit = account.todayCreditSource === 'bills' ? '积分（账单）' : 'credit'
    parts.push(`<span class="mono">${credit.toFixed(2)}</span> ${unit}`)
  } else parts.push('<span class="tag ok">0 credit</span>')
  const activity = requests > 0 ? `${fmtTokens(tokens)} · ${requests} 次` : '账单扣分已记录'
  parts.push(`<span class="muted cell-sub">${activity}</span>`)
  return `<div class="stack-cell">${parts.join('')}</div>`
}

function fmtTokens(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M token'
  if (n >= 1000) return (n / 1000).toFixed(0) + 'k token'
  return n + ' token'
}

function renderAccounts() {
  const host = $('accounts')
  if (state.accounts.length === 0) {
    host.innerHTML = '<div class="empty">还没有账号。点右上角「+ 添加账号」开始。</div>'
    return
  }

  // 按渠道分组。渠道顺序取已注册渠道的顺序，未知渠道排最后。
  const order = (state.providers || []).map(p => p.id)
  const groups = new Map()
  for (const account of state.accounts) {
    const id = String(account.provider || 'buddy')
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(account)
  }
  const sortedIds = [...groups.keys()].sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib)
  })

  const sections = sortedIds.map(channelId => {
    const list = groups.get(channelId)
    const meta = (state.channels || []).find(c => c.id === channelId)
    const displayName = meta?.displayName
      ?? (state.providers || []).find(p => p.id === channelId)?.displayName
      ?? channelId
    const tripped = meta?.disabled === true
    const shift = meta?.shift ?? null
    const shiftHolder = shift === null ? null : list.find(account => account.id === shift.holderId)

    const shiftTitle = shift ? `默认主号 · ${fmtStep(shift)}` : '默认主号'
    const shiftPct = shift ? slotWidthPct(shift.spent, shift.step) : 0
    const head = `<div class="channel-head">
      <b>${escapeHtml(displayName)}</b>
      <span class="tag">${list.length} 个账号</span>
      ${tripped ? `<span class="tag bad">${meta?.until ? `自动暂停至 ${escapeHtml(new Date(meta.until).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }))}` : '已熔断'}</span>` : ''}
      ${shiftHolder
        ? `<span class="slot-chip" title="${escapeHtml(shiftTitle)}">
            <span>默认主号：<b>${escapeHtml(shiftHolder.nickname)}</b></span>
            <span class="slot-bar"><span class="slot-bar-fill" style="width:${shiftPct.toFixed(1)}%"></span></span>
            <span class="slot-num">${escapeHtml(fmtSlotNum(shift.spent, shift.step))}</span>
          </span>`
        : ''}
      ${fmtShiftReason((state.shiftReasons || {})[channelId]) ? `<span class="tag" title="031：上一次重评的结果">上次重评：${escapeHtml(fmtShiftReason((state.shiftReasons || {})[channelId]))}</span>` : ''}
      <span class="spacer"></span>
      ${tripped
        ? `<button data-clear-channel="${escapeHtml(channelId)}">解除熔断</button>`
        : ''}
    </div>`

    const rows = list.map(account => accountRow(account)).join('')

    return `<div class="channel-group${tripped ? ' tripped' : ''}">
      ${head}
      <table>
        <tr><th>账号</th><th>余额</th><th>今日消耗</th><th>状态</th><th>限流</th><th>有效期</th><th>续期</th><th></th></tr>
        ${rows}
      </table>
    </div>`
  }).join('')

  host.innerHTML = sections

  paintNavCounts()

  host.querySelectorAll('button[data-act]').forEach(button => {
    button.onclick = () => handleAccountAction(
      button.dataset.act,
      button.dataset.id,
      button.dataset.enabled === 'true',
      button,
    )
  })

  host.querySelectorAll('button[data-clear-channel]').forEach(button => {
    button.onclick = () => clearChannelTrip(button.dataset.clearChannel, button)
  })

  host.querySelectorAll('button[data-jump-sessions]').forEach(button => {
    button.onclick = () => jumpToActiveSessions()
  })
}

/** 049：账号池的「N 活跃会话」徽章 → 跳总览页并滚到活跃会话表。 */
function jumpToActiveSessions() {
  showView('overview')
  requestAnimationFrame(() => {
    const host = $('ovSessions')
    if (host) host.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}

/** 单个账号的表格行。抽出来是因为现在按渠道分组后每行仍在同一个表格里。 */
function accountRow(account) {
  const tags = []
  if (!account.enabled) tags.push('<span class="tag off">已停用</span>')
  else if (account.needsRelogin) tags.push('<span class="tag bad">需重新登录</span>')
  else if (account.expired) tags.push('<span class="tag bad">已过期</span>')
  else tags.push('<span class="tag ok">可用</span>')

  const restrictedUntil = Number(account.restrictedUntil ?? 0)
  const restricted = restrictedUntil > Date.now()
  if (restricted) {
    const untilText = new Date(restrictedUntil).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
    const codeText = account.restrictedErrorCode ? String(account.restrictedErrorCode) : ''
    const reasonText = account.restrictedReason ? String(account.restrictedReason).slice(0, 300) : ''
    const tag = `<span class="tag bad">风控受限至 ${escapeHtml(untilText)}${codeText ? `（${escapeHtml(codeText)}）` : ''}</span>`
    // 036（R-a）：普通受限（200108/200109）也改成可展开，点开看错误码与上游原话（原先只有 title hover）。
    if (codeText === '' && reasonText === '') {
      tags.push(tag)
    } else {
      const body = (codeText ? `<div>错误码：<span class="err-code">${escapeHtml(codeText)}</span></div>` : '')
        + (reasonText ? `<div>描述：${escapeHtml(reasonText)}</div>` : '')
      tags.push(`<details class="err-detail"><summary>${tag}</summary><div class="err-detail-body">${body}</div></details>`)
    }
  }
  // 036：200114（账号级永久限制）已把该号停用，没有 restrictedUntil；
  // 改成可展开标签：点开看错误码与上游原话（AI 自报 2 的恢复方式=管理台手动启用）。
  if (!restricted && account.restrictedErrorCode
      && (Number(account.restrictedErrorCode) === 200114 || (!account.enabled && account.restrictedReason))) {
    const codeText = escapeHtml(String(account.restrictedErrorCode))
    const reasonText = account.restrictedReason ? String(account.restrictedReason).slice(0, 300) : ''
    const label = !account.enabled ? '已停用·账号级限制' : '账号级限制'
    const body = `<div>错误码：<span class="err-code">${codeText}</span></div>`
      + (reasonText ? `<div>描述：${escapeHtml(reasonText)}</div>` : '')
    tags.push(`<details class="err-detail"><summary><span class="tag bad">${label}（${codeText}）</span></summary><div class="err-detail-body">${body}</div></details>`)
  }

  // 049：方案 A——当前主号用紧凑徽章 + 迷你进度条；活跃会话数可点击跳总览。
  if (account.shift === 'holder') {
    const step = Number(account.slotStep ?? 0)
    const spent = Number(account.slotSpent ?? 0)
    if (step > 0) {
      const clamped = Math.min(spent, step)
      const title = `默认主号 · 本步 ${fmtStepNumber(clamped)} / ${step}`
      const pct = slotWidthPct(spent, step)
      tags.push(`<span class="slot-inline" title="${escapeHtml(title)}"><span class="tag info">主号</span><span class="slot-bar"><span class="slot-bar-fill" style="width:${pct.toFixed(1)}%"></span></span><span class="slot-num">${escapeHtml(fmtSlotNum(spent, step))}</span></span>`)
    } else {
      tags.push('<span class="tag info">主号</span>')
    }
  }

  const activeCount = activeSessionCount(account)
  if (activeCount > 0) {
    tags.push(`<button type="button" class="tag info slot-sess-btn" data-jump-sessions title="查看总览页活跃会话">${activeCount} 活跃会话</button>`)
  }

  // 031：402 账号级额度耗尽，到点自动恢复（软排后，不是禁用）。
  const quotaUntil = Number(account.quotaExhaustedUntil ?? 0)
  if (quotaUntil > Date.now()) {
    const at = new Date(quotaUntil).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
    tags.push(`<span class="tag bad">额度耗尽 · ${escapeHtml(at)} 恢复</span>`)
  }

  // 037：今日签到状态（runner 写进账号池的 checkin 字段，按北京时间日切换）。
  // 必须比对 date：跨日后旧状态还在池里，不能显示成「今天已领」。
  const checkin = account.checkin !== null && typeof account.checkin === 'object' ? account.checkin : null
  const todayKey = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  if (checkin !== null && checkin.date === todayKey) {
    const kind = String(checkin.kind ?? '')
    const label = kind === 'claimed' || kind === 'already' || kind === 'already-claimed'
      ? '今日已领'
      : kind === 'needs-manual'
        ? '积分待领'
        : kind === 'inactive'
          ? '今日无资格'
          : kind === 'failed'
            ? '签到失败'
            : ''
    if (label !== '') {
      const tone = kind === 'failed' ? 'bad' : kind === 'needs-manual' ? 'warn' : 'ok'
      tags.push(`<span class="tag ${tone}">${label}</span>`)
    }
  }

  // 030：台账摘要——「这批积分什么时候作废」是选号的第一排序键，得让用户看得见。
  if (account.ledger && account.ledger.nextExpireAt) {
    const at = new Date(account.ledger.nextExpireAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
    const detail = `在期 ${account.ledger.expiringPoints ?? 0} 分 / ${account.ledger.lots ?? 0} 个批次`
    tags.push(`<span class="tag warn" title="${escapeHtml(detail)}">最早 ${escapeHtml(at)} 到期</span>`)
  }

  // buddy：余额缓存里最早到期的积分包（商汤走上面的批次台账，两者取其一）
  const balanceExpireAt = Number(account.balance?.nextExpireAt ?? 0)
  if (balanceExpireAt > 0 && !(account.ledger && account.ledger.nextExpireAt)) {
    const at = new Date(balanceExpireAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
    tags.push(`<span class="tag warn">最早 ${escapeHtml(at)} 到期</span>`)
  }

  const limits = (account.activeLimits || [])
    .map(l => `<span class="tag warn">${escapeHtml(l.model)} · ${fmtDuration(l.resetAt - Date.now())}解禁</span>`)
    .join(' ')

  const expiry = account.expiresAt
    ? `<span class="${account.expired ? 'tag bad' : ''}">${fmtDuration(account.expiresInMs)}</span>`
    : '<span class="muted">未知</span>'

  return `<tr>
    <td><b>${escapeHtml(account.nickname)}</b>${account.groupId && account.groupId !== account.nickname ? ` <span class="tag" title="同一账号下的多把 key 共用账号名（组），一起冷却">账号 ${escapeHtml(account.groupId)}</span>` : ''}${cellSub(escapeHtml(account.id), 'mono')}</td>
    <td>${balanceCell(account)}</td>
    <td>${spendCell(account)}</td>
    <td>${tags.join(' ')}</td>
    <td>${limits || '<span class="muted">无</span>'}</td>
    <td>${expiry}</td>
    <td class="muted cell-sub">${account.refreshable ? '可续期' : '不可续期'}</td>
    <td class="cell-actions">
      <button data-act="toggle" data-id="${account.id}" data-enabled="${account.enabled}">
        ${account.enabled ? '停用' : '启用'}
      </button>
      ${account.refreshable
        ? `<button data-act="refresh" data-id="${account.id}">续期</button>`
        : ''}
      ${account.needsRelogin
        ? `<button data-act="reset" data-id="${account.id}">重置状态</button>`
        : ''}
      <button data-act="delete" data-id="${account.id}" class="danger">删除</button>
    </td>
  </tr>`
}

/** 解除某渠道的熔断。熔断期间该渠道所有账号都不参与选号，所以要让用户能恢复。 */
async function clearChannelTrip(channelId, button) {
  if (!confirm(`解除渠道「${channelId}」的熔断？\n\n确认上游已恢复正常再操作，否则可能再次触发风控。`)) return
  button.disabled = true
  try {
    await api(`/channels/${encodeURIComponent(channelId)}/clear`, { method: 'POST' })
    toast('已解除熔断', 'ok')
    void Promise.allSettled([loadChannels(), loadAccounts(), loadOverview()])
  } catch (error) {
    toast('解除失败：' + error.message, 'bad')
    button.disabled = false
  }
}

async function handleAccountAction(action, id, enabled, button) {
  try {
    if (action === 'toggle') {
      await api(`/accounts/${id}/enabled`, { method: 'POST', body: JSON.stringify({ enabled: !enabled }) })
      toast(enabled ? '已停用' : '已启用', 'ok')
    } else if (action === 'refresh') {
      // 续期可能要等上游响应，先把按钮锁住防止连点重复消耗 refresh_token。
      if (button) { button.disabled = true; button.textContent = '续期中…' }
      try {
        const result = await api(`/accounts/${id}/refresh`, { method: 'POST' })
        toast('续期成功，有效期 ' + fmtDuration(result.expiresInMs), 'ok')
      } finally {
        if (button) { button.disabled = false; button.textContent = '续期' }
      }
    } else if (action === 'reset') {
      await api(`/accounts/${id}/reset-auth`, { method: 'POST' })
      toast('已清除失败状态，下个请求会重新尝试', 'ok')
    } else if (action === 'delete') {
      if (!confirm('确定删除这个账号？')) return
      await api(`/accounts/${id}`, { method: 'DELETE' })
      toast('已删除', 'ok')
    }
    void loadAccounts().catch(() => {})
  } catch (error) {
    toast(error.message, 'bad')
  }
}
