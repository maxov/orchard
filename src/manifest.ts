import { execFile } from 'node:child_process'
import type { Config, Job, Manifest } from './model.ts'
import { cron } from './schedule.ts'

export const maxBytes = 32768
const taskName = /^[a-z][a-z0-9-]{0,31}$/
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error('orchard.toml: ' + reason)
}
function table(value: unknown, field: string, keys?: string[]) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'expected table ' + field)
  if (keys)
    check(
      Object.keys(value).every((k) => keys.includes(k)),
      'unknown key in ' + field,
    )
  return value as Record<string, unknown>
}
function strings(value: unknown, field: string) {
  check(
    Array.isArray(value) &&
      value.length <= 32 &&
      value.every((v) => typeof v === 'string' && v.length <= 1024 && !/[\x00-\x1f\x7f]/.test(v)),
    'expected a bounded string array for ' + field,
  )
  return value as string[]
}
function command(value: unknown) {
  const args = strings(value, 'command')
  check(args[0]?.trim(), 'expected a nonempty command')
  return args
}
function job(value: unknown): Job {
  const {
    command: args,
    schedule,
    timeout = '10m',
    credentials = [],
    outbound,
  } = table(value, 'job', ['command', 'schedule', 'timeout', 'credentials', 'outbound'])
  check(typeof schedule === 'string', 'job needs a schedule')
  cron(schedule)
  check(typeof timeout === 'string' && /^[1-9]\d{0,4}[smh]$/.test(timeout), 'invalid timeout')
  const seconds =
    parseInt(timeout) * (timeout.endsWith('h') ? 3600 : timeout.endsWith('m') ? 60 : 1)
  check(seconds <= 86400, 'timeout exceeds one day')
  check(outbound === undefined || typeof outbound === 'boolean', 'invalid job outbound requirement')
  return {
    command: command(args),
    schedule,
    seconds,
    credentials: credentialNames(credentials),
    outbound,
  }
}
function credentialNames(credentials: unknown) {
  const names = strings(credentials, 'credentials')
  check(
    names.every((n) => /^[a-zA-Z_][\w-]*$/.test(n)) && new Set(names).size === names.length,
    'invalid credential names',
  )
  return names.sort()
}
function requirement(value: unknown, field: string) {
  if (value === undefined) return
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    'expected a positive integer for ' + field,
  )
  return value
}
function decode(input: unknown): Manifest {
  const app = table(input, 'root', [
    'version',
    'service',
    'resources',
    'environment',
    'storage',
    'jobs',
    'deploy',
    'commands',
  ])
  check(app.version === 1, 'expected version = 1')
  const {
    command: args,
    port,
    healthCheck,
    domain,
    credentials,
  } = table(app.service ?? {}, 'service', [
    'port',
    'healthCheck',
    'command',
    'domain',
    'credentials',
  ])
  check(
    domain === undefined ||
      (typeof domain === 'string' &&
        domain.length <= 253 &&
        /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$/.test(domain)),
    'invalid service.domain',
  )
  const resources = table(app.resources ?? {}, 'resources', ['memoryMiB', 'cpuPercent'])
  check(
    port === undefined ||
      (typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535),
    'invalid service.port',
  )
  check(
    healthCheck === undefined ||
      (typeof healthCheck === 'string' && /^\/(?!\/)[^\s\\#\x00-\x1f]{0,511}$/.test(healthCheck)),
    'invalid service.healthCheck',
  )
  const storage = table(app.storage ?? {}, 'storage', ['persistent', 'requiredFiles'])
  check(
    storage.persistent === undefined || storage.persistent === true,
    'only persistent storage is supported',
  )
  const requiredFiles = strings(storage.requiredFiles ?? [], 'storage.requiredFiles')
  check(
    requiredFiles.every((f) =>
      f.split('/').every((p) => /^[a-zA-Z0-9_.-]+$/.test(p) && p !== '.' && p !== '..'),
    ),
    'expected relative storage files',
  )
  const { strategy, beforeDeploy } = table(app.deploy ?? {}, 'deploy', ['strategy', 'beforeDeploy'])
  check(
    strategy === undefined || strategy === 'restart' || strategy === 'blue-green',
    'invalid deployment strategy',
  )
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(table(app.environment ?? {}, 'environment'))) {
    check(
      /^[A-Z][A-Z0-9_]*$/.test(key) &&
        !/^(HOST|PORT|PATH|HOME|USER|SHELL|BASH_ENV|ENV|STATE_DIRECTORY|CREDENTIALS_DIRECTORY|NODE_OPTIONS|LD_.*|SYSTEMD_.*|ORCHARD_.*)$/.test(
          key,
        ),
      'invalid or reserved environment name',
    )
    check(
      typeof value === 'string' && !/[\x00-\x1f]/.test(value),
      'expected public string defaults',
    )
    environment[key] = value
  }
  const jobs = table(app.jobs ?? {}, 'jobs'),
    commands = table(app.commands ?? {}, 'commands')
  const names = [...Object.keys(jobs), ...Object.keys(commands)]
  check(
    names.length <= 32 &&
      names.every((n) => taskName.test(n) && n !== 'constructor') &&
      new Set(names).size === names.length,
    'invalid or duplicate job/command names',
  )
  return {
    command: args === undefined ? [] : command(args),
    port,
    healthCheck,
    domain,
    credentials: credentials === undefined ? undefined : credentialNames(credentials),
    persistent: storage.persistent,
    memoryMiB: requirement(resources.memoryMiB, 'resources.memoryMiB'),
    cpuPercent: requirement(resources.cpuPercent, 'resources.cpuPercent'),
    requiredFiles,
    strategy,
    environment,
    beforeDeploy: beforeDeploy === undefined ? undefined : command(beforeDeploy),
    jobs: Object.fromEntries(Object.entries(jobs).map(([k, v]) => [k, job(v)])),
    commands: Object.fromEntries(
      Object.entries(commands).map(([k, v]) => [
        k,
        command(table(v, 'command', ['command']).command),
      ]),
    ),
  }
}

// Use a real TOML reader, isolated from the checkout and Python's user site.
// Parse errors never echo application-supplied text into logs or reports.
export async function parseManifest(text: string, user?: string): Promise<Manifest> {
  check(
    Buffer.byteLength(text) <= maxBytes && !text.includes('\ufffd'),
    'expected at most 32 KiB of UTF-8',
  )
  const args = [
    'python3',
    '-I',
    '-c',
    `
import json, sys, tomllib
def reject_float(_):
    raise ValueError()
try:
    print(json.dumps(tomllib.load(sys.stdin.buffer, parse_float=reject_float)))
except Exception:
    sys.exit(1)
`,
  ]
  if (user)
    args.unshift('setpriv', '--reuid', user, '--regid', user, '--clear-groups', '--no-new-privs')
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      args[0],
      args.slice(1),
      { cwd: '/', env: { PATH: process.env.PATH }, timeout: 5000 },
      (err, out) => {
        if (err)
          reject(Error('orchard.toml: invalid TOML or unsupported value (requires Python 3.11+)'))
        else resolve(out)
      },
    )
    child.stdin?.on('error', () => {}).end(text)
  })
  return decode(JSON.parse(output))
}

