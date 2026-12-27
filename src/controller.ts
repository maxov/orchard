import { hostname } from 'node:os'
import { readFileSync, lstatSync } from 'node:fs'
import { Store } from './store.ts'
import { Engine } from './engine.ts'
import { Linux } from './runtime.ts'
import { GitHub, acceptPush } from './github.ts'
import { listen, control, hints } from './socket.ts'
import { actions, type Config, type ControlQuery, type Push } from './model.ts'
import type { OAuthSettings } from './oauth.ts'

export type Settings = {
  apps: Config[]
  appId: number
  interval: number
  origin?: string
  oauth?: OAuthSettings | null
  webPort: number
  hookPort: number
}
export function secret(name: string) {
  const value = readFileSync(process.env.CREDENTIALS_DIRECTORY + '/' + name, 'utf8').trim()
  if (value.length < 32) throw Error('Missing or short ' + name)
  return value
}
export async function controller(cfg: Settings, stopping = false) {
  process.umask(0o027)
  const db = new Store('/var/lib/orchard/db.sqlite')
  const gh = cfg.appId && !stopping ? new GitHub(cfg.appId, secret('github')) : undefined
  const apps = cfg.apps.map((c) => {
    const runtime = new Linux(c, () => gh!.token(c.repo))
    return { runtime, engine: new Engine(c, db, runtime) }
  })
  const engines = apps.map((a) => a.engine)
  // Never garbage-collect an existing installation against an empty
  // database (missing state volume or incomplete backup restore).
  for (const engine of engines) {
    const pointer = '/var/lib/orchard-releases/' + engine.config.name + '/current'
    if (
      !engine.state.current &&
      [pointer, pointer + '.json'].some((file) => lstatSync(file, { throwIfNoEntry: false }))
    ) {
      throw Error('Existing release without database record for ' + engine.config.name)
    }
  }
  if (stopping) {
    await Promise.all(
      engines
        .filter((e) => e.state.recovery || e.state.projecting || e.jobs.active)
        .map((e) => e.recover()),
    )
    return
  }
  await Promise.all(engines.map((e) => e.recover()))
  for (const { engine, runtime } of apps) {
    engine.queue('sync')
    setInterval(() => engine.queue('sync'), cfg.interval * 1000)
    setInterval(() => void engine.tick(), 400)
    if (gh) {
      const reports = [() => gh.send(engine, cfg.origin)]
      if (engine.config.githubChecks) reports.push(() => gh.sendCheck(engine, cfg.origin))
      for (const send of reports) {
        let sending = false
        setInterval(async () => {
          if (sending) return
          sending = true
          try {
            await send()
          } finally {
            sending = false
          }
        }, 1000)
      }
    }
    let collecting = false
    const sample = async () => {
      if (collecting) return
      collecting = true
      try {
        const slot = engine.state.slot
        engine.stats = runtime.slots
          ? slot
            ? await runtime.slots.services[slot].stats()
            : { active: false }
          : await runtime.stats()
      } catch {
        engine.stats = { active: false }
      } finally {
        collecting = false
      }
    }
    void sample()
    setInterval(sample, 4000)
  }
  if (gh) listen(hints, 'orchard-hooks', async (p: Push) => acceptPush(db, engines, p))
  listen(control, 'orchard', async (q: ControlQuery) => {
    if (q.op !== 'list') {
      const app = apps.find((a) => a.engine.config.name === q.name)
      if (!app) throw Error('Unknown application')
      if (q.op === 'policy') {
        if (Object.keys(q).some((k) => !['op', 'name'].includes(k)))
          throw Error('Expected only a configured app name')
        const { policy } = app.engine.config
        if (!policy) throw Error('Host policy unavailable')
        return policy
      }
      if (q.op === 'logs') {
        const slots = app.runtime.slots?.services
        return app.runtime.logs(q.cursor, slots && [slots.blue.c.unit, slots.green.c.unit])
      }
      if (q.op === 'run') {
        if (
          typeof q.task !== 'string' ||
          Object.keys(q).some((k) => !['op', 'task', 'name'].includes(k))
        )
          throw Error('Expected only a configured task name')
        app.engine.run(q.task)
      } else {
        if (!actions.includes(q.op)) throw Error('Invalid action')
        app.engine.action(q.op)
      }
    }
    return {
      version: 1,
      host: hostname(),
      apps: engines.map((e) => e.view(q.op === 'list' ? q.log : undefined)),
    }
  })
}
