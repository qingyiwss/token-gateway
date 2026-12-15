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
  if (/outline:\s*none/.test(line) && !/focus-visible/.test(src)) {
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
if (!/:focus-visible/.test(src)) add(0, 'focus/focus-visible', '缺 :focus-visible 样式')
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
