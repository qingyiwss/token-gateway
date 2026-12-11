import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('WORKS vendor respects source notice and admin boundary', () => {
  const p = path.join(process.cwd(), 'src', 'vendor', 'works-flow-wall.js')
  const s = fs.readFileSync(p, 'utf8')
  assert.match(s, /SPDX-License-Identifier: PolyForm-Noncommercial-1\.0\.0/)
  assert.match(s, /Required Notice: Copyright \(c\) 2026 赛博老爸/)
  assert.match(s, /window\.GwWorksFlowWall = \{/)
  assert.match(s, /mount: function \(host, opts\)/)
  assert.match(s, /api\.ingest = ingest/)
  assert.match(s, /api\.__gwReplaceData/)
  assert.match(s, /function stopFlowPolling|__gwStop/)
  assert.doesNotMatch(s, /adminKey|x-admin-key/i)
  assert.doesNotMatch(s, /\/admin\/api\//)
  assert.doesNotMatch(s, /fetch\s*\(/)
});

test('WORKS vendor caps live event ingestion at 200 rows', () => {
  const p = path.join(process.cwd(), 'src', 'vendor', 'works-flow-wall.js')
  const s = fs.readFileSync(p, 'utf8')
  assert.match(s, /events\.slice\(0, 200\)/)
});
