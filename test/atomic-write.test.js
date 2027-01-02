import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteFile, renameWithRetry } from '../src/shared/atomic-write.js'

test('renameWithRetry: retries EPERM/EBUSY/EACCES and succeeds', async () => {
  const errors = ['EPERM', 'EBUSY', 'EACCES']
  let calls = 0
  const slept = []
  await renameWithRetry('a.tmp', 'a.json', {
    delaysMs: [5, 10, 20, 40],
    sleep: async (ms) => { slept.push(ms) },
    rename: async () => {
      calls += 1
      if (calls <= errors.length) {
        const err = new Error('locked')
        err.code = errors[calls - 1]
        throw err
      }
    },
  })
  assert.equal(calls, 4)
  assert.deepEqual(slept, [5, 10, 20])
})

test('renameWithRetry: does not retry non-lock error (ENOENT)', async () => {
  let calls = 0
  await assert.rejects(
    () => renameWithRetry('a.tmp', 'a.json', {
      delaysMs: [5, 10],
      sleep: async () => {},
      rename: async () => {
        calls += 1
        const err = new Error('missing')
        err.code = 'ENOENT'
        throw err
      },
    }),
    { code: 'ENOENT' },
  )
  assert.equal(calls, 1)
})

test('atomicWriteFile: writes content and cleans up temp file on final failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-atomic-'))
  try {
    const file = path.join(dir, 'nested', 'state.json')
    await atomicWriteFile(file, '{"ok":true}\n')
    assert.equal(await fs.readFile(file, 'utf8'), '{"ok":true}\n')

    await assert.rejects(
      () => atomicWriteFile(file, '{"ok":false}\n', {
        delaysMs: [1],
        sleep: async () => {},
        rename: async () => {
          const err = new Error('still locked')
          err.code = 'EPERM'
          throw err
        },
      }),
      { code: 'EPERM' },
    )
    // 原文件未被破坏，且临时文件已清理
    assert.equal(await fs.readFile(file, 'utf8'), '{"ok":true}\n')
    const entries = await fs.readdir(path.dirname(file))
    assert.deepEqual(entries, ['state.json'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
