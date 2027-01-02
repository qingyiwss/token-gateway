const $ = id => document.getElementById(id)
// ── 视图切换 ────────────────────────────────────────────
// 用 hash 记录当前视图，刷新后停在原处。
const VIEWS = ['overview', 'flow', 'usage', 'accounts', 'combos', 'models', 'tenants', 'settings']
const DEFAULT_VIEW = 'overview'

// 各视图切入时的后台刷新（不 await、不阻塞切换动画）。
const VIEW_REFRESH = {
  overview: () => void loadOverview(),
  accounts: () => { void loadAccounts().catch(() => {}); void refreshClaimStatus() },
  usage: () => void loadUsage(),
  combos: () => void loadCombos(),
  models: () => void loadModels(),
  tenants: () => { void loadTenants(); void loadChannels() },
  settings: () => { void loadChannelSettings(); void loadSessionSettings() },
}

// 旧版 hash 兼容：047 改版前的书签 / 外链仍要落到正确的地方。
// 返回值在 showView 改 hash 之前算好，after 里不再依赖 location.hash。
function resolveHash(raw) {
  const name = String(raw ?? '').replace(/^#/, '')
  if (name === 'login') return { view: 'accounts', after: () => openDrawer('drawerLogin') }
  if (name === 'access') return { view: 'tenants', after: () => openTab('tenants-access') }
  if (name === 'notify') return { view: 'settings', after: () => openTab('settings-notify') }
  return { view: VIEWS.includes(name) ? name : DEFAULT_VIEW, after: null }
}

function showView(name, { focus = false } = {}) {
  const target = VIEWS.includes(name) ? name : DEFAULT_VIEW
  document.body.classList.toggle('view-flow', target === 'flow')
  for (const view of VIEWS) {
    const el = $('view-' + view)
    if (el) el.hidden = view !== target
  }
  if (target !== 'flow') {
    stopFlowPolling()
    if (state.flowWall) {
      state.flowWall.destroy()
      state.flowWall = null
    }
  }
  if (target === 'flow' && !state.flowWall && window.GwWorksFlowWall) {
    state.flowWall = window.GwWorksFlowWall.mount($('worksFlowHost'), {})
    syncFlowWall()
  }
  if (target === 'flow' && state.adminKey) startFlowPolling()
  // 切到某个视图时后台补一次该页数据：登录后是并发拉的，但停留期间别的操作可能让数据过期
  if (state.adminKey && VIEW_REFRESH[target]) VIEW_REFRESH[target]()
  document.querySelectorAll('#nav button[data-view]').forEach(btn => {
    if (btn.dataset.view === target) btn.setAttribute('aria-current', 'page')
    else btn.removeAttribute('aria-current')
  })
  if (location.hash !== '#' + target) {
    history.replaceState(null, '', '#' + target)
  }
  // 键盘用户切换视图后应把焦点带到新内容，否则焦点留在旧位置
  if (focus) {
    const heading = document.querySelector('#view-' + target + ' h2')
    if (heading) {
      heading.setAttribute('tabindex', '-1')
      heading.focus()
    }
  }
}

// ── 抽屉 ────────────────────────────────────────────────
// 抽屉统一是 .drawer-backdrop[hidden] 包 .drawer。打开/关闭只改 hidden 与
// body.drawer-open（后者只为了锁背景滚动），焦点进出由这里负责。
function openDrawer(id) {
  const host = $(id)
  if (!host) return
  state.drawerReturnFocus = document.activeElement
  host.hidden = false
  document.body.classList.add('drawer-open')
  const focusable = host.querySelector('input, select, textarea, button, a[href]')
  if (focusable) focusable.focus()
}

function closeDrawer(id) {
  const host = id ? $(id) : document.querySelector('.drawer-backdrop:not([hidden])')
  if (!host || host.hidden) return
  host.hidden = true
  if (!document.querySelector('.drawer-backdrop:not([hidden])')) {
    document.body.classList.remove('drawer-open')
  }
  if (state.drawerReturnFocus && typeof state.drawerReturnFocus.focus === 'function'
      && document.contains(state.drawerReturnFocus)) {
    state.drawerReturnFocus.focus()
  }
  state.drawerReturnFocus = null
}

// ── 顶部 Tab ────────────────────────────────────────────
const TAB_REFRESH = {
  'tenants-access': () => void loadChannels(),
  'settings-notify': () => void loadNotifySettings(),
}

function openTab(tabId, { focus = false } = {}) {
  const button = document.querySelector('.tab-btn[data-tab="' + tabId + '"]')
  if (!button) return
  const group = button.closest('.tabs')
  const panelHost = button.closest('.view')
  if (group) {
    group.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
      btn.setAttribute('aria-selected', btn === button ? 'true' : 'false')
    })
  }
  if (panelHost) {
    panelHost.querySelectorAll('.tab-panel').forEach(panel => {
      panel.hidden = panel.getAttribute('aria-labelledby') !== button.id
    })
  }
  if (state.adminKey && TAB_REFRESH[tabId]) TAB_REFRESH[tabId]()
  if (focus) button.focus()
}

