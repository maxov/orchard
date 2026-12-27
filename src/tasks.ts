import type { Config, Release, State, Task, Run } from './model.ts'
import { authorize } from './manifest.ts'
import { due } from './schedule.ts'
import type { Runtime } from './engine.ts'

export function tasks(current?: Release) {
  const m = current?.manifest
  if (!m) return []
  return [
    ...Object.entries(m.jobs).map(([name, j]) => ({
      kind: 'job' as const,
      name,
      schedule: j.schedule,
    })),
    ...Object.keys(m.commands).map((name) => ({ kind: 'command' as const, name })),
  ]
}

export class Tasks {
  state: State
  host: Runtime
  config: Config
  save: () => void
  checked = 0
  constructor(state: State, host: Runtime, config: Config, save: () => void) {
    this.state = state
    this.host = host
    this.config = config
    this.save = save
  }

  get active() {
    const run = this.state.runs?.[0]
    return run?.status === 'running' ? run : undefined
  }

  async interrupt() {
    const run = this.active
    if (!run) return
    if (!this.host.cancel) throw Error('Task runtime unavailable')
    await this.host.cancel(run)
    run.status = 'interrupted'
    run.end = Date.now()
    this.save()
  }

  // Carry the schedule cursor across compatible releases. A busy deployment
  // must not swallow a backup that fell due during the build.
  promote(target: Release, now: number) {
    const s = this.state,
      old = s.current
    s.lastRun = Object.fromEntries(
      Object.entries(target.manifest?.jobs ?? {}).map(([name, j]) => [
        name,
        old?.manifest?.jobs[name]?.schedule === j.schedule ? (s.lastRun?.[name] ?? old.at) : now,
      ]),
    )
    this.checked = 0
  }

  next(now: number) {
    const { current, lastRun } = this.state
    if (!current?.manifest || this.checked === Math.floor(now / 60000)) return
    const cursor = (name: string) => lastRun?.[name] ?? current.at
    const jobs = Object.entries(current.manifest.jobs).sort(([a], [b]) => cursor(a) - cursor(b))
    for (const [name, job] of jobs) {
      if (due(job.schedule, cursor(name), now)) return name
    }
    this.checked = Math.floor(now / 60000)
  }

  resolve(name: string) {
    const current = this.state.current
    const task = tasks(current).find((t) => t.name === name)
    if (!task || !current?.manifest) throw Error('Unknown verified job or command')
    authorize(current.manifest, this.config)
    const job = current.manifest.jobs[name]
    return {
      task,
      args: job?.command ?? current.manifest.commands[name],
      seconds: job?.seconds ?? 600,
    }
  }

  async execute(task: Task, args: string[], seconds: number) {
    const s = this.state,
      current = s.current
    if (!current || !this.host.run || this.active) throw Error('No available verified runtime')
    const run: Run = {
      kind: task.kind,
      name: task.name,
      sha: current.sha,
      start: Date.now(),
      status: 'running',
    }
    s.runs = [run, ...(s.runs ?? []).slice(0, 49)]
    if (task.kind === 'job') (s.lastRun ??= {})[task.name] = run.start
    this.save()
    try {
      await this.host.run(task, current, args, seconds)
    } catch {
      // A timed-out systemctl client can leave a oneshot running.
      await this.interrupt()
      run.status = 'failed'
      this.save()
      return false
    }
    run.status = 'success'
    run.end = Date.now()
    this.save()
    return true
  }
}
