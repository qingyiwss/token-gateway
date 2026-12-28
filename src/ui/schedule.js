// ── 定时签到 ────────────────────────────────────────────

/** 填充时刻下拉（00-23 / 00-59），只在首次渲染时做一次。 */
function initScheduleSelects() {
  const hourSel = $('schedHour')
  const minSel = $('schedMinute')
  if (hourSel.options.length === 0) {
    for (let h = 0; h < 24; h += 1) {
      hourSel.add(new Option(String(h).padStart(2, '0'), String(h)))
    }
    // 分钟只给 5 的倍数：签到不需要精确到分钟，少几个选项更好选
    for (let m = 0; m < 60; m += 5) {
      minSel.add(new Option(String(m).padStart(2, '0'), String(m)))
    }
  }
}

async function loadSchedule() {
  initScheduleSelects()
  try {
    const payload = await api('/schedule')
    const s = payload.schedule
    $('schedEnabled').checked = s.enabled === true
    $('schedHour').value = String(s.hour)
    $('schedMinute').value = String(s.minute)
    paintNextRun(payload.nextRunAt, s.enabled)
    renderScheduleHistory(payload.history || [])
  } catch (error) {
    $('schedNext').textContent = '读取失败：' + error.message
  }
}

function paintNextRun(nextRunAt, enabled) {
  const el = $('schedNext')
  if (!enabled) {
    el.textContent = '未启用'
    return
  }
  if (nextRunAt === null || nextRunAt === undefined) {
    el.textContent = ''
    return
  }
  el.textContent = '下次：' + new Date(nextRunAt).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/**
 * 执行记录。
 *
 * 每条记录展开成"每个账号一行"——只看"成功 3 个"不够，
 * 用户要知道具体哪个号在什么状态。
 */
/** 北京时间自然日键（YYYY-MM-DD），用于把签到记录按「今天 / 更早」分组。 */
function shanghaiDayKey(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const pick = type => parts.find(part => part.type === type)?.value ?? ''
  return `${pick('year')}-${pick('month')}-${pick('day')}`
}

/** 单条签到记录。 */
function renderScheduleEntry(entry) {
  const when = new Date(entry.at).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  const triggerLabel = entry.trigger === 'scheduled' ? '定时' : '手动'
  const rows = (entry.results || []).map(r => {
    const detail = describeClaimResult(r)
    return `<div class="sched-row">
      <span class="mono" style="font-size:11.5px">${escapeHtml(String(r.provider ?? ''))}</span>
      <span>${escapeHtml(String(r.nickname || r.id || ''))}</span>
      <span class="tag ${detail.tone}">${escapeHtml(detail.text)}</span>
    </div>`
  }).join('')

  return `<div class="sched-entry">
    <div class="sched-head">
      <span class="tag ${entry.ok ? 'ok' : 'bad'}">${entry.ok ? '成功' : '失败'}</span>
      <span class="muted">${when} · ${triggerLabel}</span>
      <span class="muted" style="margin-left:auto;font-size:11.5px">${entry.ms ?? 0}ms</span>
    </div>
    ${entry.error ? `<div class="tag bad" style="margin:4px 0">${escapeHtml(entry.error)}</div>` : ''}
    ${rows}
  </div>`
}

/**
 * 执行记录：默认只展开今天的，更早的记录收在 details 里点开看。
 */
function renderScheduleHistory(history) {
  const host = $('schedHistory')
  if (history.length === 0) {
    host.innerHTML = '<div class="empty" style="padding:12px 0">还没有执行记录</div>'
    return
  }

  const todayKey = shanghaiDayKey(Date.now())
  const today = []
  const older = []
  for (const entry of history) {
    if (shanghaiDayKey(entry.at) === todayKey) today.push(entry)
    else older.push(entry)
  }

  const todayHtml = today.length === 0
    ? '<div class="empty" style="padding:12px 0">今天还没有执行记录</div>'
    : today.map(renderScheduleEntry).join('')
  const olderHtml = older.length === 0
    ? ''
    : `<details class="guide" style="margin-top:12px">
        <summary>更早的记录（${older.length} 条，点开查看）</summary>
        <div class="guide-body">
          ${older.map(renderScheduleEntry).join('')}
        </div>
      </details>`

  host.innerHTML = todayHtml + olderHtml
}

/** 把一条签到结果翻译成可读文本 + 色调。 */
function describeClaimResult(r) {
  if (r.kind === 'claimed') {
    // codebuddy 带回 credit，商汤带回 points
    const amount = r.credit !== undefined ? `${r.credit} credit` : `${r.points ?? 0} 积分`
    return { tone: 'ok', text: `+${amount}` }
  }
  if (r.kind === 'needs-manual') return { tone: 'warn', text: `${r.points || 300} 待手动领` }
  if (r.kind === 'already') return { tone: 'info', text: r.points > 0 ? `已领 ${r.points}` : '今天已领' }
  if (r.kind === 'already-claimed') return { tone: 'info', text: '今天已领' }
  if (r.kind === 'no-task') return { tone: 'off', text: '今日无发放' }
  if (r.kind === 'not-yet') return { tone: 'warn', text: '明细延迟' }
  if (r.kind === 'needs-login') return { tone: 'bad', text: '需重新登录' }
  if (r.kind === 'inactive') return { tone: 'off', text: '无资格' }
  // 037：跳过的账号（熔断/受限/当日已出结果/次数用尽）不是失败，用中性色。
  if (r.kind === 'skipped') return { tone: 'off', text: r.message ? String(r.message).slice(0, 24) : '跳过' }
  return { tone: 'bad', text: r.message ? String(r.message).slice(0, 24) : '失败' }
}
