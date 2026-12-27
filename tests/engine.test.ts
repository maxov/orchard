import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, type Runtime, type Slots } from '../src/engine.ts'
import { Store } from '../src/store.ts'
import { acceptPush, GitHub } from '../src/github.ts'
import { parseManifest } from '../src/manifest.ts'
import type { Config, Release, State, Slot, Task } from '../src/model.ts'
import { watchState } from '../src/cli.ts'

const config: Config = {
  name: 'notes',
  repo: 'sample/notes',
  package: 'default',
  executable: 'notes',
  branch: 'main',
  unit: 'notes.service',
  target: 'production',
  domain: null,
  port: null,
  healthCheck: null,
  healthTimeout: 5,
}
const sha = (n: number) => n.toString(16).padStart(40, '0')
class Fake implements Runtime {
  tip = sha(1)
  offline = false
  fail = ''
  live?: Release
  current?: Release
  trial?: Release
  roots: string[] = []
  builds = 0
  starts = 0
  async head() {
    if (this.offline) throw Error('Offline')
    return this.tip
  }
  async fetch(sha: string) {
    if (this.fail === 'fetch') throw Error('offline')
    return 'Release ' + sha
  }
  async build(sha: string) {
    this.builds++
    if (this.fail === 'build') throw Error('build failed')
    return '/store/' + sha
  }
  candidate(r?: Release) {
    this.trial = r
  }
  publish(r?: Release) {
    this.current = r
  }
  async restart() {
    this.starts++
    this.live = this.trial || this.current
    return '42'
  }
  async verify() {
    if (this.fail === 'restore' || (this.trial && this.fail === 'verify')) throw Error('HTTP 503')
  }
  async stop() {
    this.live = undefined
  }
  prune(s: State) {
    this.roots = [s.current, s.previous].flatMap((r) => (r ? [r.sha] : []))
  }
}
function setup(path = ':memory:') {
  const host = new Fake(),
    db = new Store(path),
    e = new Engine(config, db, host)
  const run = async (n: number) => {
    host.tip = sha(n)
    e.queue('sync')
    await e.tick()
  }
  return { host, db, e, run }
}

test('GitHub reports an admitted SHA as queued, then distinguishes failures from errors', async () => {
  for (const [fail, outcome] of [
    ['', 'success'],
    ['fetch', 'error'],
    ['build', 'failure'],
    ['verify', 'failure'],
    ['restore', 'error'],
  ]) {
    const { host, e, run, db } = setup()
    const states: string[] = []
    const gh = new GitHub(42, '', async (input, opts) => {
      if (String(input).endsWith('/statuses')) states.push(JSON.parse(String(opts?.body)).state)
      return Response.json({ id: 12 })
    })
    gh.token = async () => 'synthetic'
    if (fail === 'restore') await run(1)
    host.fail = fail
    await run(2)
    const attempt = e.state.history[0]
    assert.equal(attempt.status, fail ? 'failed' : 'success')
    assert.equal(db.nextCheck(config.name), undefined)
    while (db.next(config.name)) await gh.send(e)
    assert.equal(db.count(config.name), 0)
    const start = states.lastIndexOf('queued')
    assert.deepEqual(states.slice(start), [
      'queued',
      ...attempt.steps.map(() => 'in_progress'),
      outcome,
    ])
  }
})

test('only admitted GitHub deployments produce checks, including rollbacks on the restored SHA', async () => {
  const host = new Fake()
  for (const repo of [config.repo, 'file:///tmp/fixture']) {
    const db = new Store(':memory:')
    const e = new Engine({ ...config, repo, githubChecks: true }, db, host)
    e.action('pause')
    e.queue('webhook')
    await e.tick()
    assert.equal(db.count(config.name), 0)
    e.action('resume')
    host.tip = sha(1)
    await e.tick()
    host.tip = sha(2)
    e.queue('sync')
    await e.tick()
    e.action('rollback')
    await e.tick()
    const count = db.count(config.name)
    e.action('restart')
    await e.tick()
    assert.equal(db.count(config.name), count)
    const checks = db.db.prepare('SELECT body FROM checks ORDER BY seq').all()
    assert.deepEqual(
      checks.map((row) => JSON.parse(String(row.body)).sha),
      repo === config.repo ? [sha(1), sha(2), sha(1)] : [],
    )
  }
})

