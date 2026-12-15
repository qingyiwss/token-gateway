// ── 通知设置（企业微信）─────────────────────────────────

async function loadNotifySettings() {
  try {
    const s = await api('/settings/notify')
    const status = $('wecomStatus')
    if (s.wecomConfigured) {
      status.innerHTML = `<span class="tag ok">已配置</span> <span class="mono">${escapeHtml(s.wecomHint)}</span>`
      // 不回填完整地址（含 key，等同凭据），放个占位提示
      $('wecomUrl').placeholder = '已配置，粘贴新地址可替换…'
    } else {
      status.innerHTML = '<span class="tag off">未配置</span> 熔断与待领取通知不会推送'
      $('wecomUrl').placeholder = '粘贴企微消息推送 Webhook 地址…'
    }
  } catch (error) {
    $('wecomStatus').textContent = '读取失败：' + error.message
  }
}

async function saveWecom() {
  const raw = $('wecomUrl').value.trim()
  if (raw === '') {
    toast('请先粘贴地址，或用「清除」按钮', 'bad')
    return
  }
  try {
    const r = await api('/settings/notify', {
      method: 'POST',
      body: JSON.stringify({ wecomWebhookUrl: raw }),
    })
    $('wecomUrl').value = ''
    await loadNotifySettings()
    toast('已保存，可以点「发送测试」验证', 'ok')
  } catch (error) {
    toast('保存失败：' + error.message, 'bad')
  }
}

async function testWecom() {
  const button = $('btnTestWecom')
  button.disabled = true
  button.textContent = '发送中…'
  try {
    await api('/settings/notify/test', { method: 'POST' })
    toast('测试消息已发出，去群里看看', 'ok')
  } catch (error) {
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '发送测试'
  }
}

async function clearWecom() {
  if (!confirm('清除 webhook 配置？之后熔断与待领取不会再推送。')) return
  try {
    await api('/settings/notify', {
      method: 'POST',
      body: JSON.stringify({ wecomWebhookUrl: '' }),
    })
    await loadNotifySettings()
    toast('已清除', 'ok')
  } catch (error) {
    toast('清除失败：' + error.message, 'bad')
  }
}
