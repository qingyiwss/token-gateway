/**
 * 刷新接入方式页里的示例。
 *
 * 示例用**真实的**第一个可用模型与第一个组合，不写死名字——写死的示例在别人的
 * 部署里会直接 404，看起来像网关坏了。
 *
 * 单独成函数是因为它依赖两份异步数据（模型与组合），而 render() 在它们之前跑。
 * 数据到了再刷一次，别留下「组合示例显示占位符」的半成品状态。
 */
function refreshAccessExamples() {
  // 跳过 uto：它是上游的自动路由，用它做示例看不出『指定一个具体模型』的意思
  const firstModel = (state.models || []).find(m => m.isCombo !== true && m.id !== 'auto')?.id
  const firstCombo = (state.combos || [])[0]?.name

  const curl = document.getElementById('curlExample')
  if (curl) {
    curl.textContent =
      `curl ${location.origin}/v1/chat/completions \\\n` +
      `  -H "Authorization: Bearer <access-key>" \\\n` +
      `  -H "Content-Type: application/json" \\\n` +
      `  -d '{"model":"${firstModel ?? '<模型 ID>'}","messages":[{"role":"user","content":"hi"}]}'`
  }

  // 组合示例：没有组合时给占位符，不假装存在
  const comboEl = document.getElementById('exComboName')
  if (comboEl) comboEl.textContent = firstCombo ? `combo/${firstCombo}` : 'combo/<组合名>'
}

function render() {
  const base = location.origin + '/v1'
  $('baseUrl').textContent = base

  // 接入方式页里的示例也要用真实地址，别让用户去猜 origin
  for (const id of ['exBase1', 'exBase2', 'exBase3']) {
    const el = $(id)
    if (el) el.textContent = id === 'exBase3' ? base : location.origin
  }

  refreshAccessExamples()
  loadServiceState()
}

/** 倍率单元格：区分「免费 / 有促销 / 标价」，并把原价一起显示出来。 */
function rateCell(model) {
  const effective = model.effectiveCreditsRate ?? model.creditsRate
  if (effective === undefined || effective === null) {
    return '<span class="muted">—</span>'   // 上游未声明（如 auto）
  }
  if (model.free) {
    return '<span class="tag ok">免费</span>'
  }
  const shown = escapeHtml(effective)
  const promo = model.promotion
  if (promo && model.creditsRate && model.creditsRate !== effective) {
    // 有促销：显示实付 + 划掉原价 + 活动标签
    return `<span class="mono">${shown}</span>
      <span class="muted" style="text-decoration:line-through;margin-left:6px">${escapeHtml(model.creditsRate)}</span>
      ${promo.label ? `<span class="tag warn" style="margin-left:6px">${escapeHtml(promo.label)}</span>` : ''}`
  }
  return `<span class="muted mono">${shown}</span>`
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}