test('failed activation restores the verified release and never publishes the trial to companion jobs', async () => {
  const { run, e, host } = setup()
  await run(1)
  host.fail = 'verify'
  const verify = host.verify.bind(host)
  host.verify = async () => {
    assert.equal(host.current?.sha, sha(1))
    await verify()
  }
  await run(2)
  assert.equal(host.live?.sha, sha(1))
  assert.equal(host.starts, 3)
  assert.equal(e.state.history[0].status, 'failed')
  assert.equal(e.state.upstream, sha(2))
  assert.deepEqual(host.roots, [sha(1)])
  assert.equal(watchState(e.view(), sha(2)).code, 1)
  await run(2)
  assert.equal(host.builds, 2)
})
test('first failure stops service, fetch retries and broken builds require manual retry', async () => {
  const { run, e, host } = setup()
  host.fail = 'verify'
  await run(1)
  assert.equal(host.live, undefined)
  host.fail = 'fetch'
  await run(2)
  host.fail = 'build'
  await run(2)
  await run(2)
  assert.equal(host.builds, 2)
  host.fail = ''
  e.action('deploy')
  await e.tick()
  assert.equal(host.current?.sha, sha(2))
  assert.equal(watchState(e.view(), sha(2)).code, 0)
})
test('rollback holds observed push, survives offline operation and swaps roots', async () => {
  const { run, e, host } = setup()
  await run(1)
  await run(2)
  host.tip = sha(3)
  e.action('rollback')
  await e.tick()
  assert.equal(e.state.hold, sha(3))
  await run(3)
  assert.deepEqual(host.roots, [sha(1), sha(2)])
  await run(4)
  assert.equal(host.current?.sha, sha(4))
  host.offline = true
  e.action('rollback')
  await e.tick()
  assert.equal(host.current?.sha, sha(1))
  assert.equal(e.state.hold, sha(4))
  assert.equal(host.builds, 3)
})
test('pause survives restart and tracks upstream, resume reconciles', async () => {
  const { run, e, host, db } = setup()
  e.action('pause')
  await run(1)
  const other = new Engine(config, db, host)
  assert.equal(other.state.upstream, sha(1))
  assert.equal(other.state.paused, true)
  assert.equal(host.live, undefined)
  other.action('resume')
  await other.tick()
  assert.equal(host.builds, 1)
})
test('concurrent webhook deliveries coalesce and cannot force a stale revision', async () => {
  const { run, e, host, db } = setup()
  const event = { repo: config.repo, id: '1', ref: 'refs/heads/main', sha: sha(1) }
  const barrier = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>()
  const build = host.build.bind(host)
  host.build = async (sha) => {
    started.resolve()
    await barrier.promise
    return build(sha)
  }
  const task = run(1)
  await started.promise
  assert.throws(() => e.action('deploy'))
  host.tip = sha(4)
  acceptPush(db, [e], event)
  acceptPush(db, [e], event)
  acceptPush(db, [e], { ...event, id: '2', sha: sha(2) })
  await e.tick()
  barrier.resolve()
  await task
  assert.equal(e.state.history[0].status, 'superseded')
  assert.equal(watchState(e.view(), sha(1)).code, 3)
  assert.equal(host.starts, 0)
  await e.tick()
  assert.equal(host.live?.sha, sha(4))
  acceptPush(db, [e], event)
  assert.equal(e.state.pending, undefined)
  assert.equal(host.builds, 2)
})
test('process death during activation is recovered from SQLite before new work', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'orchard-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'db')
  const { e, run, host, db } = setup(path)
  await run(1)
  const entered = Promise.withResolvers<void>()
  host.verify = async () => {
    entered.resolve()
    await new Promise(() => {})
  }
  void run(2)
  await entered.promise
  assert.equal(host.live?.sha, sha(2))
  assert.equal(e.state.current?.sha, sha(1))
  db.db.close()
  const next = new Engine(config, new Store(path), host)
  host.verify = async () => {}
  await next.recover()
  assert.equal(host.live?.sha, sha(1))
  assert.equal(host.trial, undefined)
  assert.match(next.state.history[0].error!, /Interrupted/)
  const last = next.db.db.prepare('SELECT body FROM mail ORDER BY seq DESC LIMIT 1').get()
  assert.equal(JSON.parse(String(last?.body)).status, 'error')
  assert.equal(next.state.recovery, undefined)
  next.db.db.close()
})
test('failed restoration blocks conflicting operations until recovery succeeds', async () => {
  const { e, host, run } = setup()
  await run(1)
  host.fail = 'restore'
  await run(2)
  assert.equal(e.state.recovery, true)
  assert.throws(() => e.action('restart'))
  host.fail = ''
  await e.tick()
  assert.equal(host.live?.sha, sha(1))
  assert.equal(e.state.recovery, undefined)
})
test('retention keeps two roots and fifty recent attempts', async () => {
  const { run, e, host } = setup()
  for (let i = 1; i <= 55; i++) await run(i)
  assert.equal(e.state.history.length, 50)
  assert.deepEqual(host.roots, [sha(55), sha(54)])
})

