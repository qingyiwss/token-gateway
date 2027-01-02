// ── 事件绑定与启动（最后加载：这里引用了各模块的函数） ──

// 视图导航与鉴权入口（core.js 里的 showView / enter / leave）
document.querySelectorAll('#nav button[data-view]').forEach(btn => {
  btn.onclick = () => showView(btn.dataset.view, { focus: true })
})

// 抽屉：打开按钮 + 关闭按钮 + 点遮罩 + ESC（统一由 core.js 的 openDrawer/closeDrawer 管）
$('btnOpenLogin').onclick = () => openDrawer('drawerLogin')
$('btnOpenRules').onclick = () => openDrawer('drawerRules')
document.querySelectorAll('[data-drawer-close]').forEach(btn => {
  btn.onclick = () => closeDrawer(btn.closest('.drawer-backdrop')?.id)
})
document.querySelectorAll('.drawer-backdrop').forEach(backdrop => {
  backdrop.addEventListener('mousedown', event => {
    if (event.target === backdrop) closeDrawer(backdrop.id)
  })
})

// 顶部 Tab（租户与接入 / 系统设置）
document.querySelectorAll('.tabs .tab-btn[data-tab]').forEach(btn => {
  btn.onclick = () => openTab(btn.dataset.tab, { focus: true })
  btn.onkeydown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const siblings = [...btn.closest('.tabs').querySelectorAll('.tab-btn[data-tab]')]
    const index = siblings.indexOf(btn)
    const next = siblings[(index + (event.key === 'ArrowRight' ? 1 : siblings.length - 1)) % siblings.length]
    if (!next) return
    event.preventDefault()
    openTab(next.dataset.tab, { focus: true })
  }
})

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeDrawer()
})

$('btnOvRefresh').onclick = async () => {
  await Promise.allSettled([loadOverview(), loadChannels(), loadAccounts().catch(() => {})])
  toast('已刷新')
}
$('btnAuth').onclick = () => enter($('adminKey').value.trim())
$('adminKey').onkeydown = event => { if (event.key === 'Enter') enter($('adminKey').value.trim()) }

$('btnNewCombo').onclick = () => showComboForm(null)
$('btnRefreshAll').onclick = refreshAllAccounts
$('btnFillNicknames').onclick = fillNicknames
$('btnDailyClaim').onclick = dailyClaim
$('btnSaveSchedule').onclick = saveSchedule
$('btnRunSchedule').onclick = runScheduleNow
$('btnRaccoonClaim').onclick = raccoonClaim
$('btnSaveWecom').onclick = saveWecom
$('btnTestWecom').onclick = testWecom
$('btnClearWecom').onclick = clearWecom

// 添加账号流程的按钮
$('btnStartLogin').onclick = beginLogin
$('btnSubmitApiKeys').onclick = () => void submitApiKeys()
$('btnCancelLogin').onclick = () => {
  stopPolling()
  $('loginQr').innerHTML = ''
  // 粘贴式登录（CodeArts）：取消要清掉会话状态与输入框，否则下一次登录会提交到旧会话。
  state.pasteSession = null
  const pasteInput = $('loginPasteInput')
  if (pasteInput !== null) pasteInput.value = ''
  const pasteBox = $('loginPasteBox')
  if (pasteBox !== null) pasteBox.hidden = true
  // 039：取消也要清掉 API Key 表单，免得下次选中渠道时还留着上次的明文。
  const apiKeyBox = $('loginApiKeyBox')
  if (apiKeyBox !== null) apiKeyBox.hidden = true
  const apiKeyInput = $('apiKeyInput')
  if (apiKeyInput !== null) apiKeyInput.value = ''
  const apiKeyGroup = $('apiKeyGroup')
  if (apiKeyGroup !== null) apiKeyGroup.value = ''
  const apiKeyStatus = $('apiKeyStatus')
  if (apiKeyStatus !== null) apiKeyStatus.textContent = ''
  paintLoginStage('idle')
}
$('btnLoginAgain').onclick = () => {
  paintLoginStage('idle')
  // 039：API Key 表单在 idle 里，重置阶段后按当前渠道重新显隐。
  const info = PROVIDERS[state.loginProvider]
  const isApiKey = info?.apiKey === true
  $('btnStartLogin').hidden = isApiKey
  $('loginApiKeyBox').hidden = !isApiKey
}
$('btnGoAccounts').onclick = () => {
  closeDrawer('drawerLogin')
  showView('accounts', { focus: true })
}
$('btnRefreshTenants').onclick = () => loadTenants()

$('btnUsage').onclick = () => loadUsage()
$('btnLeave').onclick = () => leave()

$('btnExport').onclick = () => {
  const params = new URLSearchParams()
  const range = usageRangeMs()
  if (range.from) params.set('from', String(range.from))
  // 导出走原始 URL：需要带 admin key 头并用 fetch 拿 blob，不能走 api()（它只处理 JSON）
  const url = `/admin/api/usage/export?${params}`
  fetch(url, { headers: { 'x-admin-key': state.adminKey } })
    .then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const truncated = response.headers.get('x-export-truncated') === '1'
      const rows = response.headers.get('x-export-rows')
      const blob = await response.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'usage.csv'
      a.click()
      URL.revokeObjectURL(a.href)
      toast(truncated ? `已导出 ${rows} 行（已达上限，可能有更多）` : `已导出 ${rows} 行`, truncated ? 'bad' : 'ok')
    })
    .catch(error => toast(`导出失败：${error.message}`, 'bad'))
}

// 启动：有存过的 key 就自动进
const saved = localStorage.getItem('cbg.adminKey')
if (saved) { $('adminKey').value = saved; enter(saved) }
