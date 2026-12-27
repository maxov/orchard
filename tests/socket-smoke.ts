// Requires local Unix socket support (outside the Nix build sandbox).
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConnection } from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { call, listen } from '../src/socket.ts'
import type { Query } from '../src/model.ts'

const dir = mkdtempSync(join(tmpdir(), 'or-'))
const path = join(dir, 's')
const server = listen(path, undefined, async (q: Query) => {
  await sleep(25)
  return q.op
})
try {
  await once(server, 'listening')
  const socket = createConnection(path)
  let text = ''
  socket.on('data', (chunk) => {
    text += chunk
  })
  socket.end('{"v":0}\n{"v":1,"q":{"op":"list"}}\n')
  await once(socket, 'close')
  const replies = text
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert.match(replies[0].error, /version mismatch/)
  assert.equal(replies[1].data, 'list')
  assert.equal(await call(path, { op: 'list' }), 'list')
  await assert.rejects(call(path + '.missing', { op: 'list' }))
  console.log('Unix socket protocol OK')
} finally {
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