test('crash after database commit republishes the new release instead of rolling back', async () => {
  const { run, host, db } = setup()
  await run(1)
  const publish = host.publish.bind(host)
  host.publish = () => {
    throw Error('Interrupted projection')
  }
  await assert.rejects(run(2), /projection/)
  assert.equal(host.current?.sha, sha(1))
  assert.equal(db.read('notes').current?.sha, sha(2))
  host.publish = publish
  const next = new Engine(config, db, host)
  await next.recover()
  assert.equal(host.current?.sha, sha(2))
  assert.equal(host.trial, undefined)
  assert.equal(next.state.history[0].status, 'success')
  assert.equal(next.state.projecting, undefined)
})

class Pair implements Slots {
  serving?: Slot
  running = new Map<Slot, Release>()
  unhealthy = false
  stuck = false
  onVerify = async () => {}
  async start(slot: Slot, release: Release) {
    assert.notEqual(slot, this.serving)
    this.running.set(slot, release)
    return '42'
  }
  async verify(slot: Slot, pid: string) {
    assert.equal(pid, '42')
    assert.notEqual(slot, this.serving)
    await this.onVerify()
    if (this.unhealthy) throw Error('HTTP 503')
  }
  async ensure(slot: Slot, current: Release) {
    this.running.set(slot, current)
  }
  select(slot?: Slot) {
    if (slot) assert(this.running.has(slot))
    this.serving = slot
  }
  async retire(slot: Slot) {
    assert.notEqual(this.serving, slot)
    if (this.stuck) throw Error('Cleanup interrupted')
    this.running.delete(slot)
  }
}
function routed() {
  const slots = new Pair()
  const host = Object.assign(new Fake(), { slots })
  const db = new Store(':memory:')
  const c: Config = {
    ...config,
    deploymentStrategy: 'blue-green',
    port: 8000,
    slotPorts: { blue: 8001, green: 8002 },
    healthCheck: '/health',
  }
  const e = new Engine(c, db, host)
  async function run(n: number) {
    host.tip = sha(n)
    e.queue('sync')
    await e.tick()
  }
  return { slots, host, db, e, run, reopen: () => new Engine(c, db, host) }
}
test('blue-green verifies before switching and retains a failed candidate only in history', async () => {
  const { e, slots, host, run } = routed()
  await run(1)
  slots.onVerify = async () => {
    assert.equal(slots.serving, 'blue')
    assert.equal(host.current?.sha, sha(1))
    assert.equal(slots.running.size, 2)
  }
  slots.unhealthy = true
  await run(2)
  assert.deepEqual([...slots.running.keys()], ['blue'])
  assert.equal(e.state.history[0].status, 'failed')
  assert.equal(e.state.history[0].steps.at(-1)?.stage, 'discard')
  assert.equal(e.view().previous, undefined)
  assert.equal(e.state.current?.sha, sha(1))
  await run(2)
  assert.equal(host.builds, 2)
  slots.unhealthy = false
  await run(3)
  assert.deepEqual(
    e.state.history[0].steps.map((s) => s.stage),
    ['fetch', 'build', 'start', 'verify', 'switch', 'drain'],
  )
  assert.deepEqual([...slots.running.keys()], ['green'])
  assert.equal(slots.serving, 'green')
  assert.equal(host.current?.sha, sha(3))
  assert.equal(host.starts, 0)
  slots.onVerify = async () => {}
  e.action('rollback')
  await e.tick()
  assert.equal(slots.serving, 'blue')
  assert.equal(e.state.hold, sha(3))
  e.action('restart')
  await e.tick()
  assert.equal(slots.serving, 'green')
  assert.equal(e.state.hold, sha(3))
  assert.equal(e.state.current?.sha, sha(1))
  assert.equal(e.state.previous?.sha, sha(3))
  assert.equal(host.builds, 3)
})
test('blue-green discards a verified candidate overtaken by a pause or a new push', async () => {
  const { run, e, slots, host } = routed()
  await run(1)
  slots.onVerify = async () => e.action('pause')
  await run(2)
  assert.equal(e.state.history[0].status, 'superseded')
  assert.equal(slots.serving, 'blue')
  e.action('resume')
  slots.onVerify = async () => {
    host.tip = sha(4)
    e.queue('webhook')
  }
  await run(3)
  assert.equal(e.state.history[0].status, 'superseded')
  assert.deepEqual([...slots.running.keys()], ['blue'])
  slots.onVerify = async () => {}
  await e.tick()
  assert.equal(e.state.current?.sha, sha(4))
})
test('blue-green recovery restores the committed selector after interruption during a switch', async () => {
  const { run, e, db, slots, reopen } = routed()
  await run(1)
  const save = e.save.bind(e)
  e.save = (d, description) => {
    if (e.state.projecting) throw Error('Interrupted before commit')
    save(d, description)
  }
  await assert.rejects(run(2), /Interrupted before commit/)
  assert.equal(slots.serving, 'green')
  assert.equal(db.read('notes').slot, 'blue')
  const next = reopen()
  await next.recover()
  assert.equal(slots.serving, 'blue')
  assert.deepEqual([...slots.running.keys()], ['blue'])
  assert.equal(next.state.history[0].status, 'failed')
})
test('blue-green cleanup retries after commitment without reversing the switch', async () => {
  const { run, db, e, slots, reopen } = routed()
  await run(1)
  slots.stuck = true
  await run(2)
  assert.equal(db.read('notes').slot, 'green')
  assert.equal(e.state.projecting, true)
  assert.equal(e.state.history[0].status, 'success')
  assert.throws(() => e.action('restart'))
  slots.stuck = false
  const next = reopen()
  await next.recover()
  assert.equal(slots.serving, 'green')
  assert.deepEqual([...slots.running.keys()], ['green'])
  assert.equal(next.state.current?.sha, sha(2))
  assert.equal(next.state.projecting, undefined)
  assert.ok(next.state.history[0].steps.at(-1)?.end)
  slots.serving = undefined
  slots.running.clear()
  await reopen().recover()
  assert.equal(slots.serving, 'green')
  assert.equal(slots.running.get('green')?.sha, sha(2))
})

