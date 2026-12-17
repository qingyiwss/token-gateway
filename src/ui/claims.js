// ── 商汤补领积分（跳转官网）─────────────────────────

/**
 * 领取商汤积分。
 *
 * ## 为什么不在网关里做
 *
 * 领取要过阿里云验证码，类型是 **TRACELESS（无感验证）**——不弹滑块，靠浏览器
 * 指纹与行为特征静默判定。
 *
 * 我在网关里试过内嵌官方 SDK（popup/embed 两种模式、选择器/Element 两种传参、
 * 动态/常驻两种容器，共四种组合），要么 SDK 报「element 参数不合法」，要么
 * 容器尺寸正确但内容为空。
 *
 * 改用无头浏览器绕过后端限制后实测：能拿到格式完全合法的 captcha_param
 * （1750 字节，与真实浏览器结构一致），但提交仍被拒 `1000201 captcha_invalid`。
 * 也就是 TRACELESS 认出了无头环境——这不是工具问题，是对抗风控。
 *
 * ## 所以交给用户在浏览器里点
 *
 * 官方页面上验证是通得过且无感的，用户点两下就完成。网关只负责：告诉他哪个号
 * 还没领、给个入口、领完回来核实。
 *
 * 核实不靠"用户说领了"——重新查 setting_info 的 daily_point_claim，
 * 以上游的事实为准。
 */

/** 商汤的积分页面。网页版登录后能直接看到余额与领取入口。 */
const RACCOON_POINTS_PAGE = 'https://www.xiaohuanxiong.com/work/home'

/**
 * 打开商汤积分页，并提供一个「确认已领取」的动作。
 *
 * 不去猜用户领没领到——让网关重新读一次账单，用上游的事实说话。
 */
async function raccoonClaim() {
  const status = await api('/claims/status').catch(() => null)
  const raccoonAccounts = (status?.results || []).filter(r => r.provider === 'raccoon')

  if (raccoonAccounts.length === 0) {
    toast('没有启用中的商汤账号', 'bad')
    return
  }

  const m = openModal(
    '领取商汤积分',
    '商汤已改为每天手动领取，领到的积分可用 7 天，当天不领会过期。领取需要过人机验证，所以在你自己的浏览器里完成。',
  )

  const accountList = raccoonAccounts
    .map(a => `<div class="row" style="margin-bottom:6px">
      <span class="mono" style="font-size:12.5px">${escapeHtml(a.nickname || a.id)}</span>
    </div>`)
    .join('')

  m.body.innerHTML = `
    <div style="margin-bottom:14px">
      <div style="font-size:13px;margin-bottom:6px">涉及账号</div>
      ${accountList}
    </div>
    <div style="background:#12151b;border:1px solid var(--line);border-radius:7px;padding:12px;font-size:12.5px;line-height:1.7">
      <b>步骤</b><br>
      1. 点下面的按钮打开商汤积分页（用同一个账号登录）<br>
      2. 点页面里的「领取积分」，验证通过后即到账<br>
      3. 回来点「确认已领取」，网关会重读状态
    </div>`

  const open = document.createElement('a')
  open.className = 'primary'
  open.href = RACCOON_POINTS_PAGE
  open.target = '_blank'
  open.rel = 'noopener'
  open.textContent = '打开商汤积分页 →'
  open.style.cssText = 'display:inline-block;padding:7px 13px;border-radius:7px;text-decoration:none;background:var(--accent);color:#fff;font-size:13px'

  const verify = document.createElement('button')
  verify.textContent = '我已领取，去核实'
  verify.onclick = async () => {
    verify.disabled = true
    verify.textContent = '核实中…'
    try {
      // 用 /claims/status 读上游的 daily_point_claim。
      //
      // 注：不要用 /claims/prepare 判断——它给已领取的账号也发令牌，
      // 用它当判据会永远显示"还能领"（我一开始就是这样，误判了半天）。
      const payload = await api('/claims/status')
      const fresh = (payload.results || []).filter(r => r.provider === 'raccoon')

      const done = fresh.filter(r => r.claimable === false)
      const pending = fresh.filter(r => r.claimable === true)
      const unknown = fresh.filter(r => r.claimable === null || r.claimable === undefined)

      const parts = []
      if (done.length > 0) parts.push(`${done.length} 个已领`)
      if (pending.length > 0) parts.push(`${pending.length} 个仍可领`)
      if (unknown.length > 0) parts.push(`${unknown.length} 个查询失败`)

      if (pending.length === 0 && unknown.length === 0) {
        toast(`核实完成：${parts.join('，')}`, 'ok')
      } else if (pending.length > 0) {
        const names = pending.map(r => r.nickname || r.id).join('、')
        toast(`还没领到：${names}（${parts.join('，')}）`, 'bad')
      } else {
        toast(`部分查询失败：${parts.join('，')}`, 'bad')
      }

      void refreshAccountsAndModels()
      void refreshClaimStatus()
    } catch (error) {
      toast('核实失败：' + error.message, 'bad')
    } finally {
      verify.disabled = false
      verify.textContent = '我已领取，去核实'
    }
  }

  const cancel = document.createElement('button')
  cancel.textContent = '关闭'
  cancel.onclick = m.close

  m.footer.append(open, verify, cancel)
}

async function saveSchedule() {
  const body = {
    enabled: $('schedEnabled').checked,
    hour: Number($('schedHour').value),
    minute: Number($('schedMinute').value),
  }
  try {
    const r = await api('/schedule', { method: 'POST', body: JSON.stringify(body) })
    paintNextRun(r.nextRunAt, r.schedule.enabled)
    toast(r.schedule.enabled ? '已启用定时签到' : '已停用定时签到', 'ok')
  } catch (error) {
    toast('保存失败：' + error.message, 'bad')
  }
}

