/**
 * 管理台静态资源：页面本体与 vendor 下的第三方脚本。
 *
 * 不做通用静态服务——通用静态服务一旦路径没校验好就是目录穿越，这里根本不给机会。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 管理台页面。每次向服务器确认（no-cache），部署新版本后刷新即可看到。 */
export async function serveAdminPage(res) {
  const html = await fs.readFile(path.join(HERE, '..', 'ui.html'), 'utf8')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
  res.end(html)
}

/** 管理台 vendor 脚本：只允许白名单文件名（.js/.css），按内容 ETag 缓存。 */
export async function serveVendorAsset(req, res, name) {
  return serveScript(req, res, path.join(HERE, '..', 'vendor'), name)
}

/** 管理台自有脚本与样式（src/ui/*.js、src/ui/*.css）：同样白名单 + ETag。 */
export async function serveAdminAsset(req, res, name) {
  return serveScript(req, res, path.join(HERE, '..', 'ui'), name)
}

const ASSET_NAME_RE = /^[a-z0-9][a-z0-9._-]*\.(js|css)$/i
const CONTENT_TYPES = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
}

async function serveScript(req, res, dir, name) {
  if (!ASSET_NAME_RE.test(name)) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('bad asset name')
    return
  }
 try {
   const asset = await fs.readFile(path.join(dir, name))
    // 文件名不带 hash，只能按内容算 ETag；因此必须每次回源校验（no-cache）——
    // 之前用 public, max-age=3600，部署后浏览器最多一小时还在跑旧脚本，
    // 031 就出过「新 HTML 的按钮点了回退到 flow」这种新旧混搭故障。
    // no-cache 不是不缓存：命中 ETag 仍是 304，开销只有一次条件请求。
   const etag = `"${createHash('sha1').update(asset).digest('hex').slice(0, 16)}"`
   const ext = path.extname(name).slice(1).toLowerCase()
   const headers = {
     'content-type': CONTENT_TYPES[ext],
      'cache-control': 'no-cache',
     etag,
   }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    res.writeHead(200, headers)
    res.end(asset)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('asset not found')
  }
}