class Managed extends Fake {
  calls: { task: Task; release: Release; args: string[] }[] = []
  cancelled = 0
  async manifest() {
    return parseManifest(`version=1
[service]
command=["serve","${this.tip}"]
[environment]
MARKER="internal-value"
[deploy]
beforeDeploy=["backup"]
[commands.check]
command=["check"]
[jobs.daily]
command=["upload"]
schedule="* * * * *"
`)
  }
  async run(task: Task, release: Release, args: string[]) {
    this.calls.push({ task, release, args })
    assert.equal(release, this.current)
    if (this.fail === 'job') throw Error('task failed')
  }
  async cancel() {
    this.cancelled++
  }
}
const managed = {
  ...config,
  policy: {
    custom: false,
    commands: ['check'],
    beforeDeploy: ['backup'],
    jobs: { daily: { credentials: [], maxTimeout: 600 } },
  },
}
test('release manifests survive SQLite and rollback, tasks run only with verified code', async () => {
  const db = new Store(':memory:'),
    host = new Managed()
  const engine = new Engine(managed, db, host)
  assert.throws(() => engine.run('check'))
  engine.queue('sync')
  await engine.tick()
  assert.equal(host.calls.length, 0)
  assert.doesNotMatch(JSON.stringify(engine.view()), /internal-value|beforeDeploy/)
  assert.throws(() => engine.run('unknown'))
  host.tip = sha(2)
  host.fail = 'job'
  engine.action('deploy')
  await engine.tick()
  assert.equal(engine.state.history[0].status, 'failed')
  assert.equal(host.starts, 1)
  assert.equal(host.calls[0].release.sha, sha(1))
  assert.deepEqual(host.calls[0].args, ['backup'])
  assert.equal(host.cancelled, 1)
  host.fail = ''
  engine.action('deploy')
  await engine.tick()
  assert.equal(host.live?.sha, sha(2))
  const restarted = new Engine(managed, db, host)
  restarted.action('rollback')
  await restarted.tick()
  assert.deepEqual(host.live?.manifest?.command, ['serve', sha(1)])
  assert.equal(host.calls.length, 2)
  assert.equal(restarted.state.hold, sha(2))
  restarted.state.lastRun!.daily = Date.now() - 120000
  await restarted.tick()
  await restarted.tick()
  assert.equal(host.calls.length, 3)
  assert.equal(host.calls[2].task.name, 'daily')
  assert.equal(host.calls[2].release.sha, sha(1))
  assert.equal(restarted.state.runs?.[0].status, 'success')
  restarted.run('check')
  assert.throws(() => restarted.action('restart'), /progress/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.calls[3].task.kind, 'command')
  restarted.state.runs![0].status = 'running'
  restarted.save()
  const recovered = new Engine(managed, db, host)
  await recovered.recover()
  assert.equal(recovered.state.runs?.[0].status, 'interrupted')
  assert.equal(host.cancelled, 2)
})
test('host policy denies ungranted commands before building or activating', async () => {
  const host = new Managed(),
    engine = new Engine(config, new Store(':memory:'), host)
  engine.queue('sync')
  await engine.tick()
  assert.match(engine.state.history[0].error!, /authorized/)
  assert.equal(host.builds, 0)
  assert.equal(host.starts, 0)
})
