// ── 租户 ────────────────────────────────────────────────
async function loadTenants() {
  try {
    const payload = await api('/tenants')
    state.tenants = payload.tenants || []
    renderTenants()
    paintNavCounts()
  } catch (error) {
    $('tenants').innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
  }
}

/**
 * 白名单单元格：按渠道分组展示。
 *
 * 库里可能存两种结构（旧扁平数组 / 新分组对象），这里统一处理：
 * `'*'` 渠道表示「对所有渠道生效」，展示成「全部渠道」。
 */
function allowListCells(allowedModels) {
  if (allowedModels === null) return '<span class="muted">不限</span>'

  // 旧格式：数组
  if (Array.isArray(allowedModels)) {
    return allowedModels.map(m => `<span class="tag">${escapeHtml(m)}</span>`).join(' ')
  }

  if (typeof allowedModels !== 'object') return '<span class="muted">不限</span>'

  const entries = Object.entries(allowedModels).filter(([, list]) => Array.isArray(list) && list.length > 0)
  if (entries.length === 0) return '<span class="muted">不限</span>'

  return entries.map(([channel, list]) => {
    const label = channel === '*'
      ? '全部渠道'
      : ((state.channels || []).find(c => c.id === channel)?.displayName
        ?? (state.providers || []).find(p => p.id === channel)?.displayName
        ?? channel)
    return `<div style="line-height:1.7;margin-bottom:2px">
      <span class="muted" style="font-size:11px">${escapeHtml(label)}</span>
      ${list.map(m => `<span class="tag">${escapeHtml(m)}</span>`).join(' ')}
    </div>`
  }).join('')
}

function renderTenants() {
  const host = $('tenants')
  const list = state.tenants || []
  $('tenantsHint').textContent = `共 ${list.length} 个`
  if (list.length === 0) {
    host.innerHTML = '<div class="empty">还没有租户。点「+ 新建租户」创建。</div>'
    return
  }
  const rows = list.map(t => {
    const models = allowListCells(t.allowedModels)
    const quota = [
      t.dailyCredit === null ? null : `日 ${t.dailyCredit}`,
      t.monthlyCredit === null ? null : `月 ${t.monthlyCredit}`,
    ].filter(Boolean).join(' / ') || '<span class="muted">不限</span>'
    return `<tr>
      <td><b>${escapeHtml(t.name)}</b><div class="muted mono" style="font-size:11.5px">${escapeHtml(t.id)}</div></td>
      <td>${t.enabled ? '<span class="tag ok">启用</span>' : '<span class="tag off">停用</span>'}</td>
      <td class="muted" style="font-size:12px">${quota}</td>
      <td style="font-size:12px">${models}</td>
      <td style="text-align:right;white-space:nowrap">
        <button data-tact="toggle" data-tid="${escapeHtml(t.id)}" data-en="${t.enabled}">${t.enabled ? '停用' : '启用'}</button>
        <button data-tact="quota" data-tid="${escapeHtml(t.id)}">配额</button>
        <button data-tact="models" data-tid="${escapeHtml(t.id)}">白名单</button>
        <button data-tact="rotate" data-tid="${escapeHtml(t.id)}">轮换 key</button>
        ${t.id === 'default' ? '' : `<button data-tact="delete" data-tid="${escapeHtml(t.id)}" class="danger">删除</button>`}
      </td>
    </tr>`
  }).join('')

  host.innerHTML = `<table>
    <tr><th>租户</th><th>状态</th><th>配额 (credit)</th><th>模型白名单</th><th></th></tr>
    ${rows}</table>`

  paintNavCounts()

  host.querySelectorAll('button[data-tact]').forEach(button => {
    button.onclick = () => handleTenantAction(button.dataset.tact, button.dataset.tid, button.dataset.en === 'true')
  })
}

