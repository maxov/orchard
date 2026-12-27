import type { Action, Application, Deployment, Snapshot } from '../src/model.ts'

export const verbs = {
  deploy: 'Redeploy',
  restart: 'Restart',
  rollback: 'Roll back',
  pause: 'Pause',
  resume: 'Resume',
}
export const outcomes = {
  running: 'In progress',
  failed: 'Failed',
  success: 'Deployed',
  superseded: 'Superseded',
}
export const triggers = {
  webhook: 'Push',
  sync: 'Branch check',
  deploy: 'Redeploy',
  restart: 'Restart',
  rollback: 'Rollback',
}

export function status(d: Deployment) {
  if (d.steps.at(-1)?.stage === 'drain' && !d.steps.at(-1)?.end) return 'Draining'
  if (d.status === 'success' && d.trigger === 'restart') return 'Restarted'
  if (d.status === 'success' && d.trigger === 'rollback') return 'Rolled back'
  const stage = d.steps.at(-1)?.stage
  if (d.status !== 'running' || !stage) return outcomes[d.status]
  return {
    fetch: 'Fetching',
    build: 'Building',
    activate: 'Activating',
    verify: 'Verifying',
    restore: 'Restoring',
    start: 'Starting candidate',
    switch: 'Switching traffic',
    drain: 'Draining',
    discard: 'Discarding candidate',
  }[stage]
}
export function unavailable(a: Application, op: Action) {
  if (op === 'pause' || op === 'resume')
    return (op === 'pause') === a.paused ? 'Automation state changed' : ''
  if (a.history[0]?.status === 'running' || a.pending) return 'Another operation is in progress'
  if (a.recovery) return 'Recovery in progress'
  if (a.projecting) return 'Finishing deployment'
  if (op === 'restart' && !a.current) return 'No verified release'
  if (op === 'rollback' && !a.previous) return 'No previous verified release'
  return ''
}

export function route() {
  const [, section = '', name = '', tab = ''] = location.hash.split('/')
  const app = section === 'apps'
  const attempt = app && tab && !['deployments', 'logs'].includes(tab) ? tab : undefined
  return {
    section,
    name,
    tab,
    attempt,
    app,
    logs: section === 'logs' || (app && tab === 'logs'),
    history: section === 'deployments' || (app && tab === 'deployments'),
  }
}
export function preference(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem('orchard.' + key, value)
    return localStorage.getItem('orchard.' + key)
  } catch {
    return null
  }
}
export function filters() {
  return { search: '', service: '', deployment: '', output: '', limit: 50 }
}
export const ui = {
  page: route(),
  data: undefined as Snapshot | undefined,
  last: 0,
  error: '',
  loadedLog: '',
  grid: preference('view') === 'grid',
  days: 30,
  filters: filters(),
  stream: { lines: [] as string[], cursor: undefined as string | undefined, error: '' },
  follow: true,
}
export const selected = () =>
  ui.data?.apps.find((a) => a.name === ui.page.name) ??
  (ui.page.section === 'logs' && !ui.page.name ? ui.data?.apps[0] : undefined)

export const matches = (s: string, query: string) =>
  s.toLowerCase().includes(query.trim().toLowerCase())
export const matchesApp = (a: Application, query: string) =>
  matches([a.name, a.domain, a.repo].join(' '), query)
export const matchesAttempt = (a: Application, d: Deployment, query: string) =>
  matches(
    [a.name, d.sha, d.message, d.status, status(d), triggers[d.trigger], d.error].join(' '),
    query,
  )
export function recovering(a: Application) {
  const latest = a.history[0]
  return (
    !!a.recovery &&
    (latest?.status !== 'running' ||
      ['restore', 'discard'].includes(latest.steps.at(-1)?.stage ?? ''))
  )
}
export function visible(a: Application) {
  const { service, deployment, search } = ui.filters
  const flags: Record<string, boolean> = {
    active: a.stats.active,
    inactive: !a.stats.active,
    paused: a.paused,
    hold: !!a.hold,
    recovery: recovering(a),
    sync: !!a.syncError,
    reporting: a.reporting > 0,
    first: !a.current,
  }
  return (
    matchesApp(a, search) &&
    (!service || flags[service]) &&
    (!deployment || deployment === a.history[0]?.status)
  )
}

export function activity(apps: Application[], days: number, now = new Date()) {
  const zero = () => ({ success: 0, failed: 0, running: 0, superseded: 0 })
  const totals = zero()
  const series = Array.from({ length: days }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1 - days + i)
    return { date, counts: zero(), total: 0 }
  })
  const byDay = new Map(series.map((day) => [day.date.toDateString(), day]))
  let partial = false
  for (const { history } of apps) {
    if (history.length >= 50 && history.at(-1)!.start >= series[0].date.getTime()) partial = true
    for (const d of history) {
      const day = byDay.get(new Date(d.start).toDateString())
      if (!day) continue
      totals[d.status]++
      day.counts[d.status]++
      day.total++
    }
  }
  return { totals, series, partial }
}
