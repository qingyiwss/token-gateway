/**
 * 通知配置的离线测试。
 *
 * 重点是 SSRF 防护：这个字段会被网关 POST，不校验就等于让任何人
 * 指挥网关往任意地址发请求。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Config } from '../src/config.js'

/** 与 server.js 中一致的校验规则。 */
const WEBHOOK_PATTERN = /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9-]+$/

test('企微 webhook：合法地址通过', () => {
  const ok = [
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=11111111-2222-3333-4444-555555555555',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcDEF123',
  ]
  for (const url of ok) {
    assert.equal(WEBHOOK_PATTERN.test(url), true, `应接受 ${url}`)
  }
})

test('企微 webhook：非官方域名一律拒绝（SSRF 防护）', () => {
  const bad = [
    'http://evil.com/steal',                                     // 非 https + 非官方域
    'https://evil.com/cgi-bin/webhook/send?key=abc',             // 伪装路径
    'https://qyapi.weixin.qq.com.evil.com/x?key=abc',            // 子域后缀混淆
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send',          // 缺 key
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=',     // 空 key
    'file:///etc/passwd',                                        // 本地文件
    'http://127.0.0.1:8080/admin',                               // 内网地址
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=a b',  // key 含空格
  ]
  for (const url of bad) {
    assert.equal(WEBHOOK_PATTERN.test(url), false, `应拒绝 ${url}`)
  }
})

test('配置：wecomWebhookUrl 默认空串', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'))
  const config = new Config(path.join(dir, 'config.json'))
  const data = await config.load()
  assert.equal(data.wecomWebhookUrl, '')
})

test('配置：patch 后落盘并能在新实例读到', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'))
  const file = path.join(dir, 'config.json')

  const first = new Config(file)
  await first.load()
  await first.patch({
    wecomWebhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key-123',
  })

  const second = new Config(file)
  const data = await second.load()
  assert.equal(data.wecomWebhookUrl, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key-123')
  // 其它字段不能被 patch 抹掉
  assert.ok(data.accessKey.length > 10, 'accessKey 应保留')
  assert.ok(data.adminKey.length > 10, 'adminKey 应保留')
})

test('配置：清空 webhook 后为空串而不是 undefined', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'))
  const file = path.join(dir, 'config.json')
  const config = new Config(file)
  await config.load()
  await config.patch({ wecomWebhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' })
  await config.patch({ wecomWebhookUrl: '' })

  const again = new Config(file)
  const data = await again.load()
  assert.equal(data.wecomWebhookUrl, '')
})
