import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import { createConnection, createServer as socketServer } from 'node:net'
import { readlinkSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import type { Config, Slot } from './model.ts'

export const routePath = (name: string) => '/run/orchard/' + name + '.route'
export const statusPath = (name: string) => '/run/orchard-router-' + name + '/status'
export const otherSlot = (slot?: Slot): Slot => (slot === 'blue' ? 'green' : 'blue')
export const slotUnit = (name: string, slot: Slot) => 'orchard-' + slot + '-' + name + '.service'

export function selectedSlot(file: string): Slot | undefined {
  try {
    const slot = readlinkSync(file)
    if (slot === 'blue' || slot === 'green') return slot
    throw Error('Invalid traffic selector')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

// End each upstream connection after one request. A client can keep its connection
// to the router while successive requests move between slots.
function forwardHeaders(input: IncomingHttpHeaders) {
  const headers = Object.assign(Object.create(null) as IncomingHttpHeaders, input)
  for (const name of [
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'expect',
    ...(input.connection ?? '').split(','),
  ])
    delete headers[name.trim().toLowerCase()]
  return headers
}

export function router(ports: Record<Slot, number>, file: string) {
  const active = { blue: 0, green: 0 }
  const server = createServer((req, res) => {
    let slot
    try {
      slot = selectedSlot(file)
    } catch {
      res.writeHead(503).end()
      return
    }
    if (!slot) {
      res.writeHead(503).end()
      return
    }
    if (!req.url?.startsWith('/') || req.headers.upgrade) {
      res.writeHead(400).end()
      return
    }
    // No await between reading the selector and incrementing the count. A status
    // sample after a switch therefore includes every request using the old slot.
    const chosen = slot
    let upstream
    try {
      upstream = request({
        hostname: '127.0.0.1',
        port: ports[chosen],
        agent: false,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req.headers),
      })
    } catch {
      res.writeHead(400).end()
      return
    }
    active[chosen]++
    res.once('close', () => {
      active[chosen]--
      upstream.destroy()
    })
    req.on('error', () => upstream.destroy())
    res.on('error', () => upstream.destroy())
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    upstream.on('response', (response) => {
      response.on('error', () => res.destroy())
      res.writeHead(response.statusCode ?? 502, forwardHeaders(response.headers))
      response.pipe(res)
    })
    req.pipe(upstream)
  })
  const status = socketServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.end(JSON.stringify(active))
  })
  return { server, status }
}

export async function serveRouter(c: Config) {
  if (!c.slotPorts || !c.port || process.getuid?.() === 0)
    throw Error('Invalid router configuration')
  const { server, status } = router(c.slotPorts, routePath(c.name))
  const path = statusPath(c.name)
  rmSync(path, { force: true })
  server.listen(c.port, '127.0.0.1')
  await once(server, 'listening')
  status.listen(path)
}

// This is a read-only counter socket. No request can select a backend.
export async function inFlight(path: string, slot: Slot) {
  const socket = createConnection(path)
  socket.setTimeout(2000, () => socket.destroy(Error('Router timeout')))
  let text = ''
  for await (const chunk of socket) {
    text += chunk
    if (text.length > 128) throw Error('Oversize router status')
  }
  const count = JSON.parse(text)[slot]
  if (!Number.isSafeInteger(count) || count < 0) throw Error('Invalid router status')
  return count as number
}
