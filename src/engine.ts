import { authorize } from './manifest.ts'
import { Tasks, tasks } from './tasks.ts'
import { randomUUID } from 'node:crypto'
import {
  labels,
  shaPattern,
  type Action,
  type Application,
  type Config,
  type Manifest,
  type Deployment,
  type Release,
  type Slot,
  type Stage,
  type State,
  type Stats,
  type Trigger,
  type Task,
} from './model.ts'
import type { Report, Store } from './store.ts'
import { otherSlot, slotUnit } from './router.ts'

export interface Slots {
  start(slot: Slot, target: Release): Promise<string>
  verify(slot: Slot, pid: string): Promise<void>
  ensure(slot: Slot, current: Release): Promise<void>
  select(slot?: Slot): void
  retire(slot: Slot): Promise<void>
}

export interface Runtime {
  slots?: Slots
  manifest?(sha: string): Promise<Manifest | undefined>
  run?(task: Task, current: Release, args: string[], seconds: number): Promise<void>
  cancel?(task: Task): Promise<void>
  head(): Promise<string>
  fetch(sha: string): Promise<string>
  build(sha: string, log: (line: string) => void): Promise<string>
  publish(current?: Release): void
  candidate(release?: Release): void
  restart(): Promise<string>
  verify(pid: string, release?: Release): Promise<void>
  stop(): Promise<void>
  prune(state: State): void
}

