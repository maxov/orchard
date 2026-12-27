// Outside the Nix build sandbox. Real TCP streams and a private status socket.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { inFlight, router } from '../src/router.ts'
import type { Slot } from '../src/model.ts'

const dir = mkdtempSync(join(tmpdir(), 'or-'))
const file = join(dir, 'route')
const socket = join(dir, 'status')
function select(slot: Slot) {
  symlinkSync(slot, file + '.next')
  renameSync(file + '.next', file)
}
async function start(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  return addr.port
}
const entered = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
function backend(name: Slot) {
  return createServer(async (req, res) => {
    if (req.url === '/slow') {
      entered.resolve()
      await release.promise
    }
    if (req.url === '/echo') {
      res.setHeader('connection', 'x-local')
      res.setHeader('x-local', 'private')
      req.pipe(res)
      return
    }
    res.end(name)
  })
}
const blue = backend('blue'),
  green = backend('green')
const { server, status } = router({ blue: await start(blue), green: await start(green) }, file)
try {
  status.listen(socket)
  await once(status, 'listening')
  const base = 'http://127.0.0.1:' + (await start(server))
  const get = async (path = '') => {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(5000) })
    assert.equal(r.status, 200)
    return r.text()
  }
  assert.equal((await fetch(base)).status, 503)
  select('blue')
  const slow = get('/slow')
  await entered.promise
  select('green')
  assert.equal(await inFlight(socket, 'blue'), 1)
  assert.equal(await get(), 'green')
  release.resolve()
  assert.equal(await slow, 'blue')
  assert.equal(await inFlight(socket, 'blue'), 0)
  const echo = await fetch(base + '/echo', { method: 'POST', body: 'streamed body' })
  assert.equal(await echo.text(), 'streamed body')
  assert(!echo.headers.has('x-local'))
  const results = await Promise.all([
    ...Array.from({ length: 5 }, async () => {
      const values: string[] = []
      for (let n = 0; n < 100; n++) values.push(await get())
      return values
    }),
    (async () => {
      for (let n = 0; n < 40; n++) {
        select(n % 2 === 0 ? 'blue' : 'green')
        await sleep(3)
      }
      return []
    })(),
  ])
  const responses = results.flat()
  assert.deepEqual(new Set(responses), new Set(['blue', 'green']))
  console.log(responses.length, 'successful requests during 40 switches. Slow request drained.')
} finally {
  release.resolve()
  for (const item of [blue, green, server, status]) item.close()
  rmSync(dir, { recursive: true, force: true })
}
