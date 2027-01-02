/**
 * 031：通道参数页。
 *
 * 这一页是「槽位 + 步长」模型的唯一旋钮：每个渠道的号在槽位里累计消耗满「重评步长」，
 * 才重新按积分包到期排序选号。参数项来自服务端的 channel-schema.js（单一真源），
 * 前端不写死任何键名与默认值——否则页面写的和实际生效的迟早对不上。
 */

const CHANNEL_SOURCE_LABEL = { env: '环境变量', config: '配置文件', default: '默认值' }

/** 来源标签：env 优先于配置文件，读的时候必须让用户看见「为什么我改的不生效」。 */
function channelSourceTag(source) {
  const label = CHANNEL_SOURCE_LABEL[source] || source
  const tone = source === 'env' ? 'warn' : source === 'config' ? 'ok' : ''
  return `<span class="tag ${tone}">${escapeHtml(label)}</span>`
}

function channelSettingsSection(channel) {
  const rows = channel.items.map(item => {
    const unit = item.unit === '时刻' ? '' : `<span class="muted">${escapeHtml(item.unit)}</span>`
    return `<tr>
      <th scope="row">${escapeHtml(item.label)}
        ${item.note ? `<div class="muted" style="font-size:11.5px;font-weight:400">${escapeHtml(item.note)}</div>` : ''}
      </th>
      <td><input type="text" inputmode="numeric" data-channel="${escapeHtml(channel.id)}" data-key="${escapeHtml(item.key)}"
        value="${escapeHtml(item.value)}" aria-label="${escapeHtml(channel.label + ' ' + item.label)}"
        style="width:120px"> ${unit}</td>
      <td>${channelSourceTag(item.source)} <span class="muted" style="font-size:11.5px">默认 ${escapeHtml(item.default)}</span></td>
    </tr>`
  }).join('')
  return `<div class="channel-group" data-channel-group="${escapeHtml(channel.id)}">
    <div class="channel-head">
      <b>${escapeHtml(channel.label)}</b>
      <span class="spacer"></span>
      <button data-reset-channel="${escapeHtml(channel.id)}">恢复默认</button>
      <button data-save-channel="${escapeHtml(channel.id)}">保存</button>
    </div>
    <p class="muted" style="margin:0 0 8px;font-size:12.5px">${escapeHtml(channel.note)}</p>
    <table><tr><th>参数</th><th>值</th><th>来源</th></tr>${rows}</table>
  </div>`
}

/** 收集当前页面上各渠道未保存的草稿（重渲会整页替换，必须保留另一渠道的输入）。 */
function collectChannelDrafts() {
  const drafts = {}
  document.querySelectorAll('#channelSettings [data-channel-group]').forEach(group => {
    const channelId = group.dataset.channelGroup
    const values = {}
    group.querySelectorAll('input[data-key]').forEach(input => { values[input.dataset.key] = input.value })
    drafts[channelId] = values
  })
  return drafts
}

function renderChannelSettings(payload, { keepDraftsFrom = null } = {}) {
  const host = $('channelSettings')
  if (host === null) return
  // 记住最近一次快照：「恢复默认」要拿到每个键的默认值，不能再猜一遍。
  state.channelSettings = payload?.channels || []
  const channels = state.channelSettings
  if (channels.length === 0) {
    host.innerHTML = '<div class="empty">没有可配置的渠道</div>'
    return
  }
  host.innerHTML = channels.map(channelSettingsSection).join('')
  // 保存成功只刷新刚保存那个渠道；其它渠道页面上未保存的输入原样保留。
  if (keepDraftsFrom !== null) {
    for (const [channelId, values] of Object.entries(keepDraftsFrom)) {
      const group = host.querySelector(`[data-channel-group="${channelId}"]`)
      if (group === null) continue
      group.querySelectorAll('input[data-key]').forEach(input => {
        if (Object.hasOwn(values, input.dataset.key)) input.value = values[input.dataset.key]
      })
    }
  }
  host.querySelectorAll('button[data-save-channel]').forEach(button => {
    button.onclick = () => saveChannelSettings(button.dataset.saveChannel, button)
  })
  host.querySelectorAll('button[data-reset-channel]').forEach(button => {
    button.onclick = () => resetChannelSettings(button.dataset.resetChannel, button)
  })
}

async function loadChannelSettings() {
  const host = $('channelSettings')
  if (host === null || !state.adminKey) return
  try {
    renderChannelSettings(await api('/settings/channels'))
  } catch (error) {
    host.innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
  }
}

