async function loadModels() {
  try {
    const payload = await api('/models')
    // 存下来供组合编辑的模型下拉使用
    state.models = payload.models || []
    refreshAccessExamples()
    const models = state.models
    $('modelsHint').textContent = models.length ? `共 ${models.length} 个` : '没有可用模型（账号不可用？）'

    // 有启用账号但一个模型都没拉到的渠道，要明确说出来。
    // 否则用户只看「这个渠道下面的模型不见了」，不知道为什么。
    const channelsWithAccounts = new Set(
      (state.accounts || []).filter(a => a.enabled !== false).map(a => String(a.provider || 'buddy')),
    )
    const channelsWithModels = new Set(models.map(m => String(m.provider || 'buddy')))
    const silent = [...channelsWithAccounts].filter(id => !channelsWithModels.has(id))
    if (silent.length > 0) {
      const names = silent.map(id =>
        (state.channels || []).find(c => c.id === id)?.displayName
        ?? (state.providers || []).find(p => p.id === id)?.displayName
        ?? id)
      $('modelsHint').textContent += ` · ${names.join('、')} 拉取失败（账号可能已失效）`
    }

    if (models.length === 0) {
      $('models').innerHTML = '<div class="empty">没有可用模型</div>'
      return
    }

    // 按渠道分组。模型 ID 跨渠道不通用，混在一起看会误以为同名模型可互换。
    const groups = new Map()
    for (const model of models) {
      const id = String(model.provider || 'buddy')
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id).push(model)
    }

    const order = (state.providers || []).map(p => p.id)
    const sortedIds = [...groups.keys()].sort((a, b) => {
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib)
    })

    // 哪些模型名重复？
    //
    // 两种重复都要标，但含义不同：
    //   - 跨渠道重名：同一个模型的不同入口（buddy 的 glm-5.3-flash 与商汤的
    //     sn-glm-5-3-flash 都叫 GLM-5.3-Flash）→ 想分摊流量要建组合
    //   - 同渠道重名：两个不同模型起了同一个显示名
    //     （hy4flash 与 hy4flash-free 都叫 Hy4 flash）→ 只能靠 ID 区分，
    //     标出来免得以为是重复条目
    const nameToChannels = new Map()
    const nameCounts = new Map()
    for (const model of models) {
      const key = String(model.name ?? model.id).trim()
      if (!nameToChannels.has(key)) nameToChannels.set(key, new Set())
      nameToChannels.get(key).add(String(model.provider || 'buddy'))
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
    }

    $('models').innerHTML = sortedIds.map(channelId => {
      const list = groups.get(channelId)
      const displayName = (state.channels || []).find(c => c.id === channelId)?.displayName
        ?? (state.providers || []).find(p => p.id === channelId)?.displayName
        ?? channelId
      const tripped = (state.channels || []).find(c => c.id === channelId)?.disabled === true

      return `<div class="channel-group${tripped ? ' tripped' : ''}">
        <div class="channel-head">
          <b>${escapeHtml(displayName)}</b>
          <span class="tag">${list.length} 个模型</span>
          ${tripped ? '<span class="tag bad">渠道已熔断</span>' : ''}
        </div>
        <table>
          <tr><th>模型 ID</th><th>名称</th><th>渠道</th><th>上下文</th><th>倍率</th></tr>
          ${list.map(model => {
            const modelName = String(model.name ?? model.id)
            const key = modelName.trim()
            const sharedWith = [...(nameToChannels.get(key) ?? [])].filter(id => id !== channelId)
            const countInName = nameCounts.get(key) ?? 1

            let sharedTag = ''
            if (sharedWith.length > 0) {
              // 跨渠道：同一个模型的不同入口
              sharedTag = `<span class="tag warn" style="font-size:10px;margin-left:6px" title="这个模型名在 ${escapeHtml(sharedWith.join('、'))} 也有">同名</span>`
            } else if (countInName > 1) {
              // 同渠道：两个不同模型起了同一个名字，只能靠 ID 区分
              sharedTag = `<span class="tag warn" style="font-size:10px;margin-left:6px" title="这个渠道里有 ${countInName} 个模型都叫这个名字，靠 ID 区分">重名</span>`
            }
            return `<tr>
              <td class="mono">${escapeHtml(model.id)}</td>
              <td>${escapeHtml(modelName)}${sharedTag}</td>
              <td><span class="tag" style="font-size:10.5px">${escapeHtml(displayName)}</span></td>
              <td class="muted">${model.contextWindow ? Math.round(model.contextWindow / 1000) + 'k' : '—'}</td>
              <td>${rateCell(model)}</td>
            </tr>`
          }).join('')}
        </table>
      </div>`
    }).join('')
  } catch (error) {
    $('models').innerHTML = `<div class="empty">拉取失败：${escapeHtml(error.message)}</div>`
  }
}