async function handleTenantAction(action, id, enabled) {
  try {
    if (action === 'toggle') {
      await api(`/tenants/${encodeURIComponent(id)}/enabled`, {
        method: 'POST', body: JSON.stringify({ enabled: !enabled }),
      })
      toast(enabled ? '已停用' : '已启用', 'ok')
    } else if (action === 'quota') {
      const t = state.tenants.find(x => x.id === id)
      if (t) showQuotaForm(t)
    } else if (action === 'models') {
      const t = state.tenants.find(x => x.id === id)
      if (t) await showModelPicker(t)    } else if (action === 'rotate') {
      if (!confirm(`轮换 ${id} 的 key？旧 key 会立刻失效。`)) return
      const result = await api(`/tenants/${encodeURIComponent(id)}/rotate-key`, { method: 'POST' })
      showKeyOnce(id, result.key)
    } else if (action === 'delete') {
      if (!confirm(`删除租户 ${id}？它的调用记录会一并删除，不可恢复。`)) return
      await api(`/tenants/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast('已删除', 'ok')
    }
    void loadTenants()
  } catch (error) {
    toast(error.message, 'bad')
  }
}

/** key 只显示这一次，之后查不回来 —— 用弹窗强制用户看见。 */
function showKeyOnce(id, key) {
  const box = document.createElement('div')
  box.className = 'modal-backdrop'
  box.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(id)} 的新 key" style="max-width:560px">
    <h3>${escapeHtml(id)} 的新 key</h3>
    <p class="modal-hint">只显示这一次。关掉就查不回来了，请现在复制。</p>
    <pre class="mono" style="background:#0c0e13;padding:12px;border-radius:8px;overflow:auto;margin:0 0 12px">${escapeHtml(key)}</pre>
    <div class="modal-foot">
      <button id="keyCopy">复制</button>
      <button class="primary" id="keyDone">我已保存</button>
    </div>
  </div>`
  document.body.appendChild(box)
  box.querySelector('#keyCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(key); toast('已复制', 'ok') }
    catch { toast('复制失败，请手动选中', 'bad') }
  }
  box.querySelector('#keyDone').onclick = () => box.remove()
}

$('btnNewTenant').onclick = async () => {
  const id = prompt('租户 id（小写字母/数字/下划线/连字符，1-64 位）')
  if (!id) return
  const name = prompt('显示名称', id) ?? id
  try {
    const result = await api('/tenants', {
      method: 'POST',
      body: JSON.stringify({ id: id.trim(), name }),
    })
    void loadTenants()
    showKeyOnce(result.tenant.id, result.key)
  } catch (error) {
    toast(error.message, 'bad')
  }
}

/** 通用弹层。返回 { root, body, footer } 供调用方填充。 */
function openModal(title, hint) {
  const root = document.createElement('div')
  root.className = 'modal-backdrop'
  // role/aria-modal 让读屏知道这是模态层；Esc 关闭是键盘可达的最低要求
  root.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
    <h3>${escapeHtml(title)}</h3>
    ${hint ? `<p class="modal-hint">${hint}</p>` : '<div style="height:8px"></div>'}
    <div class="modal-body" data-body></div>
    <div class="modal-foot" data-footer></div>
  </div>`
  document.body.appendChild(root)

  const onKey = event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      root.remove()
      document.removeEventListener('keydown', onKey)
    }
  }
  document.addEventListener('keydown', onKey)

  // 打开时把焦点移进弹层，否则键盘用户还在背后的页面上 Tab
  const first = root.querySelector('input, select, textarea, button')
  if (first) first.focus()
  return {
    root,
    body: root.querySelector('[data-body]'),
    footer: root.querySelector('[data-footer]'),
    close: () => {
      root.remove()
      document.removeEventListener('keydown', onKey)
    },
  }
}

/**
 * 配额表单：4 个字段一次填完。
 *
 * 不用 prompt 连问 4 次——那体验不可用，且中途取消会留下半套配置。
 * 空 = 不限；每个字段给参考值，但**不预填**（用户选了「默认不限」）。
 */
function showQuotaForm(tenant) {
  const m = openModal(`${tenant.name} 的配额`,
    '留空表示不限。两种口径同时设置时，任一超限即拒绝。')
  const field = (key, label, hint, current) => `
    <label style="display:block;margin-bottom:14px">
      <div style="font-size:13px;margin-bottom:4px">${label}</div>
      <input type="number" min="0" step="any" data-q="${key}"
        value="${current === null || current === undefined ? '' : current}"
        placeholder="${hint}"
        style="font:inherit;padding:8px 11px;border-radius:7px;width:100%;border:1px solid var(--line);background:#0c0e13;color:var(--text)">
      <div class="muted" style="font-size:11.5px;margin-top:3px">${hint}</div>
    </label>`

  m.body.innerHTML = `
    <div class="grid-2" style="gap:14px">
      <div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px;letter-spacing:.04em">按 credit（钱）</div>
        ${field('dailyCredit', '日上限', '参考 1–10', tenant.dailyCredit)}
        ${field('monthlyCredit', '月上限', '参考 20–200', tenant.monthlyCredit)}
      </div>
      <div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px;letter-spacing:.04em">按 token（量）</div>
        ${field('dailyTokens', '日上限', '参考 500000（50 万）', tenant.dailyTokens)}
        ${field('monthlyTokens', '月上限', '参考 10000000（1000 万）', tenant.monthlyTokens)}
      </div>
    </div>
    <p class="muted" style="font-size:11.5px;margin:4px 0 0">
      token 口径 = 输入 + 输出，不含缓存命中。免费模型 credit 恒为 0，只能用 token 配额约束。
    </p>`

  const cancel = document.createElement('button')
  cancel.textContent = '取消'
  cancel.onclick = m.close
  const save = document.createElement('button')
  save.className = 'primary'
  save.textContent = '保存'
  save.onclick = async () => {
    const read = key => {
      const raw = m.root.querySelector(`[data-q="${key}"]`).value.trim()
      return raw === '' ? null : Number(raw)
    }
    try {
      await api(`/tenants/${encodeURIComponent(tenant.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          dailyCredit: read('dailyCredit'),
          monthlyCredit: read('monthlyCredit'),
          dailyTokens: read('dailyTokens'),
          monthlyTokens: read('monthlyTokens'),
        }),
      })
      m.close()
      toast('配额已更新', 'ok')
      void loadTenants()
    } catch (error) {
      toast(error.message, 'bad')
    }
  }
  m.footer.append(cancel, save)
}

