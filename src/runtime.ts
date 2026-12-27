import type { Plan } from './launch.ts'
import { maxBytes, parseManifest } from './manifest.ts'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import {
  openSync,
  writeFileSync,
  fchownSync,
  statSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  clean,
  shaPattern,
  type Config,
  type Task,
  type State,
  type Release,
  type Slot,
  type Stats,
  type Logs,
} from './model.ts'
import type { Runtime, Slots } from './engine.ts'
import { inFlight, routePath, statusPath, selectedSlot, slotUnit } from './router.ts'

type Options = {
  user?: string
  env?: Record<string, string>
  log?: (s: string) => void
  seconds?: number
  cwd?: string
  raw?: boolean
}
export function command(cmd: string, args: string[], opts: Options = {}): Promise<string> {
  const { user, log, seconds = 45 } = opts
  const home = user ? '/var/lib/' + user : '/'
  const env = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    HOME: home,
    USER: user ?? 'root',
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    ...opts.env,
  }
  const argv = user
    ? [
        'setpriv',
        '--reuid',
        user,
        '--regid',
        user,
        '--clear-groups',
        '--no-new-privs',
        cmd,
        ...args,
      ]
    : [cmd, ...args]
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd ?? home,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let out = '',
      partial = '',
      expired = false
    const timer = setTimeout(() => {
      expired = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }, seconds * 1000)
    child.stdout.setEncoding('utf8').on('data', (s) => {
      out = (out + s).slice(-1048576)
    })
    child.stderr.setEncoding('utf8').on('data', (s) => {
      if (!log) return
      const lines = (partial + s).split('\n')
      partial = lines.pop()!.slice(-1500)
      for (const line of lines) log(clean(line))
    })
    child.on('error', () => reject(Error('Cannot start ' + cmd)))
    child.on('close', (code) => {
      clearTimeout(timer)
      if (partial) log?.(clean(partial))
      if (code === 0) resolve(opts.raw ? out : out.trim())
      else reject(Error(cmd + (expired ? ' timed out' : ' failed (' + code + ')')))
    })
  })
}

