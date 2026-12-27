import type { Application, Client, Deployment, Query, Release, Stage } from '../src/model.ts'
const now = Date.now()
const seed = [
  ['notepad', 'Add keyboard shortcuts', '7ce42ab', -1, 3.7, 124],
  ['garden', 'Publish the winter reading list', '8b1d2fc', 12, 1.2, 86],
  ['atlas', 'Update map tile renderer', 'b719e24', 38, 2.8, 216],
  ['pantry', 'Group ingredients by aisle', '03c95fe', 125, 0.4, 54],
  ['relay', 'Retry delayed notifications', 'df640c1', 320, 0.8, 38],
  ['archive', 'Index notes by date', '4ad731b', 1660, 1.6, 102],
] as const
const changes = [
  'Refine the mobile layout',
  'Update pinned inputs',
  'Improve startup time',
  'Simplify date formatting',
  'Fix timezone handling',
  'Add keyboard shortcuts',
]
// Synthetic deployment volume, starting yesterday.
const daily = [
  7, 4, 9, 5, 3, 0, 6, 8, 3, 5, 7, 9, 2, 4, 5, 10, 6, 5, 3, 6, 1, 4, 8, 6, 2, 0, 3, 5, 2,
]
const stream = [
  'Listening on 127.0.0.1',
  'GET /health  200  3ms',
  'GET /api/entries  200  18ms',
  'Cache refreshed in 32ms',
  'GET /  200  8ms',
  'Saved changes to local storage',
]
const hash = (s: string) => s.padEnd(40, '061cdfbae')
const stages: Stage[] = ['fetch', 'build', 'activate', 'verify']
const routedStages: Stage[] = ['fetch', 'build', 'start', 'verify', 'switch', 'drain']
function attempt(
  sha: string,
  message: string,
  start: number,
  status: Deployment['status'],
  routed = false,
): Deployment {
  let t = start
  const sequence = routed ? routedStages : stages
  return {
    id: crypto.randomUUID(),
    sha: hash(sha),
    message,
    start,
    trigger: 'webhook',
    status,
    steps: sequence.slice(0, status === 'success' ? sequence.length : 2).map((stage, i) => {
      const step = {
        stage,
        start: t,
        end: t + [1100, 17400, 980, routed ? 3180 : 1200, 12, 350][i],
      }
      t = step.end
      return i !== 1
        ? step
        : status === 'running'
          ? { ...step, end: undefined }
          : status === 'failed'
            ? { ...step, error: 'Nix build failed' }
            : step
    }),
    end: status === 'running' ? undefined : t,
    error: status === 'failed' ? 'Nix build failed' : undefined,
    log: [
      'Fetching locked flake inputs',
      'Evaluating packages.x86_64-linux.default',
      'Building application…',
      ...(status === 'failed'
        ? [
            'error: missing attribute tileServer in flake.nix:42',
            'error: builder exited with code 1',
          ]
        : status === 'success'
          ? ['Build complete', 'GET /health  200 OK']
          : []),
    ],
  }
}
const release = (d: Deployment): Release => ({
  sha: d.sha,
  at: d.end!,
  message: d.message,
  path: '',
  executable: '',
  spec: '',
})
const apps: Application[] = seed.map(([name, title, sha, minutes, cpu, memory], i) => {
  const routed = name === 'garden'
  const history = [
    attempt(
      sha,
      title,
      minutes < 0 ? now - 13000 : now - minutes * 60000,
      i === 0 ? 'running' : i === 2 ? 'failed' : 'success',
      routed,
    ),
    ...daily.flatMap((count, day) => {
      const attempts: Deployment[] = []
      for (let slot = 0; slot < count; slot++) {
        if ((slot + day) % seed.length !== i) continue
        const start = new Date(now)
        start.setDate(start.getDate() - day - 1)
        start.setHours(19 - slot, i * 7, 0, 0)
        if (start.getTime() >= now - minutes * 60000) continue
        const index = 10 * day + slot
        attempts.push(
          attempt(
            ((i + 2) * 4324956 + index * 932157).toString(16),
            changes[(day + slot * 2) % changes.length],
            start.getTime(),
            index % 19 === 1 ? 'failed' : 'success',
            routed,
          ),
        )
      }
      return attempts
    }),
  ]
  history.forEach((d, index) => {
    d.id = name + '-' + index
  })
  const ok = history.filter((d) => d.status === 'success')
  return {
    name,
    repo: 'grove/' + name,
    target: 'production',
    branch: 'main',
    port: 8081 + i,
    domain: i === 4 ? null : name + '.example.org',
    healthCheck: '/health',
    healthTimeout: 20,
    deploymentStrategy: routed ? 'blue-green' : 'restart',
    slot: routed ? 'green' : undefined,
    unit: routed ? 'orchard-green-garden.service' : name + '.service',
    package: 'default',
    executable: name,
    history,
    current: release(ok[0]),
    previous: release(ok[1]),
    upstream: history[0].sha,
    stats: { active: true, cpu, memory: memory * 1048576 },
    paused: i === 5,
    reporting: 0,
  }
})
function finish(a: Application, d: Deployment) {
  if (d.status !== 'running') return
  const routed = a.deploymentStrategy === 'blue-green'
  Object.assign(d, attempt(d.sha, d.message, d.start, 'success', routed), {
    id: d.id,
    trigger: d.trigger,
    end: Date.now(),
  })
  if (routed) {
    a.slot = a.slot === 'blue' ? 'green' : 'blue'
    a.unit = 'orchard-' + a.slot + '-' + a.name + '.service'
  }
  if (d.trigger === 'restart' || d.trigger === 'rollback') {
    d.steps = d.steps.slice(2)
    d.log = []
    if (d.trigger === 'restart') return
  }
  a.hold = d.trigger === 'rollback' ? a.upstream : undefined
  if (a.current?.sha !== d.sha) a.previous = a.current
  a.current = release(d)
}
const initial = apps[0].history[0]
setTimeout(() => finish(apps[0], initial), 120000)
async function fixture(q: Query) {
  const time = Date.now()
  if (q.op === 'run') throw Error('No configured commands')
  if (q.op !== 'list') {
    const a = apps.find((a) => a.name === q.name)!
    if (q.op === 'logs') {
      const tick = Math.floor(time / 3000)
      const lines = Array.from(
        { length: Math.min(30, tick - Number(q.cursor ?? tick - 25)) },
        (_, i) => {
          const n = tick - i
          return new Date(n * 3000).toISOString() + '  ' + stream[n % stream.length]
        },
      ).reverse()
      return { cursor: String(tick), lines }
    }
    if (q.op === 'pause' || q.op === 'resume') a.paused = q.op === 'pause'
    else {
      if (a.history[0]?.status === 'running') throw Error('An operation is already in progress')
      const target =
        q.op === 'rollback'
          ? a.previous!
          : q.op === 'restart'
            ? a.current!
            : a.history.find((d) => d.sha === a.upstream)!
      const d = attempt(target.sha, target.message, time, 'running')
      d.trigger = q.op
      if (q.op !== 'deploy') {
        d.steps = [
          { stage: a.deploymentStrategy === 'blue-green' ? 'start' : 'activate', start: time },
        ]
        d.log = []
      }
      a.history.unshift(d)
      a.history.length = Math.min(a.history.length, 50)
      setTimeout(() => finish(a, d), 21000)
    }
  }
  const snapshot = structuredClone({ version: 1, apps, host: 'web01' })
  for (const a of snapshot.apps) {
    for (const d of a.history) if (q.op !== 'list' || q.log !== d.id) d.log = []
  }
  return snapshot
}
export const demo = fixture as Client
