// ── 登录流程 ────────────────────────────────────────────
/**
 * 添加账号的分步流程。
 *
 * 每个渠道的登录形态差别很大，所以先让用户明确选渠道（卡片而非下拉），
 * 再给出该渠道专属的说明与动作。之前这些塞在「接入方式」页底部的一个
 * 下拉框里，用户既找不到、也不知道选中后会发生什么。
 */
const PROVIDERS = {
  buddy: {
    name: 'CodeBuddy',
    summary: '企鹅的编程助手，OAuth 网页登录',
    explanation: '点击下面的按钮会打开官方登录页。在那里完成登录后，本服务会自动收下账号，大约几秒内出现。',
    linkLabel: '打开企鹅登录页 →',
    pendingHint: '在打开的页面里完成登录即可，这个窗口会自动更新。',
  },
  raccoon: {
    name: 'Raccoon (商汤)',
    summary: '商汤小浣熊，微信扫码登录',
    explanation: '点击下面的按钮会生成一个二维码。用手机微信扫一扫并确认，账号就会自动添加。',
    linkLabel: '在新窗口打开 →',
    pendingHint: '用手机微信扫描左边的二维码，并在手机上确认登录。',
    qr: true,
  },
}

state.loginProvider = null

/** 渲染渠道卡片（首次进入时调用一次）。 */
/**
 * 把 URL 画成二维码。
 *
 * 库是**本地 vendor 的**（`src/vendor/qrcode.js`，MIT，56KB），不走 CDN：
 * - 供应链风险：CDN 被劫持等于把登录码交给第三方
 * - 隐私：登录 URL 含一次性授权码，绝不能提交给外部渲染服务
 * - 离线：内网部署时 CDN 不可达
 *
 * 库加载失败时回退成「在新窗口打开」，功能不至于完全不可用。
 */
function paintQr(host, url) {
  host.innerHTML = '<span class="muted" style="font-size:12px">生成二维码…</span>'
  try {
    if (typeof window.qrcode !== 'function') {
      throw new Error('二维码库未加载')
    }
    // 类型 0 = 自动选版本，'M' = 中等纠错（15%，对被扫一次的场景足够）
    const qr = window.qrcode(0, 'M')
    qr.addData(url)
    qr.make()
    host.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true })
    const svg = host.querySelector('svg')
    if (svg !== null) {
      svg.setAttribute('width', '176')
      svg.setAttribute('height', '176')
      svg.setAttribute('role', 'img')
      svg.setAttribute('aria-label', '登录二维码，请用手机扫描')
    }
  } catch (error) {
    host.innerHTML = ''
    toast('二维码生成失败，请用「在新窗口打开」：' + error.message, 'bad')
  }
}

function renderProviderCards() {
  const host = $('providerGrid')
  host.innerHTML = Object.entries(PROVIDERS).map(([id, info]) => `
    <button class="provider-card" role="radio" aria-checked="false" data-provider="${escapeHtml(id)}">
      <b>${escapeHtml(info.name)}</b>
      <span>${escapeHtml(info.summary)}</span>
    </button>`).join('')

  host.querySelectorAll('[data-provider]').forEach(card => {
    card.onclick = () => selectProvider(card.dataset.provider)
  })
}

function selectProvider(id) {
  const info = PROVIDERS[id]
  if (info === undefined) return
  state.loginProvider = id

  $('providerGrid').querySelectorAll('[data-provider]').forEach(card => {
    card.setAttribute('aria-checked', card.dataset.provider === id ? 'true' : 'false')
  })

  $('loginStep').hidden = false
  $('loginStepTitle').textContent = '登录 ' + info.name
  $('loginExplanation').textContent = info.explanation
  $('btnStartLogin').textContent = '登录 ' + info.name
  paintLoginStage('idle')
}

/** 三个互斥阶段的显隐：idle → pending → done。 */
function paintLoginStage(stage) {
  $('loginIdle').hidden = stage !== 'idle'
  $('loginPending').hidden = stage !== 'pending'
  $('loginDone').hidden = stage !== 'done'
}

async function beginLogin() {
  const id = state.loginProvider
  const info = PROVIDERS[id]
  if (info === undefined) {
    toast('请先选择渠道', 'bad')
    return
  }
  try {
    const payload = await api('/login/start', {
      method: 'POST',
      body: JSON.stringify({ provider: id }),
    })
    $('loginLink').href = payload.authUrl
    $('loginPendingHint').textContent = info.pendingHint
    paintLoginStage('pending')

    if (info.qr === true) {
      // 扫码类渠道：不弹窗，直接把二维码画在页面上。
      // 弹新窗口对扫码毫无意义（用户要的是拿手机扫），而且会让焦点离开页面。
      paintQr($('loginQr'), payload.authUrl)
    } else {
      // OAuth 类渠道：必须跳转到官方页面完成登录。
      window.open(payload.authUrl, '_blank', 'noopener')
    }

    startPolling(payload.state, payload.expiresInMs, id, payload.pollIntervalMs)
  } catch (error) {
    toast('发起登录失败：' + error.message, 'bad')
  }
}

function startPolling(stateId, ttlMs, providerId, intervalMs) {
  stopPolling()
  const deadline = Date.now() + (ttlMs || 300000)
  // 上游若明确告知轮询节奏就照它来（商汤说 2 秒），否则用 2 秒兜底。
  const every = Number(intervalMs) > 0 ? Number(intervalMs) : 2000
  const statusEl = $('loginStatus')

  state.pollTimer = setInterval(async () => {
    const left = deadline - Date.now()
    if (left <= 0) {
      stopPolling()
      statusEl.textContent = '已超时，请重新开始'
      statusEl.className = 'tag bad'
      paintLoginStage('idle')
      return
    }
    statusEl.textContent = `等待登录… ${Math.ceil(left / 1000)}s`
    try {
      const result = await api('/login/poll?state=' + encodeURIComponent(stateId))
      if (result.done) {
        stopPolling()
        paintLoginStage('done')
        toast('账号已添加：' + (result.account?.nickname || ''), 'ok')
        void refreshAccountsAndModels()
      }
    } catch (error) {
      // 404/410 表示会话过期，其余是网络抖动——都继续等
      if (String(error.message).includes('不存在') || String(error.message).includes('过期')) {
        stopPolling()
        statusEl.textContent = '会话已过期，请重新开始'
        statusEl.className = 'tag bad'
        paintLoginStage('idle')
      }
    }
  }, every)
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer)
    state.pollTimer = null
  }
}