type GitRun = (args: string[], options: Options) => Promise<string>
export class Source {
  c: Config
  token: () => Promise<string>
  run: GitRun
  constructor(
    c: Config,
    token: () => Promise<string>,
    run: GitRun = (args, opts) => command('git', args, opts),
  ) {
    this.c = c
    this.token = token
    this.run = run
  }
  get url() {
    return this.c.repo.startsWith('file:')
      ? this.c.repo
      : 'https://github.com/' + this.c.repo + '.git'
  }
  get user() {
    return 'og-' + this.c.name
  }
  async git(args: string[], network = false, raw = false) {
    const env: Record<string, string> = {
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    if (network) {
      env.GIT_CONFIG_COUNT = '1'
      if (this.url.startsWith('file:')) {
        env.GIT_CONFIG_KEY_0 = 'safe.directory'
        env.GIT_CONFIG_VALUE_0 = this.url.slice(7)
      } else {
        const auth = Buffer.from('x-access-token:' + (await this.token())).toString('base64')
        env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
        env.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + auth
      }
    }
    return this.run(args, { user: this.user, env, raw, seconds: args.includes('fetch') ? 300 : 35 })
  }
  async head() {
    const ref = 'refs/heads/' + this.c.branch
    const line = await this.git(['ls-remote', '--exit-code', '--refs', this.url, ref], true)
    const [sha, remote] = line.split('\t')
    if (!shaPattern.test(sha) || remote !== ref) throw Error('Branch unavailable')
    return sha
  }
  async checkout(sha: string) {
    if (!shaPattern.test(sha)) throw Error('Invalid SHA')
    await this.git([
      'init',
      '-q',
      '--bare',
      '--object-format=' + (sha.length === 40 ? 'sha1' : 'sha256'),
      '--initial-branch=main',
      'source',
    ])
    await this.git(
      ['-C', 'source', 'fetch', '--depth=1', '--no-tags', this.url, sha + ':refs/heads/main'],
      true,
    )
    const found = await this.git(['-C', 'source', 'rev-parse', 'HEAD'])
    if (found !== sha) throw Error('Revision mismatch')
    return clean(await this.git(['-C', 'source', 'log', '-1', '--format=%s', sha])).slice(0, 160)
  }
  async manifest(sha: string) {
    if (!shaPattern.test(sha)) throw Error('Invalid SHA')
    const row = await this.git(['-C', 'source', 'ls-tree', '-l', sha, '--', 'orchard.toml'])
    if (!row) return
    const match = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\torchard\.toml$/.exec(row)
    if (!match || Number(match[2]) > maxBytes)
      throw Error('orchard.toml: expected a regular file up to 32 KiB')
    const text = await this.git(['-C', 'source', 'cat-file', 'blob', match[1]], false, true)
    if (Buffer.byteLength(text) !== Number(match[2])) throw Error('orchard.toml: invalid blob')
    return text
  }
  async lockedURL(sha: string, dir = '/var/lib/' + this.user) {
    const files = await this.git(['-C', 'source', 'ls-tree', sha, 'flake.nix', 'flake.lock'])
    if (files.split('\n').filter((l) => /^100(644|755) blob /.test(l)).length !== 2)
      throw Error('Commit flake.nix and flake.lock as regular files')
    if (sha.length === 40) return 'git+file://' + dir + '/source?shallow=1&rev=' + sha
    await this.git(['--git-dir=source', '--work-tree=tree', 'checkout', '--force', sha, '--', '.'])
    return 'path:' + dir + '/tree'
  }
}

function link(file: string, to?: string) {
  if (!to) {
    rmSync(file, { force: true })
    return
  }
  rmSync(file + '.next', { force: true })
  symlinkSync(to, file + '.next')
  renameSync(file + '.next', file)
  const folder = openSync(dirname(file), 'r')
  try {
    fsyncSync(folder)
  } finally {
    closeSync(folder)
  }
}
const binary = (r?: Release) => r && r.path + '/bin/' + r.executable
export function planFile(file: string, plan?: Plan) {
  file += '.json'
  if (!plan) {
    rmSync(file, { force: true })
    return
  }
  const tmp = file + '.next'
  rmSync(tmp, { force: true })
  const fd = openSync(tmp, 'wx', 0o640)
  try {
    if (process.getuid?.() === 0) fchownSync(fd, 0, statSync(dirname(file)).gid)
    writeFileSync(fd, JSON.stringify(plan))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  const parent = openSync(dirname(file), 'r')
  try {
    fsyncSync(parent)
  } finally {
    closeSync(parent)
  }
}
export function plan(r: Release, args = r.manifest?.command ?? []): Plan {
  return {
    binary: binary(r)!,
    args,
    environment: r.manifest?.environment ?? {},
    requiredFiles: r.manifest?.requiredFiles ?? [],
  }
}
function point(file: string, r?: Release) {
  planFile(file, r && plan(r))
  link(file, binary(r))
}
function taskId(task: Task) {
  return task.kind + '-' + task.name
}
export class Service {
  c: Config
  last?: { at: number; cpu: number }
  constructor(c: Config) {
    this.c = c
  }
  ctl(...args: string[]) {
    return command('systemctl', [...args, this.c.unit], { seconds: 120 })
  }
  pid() {
    return this.ctl('show', '-p', 'MainPID', '--value')
  }
  async restart() {
    await this.ctl('reset-failed').catch(() => {})
    await this.ctl('restart')
    return this.pid()
  }
  async stop() {
    await this.ctl('stop')
  }
  async verify(pid: string, release?: Release, required = 1) {
    let successes = 0
    const c = this.c,
      until = performance.now() + c.healthTimeout * 1000
    const probe = c.healthCheck ?? release?.manifest?.healthCheck
    let reason = 'Timeout'
    do {
      await sleep(probe ? 1000 : 2000)
      if (!Number(pid) || (await this.pid()) !== pid) throw Error('Process exited during startup')
      if (probe) {
        try {
          const response = await fetch('http://127.0.0.1:' + c.port + probe, {
            redirect: 'manual',
            signal: AbortSignal.timeout(2000),
          })
          await response.body?.cancel()
          if (!response.ok) {
            successes = 0
            reason = 'HTTP ' + response.status
            continue
          }
        } catch {
          successes = 0
          reason = 'No response'
          continue
        }
      }
      await this.ctl('is-active', '--quiet')
      if ((await this.pid()) !== pid) throw Error('Process restarted during verification')
      if (++successes >= required) return
      reason = 'Not enough consecutive healthy responses'
    } while (performance.now() < until)
    throw Error('Health check failed · ' + reason)
  }
  async stats(): Promise<Stats> {
    const lines = await this.ctl(
      'show',
      '-p',
      'ActiveState,CPUUsageNSec,MemoryCurrent,ActiveEnterTimestampMonotonic',
    )
    const props = Object.fromEntries(lines.split('\n').map((l) => l.split('=')))
    const cpu = Number(props.CPUUsageNSec),
      at = performance.now(),
      last = this.last
    this.last = { at, cpu }
    return {
      active: props.ActiveState === 'active',
      memory: Number(props.MemoryCurrent) || undefined,
      cpu: last && cpu >= last.cpu ? (cpu - last.cpu) / (at - last.at) / 10000 : undefined,
    }
  }
  async logs(cursor?: string, units = [this.c.unit]): Promise<Logs> {
    if (cursor && !/^[A-Za-z0-9=;:_-]{1,512}$/.test(cursor)) throw Error('Invalid cursor')
    const text = await command('journalctl', [
      '--no-pager',
      '--output=json',
      '--output-fields=MESSAGE,_SYSTEMD_UNIT',
      ...units.flatMap((unit) => ['-u', unit]),
      '-n',
      '100',
      ...(cursor ? ['--after-cursor=' + cursor] : []),
    ])
    const result: Logs = { lines: [], cursor }
    for (const row of text.split('\n')) {
      try {
        const entry = JSON.parse(row)
        result.cursor = entry.__CURSOR
        result.lines.push(
          new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString() +
            '  ' +
            (units.length > 1 && units.includes(entry._SYSTEMD_UNIT)
              ? entry._SYSTEMD_UNIT === units[0]
                ? '[blue] '
                : '[green] '
              : '') +
            clean(typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '[binary]'),
        )
      } catch {}
    }
    return result
  }
}

export class Linux extends Service implements Runtime {
  slots?: LinuxSlots
  source: Source
  roots: string
  constructor(c: Config, token: () => Promise<string>) {
    super(c)
    if (c.deploymentStrategy === 'blue-green') this.slots = new LinuxSlots(c)
    this.source = new Source(c, token)
    this.roots = '/nix/var/nix/gcroots/orchard/' + c.name
  }
  head() {
    return this.source.head()
  }
  async fetch(sha: string) {
    const user = this.source.user
    await command('rm', ['-rf', 'source', 'tree'], { user })
    await command('mkdir', ['tree'], { user })
    return this.source.checkout(sha)
  }
  async manifest(sha: string) {
    const text = await this.source.manifest(sha)
    if (text !== undefined) return parseManifest(text, this.source.user)
  }
  async build(sha: string, log: (line: string) => void) {
    const user = 'ob-' + this.c.name
    const url = await this.source.lockedURL(sha)
    await command('rm', ['-rf', 'result'], { user })
    await command('mkdir', ['result'], { user })
    try {
      await command(
        'nix',
        [
          'build',
          '-L',
          '--no-update-lock-file',
          '--no-accept-flake-config',
          '--out-link',
          'result/out',
          url + '#' + this.c.package,
        ],
        { user, log, seconds: 2700 },
      )
      const outputs = await command('ls', ['-1', 'result'], { user })
      if (outputs !== 'out') throw Error('Expected exactly one Nix output')
      const path = await command('readlink', ['result/out'], { user })
      if (!/^\/nix\/store\/[a-z0-9]{32}-[A-Za-z0-9+._?=-]+$/.test(path))
        throw Error('Expected a single Nix store path')
      for (const flag of ['-f', '-x'])
        await command('test', [flag, path + '/bin/' + this.c.executable], { user })
      mkdirSync(this.roots, { recursive: true })
      link(this.roots + '/' + path.split('/').pop(), path)
      return path
    } finally {
      await command('rm', ['-rf', 'result'], { user })
    }
  }
  publish(r?: Release) {
    point('/var/lib/orchard-releases/' + this.c.name + '/current', r)
  }
  candidate(r?: Release) {
    point('/run/orchard-candidates/' + this.c.name + '/candidate', r)
  }
  async cancel(task: Task) {
    const unit = 'orchard-task-' + this.c.name + '.' + taskId(task) + '.service'
    planFile('/run/orchard-candidates/' + this.c.name + '/' + taskId(task))
    try {
      await command('systemctl', ['stop', unit])
    } catch (error) {
      // The host may have retired this grant since the interruption.
      const state = await command('systemctl', ['show', '-p', 'ActiveState', '--value', unit])
      if (state !== 'inactive' && state !== 'failed') throw error
    }
  }
  async run(task: Task, current: Release, args: string[], seconds: number) {
    const file = '/run/orchard-candidates/' + this.c.name + '/' + taskId(task)
    const unit = 'orchard-task-' + this.c.name + '.' + taskId(task) + '.service'
    planFile(file, { ...plan(current, args), seconds })
    try {
      await command('systemctl', ['start', unit], { seconds: seconds + 120 })
    } finally {
      planFile(file)
    }
  }
  prune(s: State) {
    mkdirSync(this.roots, { recursive: true })
    for (const entry of readdirSync(this.roots, { withFileTypes: true })) {
      if (
        entry.isSymbolicLink() &&
        ![s.current?.path, s.previous?.path].includes('/nix/store/' + entry.name)
      )
        rmSync(this.roots + '/' + entry.name)
    }
  }
}

class LinuxSlots implements Slots {
  services: Record<Slot, Service>
  route: string
  socket: string
  directory: string
  timeout: number
  constructor(c: Config) {
    if (!c.slotPorts || !c.port || !c.healthCheck) throw Error('Missing blue-green settings')
    const service = (slot: Slot) =>
      new Service({ ...c, unit: slotUnit(c.name, slot), port: c.slotPorts![slot] })
    this.services = { blue: service('blue'), green: service('green') }
    this.route = routePath(c.name)
    this.socket = statusPath(c.name)
    this.directory = '/run/orchard-candidates/' + c.name + '/'
    this.timeout = (c.drainTimeout ?? 30) * 1000
  }
  async start(slot: Slot, release: Release) {
    if (selectedSlot(this.route) === slot) throw Error('Refusing to replace the serving slot')
    point(this.directory + slot, release)
    return this.services[slot].restart()
  }
  async verify(slot: Slot, pid: string) {
    await this.services[slot].verify(pid, undefined, 3)
    await inFlight(this.socket, slot)
  }
  select(slot?: Slot) {
    link(this.route, slot)
  }
  async ensure(slot: Slot, current: Release) {
    const service = this.services[slot]
    const file = this.directory + slot
    let existing
    try {
      existing = readlinkSync(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (existing !== binary(current) || !Number(await service.pid())) {
      point(file, current)
      await this.verify(slot, await service.restart())
    } else if (selectedSlot(this.route) !== slot) {
      await this.verify(slot, await service.pid())
    }
  }
  async retire(slot: Slot) {
    if (selectedSlot(this.route) === slot) throw Error('Refusing to stop the serving slot')
    const until = performance.now() + this.timeout
    while (await inFlight(this.socket, slot)) {
      if (performance.now() >= until) break
      await sleep(100)
    }
    await this.services[slot].stop()
    point(this.directory + slot)
  }
}
