// ── 组合路由 ────────────────────────────────────────────
async function loadCombos() {
  try {
    const payload = await api('/combos')
    state.combos = payload.combos || []
    state.providers = payload.providers || []
    renderCombos()
    refreshAccessExamples()
    paintNavCounts()
  } catch (error) {
    $('combos').innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
  }
}

function renderCombos() {
  const host = $('combos')
  const list = state.combos || []
  $('combosHint').textContent = `共 ${list.length} 个`
  if (list.length === 0) {
    host.innerHTML = '<div class="empty">还没有组合。点「+ 新建组合」创建。</div>'
    return
  }
  const rows = list.map(c => {
    const activePrimary = (c.members || []).filter(m => m.enabled !== false && m.fallbackOnly !== true)
    const totalWeight = activePrimary.reduce((sum, m) => sum + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0)

    const members = (c.members || []).map(m => {
      const tags = [
        `<span class="mono">${escapeHtml(m.provider)}/${escapeHtml(m.model)}</span>`,
        m.weight > 1 ? `<span class="tag">x${m.weight}</span>` : '',
        m.enabled === false ? '<span class="tag off">禁用</span>' : '',
        m.fallbackOnly ? '<span class="tag warn">兜底</span>' : '',
      ].filter(Boolean)

      // 主成员显示渠道占比——权重是给人看的，得让它看得见
      if (m.enabled !== false && m.fallbackOnly !== true && totalWeight > 0) {
        const w = Number(m.weight) > 0 ? Number(m.weight) : 1
        tags.push(`<span class="muted member-share">约 ${Math.round(w / totalWeight * 100)}%</span>`)
      }
      return `<div class="member-line">${tags.join(' ')}</div>`
    }).join('')
    return `<tr>
      <td>
        <b class="mono">combo/${escapeHtml(c.name)}</b>
        ${c.description ? `<div class="muted cell-sub">${escapeHtml(c.description)}</div>` : ''}
      </td>
      <td class="cell-sub">${members}</td>
      <td class="cell-actions">
        <button data-cact="edit" data-cname="${escapeHtml(c.name)}">编辑</button>
        <button data-cact="delete" data-cname="${escapeHtml(c.name)}" class="danger">删除</button>
      </td>
    </tr>`
  }).join('')

  host.innerHTML = `<table>
    <thead><tr><th>组合</th><th>成员（渠道/模型）</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`

  paintNavCounts()

  host.querySelectorAll('button[data-cact]').forEach(btn => {
    btn.onclick = () => handleComboAction(btn.dataset.cact, btn.dataset.cname)
  })
}

async function handleComboAction(action, name) {
  if (action === 'delete') {
    if (!confirm(`删除组合 combo/${name}？`)) return
    try {
      await api(`/combos/${encodeURIComponent(name)}`, { method: 'DELETE' })
      toast('已删除', 'ok')
      void loadCombos()
    } catch (error) {
      toast(error.message, 'bad')
    }
    return
  }
  if (action === 'edit') {
    const combo = (state.combos || []).find(c => c.name === name)
    if (combo) showComboForm(combo)
  }
}

/**
 * 组合编辑弹层。
 *
 * 成员行的字段故意做得直白：渠道用下拉（避免拼错 provider id），
 * 模型用文本框（渠道的模型清单还要再查一次上游，这里不阻塞）。
 */
