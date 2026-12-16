/**
 * CodeArts 客户端的身份头：IDE 名/版本、插件名/版本、UA、traceid。
 *
 * 这些头**不参与签名**，但缺了会被 WAF 当成非官方客户端（实测 UA 以
 * `deepseek-harness/` 开头直接 403 TM.00000001）。所以按参考实现逐字常量。
 *
 * 指纹必须按**账号稳定 id** 派生，不能按 AK —— OAuth 凭据每次续期 AK 都会变，
 * 按 AK 派生等于每半小时换一台"设备"，比没有指纹更可疑。
 */

import { createHash } from 'node:crypto'

// 出处：参考实现 codearts_sign.rs 常量区（抓包自 CodeArts Agent 客户端）。
export const IDE_NAME = 'CodeArts Agent'
export const IDE_VERSION = '1.109.5'
export const PLUGIN_NAME = 'snap_vscode'
export const PLUGIN_VERSION = '26.11.200'

/** 8 位十六进制设备指纹，由账号种子（稳定 id）决定。 */
export function deriveFingerprint(seed) {
  return createHash('sha256').update(String(seed)).digest('hex').slice(0, 8)
}

export function userAgentOf(fingerprint) {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
    + `CodeArts Agent/${IDE_VERSION} Chrome/126.0.6478.234 Electron/31.7.7 Safari/537.36 device/${fingerprint}`
}

/** 每请求一个新的 32 位十六进制 traceid。 */
export function newTraceId() {
  return createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 32)
}

/** 不参与签名、但要随每个请求带上的客户端头。 */
export function clientHeaders(seed) {
  const fp = deriveFingerprint(seed)
  return {
    'ide-name': IDE_NAME,
    'ide-version': IDE_VERSION,
    'plugin-name': PLUGIN_NAME,
    'plugin-version': PLUGIN_VERSION,
    'user-agent': userAgentOf(fp),
    'x-snap-traceid': newTraceId(),
  }
}
