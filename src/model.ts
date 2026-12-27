export type Job = {
  command: string[]
  schedule: string
  seconds: number
  credentials: string[]
  outbound?: boolean
}
export type Manifest = {
  command: string[]
  domain?: string
  credentials?: string[]
  persistent?: boolean
  memoryMiB?: number
  cpuPercent?: number
  port?: number
  healthCheck?: string
  strategy?: 'restart' | 'blue-green'
  requiredFiles: string[]
  environment: Record<string, string>
  jobs: Record<string, Job>
  commands: Record<string, string[]>
  beforeDeploy?: string[]
}
export type Policy = {
  custom: boolean
  credentials?: string[]
  memoryMax?: string
  cpuQuota?: number
  jobs: Record<string, { credentials: string[]; maxTimeout: number; allowOutbound?: boolean }>
  commands: string[]
  beforeDeploy: string[] | null
}
export const actions = ['deploy', 'rollback', 'restart', 'pause', 'resume'] as const
export type Action = (typeof actions)[number]
export type Trigger = 'webhook' | 'sync' | 'deploy' | 'rollback' | 'restart'
export type Slot = 'blue' | 'green'
export type Stage =
  'fetch' | 'build' | 'activate' | 'verify' | 'restore' | 'start' | 'switch' | 'drain' | 'discard'
export const labels: Record<Stage, string> = {
  fetch: 'Fetch repository',
  build: 'Build Nix package',
  activate: 'Activate release',
  verify: 'Check health',
  restore: 'Restore verified release',
  start: 'Start candidate',
  switch: 'Switch traffic',
  drain: 'Drain previous release',
  discard: 'Discard candidate',
}
export type Step = { stage: Stage; start: number; end?: number; error?: string }
export type Deployment = {
  id: string
  sha: string
  trigger: Trigger
  message: string
  start: number
  end?: number
  status: 'running' | 'success' | 'failed' | 'superseded'
  steps: Step[]
  error?: string
  githubId?: number
  log: string[]
}
export type Config = {
  name: string
  repo: string
  branch: string
  package: string
  executable: string
  unit: string
  port: number | null
  domain: string | null
  healthCheck: string | null
  healthTimeout: number
  deploymentStrategy?: 'restart' | 'blue-green'
  slotPorts?: Record<Slot, number>
  drainTimeout?: number
  target: string
  githubChecks?: boolean
  policy?: Policy
}
export type Release = {
  manifest?: Manifest
  sha: string
  path: string
  executable: string
  spec: string
  message: string
  at: number
}
export type Stats = { active: boolean; cpu?: number; memory?: number; since?: number }
export type Task = { kind: 'job' | 'command' | 'before'; name: string }
export type Run = Task & {
  sha: string
  start: number
  end?: number
  status: 'running' | 'success' | 'failed' | 'interrupted'
}
export type State = {
  runs?: Run[]
  lastRun?: Record<string, number>
  slot?: Slot
  current?: Release
  previous?: Release
  upstream?: string
  failed?: string
  hold?: string
  paused: boolean
  pending?: Trigger
  history: Deployment[]
  syncError?: string
  recovery?: boolean
  webhook?: number
  received?: string[]
  projecting?: boolean
}
export type Application = Config &
  State & { tasks?: (Task & { schedule?: string })[]; stats: Stats; reporting: number }
export type Snapshot = { apps: Application[]; version: 1; host: string }
export type Query =
  | { op: 'list'; log?: string }
  | { op: 'run'; name: string; task: string }
  | { op: Action; name: string }
  | { op: 'logs'; name: string; cursor?: string }
export type Logs = { lines: string[]; cursor?: string }
export type ControlQuery = Query | { op: 'policy'; name: string }
export type ControlClient = <Q extends ControlQuery>(q: Q) => Promise<Result<Q>>
export type Result<Q extends ControlQuery> = Q extends { op: 'logs' }
  ? Logs
  : Q extends { op: 'policy' }
    ? Policy
    : Snapshot
export type Client = <Q extends Query>(q: Q) => Promise<Result<Q>>
export type Push = { id: string; repo: string; ref: string; sha: string }
export const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export function clean(s: string) {
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(
      /(?:gh[opusr]_|github_pat_)[\w-]+|(?:authorization|password|secret|token)\s*[:=]\s*\S+(?: +\S+)?/gi,
      '[redacted]',
    )
    .slice(0, 1500)
}
export const short = (sha?: string) => sha?.slice(0, 7) || '—'
export const duration = (ms: number) =>
  ms >= 0 && ms < 100
    ? Math.round(ms) + 'ms'
    : ms >= 60000
      ? Math.floor(ms / 60000) + 'm ' + Math.floor((ms / 1000) % 60) + 's'
      : (ms / 1000).toFixed(1) + 's'