/**
 * 模型白名单多选。
 *
 * 从 /v1/models 拉真实模型列表——手打模型名太容易拼错，而拼错的后果是
 * 403 直到有人发现。拉取失败则退化为手动输入，不能让用户没法配。
 */
async function showModelPicker(tenant) {
  const m = openModal(`${tenant.name} 的模型白名单`,
    '按渠道分开展示。某个渠道一个都不勾 = 该渠道全禁；全部渠道都不勾 = 不限模型。')

  let catalog = []
  try {
    const payload = await api('/models')
    catalog = payload.models || []
  } catch { /* 下面走退化路径 */ }

  // 当前值归一成 { 渠道: [模型] }。旧格式数组归一成 { '*': [...] }。
  const normalize = (value) => {
    if (value === null || value === undefined) return { '*': [] }
    if (Array.isArray(value)) return { '*': value.map(String) }
    if (typeof value !== 'object') return { '*': [] }
    const out = {}
    for (const [channel, list] of Object.entries(value)) {
      if (Array.isArray(list)) out[String(channel)] = list.map(String)
    }
    return out
  }
  const initial = normalize(tenant.allowedModels)
  const isUnlimited = tenant.allowedModels === null

  // 按渠道分组目录。目录里没有的渠道（旧配置残留）保留，避免保存时丢掉。
  const byChannel = new Map()
  for (const model of catalog) {
    const channel = String(model.provider || '*')
    if (!byChannel.has(channel)) byChannel.set(channel, [])
    byChannel.get(channel).push(model.id)
  }
  for (const [channel, list] of Object.entries(initial)) {
    if (!byChannel.has(channel)) byChannel.set(channel, [])
    for (const id of list) {
      if (!byChannel.get(channel).includes(id)) byChannel.get(channel).push(id)
    }
  }

  const channelName = (id) => id === '*'
    ? '全部渠道'
    : ((state.channels || []).find(c => c.id === id)?.displayName
      ?? (state.providers || []).find(p => p.id === id)?.displayName
      ?? id)

  const sections = [...byChannel.entries()].map(([channel, models]) => {
    if (models.length === 0) return ''
    const selected = new Set(initial[channel] ?? [])
    return `<div class="picker-channel">
      <div class="picker-channel-head">
        <b>${escapeHtml(channelName(channel))}</b>
        <span class="spacer"></span>
        <button data-pick-all="${escapeHtml(channel)}">全选</button>
        <button data-pick-none="${escapeHtml(channel)}">清空</button>
      </div>
      <div class="picker-grid">
        ${models.map(id => `
          <label class="picker-item">
            <input type="checkbox" data-channel="${escapeHtml(channel)}" data-model="${escapeHtml(id)}" ${selected.has(id) ? 'checked' : ''}>
            <span class="mono">${escapeHtml(id)}</span>
          </label>`).join('')}
      </div>
    </div>`
  }).filter(Boolean).join('')

  m.body.innerHTML = isUnlimited
    ? `<div class="tag ok" style="margin-bottom:12px">当前：不限模型</div>${sections}
       <p class="muted" style="font-size:12px;margin-top:12px">在上面勾选后保存，即变成"仅允许所选"。</p>`
    : sections

  // 按渠道全选/清空
  m.body.querySelectorAll('[data-pick-all]').forEach(btn => {
    btn.onclick = () => {
      const channel = btn.dataset.pickAll
      m.body.querySelectorAll(`input[data-channel="${CSS.escape(channel)}"]`).forEach(cb => { cb.checked = true })
    }
  })
  m.body.querySelectorAll('[data-pick-none]').forEach(btn => {
    btn.onclick = () => {
      const channel = btn.dataset.pickNone
      m.body.querySelectorAll(`input[data-channel="${CSS.escape(channel)}"]`).forEach(cb => { cb.checked = false })
    }
  })

  const cancel = document.createElement('button')
  cancel.textContent = '取消'
  cancel.onclick = m.close

  const save = document.createElement('button')
  save.className = 'primary'
  save.textContent = '保存'
  save.onclick = async () => {
    // 收集成 { 渠道: [模型] }
    const picked = {}
    let total = 0
    m.body.querySelectorAll('input[data-model]:checked').forEach(cb => {
      const channel = cb.dataset.channel
      if (picked[channel] === undefined) picked[channel] = []
      picked[channel].push(cb.dataset.model)
      total += 1
    })

    try {
      // 一个都没选 = 不限（与旧行为一致：空表示不限）
      await api(`/tenants/${encodeURIComponent(tenant.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ allowedModels: total === 0 ? null : picked }),
      })
      m.close()
      toast(total === 0 ? '已设为不限模型' : `已允许 ${total} 个模型`, 'ok')
      void loadTenants()
    } catch (error) {
      toast('保存失败：' + error.message, 'bad')
    }
  }
  m.footer.append(cancel, save)
}