// 侧边栏计数
function paintNavCounts() {
  const accounts = (state.accounts || []).filter(a => a.enabled).length
  $('navAccounts').textContent = accounts > 0 ? String(accounts) : ''
  $('navTenants').textContent = (state.tenants || []).length > 0 ? String(state.tenants.length) : ''
  $('navCombos').textContent = (state.combos || []).length > 0 ? String(state.combos.length) : ''
}

const state = {
  adminKey: '', accounts: [], tenants: [], combos: [], providers: [], channels: [], models: [], sessionSettings: null,
  pollTimer: null, billsTimer: null, billsRetries: 0, serviceEnabled: true, flowWall: null,
  drawerReturnFocus: null,
  overview: { sessions: [], stats: { activeSessions: 0, stickySessions: 0 }, loaded: false },
  flow: {
    summary: null, groupsByModel: [],
    cursor: 0, latestId: 0, status: 'online', successStreak: 0,
    lastSuccessAt: null, lagMs: null, failedCount: 0, queryErrorCount: 0, truncated: false,
    log: [], bootstrapped: false, polling: false, meterTimer: null, meterLoading: false,
  },
}

function toast(message, kind) {
  const el = $('toast')
  el.textContent = message
  el.className = 'toast show' + (kind ? ' ' + kind : '')
  clearTimeout(el._timer)
  el._timer = setTimeout(() => { el.className = 'toast' }, 4200)
}

async function api(path, options = {}) {
  const response = await fetch('/admin/api' + path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-admin-key': state.adminKey,
      ...(options.headers || {}),
    },
  })
  const text = await response.text()
  let payload = null
  try { payload = text ? JSON.parse(text) : null } catch { payload = { error: text } }
  if (!response.ok) {
    const error = new Error(payload?.error ?? payload?.message ?? ('HTTP ' + response.status))
    // 031：参数校验失败会带 errors[]，逐条显示比「保存失败」有用得多
    if (Array.isArray(payload?.errors)) error.details = payload.errors
    throw error
  }
  return payload
}

// ── 鉴权 ──────────────────────────────────────────────
/**
 * 登录并加载管理台。
 *
 * 首屏要并发：各页面的数据之间没有依赖（渠道先到只影响分组标题），
 * 串行 await 会把这些接口的往返时间加在一起——线上这一点就是 8 秒。
 * 这里只把「鉴权是否通过」当作门槛（先单发 /channels），其余全部并行，
 * 谁先回来谁先渲染。
 */
async function enter(key) {
  state.adminKey = key
  try {
    // 第一发兼作鉴权探针：密钥不对时只错这一个，不会把六个页面都刷成报错
    await loadChannels()
    localStorage.setItem('cbg.adminKey', key)
    // 新布局用 hidden 属性而非 display，语义更清晰（读屏也能感知）
    $('authGate').hidden = true
    $('panel').hidden = false
    // 恢复上次所在视图（兼容旧 hash），没有就落默认总览页
    const route = resolveHash(location.hash)
    showView(route.view)
    if (route.after) route.after()
    syncFlowWall()
    render()
    renderProviderCards()
    void loadAllPages()
  } catch (error) {
    if (state.flowWall) { state.flowWall.destroy(); state.flowWall = null }
    document.body.classList.remove('view-flow')
    localStorage.removeItem('cbg.adminKey')
    toast('密钥不正确：' + error.message, 'bad')
  }
}

/**
 * 并发拉取所有页面数据。
 *
 * 不 await 调用方：登录入口只负责把界面放出来，数据各自到位后自己渲染。
 * 失败只在各自的面板里显示，不影响其它页面（loadAccounts 例外：见 renderAccounts）。
 */
function loadAllPages() {
  const tasks = [
    loadOverview(),
    loadAccounts(),
    loadModels(),
    loadTenants(),
    loadCombos(),
    loadUsage(),
    loadSchedule(),
    loadNotifySettings(),
    refreshClaimStatus(),
    loadServiceState(),
  ]
  return Promise.allSettled(tasks)
}

/** 刷新账号与模型（两者都跟账号池的变化有关），并行且不阻塞调用方。 */
function refreshAccountsAndModels() {
  return Promise.allSettled([loadAccounts(), loadModels()])
}

/** 显式退出：清除本地凭证并停止所有轮询，避免退出后仍读到受保护数据。 */
function leave() {
  stopFlowPolling()
  if (state.billsTimer) { clearTimeout(state.billsTimer); state.billsTimer = null }
  state.billsRetries = 0
  state.overview.loaded = false
  document.body.classList.remove('view-flow')
  closeDrawer()
  state.adminKey = ''
  localStorage.removeItem('cbg.adminKey')
  $('panel').hidden = true
  $('authGate').hidden = false
  $('adminKey').value = ''
  $('adminKey').focus()
}