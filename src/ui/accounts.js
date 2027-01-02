/**
 * 拉渠道状态（含熔断信息）。
 *
 * 账号、模型、租户、组合四个页面都要按渠道分组，所以渠道信息是公共依赖——
 * 进后台时与账号一起加载。
 */
async function loadChannels() {
  try {
    const payload = await api('/channels')
    state.channels = payload.channels || []
    // providers 也从这里同步：/channels 返回的就是已注册渠道
    if (state.providers.length === 0) {
      state.providers = state.channels.map(c => ({ id: c.id, displayName: c.displayName }))
    }
    paintChannelWarning()
    if (typeof renderOverviewChannels === 'function') renderOverviewChannels()
  } catch (error) {
    // 渠道信息拉不到不该阻断账号列表，只记下
    state.channels = []
    if (typeof renderOverviewChannels === 'function') renderOverviewChannels()
  }
}

/**
 * 熔断横幅。
 *
 * 熔断意味着「整条渠道停了」，这是用户必须立刻知道的状态——
 * 藏在账号列表里某个小标签是不够的。
 */
/**
 * 「商汤待领取」横幅。
 *
 * 商汤的每日积分只能手动领（上游有验证码，无头环境会被拒），所以这里
 * 主动把"今天还有几个账号没领"摆出来，而不是假装能自动签。
 */
function paintClaimWarning(statusResults) {
  const host = $('claimWarning')
  if (!host) return

  const pending = (statusResults || []).filter(r => r.provider === 'raccoon' && r.claimable === true)
  if (pending.length === 0) {
    host.hidden = true
    host.innerHTML = ''
    return
  }

  const names = pending.map(r => escapeHtml(r.nickname || r.id)).join('、')
  const total = pending.reduce((sum, r) => sum + (Number(r.points) || 300), 0)
  host.hidden = false
  host.innerHTML = `
    <div class="danger-banner warn" role="alert">
      <div class="banner-main">
        <div class="banner-title">商汤有 ${pending.length} 个账号今日积分待领取（共 ${total} 积分）</div>
        <div class="banner-sub">${names}</div>
        <div class="banner-meta">
          上游已改为手动领取，需过验证码，无法自动完成。领取后可用 7 天。
        </div>
      </div>
      <button id="btnClaimNow">去领取</button>
    </div>`

  const btn = document.getElementById('btnClaimNow')
  if (btn) btn.onclick = () => raccoonClaim()
}

function paintChannelWarning() {
  const host = $('channelWarning')
  if (!host) return
  const tripped = (state.channels || []).filter(c => c.disabled)
  if (tripped.length === 0) {
    host.hidden = true
    host.innerHTML = ''
    return
  }
  host.hidden = false
  host.innerHTML = tripped.map(c => `
    <div class="danger-banner" role="alert">
      <div class="banner-main">
        <div class="banner-title">渠道「${escapeHtml(c.displayName)}」${c.until ? `已自动暂停至 ${escapeHtml(new Date(c.until).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }))}` : '已停止使用'}</div>
        <div class="banner-sub">${escapeHtml(String(c.reason || '触发高危错误').slice(0, 200))}</div>
        <div class="banner-meta">
          ${c.errorCode ? `错误码 ${c.errorCode} · ` : ''}${channelTripWhen(c)}
          ${c.occurrences > 1 ? ` · 重复 ${c.occurrences} 次` : ''}${c.until ? ' · 到期自动恢复，也可手动解除' : ''}
        </div>
      </div>
      <button data-clear-channel="${escapeHtml(c.id)}">解除熔断</button>
    </div>`).join('')

  host.querySelectorAll('button[data-clear-channel]').forEach(button => {
    button.onclick = () => clearChannelTrip(button.dataset.clearChannel, button)
  })
}

/**
 * 熔断时间文案：triggeredAt 是首次触发（重复触发不刷新），lastSeenAt 是最近一次。
 * 只有一次时显示「触发于 X」；重复触发时以最近一次为主，括号里保留首次。
 */
function channelTripWhen(c) {
  const seen = Number(c.lastSeenAt ?? 0)
  const first = Number(c.triggeredAt ?? 0)
  if (!(first > 0)) return ''
  if (!(seen > 0) || seen === first) return '触发于 ' + fmtAgo(first)
  return `最近触发 ${fmtAgo(seen)}（首次 ${fmtAgo(first)}）`
}

/** 相对时间：1796879000000 -> "2 小时前"。 */
function fmtAgo(ts) {
  const diff = Date.now() - Number(ts)
  if (!Number.isFinite(diff) || diff < 0) return '刚刚'
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/**
 * 全局续期。
 *
 * 为什么是手动而不是定时：账号异常时（比如刚触发风控）定时续期会持续撞墙，
 * 越续越糟。让用户看清结果再决定，比自动跑更安全。
 */
async function refreshAllAccounts() {
  const button = $('btnRefreshAll')
  button.disabled = true
  button.textContent = '续期中…'
  try {
    const result = await api('/accounts/refresh-all', { method: 'POST' })
    showResultModal('全局续期结果', result.results || [], (r) =>
      r.ok ? `已续期` : (r.reason || '失败'))
    void refreshAccountsAndModels()
  } catch (error) {
    toast('续期失败：' + error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '全局续期'
  }
}

/** 回填昵称：给那些昵称是空或「未命名账号」的账号查一次真实名字。 */
async function fillNicknames() {
  const button = $('btnFillNicknames')
  button.disabled = true
  button.textContent = '回填中…'
  try {
    const result = await api('/accounts/fill-nicknames', { method: 'POST' })
    const list = result.results || []
    if (list.length === 0) {
      toast('没有需要回填的账号', 'ok')
    } else {
      showResultModal('回填昵称结果', list, (r) => r.ok ? `→ ${r.nickname}` : (r.reason || '失败'))
      void loadAccounts().catch(() => {})
    }
  } catch (error) {
    toast('回填失败：' + error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '回填昵称'
  }
}
