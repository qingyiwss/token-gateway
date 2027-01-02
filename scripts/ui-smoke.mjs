#!/usr/bin/env node
/**
 * 管理台冒烟测试：真浏览器 + 假接口，验证 8 个视图都能切换，并走一遍 047 改版后的关键交互：
 * 总览（KPI / 渠道健康 / 活跃会话解绑）、账号池（规则抽屉 / 添加账号抽屉）、
 * 租户与接入（Tab）、系统设置（通道参数 + 通知 Tab）。
 *
 * 为什么要有这个：ui-lint 只做静态检查，抓不到「元素在但 JS 崩了」这类问题；
 * 之前每次改动都得临时写 Playwright 脚本点一遍，用完就丢。这里把它固化下来。
 *
 * 用法：node scripts/ui-smoke.mjs
 *   环境变量 CBG_CHROME 可指定 chrome 路径；找不到浏览器时打印「跳过」并以 0 退出。
 *   接口全部由本脚本用 node:http 打桩，不连真网关、不碰真实账号。
 */
import http from 'node:http'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CHANNEL_SETTINGS, readChannelSettings } from '../src/settings/channel-schema.js'
import { SESSION_SETTINGS, readSessionSettings } from '../src/settings/session-schema.js'

const SRC = path.resolve(fileURLToPath(new URL('../src', import.meta.url)))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
function check(name, ok, detail) {
  results.push({ name, ok: !!ok })
  const line = (ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined || ok ? '' : ' — ' + detail)
  console.log(line)
}

