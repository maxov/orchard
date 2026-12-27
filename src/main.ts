import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { controller, secret, type Settings } from './controller.ts'
import { dashboard, webhook } from './http.ts'
import { client, call, hints } from './socket.ts'
import { serveRouter } from './router.ts'

const [mode, file] = process.argv.slice(2)
const cfg: Settings = JSON.parse(readFileSync(file, 'utf8'))
const hostname = '127.0.0.1'
switch (mode) {
  case 'router': {
    const app = cfg.apps.find(
      (c) => c.name === process.argv[4] && c.deploymentStrategy === 'blue-green',
    )
    if (!app) throw Error('Unknown router')
    await serveRouter(app)
    break
  }
  case 'recover':
    await controller(cfg, true)
    break
  case 'controller':
    await controller(cfg)
    break
  case 'web':
    if (!process.env.STATE_DIRECTORY) throw Error('Missing dashboard state directory')
    serve({
      hostname,
      port: cfg.webPort,
      fetch: dashboard(
        client,
        cfg.origin ?? 'http://localhost:' + cfg.webPort,
        cfg.oauth ? { ...cfg.oauth, clientSecret: secret('oauth') } : secret('password'),
        fileURLToPath(new URL('../dist', import.meta.url)),
        fetch,
        new DatabaseSync(join(process.env.STATE_DIRECTORY, 'sessions.sqlite')),
      ).fetch,
    })
    break
  case 'hooks':
    serve({
      hostname,
      port: cfg.hookPort,
      fetch: webhook(secret('webhook'), (p) => call(hints, p)).fetch,
    })
    break
  default:
    throw Error('Expected controller, web or hooks')
}