type Host = Pick<Config, 'policy' | 'port' | 'deploymentStrategy'> & Partial<Pick<Config, 'domain'>>

function enoughMemory(limit: string | undefined, mib: number) {
  if (limit === 'infinity') return true
  const match = limit?.match(/^([1-9]\d*)([KMGT]?)$/)
  if (!match) return false
  return (
    BigInt(match[1]) * 1024n ** BigInt(['', 'K', 'M', 'G', 'T'].indexOf(match[2])) >=
    BigInt(mib) * 1048576n
  )
}

// Shared by local preflight and enforcement on the controller. Never echo values from the checkout.
export function policyErrors(m: Manifest, c: Host) {
  const p = c.policy
  const errors: string[] = []
  if (
    p?.custom &&
    (m.command.length ||
      m.requiredFiles.length ||
      m.persistent ||
      m.credentials ||
      m.memoryMiB ||
      m.cpuPercent ||
      Object.keys(m.environment).length ||
      Object.keys(m.jobs).length ||
      Object.keys(m.commands).length ||
      m.beforeDeploy)
  )
    errors.push('runtime options require an Orchard-managed service')
  if (m.strategy && m.strategy !== (c.deploymentStrategy ?? 'restart'))
    errors.push('strategy conflicts with host')
  if ((m.port || m.healthCheck) && !c.port) errors.push('host must assign a service port')
  if (m.domain && m.domain !== c.domain)
    errors.push('service.domain must match the configured host domain')
  if (m.credentials && !sameCredentials(m.credentials, p?.credentials))
    errors.push('service.credentials must match the host service credential names')
  if (m.memoryMiB && !enoughMemory(p?.memoryMax, m.memoryMiB))
    errors.push('resources.memoryMiB exceeds host memoryMax')
  if (m.cpuPercent && (!p?.cpuQuota || m.cpuPercent > p.cpuQuota))
    errors.push('resources.cpuPercent exceeds host cpuQuota')
  for (const [name, j] of Object.entries(m.jobs)) {
    const grant = p && Object.hasOwn(p.jobs, name) && p.jobs[name]
    if (!grant) {
      errors.push('job not authorized by host: ' + name)
      continue
    }
    if (j.seconds > grant.maxTimeout) errors.push('job exceeds host maxTimeout: ' + name)
    if (!sameCredentials(j.credentials, grant.credentials))
      errors.push('job credential names must match host: ' + name)
    if (j.outbound !== undefined && j.outbound !== grant.allowOutbound)
      errors.push('job outbound setting must match host allowOutbound: ' + name)
  }
  for (const name of Object.keys(m.commands))
    if (!p?.commands.includes(name)) errors.push('command not authorized by host: ' + name)
  if (m.beforeDeploy && JSON.stringify(m.beforeDeploy) !== JSON.stringify(p?.beforeDeploy))
    errors.push('beforeDeploy not authorized by host')
  return errors
}

function sameCredentials(names: string[], granted?: string[]) {
  return granted && JSON.stringify(names) === JSON.stringify([...granted].sort())
}

export function authorize(m: Manifest, c: Host) {
  const [error] = policyErrors(m, c)
  if (error) throw Error('orchard.toml: ' + error)
}