// ── 假数据 ──────────────────────────────────────────────────────────────
const now = Date.now()
// 037：签到状态按北京时间日切换，桩数据不能写死日期（跨天会失效）。
const todayKey = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
const buddyAccounts = [
  { id: 'buddy-a', nickname: '测试甲', provider: 'buddy', enabled: true, shift: 'holder', slotSpent: 37, slotStep: 100, todayCredit: 37, todayRequests: 20, checkin: { date: todayKey, kind: 'claimed', points: 100, at: now - 60000 }, balance: { total: 400, expiring: 400, permanent: 0, activePackageCount: 1, nextExpireAt: now + 2 * 86400000 } },
  { id: 'buddy-b', nickname: '测试乙', provider: 'buddy', enabled: true, shift: 'waiting', slotSpent: 0, slotStep: 100, todayCredit: 0, todayRequests: 0, balance: { total: 300, expiring: 0, permanent: 300, activePackageCount: 1 }, quotaExhaustedUntil: now + 3600 * 1000 },
  // 余额查询失败：管理台要显示上游原因，而不是只有笼统的「查询失败」。
  { id: 'buddy-c', nickname: '测试丙', provider: 'buddy', enabled: true, shift: 'waiting', slotSpent: 0, slotStep: 100, todayCredit: 0, todayRequests: 0, balance: null, balanceError: { status: 401, message: 'Session has been revoked, please login again' } },
]
const raccoonAccounts = [
  { id: 'raccoon-a', nickname: '商汤甲', provider: 'raccoon', enabled: true, shift: 'holder', slotSpent: 120, slotStep: 300, todayCredit: 120, todayRequests: 3, balance: { total: 900, expiring: 900, permanent: 0, activePackageCount: 1 }, ledger: { nextExpireAt: now + 86400000, expiringPoints: 900, lots: 2 } },
  // 036：200114 账号级永久限制 → 已停用 + 可展开看错误码与描述
  { id: 'raccoon-b', nickname: '商汤乙', provider: 'raccoon', enabled: false, restrictedUntil: 0, restrictedErrorCode: 200114, restrictedReason: '当前请求无权访问模型服务', restrictedAt: now - 60000, balance: null },
]
// 050：总览页活跃会话按 accountId 查昵称，默认账号桩同时含 buddy 与 raccoon 两组。
const allAccounts = [...buddyAccounts, ...raccoonAccounts]
let accountSet = allAccounts
// 036：明细行的错误码/描述要能展开看到；client_aborted 用中性 info 标签。
const usageRows = [
  { ts: now - 2000, tenantId: 't1', client: 'smoke', provider: 'raccoon', account: '商汤甲', model: 'sn-test', reasoning: null, ok: true, status: 200, errorKind: null, errorCode: null, errorMessage: null, ms: 120, promptTokens: 3, completionTokens: 2, credit: 0 },
  { ts: now - 1000, tenantId: 't1', client: 'smoke', provider: 'raccoon', account: '商汤甲', model: 'sn-test', reasoning: null, ok: false, status: 429, errorKind: 'rate_limited', errorCode: 'account_restricted', errorMessage: '模型 sn-test 当前无可用账号：渠道 raccoon 的 账号被上游风控受限（错误码 200114），需到管理台手动启用账号并解除渠道熔断后恢复', ms: 12, promptTokens: 0, completionTokens: 0, credit: 0 },
  { ts: now - 500, tenantId: 't1', client: 'smoke', provider: 'raccoon', account: '商汤甲', model: 'sn-test', reasoning: null, ok: true, status: 499, errorKind: 'client_aborted', errorCode: 'client_aborted', errorMessage: 'client aborted', ms: 30, promptTokens: 0, completionTokens: 0, credit: 0 },
]
const channels = [
  { id: 'buddy', displayName: 'Buddy', accountCount: 2, disabled: false, shift: { provider: 'buddy', holderId: 'buddy-a', since: now, spent: 37, step: 100 } },
  { id: 'raccoon', displayName: 'Raccoon (商汤)', accountCount: 1, disabled: false, shift: { provider: 'raccoon', holderId: 'raccoon-a', since: now, spent: 120, step: 300 } },
  { id: 'sensenova', displayName: 'SenseNova (日日新)', accountCount: 0, disabled: false, shift: null },
]
// 用量分组表：带 promptTokens / cacheHitTokens，验证「缓存命中」列与 0 分母兜底。
const usageGroups = [
  { key: 'sn-test', requests: 2, ok: 1, failed: 1, promptTokens: 1000, completionTokens: 200, cacheHitTokens: 250, credit: 1.5 },
  { key: 'no-prompt', requests: 1, ok: 1, failed: 0, promptTokens: 0, completionTokens: 10, cacheHitTokens: 0, credit: 0.25 },
]
const usageSummary = { requests: 3, ok: 2, failed: 1, credit: 1.75, promptTokens: 1000, completionTokens: 210, cacheHitTokens: 250 }
// 039：记录 /accounts/import 请求体，验证 API Key 表单把 keys 正确拼好。
let importBody = null
// 047：总览页活跃会话粘性/占槽表 —— GET /sessions 返回 2 条，DELETE 从列表移除。
const sessionList = [
  { sessionKey: 't1|combo/sn-test|sess-alpha', keyPreview: 't1|combo…alpha', tenantId: 't1', routeTarget: 'combo/sn-test', provider: 'raccoon', model: 'sn-test', accountId: 'raccoon-a', active: true, activeInFlight: 1, requests: 3, spend: 12.5, tokens: 12450, lastSeenAt: now - 1000, expiresAt: now + 7200000, ttlRemainingMs: 7200000 },
  { sessionKey: 't1|sn-test|sess-beta', keyPreview: 't1|sn-tes…-beta', tenantId: 't1', routeTarget: 'sn-test', provider: 'raccoon', model: 'sn-test', accountId: 'raccoon-z', active: false, activeInFlight: 0, requests: 1, spend: 0, lastSeenAt: now - 600000, expiresAt: now + 3600000, ttlRemainingMs: 3600000 },
]
let sessionDeleteCount = 0
// 桩不能手写形状：直接走服务端同一个 readChannelSettings()，否则真实响应加了字段
// （note/unit/条数）而桩没跟上，页面崩了冒烟也看不出来。
const channelSettings = await readChannelSettings({
  load: async () => ({}),
  stored: async () => ({}),
})
const channelItemCount = CHANNEL_SETTINGS.reduce((sum, channel) => sum + channel.items.length, 0)
// 044：会话粘性参数桩同样走真实读取函数，避免手写形状漂移。
const sessionSettings = await readSessionSettings({ load: async () => ({}), stored: async () => ({}) })
const sessionItemCount = SESSION_SETTINGS.items.length