/** 只提交本渠道的键——一个渠道保存失败不该牵连另一个渠道的未保存修改。 */
async function saveChannelSettings(channelId, button) {
  const group = document.querySelector(`[data-channel-group="${channelId}"]`)
  if (group === null) return
  const values = {}
  group.querySelectorAll('input[data-key]').forEach(input => {
    values[input.dataset.key] = input.value.trim()
  })
  // 保存前抓下其它渠道的未保存输入（本渠道用刚提交的值，不保留草稿）。
  const drafts = collectChannelDrafts()
  delete drafts[channelId]
  button.disabled = true
  button.textContent = '保存中…'
  try {
    renderChannelSettings(await api('/settings/channels', { method: 'POST', body: JSON.stringify({ values }) }), { keepDraftsFrom: drafts })
    toast('参数已保存，下一次选号生效', 'ok')
  } catch (error) {
    // 服务端校验是全有或全无：把每条错误都说出来，别只报「保存失败」。
    const detail = Array.isArray(error.details) ? '：' + error.details.join('；') : ''
    toast(error.message + detail, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '保存'
  }
}

/** 恢复默认：把该渠道所有键按快照里的 default 再 POST 一次（同样走服务端校验）。 */
async function resetChannelSettings(channelId, button) {
  const channel = (state.channelSettings || []).find(entry => entry.id === channelId)
  if (channel === undefined) return
  if (!confirm(`把「${channel.label}」的参数全部恢复默认值？`)) return
  const values = {}
  for (const item of channel.items) values[item.key] = item.default
  const drafts = collectChannelDrafts()
  delete drafts[channelId]
  button.disabled = true
  try {
    renderChannelSettings(await api('/settings/channels', { method: 'POST', body: JSON.stringify({ values }) }), { keepDraftsFrom: drafts })
    toast('已恢复默认值', 'ok')
  } catch (error) {
    const detail = Array.isArray(error.details) ? '：' + error.details.join('；') : ''
    toast(error.message + detail, 'bad')
  } finally {
    button.disabled = false
  }
}

// ── 044：会话粘性参数 ───────────────────────────────────────
const SESSION_SOURCE_LABEL = { env: '环境变量', config: '配置文件', default: '默认值' }

function sessionSettingsSection(snapshot) {
  const rows = snapshot.items.map(item => {
    const unit = item.unit === '毫秒（ms）' ? '<span class="muted">毫秒（ms）</span>' : `<span class="muted">${escapeHtml(item.unit)}</span>`
    return `<tr>
      <th scope="row">${escapeHtml(item.label)}
        ${item.note ? `<div class="muted" style="font-size:11.5px;font-weight:400">${escapeHtml(item.note)}</div>` : ''}
      </th>
      <td><input type="text" inputmode="numeric" data-session-key="${escapeHtml(item.key)}"
        value="${escapeHtml(item.value)}" aria-label="${escapeHtml(item.label)}"
        style="width:120px"> ${unit}</td>
      <td>${escapeHtml(SESSION_SOURCE_LABEL[item.source] || item.source)} <span class="muted" style="font-size:11.5px">默认 ${escapeHtml(item.default)}</span></td>
    </tr>`
  }).join('')
  return `<div class="channel-group" data-session-group="session">
    <div class="channel-head">
      <b>${escapeHtml(snapshot.label)}</b>
      <span class="spacer"></span>
      <button data-reset-session>恢复默认</button>
      <button data-save-session>保存</button>
    </div>
    <p class="muted" style="margin:0 0 8px;font-size:12.5px">${escapeHtml(snapshot.note)}</p>
    <table><tr><th>参数</th><th>值</th><th>来源</th></tr>${rows}</table>
  </div>`
}

function collectSessionDrafts() {
  const values = {}
  document.querySelectorAll('#sessionSettings input[data-session-key]').forEach(input => {
    values[input.dataset.sessionKey] = input.value
  })
  return values
}

function renderSessionSettings(payload, { keepDraftsFrom = null } = {}) {
  const host = $('sessionSettings')
  if (host === null) return
  state.sessionSettings = payload || null
  if (!payload || !Array.isArray(payload.items)) {
    host.innerHTML = '<div class="empty">没有可配置的会话粘性参数</div>'
    return
  }
  host.innerHTML = sessionSettingsSection(payload)
  if (keepDraftsFrom !== null) {
    host.querySelectorAll('input[data-session-key]').forEach(input => {
      if (Object.hasOwn(keepDraftsFrom, input.dataset.sessionKey)) input.value = keepDraftsFrom[input.dataset.sessionKey]
    })
  }
  const saveButton = host.querySelector('button[data-save-session]')
  if (saveButton) saveButton.onclick = () => saveSessionSettings(saveButton)
  const resetButton = host.querySelector('button[data-reset-session]')
  if (resetButton) resetButton.onclick = () => resetSessionSettings(resetButton)
}

async function loadSessionSettings() {
  const host = $('sessionSettings')
  if (host === null || !state.adminKey) return
  try {
    renderSessionSettings(await api('/settings/session'))
  } catch (error) {
    host.innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
  }
}

async function saveSessionSettings(button) {
  const values = collectSessionDrafts()
  button.disabled = true
  button.textContent = '保存中…'
  try {
    renderSessionSettings(await api('/settings/session', { method: 'POST', body: JSON.stringify({ values }) }))
    toast('会话粘性参数已保存，下一次选号生效', 'ok')
  } catch (error) {
    const detail = Array.isArray(error.details) ? '：' + error.details.join('；') : ''
    toast(error.message + detail, 'bad')
  } finally {
    button.disabled = false
    button.textContent = '保存'
  }
}

async function resetSessionSettings(button) {
  const snapshot = state.sessionSettings
  if (!snapshot || !Array.isArray(snapshot.items)) return
  if (!confirm('把会话粘性参数全部恢复默认值？')) return
  const values = {}
  for (const item of snapshot.items) values[item.key] = item.default
  button.disabled = true
  try {
    renderSessionSettings(await api('/settings/session', { method: 'POST', body: JSON.stringify({ values }) }))
    toast('已恢复默认值', 'ok')
  } catch (error) {
    const detail = Array.isArray(error.details) ? '：' + error.details.join('；') : ''
    toast(error.message + detail, 'bad')
  } finally {
    button.disabled = false
  }
}
