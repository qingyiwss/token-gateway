// ── 事件绑定与启动（最后加载：这里引用了各模块的函数） ──

// 视图导航与鉴权入口（core.js 里的 showView / enter / leave）
document.querySelectorAll('#nav button[data-view]').forEach(btn => {
  btn.onclick = () => showView(btn.dataset.view, { focus: true })
})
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
$('btnGoAccounts').onclick = () => showView('accounts')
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