function showComboForm(existing) {
  const isEdit = existing !== undefined && existing !== null
  const m = openModal(isEdit ? `编辑 combo/${existing.name}` : '新建组合',
    '成员建议指向同一个模型的不同渠道——这才是「跨通道切换」的本意。')

  const providerOptions = (state.providers || [])
    .map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.displayName)}</option>`)
    .join('') || '<option value="buddy">buddy</option>'

  /**
   * 某渠道的模型选项。
   *
   * 模型 ID 跨渠道不通用（buddy 的 deepseek-v4.1-flash 与 raccoon 的
   * sn-deepseek-v4-1-flash 是两个字符串），所以选了渠道就只能从该渠道的
   * 模型里选。把成员当前值也加进去——它可能已经不在目录里了（模型下线），
   * 直接丢弃会让保存时静默改掉用户的配置。
   */
  const modelsOf = (channel, keep) => {
    const list = (state.models || [])
      .filter(m => String(m.provider || 'buddy') === channel)
      .map(m => m.id)
    if (typeof keep === 'string' && keep !== '' && !list.includes(keep)) list.unshift(keep)
    return list
  }

  const modelOptions = (channel, selected) => {
    const list = modelsOf(channel, selected)
    if (list.length === 0) {
      return '<option value="">（该渠道没有已知模型，请先到「模型」页刷新）</option>'
    }
    return list.map(id =>
      `<option value="${escapeHtml(id)}" ${id === selected ? 'selected' : ''}>${escapeHtml(id)}</option>`,
    ).join('')
  }

  const memberRow = (member = {}) => {
    const initialChannel = member.provider || (state.providers?.[0]?.id ?? 'buddy')
    return `
    <div class="member-row" data-member>
      <select data-m-provider aria-label="渠道">
        ${providerOptions}
      </select>
      <select data-m-model aria-label="模型">
        ${modelOptions(initialChannel, member.model)}
      </select>
      <input data-m-weight type="number" min="1" max="100" value="${member.weight ?? 1}" aria-label="权重" title="权重">
      <label class="member-fallback">
        <input data-m-fallback type="checkbox" ${member.fallbackOnly ? 'checked' : ''}>兜底
      </label>
      <button data-m-del class="icon-only" aria-label="移除这个成员">×</button>
    </div>`
  }

  m.body.innerHTML = `
    <label class="form-field">
      <span class="form-label">组合名</span>
      <input data-name value="${escapeHtml(existing?.name ?? '')}" ${isEdit ? 'disabled' : ''}
        placeholder="如 deepseek-flash">
    </label>
    <label class="form-field">
      <span class="form-label">说明（可选）</span>
      <input data-desc value="${escapeHtml(existing?.description ?? '')}">
    </label>
    <div class="form-label">成员
      <span class="muted member-hint">（渠道 / 模型 / 权重 / 兜底）</span>
    </div>
    <div data-members>${(existing?.members ?? [{}]).map(memberRow).join('')}</div>
    <button data-add>+ 加一个成员</button>`

  // 恢复每行已选的 provider，并按该 provider 重建模型下拉
  if (isEdit) {
    const rows = [...m.body.querySelectorAll('[data-member]')]
    ;(existing.members ?? []).forEach((member, i) => {
      const row = rows[i]
      if (row === undefined) return
      const providerSel = row.querySelector('[data-m-provider]')
      const modelSel = row.querySelector('[data-m-model]')
      providerSel.value = member.provider
      modelSel.innerHTML = modelOptions(member.provider, member.model)
    })
  }

  m.body.querySelector('[data-add]').onclick = () => {
    const host = m.body.querySelector('[data-members]')
    host.insertAdjacentHTML('beforeend', memberRow({}))
    wireDeleteButtons()
    wireProviderChange()
  }
  // 渠道变更 → 模型下拉重新按该渠道填充
  const wireProviderChange = () => {
    m.body.querySelectorAll('[data-member]').forEach(row => {
      const providerSel = row.querySelector('[data-m-provider]')
      const modelSel = row.querySelector('[data-m-model]')
      if (providerSel === null || modelSel === null) return
      providerSel.onchange = () => {
        modelSel.innerHTML = modelOptions(providerSel.value, null)
      }
    })
  }
  wireProviderChange()

  const wireDeleteButtons = () => {
    m.body.querySelectorAll('[data-m-del]').forEach(btn => {
      btn.onclick = () => {
        const rows = m.body.querySelectorAll('[data-member]')
        if (rows.length <= 1) { toast('至少要留一个成员', 'bad'); return }
        btn.closest('[data-member]').remove()
      }
    })
  }
  wireDeleteButtons()

  const cancel = document.createElement('button')
  cancel.textContent = '取消'
  cancel.onclick = m.close
  const save = document.createElement('button')
  save.className = 'primary'
  save.textContent = '保存'
  save.onclick = async () => {
    const name = m.body.querySelector('[data-name]').value.trim()
    const members = [...m.body.querySelectorAll('[data-member]')].map(row => ({
      provider: row.querySelector('[data-m-provider]').value,
      model: row.querySelector('[data-m-model]').value,
      weight: Number(row.querySelector('[data-m-weight]').value) || 1,
      fallbackOnly: row.querySelector('[data-m-fallback]').checked,
    }))
    const payload = { name, description: m.body.querySelector('[data-desc]').value.trim(), members }
    try {
      if (isEdit) await api(`/combos/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(payload) })
      else await api('/combos', { method: 'POST', body: JSON.stringify(payload) })
      m.close()
      toast('已保存', 'ok')
      void loadCombos()
    } catch (error) {
      toast(error.message, 'bad')
    }
  }
  m.footer.append(cancel, save)
}