const automatic = (t?: Trigger) => t === 'sync' || t === 'webhook'
export class Engine {
  config: Config
  state: State
  db: Store
  host: Runtime
  stats: Stats = { active: false }
  jobs: Tasks
  busy = false
  retryAfter = 0
  resolving?: Trigger
  constructor(c: Config, db: Store, host: Runtime) {
    this.config = c
    this.db = db
    this.host = host
    if ((c.deploymentStrategy === 'blue-green') !== Boolean(host.slots))
      throw Error('Runtime strategy mismatch')
    this.state = db.read(c.name)
    this.jobs = new Tasks(this.state, host, c, () => this.save())
  }
  view(log?: string): Application {
    const history = this.state.history.map((d, i) => ({
      ...d,
      log: d.id === log || (!i && log === 'latest') ? d.log : i === 0 ? d.log.slice(-8) : [],
    }))
    const { policy, ...config } = this.config
    const { current, previous, lastRun, ...state } = this.state
    const publicRelease = (r?: Release) => {
      if (!r) return
      const { manifest, ...release } = r
      return release
    }
    return {
      ...config,
      ...state,
      current: publicRelease(current),
      previous: publicRelease(previous),
      healthCheck: config.healthCheck ?? current?.manifest?.healthCheck ?? null,
      tasks: tasks(current),
      unit: this.host.slots
        ? this.state.slot
          ? slotUnit(this.config.name, this.state.slot)
          : 'orchard-router-' + this.config.name + '.service'
        : this.config.unit,
      pending: this.resolving ?? this.state.pending,
      history,
      stats: this.stats,
      reporting: this.db.count(this.config.name),
    }
  }
  save(d?: Deployment, description?: string, status?: Report['status']) {
    const write = () => {
      this.db.save(this.config.name, this.state)
      if (d) this.db.report(this.config, d, description || d.status, status)
    }
    if (d) this.db.transaction(write)
    else write()
  }
  queue(trigger: 'sync' | 'webhook') {
    const s = this.state
    if (trigger === 'webhook') s.webhook = Date.now()
    if (!s.pending || s.pending === 'sync') s.pending = trigger
    this.save()
  }
  action(action: Action) {
    const s = this.state
    if (action === 'pause' || action === 'resume') {
      s.paused = action === 'pause'
      if (!s.paused) this.queue('sync')
    } else {
      if (this.busy || s.recovery || s.projecting || (s.pending && !automatic(s.pending)))
        throw Error('An operation is already in progress')
      if (action === 'rollback' && !s.previous) throw Error('No previous release')
      if (action === 'restart' && !s.current) throw Error('No verified release')
      s.pending = action
    }
    this.save()
  }
  async observe() {
    const sha = await this.host.head()
    if (!shaPattern.test(sha)) throw Error('Invalid branch tip')
    this.state.upstream = sha
    delete this.state.syncError
    return sha
  }
  async restore() {
    const s = this.state
    this.host.publish(s.current)
    this.host.candidate()
    const slots = this.host.slots
    if (slots) {
      if (s.current) {
        s.slot ??= 'blue'
        await slots.ensure(s.slot, s.current)
      } else delete s.slot
      slots.select(s.slot)
      await slots.retire(otherSlot(s.slot))
      if (!s.slot) await slots.retire('green')
    } else if (s.current) await this.host.verify(await this.host.restart(), s.current)
    else await this.host.stop()
    delete s.recovery
  }
  async recover() {
    await this.jobs.interrupt()
    const s = this.state,
      d = s.history[0]
    if (this.host.slots) {
      // Rebuild volatile slot links and the selector from the SQLite decision.
      s.recovery = true
    } else if (s.projecting) {
      // After a crash the unit may have booted from a stale disk pointer.
      s.recovery = true
      delete s.projecting
      this.save()
    }
    if (!this.host.slots) {
      delete s.slot
      this.host.publish(s.current)
      this.host.candidate()
    }
    if (d?.status === 'running') {
      d.status = 'failed'
      d.end = Date.now()
      d.error = 'Interrupted before promotion'
      const step = d.steps.at(-1)
      if (step && !step.end) {
        step.error = d.error
        step.end = d.end
      }
      this.save(d, d.error, 'error')
    }
    if (s.recovery) {
      try {
        await this.restore()
        if (s.projecting) {
          const drain = d?.steps.at(-1)
          if (drain?.stage === 'drain' && !drain.end) drain.end = d.end = Date.now()
          delete s.projecting
        }
        delete s.syncError
      } catch {
        this.retryAfter = Date.now() + 30000
        s.syncError = 'Recovery failed. Retrying verified release.'
      }
    }
    this.save()
    if (!s.recovery) this.host.prune(s)
  }
  run(name: string) {
    const s = this.state
    if (this.busy || s.recovery || s.projecting || s.pending || this.jobs.active)
      throw Error('An operation is already in progress')
    const { task, args, seconds } = this.jobs.resolve(name)
    this.busy = true
    void this.jobs.execute(task, args, seconds).finally(() => {
      this.busy = false
    })
  }
  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      const s = this.state
      if (this.jobs.active) await this.jobs.interrupt()
      if (s.recovery || s.projecting) {
        if (Date.now() >= this.retryAfter) await this.recover()
        return
      }
      const trigger = s.pending
      if (!trigger) {
        const name = this.jobs.next(Date.now())
        if (name) {
          let job
          try {
            job = this.jobs.resolve(name)
          } catch {
            this.jobs.checked = Math.floor(Date.now() / 60000)
            s.syncError = 'Verified manifest conflicts with the current host policy'
            this.save()
            return
          }
          await this.jobs.execute(job.task, job.args, job.seconds)
        }
        return
      }
      this.resolving = trigger
      delete s.pending
      await this.attempt(trigger)
    } finally {
      this.busy = false
      delete this.resolving
    }
  }
  async attempt(trigger: Trigger) {
    const c = this.config,
      s = this.state,
      old = s.current
    const rollback = trigger === 'rollback',
      restart = trigger === 'restart'
    let sha: string
    if (restart) sha = old!.sha
    else {
      try {
        sha = await this.observe()
      } catch {
        s.syncError = 'Cannot read branch tip. Check GitHub access and branch.'
        this.save()
        if (!rollback) return
        sha = s.upstream ?? old!.sha
      }
    }
    delete this.resolving
    const hold = sha
    if (rollback) sha = s.previous!.sha
    const spec = JSON.stringify([c.repo, sha, c.package, c.executable])
    if (
      automatic(trigger) &&
      (s.paused || sha === s.hold || spec === s.failed || spec === old?.spec)
    ) {
      this.save()
      return
    }
    const d: Deployment = {
      id: randomUUID(),
      start: Date.now(),
      status: 'running',
      trigger,
      sha,
      steps: [],
      log: [],
      message: '',
    }
    s.history.unshift(d)
    s.history.length = Math.min(s.history.length, 50)
    this.save(d, rollback ? 'Rollback queued' : 'Deployment queued', 'queued')
    const step = async <T>(stage: Stage, run: () => Promise<T>) => {
      const item: Deployment['steps'][number] = { stage, start: Date.now() }
      d.steps.push(item)
      this.save(d, labels[stage])
      try {
        return await run()
      } catch (e) {
        item.error = e instanceof Error ? e.message : 'Failed'
        throw e
      } finally {
        item.end = Date.now()
      }
    }
    let skipped = false
    const superseded = async () => {
      if (skipped) return true
      if (!automatic(trigger)) return false
      // A pending push only prompts another observation of the configured branch.
      if (s.pending) {
        try {
          await this.observe()
        } catch {
          s.syncError = 'Branch refresh failed'
        }
      }
      skipped = s.paused || s.upstream !== sha
      return skipped
    }
    let target: Release
    const slots = this.host.slots
    const prior = s.slot
    const next = otherSlot(prior)
    try {
      if (rollback || restart) {
        target = (rollback ? s.previous : old)!
        d.message = target.message
        if (target.manifest) authorize(target.manifest, c)
      } else {
        d.message = await step('fetch', () => this.host.fetch(sha))
        target = await step('build', async () => {
          const manifest = await this.host.manifest?.(sha)
          if (manifest) authorize(manifest, c)
          const log = (line: string) => {
            d.log.push(line)
            if (d.log.length > 200) d.log.shift()
          }
          const path = await this.host.build(sha, log)
          if (manifest?.port && manifest.port !== c.port)
            log('Host port ' + c.port + ' overrides orchard.toml port ' + manifest.port)
          if (old && manifest?.beforeDeploy && !(await superseded())) {
            log('Running beforeDeploy on the verified release')
            if (
              !(await this.jobs.execute(
                { kind: 'before', name: 'deploy' },
                manifest.beforeDeploy,
                600,
              ))
            )
              throw Error('Verified beforeDeploy command failed')
          }
          return { path, sha, message: d.message, executable: c.executable, spec, at: 0, manifest }
        })
        if (await superseded()) {
          d.status = 'superseded'
          d.end = Date.now()
          this.save(d, s.paused ? 'Paused before activation' : 'Newer revision available')
          this.host.prune(s)
          return
        }
      }
      s.recovery = true
      if (slots) {
        const pid = await step('start', () => slots.start(next, target))
        await step('verify', () => slots.verify(next, pid))
        // A long health check can be overtaken even after a successful build.
        if (automatic(trigger) && s.pending) {
          try {
            await this.observe()
          } catch {
            s.syncError = 'Branch refresh failed'
          }
        }
        if (automatic(trigger) && (s.syncError || s.paused || s.upstream !== sha)) {
          await step('discard', () => this.restore())
          d.status = 'superseded'
          d.end = Date.now()
          this.save(
            d,
            s.syncError || (s.paused ? 'Paused before traffic switch' : 'Newer revision available'),
          )
          this.host.prune(s)
          return
        }
        await step('switch', async () => slots.select(next))
      } else {
        const pid = await step('activate', async () => {
          this.host.candidate(target)
          return this.host.restart()
        })
        await step('verify', () => this.host.verify(pid, target))
      }
    } catch (e) {
      if (String((e as NodeJS.ErrnoException)?.code).startsWith('ERR_SQLITE')) throw e
      const failed = d.steps.at(-1)?.stage
      d.error = e instanceof Error ? e.message : 'Deployment failed'
      if (!rollback && !restart && failed !== 'fetch') s.failed = spec
      if (s.recovery) {
        try {
          await step(slots ? 'discard' : 'restore', () => this.restore())
          d.error += slots
            ? ' · Candidate discarded'
            : old
              ? ' · Verified release restored'
              : ' · Service stopped'
        } catch {
          d.error += ' · Restore failed, retrying'
        }
      }
      d.status = 'failed'
      d.end = Date.now()
      const failure = !s.recovery && (failed === 'build' || failed === 'verify')
      this.save(
        d,
        s.recovery
          ? 'Recovery required'
          : (failed ? labels[failed] : 'Manifest policy') + ' failed',
        failure ? 'failed' : 'error',
      )
      if (!s.recovery) this.host.prune(s)
      return
    }
    // This is the commit point. Never turn projection/cleanup errors
    // into a rollback of a committed, verified release.
    d.status = 'success'
    d.end = Date.now()
    if (!restart) {
      if (old?.spec !== target.spec) s.previous = old
      this.jobs.promote(target, d.end)
      s.current = { ...target, at: d.end }
      s.hold = rollback ? hold : undefined
      if (!rollback) delete s.failed
    }
    delete s.recovery
    if (slots) s.slot = next
    s.projecting = true
    const drain: Deployment['steps'][number] | undefined =
      slots && prior ? { stage: 'drain', start: Date.now() } : undefined
    if (drain) d.steps.push(drain)
    this.save(d, rollback ? 'Rolled back' : 'Release verified')
    try {
      this.host.publish(s.current)
      this.host.candidate()
      if (slots && prior) await slots.retire(prior)
    } catch (e) {
      if (!slots) throw e
      s.syncError = 'Release committed. Retrying publication and cleanup.'
      this.retryAfter = Date.now() + 5000
      this.save()
      return
    }
    if (drain) drain.end = d.end = Date.now()
    delete s.projecting
    this.save()
    this.host.prune(s)
  }
}
