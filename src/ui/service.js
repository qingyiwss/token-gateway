// ── 服务开关 ────────────────────────────────────────────
async function loadServiceState() {
  try {
    const payload = await api('/service/state')
    state.serviceEnabled = payload.enabled
    paintServiceState()
  } catch { /* 未鉴权时忽略 */ }
}

function paintServiceState() {
  const el = $('svcState')
  el.textContent = state.serviceEnabled ? '运行中' : '已停用'
  el.className = 'tag ' + (state.serviceEnabled ? 'ok' : 'bad')
  $('btnStop').textContent = state.serviceEnabled ? '停用服务' : '启用服务'
}

$('btnStop').onclick = async () => {
  try {
    const payload = await api('/service/enabled', {
      method: 'POST',
      body: JSON.stringify({ enabled: !state.serviceEnabled }),
    })
    state.serviceEnabled = payload.enabled
    paintServiceState()
    toast(payload.enabled ? '服务已启用' : '服务已停用', payload.enabled ? 'ok' : 'bad')
  } catch (error) {
    toast(error.message, 'bad')
  }
}

$('btnRefresh').onclick = async () => {
  // 刷新按钮只负责发起：各面板数据回来自己更新，按钮立刻恢复可点
  await refreshAccountsAndModels()
  toast('已刷新')
}

$('btnModels').onclick = async () => {
  try {
    const payload = await api('/models/refresh', { method: 'POST' })
    toast('已刷新，共 ' + payload.count + ' 个模型', 'ok')
    await loadModels()
  } catch (error) {
    toast(error.message, 'bad')
  }
}