async function runScheduleNow() {
  const button = $('btnRunSchedule')
  button.disabled = true
  button.textContent = '执行中…'
  try {
    const entry = await api('/schedule/run', { method: 'POST' })
    const claimed = (entry.results || []).filter(r => r.kind === 'claimed')
    toast(claimed.length > 0 ? `完成：${claimed.length} 个账号有动作` : '完成，无新增积分', 'ok')
    void Promise.allSettled([loadSchedule(), loadAccounts(), refreshClaimStatus({ force: true })])
  } catch (error) {
    toast('执行失败：' + error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '立即执行'
  }
}

/**
 * 每日签到。
 *
 * 先查状态再领：全是「今日已领」时直接告诉用户，不发多余的领取请求。
 * 只有 buddy 渠道能全自动——商汤需要阿里云滑块，接口会返回 supported:false。
 */
async function dailyClaim() {
  const button = $('btnDailyClaim')
  button.disabled = true
  button.textContent = '查询中…'

  try {
    const status = await api('/claims/status')
    const list = status.results || []
    const claimable = list.filter(r => r.supported && r.claimable === true)
    const unsupported = list.filter(r => r.supported === false)

    if (list.length === 0) {
      toast('没有启用中的账号', 'bad')
      return
    }

    // 商汤只能手动领，单独提醒
    const manualPending = list.filter(r => r.provider === 'raccoon' && r.claimable === true)

    if (claimable.length === 0) {
      const done = list.filter(r => r.todayCheckedIn === true).length
      showResultModal('今日签到状态', list, (r) => {
        if (r.provider === 'raccoon') {
          if (r.claimable === true) return `${r.points || 300} 待手动领`
          if (r.claimable === false) return r.claimedPoints > 0 ? `已领 ${r.claimedPoints}` : '今天已领'
          return r.reason || '查询失败'
        }
        if (r.supported === false) return r.reason || '该渠道需人工领取'
        if (r.ok === false) return r.reason || '查询失败'
        if (r.todayCheckedIn) return `已领（连续 ${r.streakDays} 天）`
        return '当前不可领取'
      })
      if (manualPending.length > 0) {
        toast(`商汤有 ${manualPending.length} 个账号待领取，需在浏览器手动操作`, 'bad')
      } else {
        toast(done > 0 ? `${done} 个账号今天已领过` : '当前没有可领取的账号', 'ok')
      }
      return
    }

    // 有可领的，执行
    button.textContent = `领取中（${claimable.length} 个）…`
    const result = await api('/claims/run', { method: 'POST' })
    const results = result.results || []

    showResultModal('签到结果', results, (r) => {
      if (r.kind === 'claimed') {
        const bonus = r.isStreakDay ? '（连签奖励）' : ''
        // CodeArts 的签到返回积分/奖励而不是 credit，两者都可能缺省。
        if (Number.isFinite(r.credit)) return `+${r.credit} credit · 连续 ${r.streakDays} 天${bonus}`
        if (Number.isFinite(r.reward) && r.reward > 0) return `+${r.reward} 积分`
        return r.message || '领取成功'
      }
      if (r.kind === 'already-claimed') return '今天已领过'
      if (r.kind === 'inactive') return '当前无资格'
      return r.message || '失败'
    })

    if (result.claimedCount > 0) {
      toast(`已领取 ${result.totalCredit} credit`, 'ok')
      // 余额变了，后台刷新列表
      void refreshAccountsAndModels()
    } else {
      toast('没有领到新的 credit', 'ok')
    }
    if (unsupported.length > 0) {
      toast(`${unsupported.length} 个账号所在渠道需人工领取`, 'ok')
    }
  } catch (error) {
    toast('签到失败：' + error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '每日签到'
  }
}

/**
 * 逐条结果弹层。
 *
 * 批量操作的结果必须逐条给出——只报"成功 3 个"会让人不知道哪几个失败了、
 * 为什么失败。
 */
function showResultModal(title, results, describe) {
  const m = openModal(title, `共 ${results.length} 条，成功 ${results.filter(r => r.ok).length} 条。`)
  const rows = results.map(r => {
    const name = r.nickname ?? r.id ?? '(未知)'
    const detail = describe(r)
    const tone = r.ok ? 'ok' : 'bad'
    return `<tr>
      <td>${escapeHtml(String(name))}</td>
      <td class="muted mono" style="font-size:11.5px">${escapeHtml(String(r.provider ?? ''))}</td>
      <td><span class="tag ${tone}">${escapeHtml(String(detail))}</span></td>
    </tr>`
  }).join('')
  m.body.innerHTML = rows === ''
    ? '<div class="empty">没有结果</div>'
    : `<table><tr><th>账号</th><th>渠道</th><th>结果</th></tr>${rows}</table>`
  const close = document.createElement('button')
  close.className = 'primary'
  close.textContent = '关闭'
  close.onclick = m.close
  m.footer.append(close)
}

/**
 * 查一次签到状态并刷新横幅。
 *
 * 与 loadAccounts 分开：状态查询要打上游，不该拖慢账号列表渲染。
 */
async function refreshClaimStatus({ force = false } = {}) {
  try {
    const payload = await api('/claims/status' + (force ? '?force=1' : ''))
    paintClaimWarning(payload.results || [])
  } catch {
    // 查不到就藏起来，不因为状态查询失败而报错
    const host = $('claimWarning')
    if (host) host.hidden = true
  }
}