// ── 打桩服务 ────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const p = url.pathname
  const json = payload => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(payload)) }
  if (p === '/admin' || p === '/admin/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(fs.readFileSync(path.join(SRC, 'ui.html')))
    return
  }
  const asset = p.startsWith('/admin/assets/') ? { dir: 'ui', base: '/admin/assets/' } : p.startsWith('/admin/vendor/') ? { dir: 'vendor', base: '/admin/vendor/' } : null
  if (asset) {
    const name = path.basename(p.slice(asset.base.length))
    try {
      res.writeHead(200, { 'content-type': name.endsWith('.css') ? 'text/css' : 'text/javascript' })
      res.end(fs.readFileSync(path.join(SRC, asset.dir, name)))
    } catch { res.writeHead(404); res.end('not found') }
    return
  }
  if (!p.startsWith('/admin/api/')) { res.writeHead(404); res.end('not found'); return }
  const sub = p.slice('/admin/api'.length)
  if (sub === '/accounts') return json({ accounts: accountSet, today: '2026-12-23', shiftReasons: { buddy: { reason: 'quota', at: now }, raccoon: null } })
  if (sub === '/sessions' && req.method === 'GET') {
    return json({ stats: { activeSessions: sessionList.filter(x => x.active).length, stickySessions: sessionList.length }, sessions: sessionList })
  }
  if (sub.startsWith('/sessions/') && req.method === 'DELETE') {
    const key = decodeURIComponent(sub.slice('/sessions/'.length))
    const before = sessionList.length
    for (let i = sessionList.length - 1; i >= 0; i -= 1) {
      if (sessionList[i].sessionKey === key) sessionList.splice(i, 1)
    }
    sessionDeleteCount += 1
    return json({ ok: true, key, removed: before - sessionList.length })
  }
  if (sub === '/channels') return json({ channels })
  if (sub === '/settings/channels') return json(channelSettings)
  if (sub === '/settings/session') return json(sessionSettings)
  if (sub === '/settings/notify') return json({ wecomConfigured: true, wecomHint: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=****abcd' })
  if (sub === '/models') return json({ models: [] })
  if (sub === '/tenants') return json({ tenants: [] })
  if (sub === '/combos') return json({ combos: [] })
  if (sub === '/schedule') return json({ schedule: { enabled: false }, history: [] })
  if (sub === '/accounts/import' && req.method === 'POST') {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      try { importBody = JSON.parse(raw) } catch { importBody = null }
      json({ imported: Array.isArray(importBody?.keys) ? importBody.keys.length : 0, updated: 0, accounts: [] })
    })
    return
  }
  if (sub === '/service/state') return json({ enabled: true })
  if (sub.startsWith('/claims/status')) return json({ results: [] })
  if (sub.startsWith('/flow/events')) return json({ rows: [], latestId: 0 })
  if (sub.startsWith('/usage')) {
    // SenseNova 滚动窗口查询保持空数据（面板隐藏），不影响用量页主表断言
    if (url.searchParams.get('provider') === 'sensenova') {
      return json({ summary: { requests: 0, ok: 0, credit: 0 }, groups: [], latency: { count: 0, p50: 0, p95: 0, p99: 0 }, rows: [] })
    }
    if (sub === '/usage/recent') return json({ rows: usageRows })
    return json({ summary: usageSummary, groups: usageGroups, latency: { count: 2, p50: 10, p95: 100, p99: 100 }, rows: usageRows })
  }
  return json({})
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port

