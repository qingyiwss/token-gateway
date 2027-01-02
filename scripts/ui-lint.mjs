#!/usr/bin/env node
/**
 * 按 Vercel Web Interface Guidelines 审查 ui.html。
 *
 * 只检查**机器能判定**的项——视觉层次、文案质量这些仍需人看。
 * 输出 file:line 形式，便于定位。
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const file = process.argv[2]
const src = fs.readFileSync(file, 'utf8')
const lines = src.split('\n')

const findings = []
const add = (line, rule, detail) => findings.push({ line, rule, detail })

// 只审查 HTML 部分（CSS 与 JS 里的字符串会造成误报）
// P1：脚本已拆到 src/ui/*.js，页面里不再有内联 <script>；按第一个 <script 截断即可。
const htmlEnd = src.indexOf('<script')
const html = htmlEnd === -1 ? src : src.slice(0, htmlEnd)
const htmlLines = html.split('\n')

const uiDir0 = path.join(path.dirname(file), 'ui')
const cssFile = path.join(uiDir0, 'styles.css')
const cssText = fs.existsSync(cssFile) ? fs.readFileSync(cssFile, 'utf8') : ''
const styleText = src + '\n' + cssText

const inHtml = (lineNo) => lineNo <= htmlLines.length

lines.forEach((line, i) => {
  const n = i + 1
  if (!inHtml(n)) return

  // ── Accessibility ──
  // 图标按钮（内容是 × ✕ + 等单个符号）必须有 aria-label
  if (/<button[^>]*>\s*[×✕✚＋]\s*<\/button>/.test(line) && !/aria-label/.test(line)) {
    add(n, 'a11y/icon-button', '图标按钮缺少 aria-label')
  }
  // 表单控件必须有 label 或 aria-label
  if (/<(input|select|textarea)[^>]*id="([^"]+)"/.test(line)) {
    const id = line.match(/id="([^"]+)"/)[1]
    if (!/type="(hidden|checkbox|radio)"/.test(line)) {
      const hasLabel = new RegExp(`for="${id}"`).test(html)
      const hasAria = /aria-label/.test(line)
      if (!hasLabel && !hasAria) add(n, 'a11y/form-label', `#${id} 无 label 关联`)
    }
  }
  // 装饰性图标应 aria-hidden
  if (/<svg/.test(line) && !/aria-hidden/.test(line) && !/aria-label/.test(line)) {
    add(n, 'a11y/svg', 'svg 缺少 aria-hidden 或 aria-label')
  }
  // 图片需要 alt
  if (/<img(?![^>]*\balt=)/.test(line)) {
    add(n, 'a11y/img-alt', '<img> 缺少 alt')
  }

  // ── Anti-patterns ──
  if (/outline:\s*none/.test(line) && !/focus-visible/.test(styleText)) {
    add(n, 'focus/outline-none', 'outline:none 且无 focus-visible 替代')
  }
  if (/<div[^>]*\sonclick=/i.test(line)) {
    add(n, 'semantic/div-click', '用 div onclick 代替 button')
  }
  if (/user-scalable=no|maximum-scale=1/.test(line)) {
    add(n, 'a11y/zoom-block', '禁用了用户缩放')
  }
})

// 全局级检查
if (!/aria-live/.test(src)) add(0, 'a11y/aria-live', '动态提示缺 aria-live（toast 等）')
if (!/:focus-visible/.test(styleText)) add(0, 'focus/focus-visible', '缺 :focus-visible 样式')
if (!/class="skip-link"|href="#main"/.test(src)) add(0, 'a11y/skip-link', '缺跳过导航链接')
if (!/<h1/.test(src)) add(0, 'a11y/heading', '缺 h1')
if (/placeholder="[^"]*\.\.\./.test(src)) add(0, 'form/ellipsis', 'placeholder 用 ... 而非 …')

// ── 拆出的脚本 src/ui/*.js（P1）：编译检查 + 禁用危险 API ──
const uiDir = path.join(path.dirname(file), 'ui')
if (fs.existsSync(uiDir)) {
  for (const name of fs.readdirSync(uiDir).filter(n => n.endsWith('.js')).sort()) {
    const full = path.join(uiDir, name)
    const code = fs.readFileSync(full, 'utf8')
    const label = path.join(path.basename(path.dirname(file)), 'ui', name)
    try {
      new vm.Script(code, { filename: label })
    } catch (error) {
      findings.push({ line: 0, rule: 'js/syntax', detail: `${label}: ${error.message}` })
    }
    if (/\beval\s*\(|\bnew Function\s*\(|document\.write\s*\(/.test(code)) {
      findings.push({ line: 0, rule: 'js/unsafe-api', detail: `${label} 使用了 eval / new Function / document.write` })
    }
  }
}

// ── 视图注册一致性（031 后加）──
// 新增一个视图要在 5 处登记：nav 按钮、view div、script 标签、core.js 的 VIEWS 与
// VIEW_REFRESH。漏任一处都不报错，只是切换时静默失效——所以在这里交叉校验。
const coreFile = path.join(uiDir, 'core.js')
if (fs.existsSync(coreFile)) {
  const core = fs.readFileSync(coreFile, 'utf8')
  const viewsMatch = core.match(/const VIEWS = \[([^\]]*)\]/)
  const refreshMatch = core.match(/const VIEW_REFRESH = \{([\s\S]*?)\n\}/)
  if (!viewsMatch) findings.push({ line: 0, rule: 'views/parse', detail: 'core.js 里找不到 `const VIEWS = [...]`' })
  if (!refreshMatch) findings.push({ line: 0, rule: 'views/parse', detail: 'core.js 里找不到 `const VIEW_REFRESH = {...}`' })
  const views = viewsMatch ? [...viewsMatch[1].matchAll(/'([\w-]+)'/g)].map(m => m[1]) : []
  const refreshKeys = refreshMatch ? [...refreshMatch[1].matchAll(/^\s*([\w-]+)\s*:/gm)].map(m => m[1]) : []
  // flow 不需要 VIEW_REFRESH：它自己起轮询
  const REFRESH_EXEMPT = ['flow']
  const navViews = [...html.matchAll(/data-view="([\w-]+)"/g)].map(m => m[1])
  const divViews = [...html.matchAll(/id="view-([\w-]+)"/g)].map(m => m[1])
  for (const v of navViews) {
    if (!views.includes(v)) findings.push({ line: 0, rule: 'views/nav', detail: `nav 按钮 data-view="${v}" 不在 VIEWS 里` })
  }
  for (const v of views) {
    if (!navViews.includes(v)) findings.push({ line: 0, rule: 'views/nav', detail: `VIEWS 有 '${v}' 但 nav 里没有对应按钮` })
    if (!divViews.includes(v)) findings.push({ line: 0, rule: 'views/dom', detail: `VIEWS 有 '${v}' 但 ui.html 里没有 id="view-${v}"` })
    if (!refreshKeys.includes(v) && !REFRESH_EXEMPT.includes(v)) findings.push({ line: 0, rule: 'views/refresh', detail: `VIEWS 有 '${v}' 但 VIEW_REFRESH 里没有它（切页时不会刷新数据）` })
  }
  for (const v of divViews) {
    if (!views.includes(v)) findings.push({ line: 0, rule: 'views/dom', detail: `ui.html 有 id="view-${v}" 但 VIEWS 里没有它（永远显示不出来）` })
  }
  for (const k of refreshKeys) {
    if (!views.includes(k)) findings.push({ line: 0, rule: 'views/refresh', detail: `VIEW_REFRESH 有 '${k}' 但 VIEWS 里没有它` })
  }
  // script 标签指向的文件必须存在（拆分布局后最容易漏抄文件名）
  // 注意用 src（完整文件）：html 变量在第一个 <script 处被截断了
  for (const m of src.matchAll(/<script src="\/admin\/assets\/([\w.-]+)"/g)) {
    if (!fs.existsSync(path.join(uiDir, m[1]))) findings.push({ line: 0, rule: 'views/script', detail: `ui.html 引用了不存在的脚本 src/ui/${m[1]}` })
  }
  // 样式表同样必须存在（047：样式拆到 src/ui/styles.css）
  const styleLinks = [...src.matchAll(/<link rel="stylesheet" href="\/admin\/assets\/([\w.-]+)"/g)]
  if (styleLinks.length === 0) {
    findings.push({ line: 0, rule: 'views/style', detail: 'ui.html 没有引用 /admin/assets/styles.css（样式应拆到 src/ui/*.css）' })
  }
  for (const m of styleLinks) {
    if (!fs.existsSync(path.join(uiDir, m[1]))) findings.push({ line: 0, rule: 'views/style', detail: `ui.html 引用了不存在的样式 src/ui/${m[1]}` })
  }
}
// ── 视图 div 嵌套/闭合（031 后加）──
// 少一个 </div> 不会报语法错，但下一个 view 会变成上一个 view 的子元素：
// 切换后两个视图同时显示/同时隐藏。用栈扫一遍 div 开闭配对。
{
  const open = []
  let lineNo = 0
  const token = /<div\b[^>]*>|<\/div\s*>/g
  let match
  while ((match = token.exec(html)) !== null) {
    lineNo = html.slice(0, match.index).split('\n').length
    if (!match[0].startsWith('</')) {
      const idMatch = match[0].match(/id="view-([\w-]+)"/)
      if (idMatch) {
        const parentView = open.find(item => item.view !== null)
        if (parentView) {
          findings.push({ line: lineNo, rule: 'views/nest', detail: `#view-${idMatch[1]} 嵌套在 #view-${parentView.view} 里（缺少 </div>？）` })
        }
        open.push({ view: idMatch[1], line: lineNo })
      } else {
        open.push({ view: null, line: lineNo })
      }
    } else {
      if (open.length === 0) {
        findings.push({ line: lineNo, rule: 'views/unbalanced', detail: '多余的 </div>（没有对应的 <div>）' })
      } else {
        open.pop()
      }
    }
  }
  for (const item of open) {
    findings.push({
      line: item.line,
      rule: 'views/unbalanced',
      detail: item.view !== null ? `#view-${item.view} 没有闭合的 </div>` : `第 ${item.line} 行的 <div> 没有闭合`,
    })
  }
}

// 输出
if (findings.length === 0) {
  console.log('✓ 无机器可判定的规范问题')
  process.exit(0)
}

console.log(`发现 ${findings.length} 处：\n`)
for (const f of findings) {
  console.log(`${file}:${f.line || '-'}  [${f.rule}]  ${f.detail}`)
}
process.exit(1)
