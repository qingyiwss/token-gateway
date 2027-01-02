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
  codearts: {
    name: 'CodeArts（华为云码道）',
    summary: '华为云码道，浏览器授权后粘贴回跳链接',
    explanation: '点击下面的按钮会打开华为云登录页。授权后浏览器会跳到一个本机打不开的地址——把地址栏里的整段链接复制粘贴到下面，账号就会自动添加。',
    linkLabel: '打开华为云授权页 →',
    // 不是轮询上游的登录：用户点「开始」后要自己粘贴一次回调链接。
    paste: true,
    pendingHint: '在打开的页面里完成授权，然后把它跳转后的地址栏整段粘贴到下面，再点「提交授权结果」。',
  },
  sensenova: {
    name: 'SenseNova（日日新）',
    summary: '日日新 Token Plan，粘贴 API Key（支持一个账号多把）',
    explanation: '这个渠道没有网页登录，也不支持扫码。把 Token Plan 的 API Key 粘进下面的框里即可；同一个上游账号的多把 key 填同一个「账号名」，它们会共享 RPS/额度冷却。',
    // 不打开任何上游页面：直接显示 Key 表单。
    apiKey: true,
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
  host.innerHTML = '<span class="muted qr-hint">生成二维码…</span>'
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
  if (!host) return
  // 以 /channels 返回的已注册渠道为准：新增渠道不会因为忘记改这张表而在 UI 上消失，
  // 没有登录流程的渠道（PROVIDERS 里没登记）不渲染卡片，免得选了以后不知道做什么。
  const registered = Array.isArray(state.providers) && state.providers.length > 0
    ? state.providers.map(p => p.id)
    : Object.keys(PROVIDERS)
  const entries = registered.filter(id => PROVIDERS[id] !== undefined).map(id => [id, PROVIDERS[id]])
  host.innerHTML = entries.map(([id, info]) => `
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
  // API Key 渠道：不显示「开始登录」，改用 Key 表单。
  $('btnStartLogin').hidden = info.apiKey === true
  $('loginApiKeyBox').hidden = info.apiKey !== true
  if (info.apiKey === true) $('apiKeyStatus').textContent = ''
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
  if (info.apiKey === true) {
    toast('请把 API Key 填进上面的框里', 'bad')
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
    // 粘贴式登录（CodeArts）：告诉前端要展示输入框，而非只等轮询。
    const pasteBox = $('loginPasteBox')
    if (pasteBox !== null) pasteBox.hidden = info.paste !== true

    if (info.qr === true) {
      // 扫码类渠道：不弹窗，直接把二维码画在页面上。
      // 弹新窗口对扫码毫无意义（用户要的是拿手机扫），而且会让焦点离开页面。
      paintQr($('loginQr'), payload.authUrl)
    } else {
      // OAuth 类渠道：必须跳转到官方页面完成登录。
      window.open(payload.authUrl, '_blank', 'noopener')
    }

    // 粘贴式登录不自动轮询：用户提交一次就换一次票，定时轮询只会白打上游。
    if (info.paste === true) {
      stopPolling()
      state.pasteSession = { state: payload.state, providerId: id }
      const statusEl = $('loginStatus')
      if (statusEl !== null) statusEl.textContent = '等待粘贴授权结果…'
      // 粘贴框里回车也提交
      const pasteInput = $('loginPasteInput')
      if (pasteInput !== null) {
        pasteInput.onkeydown = event => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void submitPastedCode()
          }
        }
      }
      const submitBtn = $('btnSubmitPaste')
      if (submitBtn !== null) submitBtn.onclick = () => void submitPastedCode()
    } else {
      startPolling(payload.state, payload.expiresInMs, id, payload.pollIntervalMs)
    }
  } catch (error) {
    toast('发起登录失败：' + error.message, 'bad')
  }
}

/** 提交粘贴回来的回调链接（CodeArts）。失败不清会话，用户可以改一个字重贴。 */
async function submitPastedCode() {
  const session = state.pasteSession
  if (session === null || session === undefined) return
  const input = $('loginPasteInput')
  const pasted = String(input?.value ?? '').trim()
  const statusEl = $('loginStatus')
  if (pasted === '') {
    if (statusEl !== null) {
      statusEl.textContent = '请先粘贴授权后跳转的完整链接'
      statusEl.className = 'tag bad'
    }
    return
  }
  if (statusEl !== null) {
    statusEl.textContent = '正在换取凭据…'
    statusEl.className = 'tag info'
  }
  try {
    const result = await api('/login/poll?state=' + encodeURIComponent(session.state), {
      method: 'POST',
      body: JSON.stringify({ code: pasted }),
    })
    if (result.done) {
      stopPolling()
      state.pasteSession = null
      paintLoginStage('done')
      toast('账号已添加：' + (result.account?.nickname || ''), 'ok')
      void refreshAccountsAndModels()
    } else if (statusEl !== null) {
      statusEl.textContent = '还没拿到结果，请确认已完整粘贴并提交'
      statusEl.className = 'tag bad'
    }
  } catch (error) {
    if (statusEl !== null) {
      statusEl.textContent = '换票失败：' + error.message
      statusEl.className = 'tag bad'
    }
  }
}

function startPolling(stateId, ttlMs, providerId, intervalMs) {
  stopPolling()
  const deadline = Date.now() + (ttlMs || 300000)
  // 上游若明确告知轮询节奏就照它来（商汤说 2 秒），否则用 2 秒兜底。
  const every = Number(intervalMs) > 0 ? Number(intervalMs) : 2000
  const statusEl = $('loginStatus')

  state.pollInFlight = false
  state.pollTimer = setInterval(async () => {
    // 上一次轮询还没回来就跳过这一拍：慢网络下请求会越叠越多，
    // 多次轮询并发返回还可能重复添加账号。
    if (state.pollInFlight) return
    const left = deadline - Date.now()
    if (left <= 0) {
      stopPolling()
      statusEl.textContent = '已超时，请重新开始'
      statusEl.className = 'tag bad'
      paintLoginStage('idle')
      return
    }
    statusEl.textContent = `等待登录… ${Math.ceil(left / 1000)}s`
    state.pollInFlight = true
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
    } finally {
      state.pollInFlight = false
    }
  }, every)
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer)
    state.pollTimer = null
  }
}

/**
 * 提交 SenseNova 的 API Key 表单（039）。
 *
 * 每行一把 key：去空行、去首尾空白、去重；全部交给现有的导入接口，
 * 同一「账号名」展开成多条同 groupId 的账号（后端按 key 哈希去重，重复提交幂等）。
 */
async function submitApiKeys() {
  if (state.apiKeySubmitting === true) return
  const keys = String($('apiKeyInput')?.value ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
  const unique = [...new Set(keys)]
  // 页面通过旧 hash 直接打开该表单时没有经过渠道卡片，先把当前渠道记下来（只影响提示语，不改提交的 provider）
  state.loginProvider = 'sensenova'
  const statusEl = $('apiKeyStatus')
  if (unique.length === 0) {
    statusEl.textContent = '请至少粘贴一把 API Key（每行一把）'
    statusEl.className = 'tag bad'
    return
  }
  const group = String($('apiKeyGroup')?.value ?? '').trim() || 'sensenova'
  state.apiKeySubmitting = true
  const button = $('btnSubmitApiKeys')
  if (button !== null) button.disabled = true
  if (statusEl !== null) {
    statusEl.textContent = `正在导入 ${unique.length} 把 key…`
    statusEl.className = 'tag info'
  }
  try {
    const result = await api('/accounts/import', {
      method: 'POST',
      body: JSON.stringify({ provider: 'sensenova', group, keys: unique }),
    })
    const count = Number(result?.imported ?? 0) + Number(result?.updated ?? 0)
    if (statusEl !== null) {
      statusEl.textContent = `已添加 ${Number(result?.imported ?? 0)} 把 key` +
        (Number(result?.updated ?? 0) > 0 ? `，更新 ${result.updated} 把` : '')
      statusEl.className = 'tag ok'
    }
    toast(`账号已添加：${count} 把 key（${group}）`, 'ok')
    $('apiKeyInput').value = ''
    $('apiKeyGroup').value = ''
    void refreshAccountsAndModels()
  } catch (error) {
    if (statusEl !== null) {
      statusEl.textContent = '导入失败：' + error.message
      statusEl.className = 'tag bad'
    }
  } finally {
    state.apiKeySubmitting = false
    if (button !== null) button.disabled = false
  }
}