// ── 找浏览器 ────────────────────────────────────────────────────────────
function findChrome() {
  const candidates = [process.env.CBG_CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  const cache = path.join(os.homedir(), 'AppData/Local/ms-playwright')
  try {
    for (const dir of fs.readdirSync(cache)) {
      if (!dir.startsWith('chromium-')) continue
      candidates.push(path.join(cache, dir, 'chrome-win64/chrome.exe'), path.join(cache, dir, 'chrome-linux/chrome'))
    }
  } catch { /* 没有 playwright 缓存就跳过 */ }
  for (const file of candidates) {
    if (file && fs.existsSync(file)) return file
  }
  return null
}

async function freePort() {
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

const chrome = findChrome()
if (!chrome) {
  console.log('跳过：没找到 Chrome/Chromium。设置 CBG_CHROME 指向可执行文件即可运行。')
  server.close()
  process.exit(0)
}
console.log('浏览器：' + chrome)
const cdpPort = await freePort()
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cbg-smoke-'))
const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + cdpPort, '--remote-allow-origins=*', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' })

let ws = null
const pageErrors = []
function cleanup() {
  try { ws?.close() } catch { /* ignore */ }
  try { child.kill() } catch { /* ignore */ }
  try { server.close() } catch { /* ignore */ }
  try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
}

// 等 CDP 起来（最多 20 秒）
let target = null
for (let i = 0; i < 100; i++) {
  try {
    const response = await fetch('http://127.0.0.1:' + cdpPort + '/json/list')
    const list = await response.json()
    target = list.find(item => item.type === 'page') || null
    if (target) break
  } catch { /* 还没起来 */ }
  await sleep(200)
}
if (!target) {
  console.log('FAIL 浏览器没起来（CDP 无响应）')
  cleanup()
  process.exit(1)
}

ws = new WebSocket(target.webSocketDebuggerUrl)
let nextId = 1
const pendingCalls = new Map()
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data)
  if (message.id && pendingCalls.has(message.id)) {
    pendingCalls.get(message.id)(message)
    pendingCalls.delete(message.id)
    return
  }
  if (message.method === 'Runtime.exceptionThrown') {
    pageErrors.push(String(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text).slice(0, 300))
  }
  if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    pageErrors.push(message.params.args.map(arg => arg.value ?? arg.description).join(' ').slice(0, 300))
  }
})
await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }))
const send = (method, params = {}) => {
  const id = nextId++
  return new Promise(resolve => {
    const timer = setTimeout(() => { pendingCalls.delete(id); resolve({ timeout: true }) }, 10000)
    pendingCalls.set(id, message => { clearTimeout(timer); resolve(message) })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (reply.timeout) return { error: '表达式超时' }
  if (reply.result?.exceptionDetails) return { error: String(reply.result.exceptionDetails.exception?.description || reply.result.exceptionDetails.text).slice(0, 300) }
  return { value: reply.result?.result?.value }
}
async function waitFor(expression, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const out = await evaluate(expression)
    if (out.value) return true
    await sleep(60)
  }
  return false
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.navigate', { url: base + '/admin' })

const ready = await waitFor("typeof enter === 'function' && !!document.getElementById('adminKey')")
check('页面加载出登录入口', ready)
await evaluate("document.getElementById('adminKey').value = 'smoke'; document.getElementById('btnAuth').click(); 1")
const loggedIn = await waitFor("document.getElementById('panel').hidden === false")
check('用假 key 登录进入管理台', loggedIn)

const views = await evaluate('JSON.stringify(VIEWS)')
const viewIds = views.value ? JSON.parse(views.value) : []
check('读到视图注册表', viewIds.length >= 8, 'VIEWS=' + views.value)
const defaultView = await evaluate("typeof DEFAULT_VIEW === 'string' && DEFAULT_VIEW === 'overview'")
check('默认视图是总览', defaultView.value === true, String(defaultView.value))
const overviewShown = await waitFor("document.getElementById('view-overview').hidden === false", 3000)
check('登录后落在总览视图', overviewShown)
// 049：左侧导航按钮文字必须靠左（全局 button 的 justify-content:center 不能覆盖）
const navAlign = await evaluate("JSON.stringify({ els: Array.from(document.querySelectorAll('#nav button[data-view]')).map(b => ({ view: b.dataset.view, jc: getComputedStyle(b).justifyContent })) })")
const navItems = (() => { try { return JSON.parse(String(navAlign.value)).els } catch { return [] } })()
const navBad = navItems.filter(item => !/^(flex-|flow-)?start$/.test(item.jc) || item.jc === 'center')
check('左侧导航按钮内容靠左对齐', navItems.length >= 8 && navBad.length === 0, JSON.stringify(navItems))
for (const view of viewIds) {
  // 走真实的导航点击，顺带验证 boot.js 里的事件委托仍然是通的（而不是直接调 showView）
  // flow 也切一遍：内嵌深色画布在浅色外壳里要能挂载、离开时能销毁（桩接口下无事件流）。
  await evaluate(`document.querySelector('#nav button[data-view="${view}"]').click(); 1`)
  const shown = await waitFor(`document.getElementById('view-${view}') && document.getElementById('view-${view}').hidden === false`, 3000)
  const current = await evaluate("document.querySelector('#nav button[aria-current=\"page\"]')?.dataset.view || ''")
  check('视图可切换：' + view, shown && current.value === view, shown ? '导航高亮=' + current.value : '没有显示')
}


// ── 047：总览页（默认首页）——KPI 条、渠道健康条、活跃会话表与解绑 ──
await evaluate("document.querySelector('#nav button[data-view=\"overview\"]').click(); 1")
const ovReady = await waitFor("document.querySelectorAll('#ovKpis .metric').length === 4 && document.querySelectorAll('#ovChannels .health-item').length >= 3", 4000)
check('总览页渲染 KPI 条与渠道健康条', ovReady)
const ovKpiText = await evaluate("Array.from(document.querySelectorAll('#ovKpis .metric')).map(m => m.textContent).join(' | ')")
check('总览 KPI 含可用账号与到期积分', String(ovKpiText.value).includes('可用账号') && String(ovKpiText.value).includes('到期积分'), String(ovKpiText.value).slice(0, 200))
const ovHealthText = await evaluate("document.querySelector('#ovChannels').textContent")
check('渠道健康条显示在线状态与账号数', String(ovHealthText.value).includes('在线') && String(ovHealthText.value).includes('个账号'), String(ovHealthText.value).slice(0, 120))
const ovAlertShown = await evaluate("(() => { const b = document.getElementById('ovAlertBanner'); return b ? { hidden: b.hidden, text: b.textContent } : null })()")
check('总览告警横幅：临期账号时可见并给出摘要', !!ovAlertShown.value && ovAlertShown.value.hidden === false && ovAlertShown.value.text.includes('即将到期') && ovAlertShown.value.text.includes('48h'), JSON.stringify(ovAlertShown.value))
const ovAlertNormalHidden = await evaluate("(() => { const b = document.getElementById('ovAlertBanner'); const prevA = state.accounts, prevC = state.channels; state.accounts = []; state.channels = []; renderOverviewAlert(); const hidden = b.hidden && b.innerHTML === ''; state.accounts = prevA; state.channels = prevC; renderOverviewAlert(); return { hidden, restored: b.hidden === false } })()")
check('总览告警横幅：无异常无临期时隐藏、恢复数据后重新出现', ovAlertNormalHidden.value?.hidden === true && ovAlertNormalHidden.value?.restored === true, JSON.stringify(ovAlertNormalHidden.value))
await evaluate("document.querySelector('#ovAlertBanner [data-ov-go-accounts]').click(); 1")
const ovAlertJump = await waitFor("document.getElementById('view-accounts').hidden === false", 3000)
check('总览告警横幅「前往账号池」跳到账号池视图', ovAlertJump)
await evaluate("document.querySelector('#nav button[data-view=\"overview\"]').click(); 1")
await waitFor("document.querySelectorAll('#ovChannels .health-item').length >= 3", 4000)
const ovSessionsReady = await waitFor("document.querySelectorAll('#ovSessions tbody tr').length === 2", 4000)
check('总览页活跃会话表渲染 2 条绑定', ovSessionsReady)
const ovSessionRows = await evaluate("JSON.stringify(Array.from(document.querySelectorAll('#ovSessions tbody tr')).map(tr => ({ text: tr.textContent, account: tr.children[3]?.textContent || '', accountTitle: tr.children[3]?.getAttribute('title') || '', usage: tr.children[6]?.textContent || '' })))")
const ovSessionRowValues = JSON.parse(String(ovSessionRows.value || '[]'))
const ovFriendlyRow = ovSessionRowValues.find(row => row.account.includes('raccoon · 商汤甲'))
check('活跃会话绑定账号列显示「渠道 · 昵称」并在 title 保留原始 ID', !!ovFriendlyRow && ovFriendlyRow.accountTitle === 'raccoon-a', String(ovSessionRows.value).slice(0, 300))
check('活跃会话「请求 / 消耗」列展示会话累计 tokens', !!ovFriendlyRow && ovFriendlyRow.usage.includes('3 次 / 12.50 分') && ovFriendlyRow.usage.includes('12,450 tok'), ovFriendlyRow ? ovFriendlyRow.usage : 'row missing')
const ovFallbackRow = ovSessionRowValues.find(row => row.account.includes('raccoon-z'))
check('找不到账号昵称时回退显示原始 accountId', !!ovFallbackRow && ovFallbackRow.accountTitle === 'raccoon-z', String(ovSessionRows.value).slice(0, 300))
const ovSessionTags = await evaluate("JSON.stringify(Array.from(document.querySelectorAll('#ovSessions tbody tr')).map(tr => tr.textContent))")
check('会话行带活跃/粘性状态与剩余 TTL', String(ovSessionTags.value).includes('活跃') && String(ovSessionTags.value).includes('粘性') && String(ovSessionTags.value).includes('小时'), String(ovSessionTags.value).slice(0, 200))
const ovBeforeRows = await evaluate("document.querySelectorAll('#ovSessions tbody tr').length")
await evaluate("document.querySelector('#ovSessions button[data-session-unbind]').click(); 1")
const ovUnbound = await waitFor("document.querySelectorAll('#ovSessions tbody tr').length === 1", 4000)
check('点击解绑：发起 DELETE /sessions/:key 且行数减少', ovUnbound && sessionDeleteCount === 1 && ovBeforeRows.value === 2, 'rows=' + ovBeforeRows.value + ' deletes=' + sessionDeleteCount)

await evaluate("document.querySelector('#nav button[data-view=\"usage\"]').click(); 1")
const usageDetail = await waitFor("document.querySelectorAll('#usageRecent details.err-detail').length >= 2")
check('用量页失败行可展开看错误码与描述', usageDetail, 'details.err-detail 数量不足')
const usageDetailText = await evaluate("Array.from(document.querySelectorAll('#usageRecent details.err-detail')).map(d => d.textContent).join('|')")
check('展开内容含具体错误码', String(usageDetailText.value).includes('account_restricted') && String(usageDetailText.value).includes('200114'), String(usageDetailText.value).slice(0, 160))
const usageAbortedTag = await evaluate("!!document.querySelector('#usageRecent details.err-detail .tag.info')")
check('client_aborted 用中性 info 标签', usageAbortedTag.value === true)
const usageOkTag = await evaluate("!!document.querySelector('#usageRecent .tag.ok')")
check('成功行仍显示 OK 标签', usageOkTag.value === true)
const usageGroupReady = await waitFor("document.querySelectorAll('#usageGroups thead th').length === 8", 4000)
const usageGroupHeads = await evaluate("Array.from(document.querySelectorAll('#usageGroups thead th')).map(th => th.textContent).join('|')")
check('用量分组表含「缓存命中」列且在 tokens 与 credit 之间', usageGroupReady && String(usageGroupHeads.value).includes('缓存命中') && usageGroupHeads.value.indexOf('tokens') < usageGroupHeads.value.indexOf('缓存命中') && usageGroupHeads.value.indexOf('缓存命中') < usageGroupHeads.value.indexOf('credit'), String(usageGroupHeads.value))
const usageCacheCells = await evaluate("Array.from(document.querySelectorAll('#usageGroups tbody tr')).map(tr => Array.from(tr.children).map(td => td.textContent))")
const usageCacheRows = Array.isArray(usageCacheCells.value) ? usageCacheCells.value : []
check('缓存命中列按 cacheHitTokens/promptTokens 计算且 0 分母显示 —', usageCacheRows.length === 2 && usageCacheRows[0][5] === '25%' && usageCacheRows[1][5] === '—', JSON.stringify(usageCacheRows))

await evaluate("document.querySelector('#nav button[data-view=\"settings\"]').click(); 1")
const settingsOk = await waitFor(`document.querySelectorAll('#channelSettings input[data-key]').length === ${channelItemCount}`)
check('参数页渲染出输入框', settingsOk, '期望 ' + channelItemCount + ' 个')
const saveButtons = await evaluate("document.querySelectorAll('[data-save-channel]').length")
check('参数页每个渠道都有保存按钮', saveButtons.value === 2, '实际 ' + saveButtons.value)
const resetButtons = await evaluate("document.querySelectorAll('[data-reset-channel]').length")
check('参数页每个渠道都有恢复默认按钮', resetButtons.value === 2, '实际 ' + resetButtons.value)
const sessionInputs = await waitFor(`document.querySelectorAll('#sessionSettings input[data-session-key]').length === ${sessionItemCount}`)
check('参数页渲染出会话粘性输入框', sessionInputs, '期望 ' + sessionItemCount + ' 个')
const sessionActions = await evaluate("Array.from(document.querySelectorAll('#sessionSettings button')).map(b => b.hasAttribute('data-save-session') ? 'save' : b.hasAttribute('data-reset-session') ? 'reset' : '?').join(',')")
check('会话粘性分组有保存与恢复默认按钮', sessionActions.value === 'reset,save', String(sessionActions.value))
await evaluate("document.querySelector('#view-settings .tab-btn[data-tab=\"settings-notify\"]').click(); 1")
const notifyOk = await waitFor("!!document.querySelector('#view-settings #wecomUrl') && document.getElementById('tabpanel-settings-notify').hidden === false", 3000)
check('设置页切到「通知告警」Tab 可见 #wecomUrl', notifyOk)
const notifyDetached = await evaluate("!!document.querySelector('#view-accounts #wecomUrl')")
check('账号页不再包含通知表单', notifyDetached.value === false)
const settingsTabSelected = await evaluate("document.querySelector('#view-settings .tab-btn[data-tab=\"settings-notify\"]').getAttribute('aria-selected')")
check('通知告警 Tab 的 aria-selected=true', settingsTabSelected.value === 'true', String(settingsTabSelected.value))
await evaluate("document.querySelector('#view-settings .tab-btn[data-tab=\"settings-params\"]').click(); 1")

// ── 规则说明抽屉（原账号页顶部大段 rules 搬进 #drawerRules）──
const rulesBefore = await evaluate("document.getElementById('drawerRules').hidden")
check('规则抽屉默认隐藏', rulesBefore.value === true)
await evaluate("document.getElementById('btnOpenRules').click(); 1")
const rulesOpen = await waitFor("document.getElementById('drawerRules').hidden === false", 2000)
check('点「? 规则说明」打开规则抽屉', rulesOpen)
const rulesText = await evaluate("document.getElementById('drawerRules').textContent")
check('规则抽屉含选号 4 步、会话粘性与组合路由摘要', String(rulesText.value).includes('选号 4 步主链路') && String(rulesText.value).includes('会话粘性与错峰') && String(rulesText.value).includes('组合路由 3 条规则') && String(rulesText.value).includes('异常与风控速查表'), String(rulesText.value).slice(0, 160))
await evaluate("document.querySelector('#drawerRules [data-drawer-close]').click(); 1")
const rulesClosed = await waitFor("document.getElementById('drawerRules').hidden === true", 2000)
check('规则抽屉关闭按钮可关闭', rulesClosed)

// ── 添加账号抽屉（承接原 login 视图全部交互）──
const loginBefore = await evaluate("document.getElementById('drawerLogin').hidden")
check('添加账号抽屉默认隐藏', loginBefore.value === true)
await evaluate("document.getElementById('btnOpenLogin').click(); 1")
const loginOpen = await waitFor("document.getElementById('drawerLogin').hidden === false", 2000)
check('点「+ 添加账号」打开添加账号抽屉', loginOpen)
const providerCards = await evaluate("Array.from(document.querySelectorAll('#providerGrid [data-provider]')).map(c => c.dataset.provider)")
check('添加账号抽屉出现 SenseNova 卡片', Array.isArray(providerCards.value) && providerCards.value.includes('sensenova'), JSON.stringify(providerCards.value))
await evaluate("document.querySelector('#providerGrid [data-provider=\"sensenova\"]').click(); 1")
const apiKeyForm = await evaluate("(() => { const box = document.getElementById('loginApiKeyBox'); const btn = document.getElementById('btnStartLogin'); return { box: box ? !box.hidden : false, btnHidden: btn ? btn.hidden : null } })()")
check('选中 SenseNova 后显示 Key 表单并隐藏开始登录', apiKeyForm.value.box === true && apiKeyForm.value.btnHidden === true, JSON.stringify(apiKeyForm.value))
await evaluate("document.getElementById('apiKeyGroup').value = 'acct-A'; document.getElementById('apiKeyInput').value = ' sk-1 \\n\\nsk-2\\n sk-1 '; document.getElementById('btnSubmitApiKeys').click(); 1")
const imported = await waitFor("document.getElementById('apiKeyStatus').textContent.includes('已添加')", 3000)
check('导入 Key：去空行去重后提交给导入接口', imported && importBody?.provider === 'sensenova' && importBody?.group === 'acct-A' && JSON.stringify(importBody?.keys) === JSON.stringify(['sk-1', 'sk-2']), JSON.stringify(importBody))
await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 1")
const loginClosed = await waitFor("document.getElementById('drawerLogin').hidden === true", 2000)
check('ESC 可关闭添加账号抽屉', loginClosed)

// 049：前面的解绑测试已移除 raccoon-a 的活跃会话；这里给 buddy-a 补一条活跃绑定，
// 验证账号行「N 活跃会话」徽章与点击跳回总览（结束后再移除，避免影响后续断言）。
sessionList.push({ sessionKey: 't1|glm-5.3|sess-gamma', keyPreview: 't1|glm-5…gamma', tenantId: 't1', routeTarget: 'glm-5.3', provider: 'buddy', model: 'glm-5.3', accountId: 'buddy-a', active: true, activeInFlight: 1, requests: 2, spend: 3.5, lastSeenAt: now - 500, expiresAt: now + 7200000, ttlRemainingMs: 7200000 })
accountSet = buddyAccounts
await evaluate('void loadAccounts()')
await sleep(200)
await evaluate("document.querySelector('#nav button[data-view=\"accounts\"]').click(); 1")
await waitFor("document.querySelectorAll('#accounts tr').length > 3")
const sessBadgeReady = await waitFor("!!document.querySelector('#accounts tr td') && String(state.overview.sessions || []).length > 0", 4000)
const slotTag = await evaluate("Array.from(document.querySelectorAll('.channel-head .slot-chip')).map(chip => ({ text: chip.textContent.replace(/\\s+/g, ' ').trim(), title: chip.getAttribute('title'), bars: chip.querySelectorAll('.slot-bar .slot-bar-fill').length, width: chip.querySelector('.slot-bar-fill')?.style.width || '' }))")
const slotChips = Array.isArray(slotTag.value) ? slotTag.value : []
check('账号页渠道头显示默认主号 chip 与进度条', slotChips.length === 1 && slotChips[0].text.includes('默认主号') && slotChips[0].bars === 1 && slotChips[0].width.endsWith('%') && slotChips[0].title.includes('本步 37.00 / 100'), JSON.stringify(slotChips).slice(0, 240))
const slotRows = await evaluate("Array.from(document.querySelectorAll('#accounts .slot-inline')).map(el => ({ text: el.textContent.replace(/\\s+/g, ' ').trim(), title: el.getAttribute('title'), width: el.querySelector('.slot-bar-fill')?.style.width || '' }))")
const slotInline = Array.isArray(slotRows.value) ? slotRows.value : []
check('账号行主号徽章带迷你进度条', slotInline.length === 1 && slotInline[0].text.includes('主号') && slotInline[0].width.endsWith('%'), JSON.stringify(slotInline).slice(0, 200))
const noWaitingTag = await evaluate("Array.from(document.querySelectorAll('#accounts .tag')).some(t => t.textContent.trim() === '排队')")
check('账号行不再显示过时的「排队」标签', noWaitingTag.value === false)
const sessBadge = await evaluate("(() => { const b = document.querySelector('#accounts .slot-sess-btn'); return b ? { text: b.textContent.trim(), title: b.getAttribute('title') } : null })()")
check('账号行显示活跃会话徽章', sessBadgeReady && !!sessBadge.value && sessBadge.value.text.includes('1 活跃会话') && sessBadge.value.title.includes('总览'), JSON.stringify(sessBadge.value))
await evaluate("document.querySelector('#accounts .slot-sess-btn')?.click(); 1")
const sessJump = await waitFor("document.getElementById('view-overview').hidden === false", 3000)
check('点活跃会话徽章跳回总览页', sessJump)
for (let i = sessionList.length - 1; i >= 0; i -= 1) {
  if (sessionList[i].sessionKey === 't1|glm-5.3|sess-gamma') sessionList.splice(i, 1)
}
await evaluate("document.querySelector('#nav button[data-view=\"accounts\"]').click(); 1")
await waitFor("document.getElementById('view-accounts').hidden === false", 3000)
const reasonTag = await evaluate("document.querySelector('#accounts').textContent.includes('上次重评')")
check('账号页显示上次重评原因', reasonTag.value === true)
const exhausted = await evaluate("document.querySelector('#accounts').textContent.includes('额度耗尽')")
check('账号页显示额度耗尽恢复时间', exhausted.value === true)
// buddy 的包到期：balance.nextExpireAt 应渲染出「最早 … 到期」标签（商汤那条来自 ledger，多一个）
const buddyExpiry = await evaluate("document.querySelector('#accounts').textContent.includes('最早')")
check('账号页显示 buddy 最早包到期', buddyExpiry.value === true)
const balanceFailure = await evaluate("(() => { const text = document.querySelector('#accounts').textContent; return text.includes('查询失败') && text.includes('HTTP 401') && text.includes('Session has been revoked, please login again') })()")
check('余额查询失败显示上游原因（状态码 + 描述）', balanceFailure.value === true, String(balanceFailure.value))

// 037：账号行要能看出今日签到结果（runner 写进账号池的 checkin 字段）。
const checkinTag = await evaluate("document.querySelector('#accounts').textContent.includes('今日已领')")
check('账号页显示今日签到状态', checkinTag.value === true)

const buddyButtons = await evaluate("JSON.stringify({ daily: document.getElementById('btnDailyClaim').hidden, raccoon: document.getElementById('btnRaccoonClaim').hidden })")
check('只有 buddy 号时签到按钮按渠道显示', buddyButtons.value === JSON.stringify({ daily: false, raccoon: true }), buddyButtons.value)

accountSet = raccoonAccounts
await evaluate('void loadAccounts()')
await sleep(400)
const raccoonButtons = await evaluate("JSON.stringify({ daily: document.getElementById('btnDailyClaim').hidden, raccoon: document.getElementById('btnRaccoonClaim').hidden })")
check('只有商汤号时反过来显示领取按钮', raccoonButtons.value === JSON.stringify({ daily: true, raccoon: false }), raccoonButtons.value)

// 036：200114 停用号的状态标签可展开看错误码与描述
const restrictedDetail = await evaluate("(() => { const d = document.querySelector('#accounts details.err-detail'); return d ? { text: d.textContent, summary: d.querySelector('summary').textContent } : null })()")
check('账号页 200114 停用号可展开看错误码与描述', !!restrictedDetail.value && restrictedDetail.value.text.includes('200114') && restrictedDetail.value.text.includes('当前请求无权访问模型服务'), JSON.stringify(restrictedDetail.value))

// ── 租户与接入：Tab 切换 ──
await evaluate("document.querySelector('#nav button[data-view=\"tenants\"]').click(); 1")
await waitFor("document.getElementById('view-tenants').hidden === false", 3000)
const accessBefore = await evaluate("document.getElementById('tabpanel-tenants-access').hidden")
check('租户页默认显示「租户管理」Tab', accessBefore.value === true)
await evaluate("document.querySelector('#view-tenants .tab-btn[data-tab=\"tenants-access\"]').click(); 1")
const accessOk = await waitFor("document.getElementById('tabpanel-tenants-access').hidden === false && !!document.querySelector('#tabpanel-tenants-access #baseUrl')", 3000)
check('租户页切到「接入方式」Tab 可见接入配置', accessOk)
const accessText = await evaluate("document.getElementById('tabpanel-tenants-access').textContent")
check('接入方式含 Base URL 与调用示例', String(accessText.value).includes('Base URL') && String(accessText.value).includes('combo/'), String(accessText.value).slice(0, 120))

// ── 047：旧 hash 兼容（#login → 账号池 + 添加账号抽屉；#access → 租户 + 接入方式 Tab；#notify → 设置 + 通知告警 Tab）──
await evaluate("location.hash = '#login'; enter('smoke'); 1")
const legacyLogin = await waitFor("document.getElementById('drawerLogin').hidden === false && document.getElementById('view-accounts').hidden === false", 4000)
check('旧 hash #login 落到账号池并打开添加账号抽屉', legacyLogin)
await evaluate("closeDrawer('drawerLogin'); location.hash = '#access'; enter('smoke'); 1")
const legacyAccess = await waitFor("document.getElementById('tabpanel-tenants-access').hidden === false && document.getElementById('view-tenants').hidden === false", 4000)
check('旧 hash #access 落到租户并切到接入方式 Tab', legacyAccess)
await evaluate("location.hash = '#notify'; enter('smoke'); 1")
const legacyNotify = await waitFor("document.getElementById('tabpanel-settings-notify').hidden === false && document.getElementById('view-settings').hidden === false", 4000)
check('旧 hash #notify 落到系统设置并切到通知告警 Tab', legacyNotify)

check('没有未捕获的页面错误', pageErrors.length === 0, pageErrors.join(' / '))

const failed = results.filter(item => !item.ok)
console.log('')
console.log(failed.length === 0 ? '✓ 冒烟通过：' + results.length + ' 项' : '✗ 失败 ' + failed.length + ' 项 / 共 ' + results.length + ' 项')
cleanup()
process.exit(failed.length === 0 ? 0 : 1)
