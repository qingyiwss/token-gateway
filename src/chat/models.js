import { getProvider, hasProvider } from '../providers/registry.js'

const DEFAULT_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high'])
/** 规范档位顺序（交集结果按此排序）。 */
const REASONING_EFFORT_ORDER = Object.freeze(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function effortsOfEntry(entry) {
  return Array.isArray(entry?.efforts) && entry.efforts.length > 0 ? entry.efforts : DEFAULT_REASONING_EFFORTS
}

/**
 * 模型目录：按 TTL 缓存，**聚合所有已注册渠道**。
 *
 * 每个渠道拉一次，挑该渠道一个可用账号。某个渠道拉不到不影响其它渠道——
 * 它只会少几个模型，而不是让整个目录为空。
 *
 * 不合并同名模型：渠道之间的模型 ID 并不通用（buddy 的 deepseek-v4.1-flash
 * 与 raccoon 的 sn-deepseek-v4-1-flash 是两个字符串）。想跨渠道分流用 combo。
 */
export function createModelCatalog(ctx) {
  const { pool, store, config, comboStore, log, modelsCache } = ctx
  // 024：按渠道保留上次成功的模型列表，某渠道本次选不到号/拉取失败时保留旧条目，
  // 不把该渠道的模型从 /v1/models 抹掉（否则调用方看到 sn-* 消失、channelsForModel 变空）。
  if (modelsCache.byProvider === undefined || modelsCache.byProvider === null) modelsCache.byProvider = {}

  /**
   * 组合是否整体支持推理强度。
   *
   * 只有全部主成员（非兜底）都支持才算——混一个不支持的进来，
   * 抽到它时 `reasoning_effort` 会被忽略，用户选了强度却没生效，
   * 这比干脆不给选项更糟。
   */
  function comboSupportsReasoning(combo, catalog) {
    const primary = (combo.members ?? [])
      .filter(m => m !== null && typeof m === 'object' && m.enabled !== false && m.fallbackOnly !== true)
    if (primary.length === 0) return false

    return primary.every(member => {
      const row = catalog.find(entry =>
        String(entry.id) === String(member.model)
        && String(entry.provider ?? '') === String(member.provider),
      )
      return row?.supportsReasoning === true
    })
  }

  /**
   * 组合实际支持的档位：全部启用主成员 efforts 的交集；交集为空退回默认三档。
   * 按规范档位顺序输出，供 /v1/models 的 reasoning.efforts 透出。
   */
  function comboEfforts(combo, catalog) {
    const primary = (combo.members ?? [])
      .filter(m => m !== null && typeof m === 'object' && m.enabled !== false && m.fallbackOnly !== true)
    if (primary.length === 0) return [...DEFAULT_REASONING_EFFORTS]
    let intersection = null
    for (const member of primary) {
      const row = catalog.find(entry =>
        String(entry.id) === String(member.model)
        && String(entry.provider ?? '') === String(member.provider))
      const own = new Set(effortsOfEntry(row).map(effort => String(effort).toLowerCase()))
      intersection = intersection === null ? own : new Set([...intersection].filter(e => own.has(e)))
    }
    const ordered = REASONING_EFFORT_ORDER.filter(e => intersection.has(e))
    // 规范档位按规范顺序在前；不在规范顺序表里的自定义档位按出现顺序追加在后。
    const extras = [...intersection].filter(e => !REASONING_EFFORT_ORDER.includes(e))
    const merged = [...ordered, ...extras]
    return merged.length > 0 ? merged : [...DEFAULT_REASONING_EFFORTS]
  }

  /**
   * 把组合拼进模型列表。
   *
   * **不进缓存**：组合是本地数据，读它不发上游请求；而缓存会让刚建好的组合
   * 消失到 TTL 过期，用户会以为没保存成功。
   *
   * 组合的服务端名字是 `combo/<name>`。列表里必须给出这个完整形式——只给
   * `<name>` 会让人直接拿它去调然后 404。
   */
  async function withCombos(models) {
    if (comboStore === null) return models
    const list = Array.isArray(models) ? [...models] : []
    if (list.some(m => m.isCombo === true)) return list

    try {
      const comboState = await comboStore.read()
      for (const combo of comboState.combos ?? []) {
        if (combo.enabled === false) continue
        const members = (combo.members ?? [])
          .filter(m => m.enabled !== false)
          .map(m => `${m.provider}/${m.model}`)
          .join(' → ')
        const supportsReasoning = comboSupportsReasoning(combo, list)
        list.push({
          id: `combo/${combo.name}`,
          name: combo.description || combo.name,
          object: 'model',
          owned_by: 'combo',
          provider: 'combo',
          isCombo: true,
          description: members === '' ? '组合路由' : `组合：${members}`,
          // 组合也要声明推理档位，否则在客户端里选不了强度。
          // 判据是「全部主成员都支持」——混一个不支持的进来，抽到它时
          // reasoning_effort 会被忽略，用户以为选了强度实际没生效。
          supportsReasoning,
          ...(supportsReasoning ? { efforts: comboEfforts(combo, list) } : {}),
        })
      }
    } catch (error) {
      log(`[models] 读取组合失败：${error?.message ?? error}`)
    }
    return list
  }

  async function listModels() {
    const settings = await config.load()
    const ttl = Number(settings.modelsTtlMs) > 0 ? Number(settings.modelsTtlMs) : 60_000
    const now = Date.now()
    const fresh = providerId => {
      const entry = modelsCache.byProvider[providerId]
      return entry !== undefined && entry !== null && now - entry.at < ttl ? entry.models : null
    }
    const state = await store.read()
    const providerIds = [...new Set(
      state.accounts
        .filter(a => a.enabled !== false)
        .map(a => String(a.provider ?? 'buddy')),
    )].filter(id => hasProvider(id))

    // 快速路径：所有启用渠道都命中缓存，直接拼起来（组合照旧现拼）。
    if (providerIds.length > 0 && providerIds.every(id => fresh(id) !== null)) {
      const cached = []
      for (const id of providerIds) for (const model of fresh(id)) cached.push(model)
      return withCombos(cached)
    }
    if (providerIds.length === 0) {
      // 没账号时退回缓存（哪怕过期），至少让 /v1/models 不至于 500。
      const fallback = []
      for (const entry of Object.values(modelsCache.byProvider)) {
        if (Array.isArray(entry?.models)) fallback.push(...entry.models)
      }
      return withCombos(fallback)
    }

    const collected = []
    for (const providerId of providerIds) {
      let models = fresh(providerId)
      if (models === null) {
        try {
          const picked = await pool.pick('', new Set(), providerId, { queueTimeoutMs: 0, internal: true })
          if (picked === null) {
            log(`[models] ${providerId} 无可用账号，保留上次结果`)
          } else {
            try {
              const fetched = await getProvider(providerId).fetchModels(picked.credential)
              models = (fetched ?? []).map(model => ({ ...model, provider: providerId }))
              modelsCache.byProvider[providerId] = { at: Date.now(), models }
            } finally {
              pool.release(picked.account.id)
            }
          }
        } catch (error) {
          // 单个渠道失败只记日志，不影响其它渠道；若之前有缓存则沿用。
          log(`[models] ${providerId} 拉取失败：${error?.message ?? error}`)
        }
      }
      if (models === null) {
        const previous = modelsCache.byProvider[providerId]?.models
        models = Array.isArray(previous) ? previous : []
      }
      for (const model of models) collected.push(model)
    }

    collected.sort((a, b) =>
      String(a.provider).localeCompare(String(b.provider)) || String(a.id).localeCompare(String(b.id)))
    modelsCache.value = collected
    modelsCache.at = Date.now()
    return withCombos(collected)
  }

  return { listModels, withCombos }
}
