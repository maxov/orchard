import { execFileSync } from 'node:child_process'
import { createServer, createConnection } from 'node:net'
import { chmodSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import type { Client, Query, Push } from './model.ts'

export const control = '/run/orchard/control'
export const hints = '/run/orchard/hooks'

// Allow EOF after a request (e.g. echo ... | orchard-rpc v1). Abrupt
// disconnects and backpressure must not bring down the controller.
export function listen<Q>(
  path: string,
  group: string | undefined,
  handle: (q: Q) => Promise<unknown>,
) {
  rmSync(path, { force: true })
  const server = createServer({ allowHalfOpen: true }, async (socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(120000, () => socket.destroy(Error('Idle timeout')))
    let buf = ''
    socket.setEncoding('utf8')
    try {
      for await (const chunk of socket) {
        buf += chunk
        if (buf.length > 8192) break
        while (buf.includes('\n')) {
          const end = buf.indexOf('\n'),
            line = buf.slice(0, end)
          buf = buf.slice(end + 1)
          let response
          try {
            const req = JSON.parse(line)
            if (req.v !== 1) throw Error('Protocol version mismatch. Update Orchard.')
            response = { v: 1, data: await handle(req.q) }
          } catch (e) {
            response = { v: 1, error: e instanceof Error ? e.message : 'Rejected' }
          }
          if (socket.destroyed) return
          if (!socket.write(JSON.stringify(response) + '\n')) await once(socket, 'drain')
        }
      }
    } catch {
      socket.destroy()
    } finally {
      socket.end()
    }
  })
  server.listen(path, () => {
    if (group) execFileSync('chgrp', [group, path])
    chmodSync(path, 0o660)
  })
  return server
}
export async function call(path: string, q: Query | Push) {
  const socket = createConnection(path)
  socket.setTimeout(15000, () => socket.destroy(Error('Controller timed out')))
  const reader = createInterface({ input: socket })
  try {
    socket.write(JSON.stringify({ v: 1, q }) + '\n')
    for await (const line of reader) {
      const reply = JSON.parse(line)
      if (reply.v !== 1 || reply.error) throw Error(reply.error || 'Protocol mismatch')
      return reply.data
    }
    throw Error('Controller disconnected')
  } finally {
    socket.destroy()
  }
}
export const client: Client = (q) => call(control, q)
