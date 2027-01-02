/**
 * Windows 友好的原子写文件工具。
 *
 * 写临时文件再 rename 覆盖目标文件。Windows 下杀毒软件/搜索索引器偶尔会短暂锁住
 * 目标文件，导致 fs.rename 抛出 EPERM / EBUSY / EACCES；这里做有限次短退避重试，
 * 并在最终失败时尽力清理临时文件，避免留下孤儿 .tmp。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_DELAYS_MS = [20, 40, 80, 160, 320]
let seq = 0

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 带重试的 rename（供单测与原子写复用）。
 *
 * @param {string} source 临时文件路径
 * @param {string} target 目标文件路径
 * @param {{ rename?: Function, sleep?: Function, delaysMs?: number[] }} [options]
 */
export async function renameWithRetry(source, target, options = {}) {
  const renameFn = options.rename ?? fs.rename
  const sleepFn = options.sleep ?? defaultSleep
  const delays = Array.isArray(options.delaysMs) ? options.delaysMs : DEFAULT_DELAYS_MS

  let attempt = 0
  for (;;) {
    try {
      await renameFn(source, target)
      return
    } catch (error) {
      if (!RETRYABLE_CODES.has(error?.code) || attempt >= delays.length) {
        throw error
      }
      await sleepFn(delays[attempt])
      attempt += 1
    }
  }
}

/**
 * 原子写入文本内容到目标文件。
 *
 * @param {string} file 目标路径
 * @param {string} content 文本内容
 * @param {{ mode?: number, rename?: Function, sleep?: Function, delaysMs?: number[] }} [options]
 */
export async function atomicWriteFile(file, content, options = {}) {
  const mode = options.mode ?? 0o600
  await fs.mkdir(path.dirname(file), { recursive: true })
  seq = (seq + 1) % 1_000_000
  const temporary = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`
  try {
    await fs.writeFile(temporary, content, { mode })
    await renameWithRetry(temporary, file, options)
    await fs.chmod(file, mode).catch(() => {})
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
}
