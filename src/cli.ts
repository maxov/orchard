import { parseManifest, maxBytes, policyErrors } from './manifest.ts'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  actions,
  short,
  duration,
  labels,
  clean,
  shaPattern,
  type Application,
  type ControlClient,
  type Deployment,
  type ControlQuery,
} from './model.ts'

const commands = [
  'init',
  'validate',
  'doctor',
  'jobs',
  'run',
  'list',
  'status',
  'deployments',
  'watch',
  'logs',
  'build-logs',
  ...actions,
  'host',
  'completion',
]
const help = `Orchard · deploy to your NixOS server

  orchard host add prod --ssh web01
  orchard host use prod
  orchard host list
  orchard init | validate
  orchard doctor [app]
  orchard list
  orchard jobs [app]
  orchard run [app] NAME
  orchard status | deployments | logs | build-logs | watch [app]
  orchard deploy | rollback | restart | pause | resume [app]
  orchard completion bash|zsh|fish

Omit app inside a matching Git checkout. Watch follows HEAD there.
--host name    use another saved connection
--json         print JSON (one object per update while following)
-f, --follow   follow logs
--sha SHA      watch a specific full commit ID
--timeout SEC  watch deadline (default 3600)`

type Hosts = { active?: string; hosts: Record<string, string> }
const folder = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orchard')
const file = join(folder, 'hosts.json')
function hostConfig(): Hosts {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { hosts: {} }
}
function validate(alias: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias))
    throw Error('Use a simple SSH alias from ~/.ssh/config')
  return alias
}
function hostCommand(cfg: Hosts, op: string, name: string, ssh?: string, json = false) {
  if (op === 'list') {
    console.log(
      json
        ? JSON.stringify(cfg)
        : Object.entries(cfg.hosts)
            .map(([k, v]) => (cfg.active === k ? '* ' : '  ') + k + ' → ' + v)
            .join('\n'),
    )
    return
  }
  validate(name || '')
  if (op === 'add') {
    cfg.hosts[name] = validate(ssh ?? name)
    cfg.active ??= name
  } else if (op === 'use' && Object.hasOwn(cfg.hosts, name)) cfg.active = name
  else throw Error('Use host add NAME --ssh ALIAS, host use NAME or host list')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const temp = file + '.' + process.pid
  writeFileSync(temp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temp, file)
  console.log(json ? JSON.stringify(cfg) : 'Using ' + cfg.active)
}
function git(...args: string[]) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}
export function repoFrom(remote: string) {
  return remote
    .match(
      /^(?:(?:ssh|https):\/\/(?:git@)?github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
    )?.[1]
    .toLowerCase()
}
function connect(alias: string) {
  const child = spawn('ssh', ['-T', '--', validate(alias), 'orchard-rpc', 'v1'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  child.on('error', () => child.stdout.destroy())
  child.stdin.on('error', () => {})
  async function send(q: ControlQuery) {
    child.stdin.write(JSON.stringify({ v: 1, q }) + '\n')
    const reply = await reader.next()
    if (reply.done)
      throw Error('SSH disconnected. Check ssh ' + alias + ' and orchard-rpc on the server.')
    const msg = JSON.parse(reply.value)
    if (msg.v !== 1) throw Error('Incompatible server protocol')
    if (msg.error) throw Error(msg.error)
    return msg.data
  }
  return {
    client: send as ControlClient,
    close: () => {
      child.stdin.end()
      child.kill()
    },
  }
}

export function watchState(app: Application, sha: string) {
  const d = app.history.find((d) => d.sha === sha && d.trigger !== 'restart')
  if (
    d?.status === 'running' ||
    (d && app.projecting && !app.syncError && app.history[0].id === d.id)
  )
    return { d }
  if (app.pending === 'deploy') return {}
  if (d?.status === 'failed') return { d, code: 1, detail: d.error || 'Deployment failed' }
  if (app.current?.sha === sha) return { d, code: 0, detail: 'Deployed successfully' }
  if (app.paused || app.hold === sha)
    return {
      d,
      code: 4,
      detail: app.paused ? 'Automatic deployments paused' : 'Held after rollback',
    }
  if (!d && !app.pending && !app.syncError && app.received?.includes(sha) && app.upstream !== sha)
    return { d, code: 3, detail: 'Superseded before build' }
  if (d?.status === 'superseded' || d?.status === 'success')
    return { d, code: 3, detail: 'Superseded by another release' }
  return { d }
}
async function watch(get: () => Promise<Application>, sha: string, timeout: number, json: boolean) {
  if (!shaPattern.test(sha))
    throw Error('Cannot determine commit. Pass --sha with a full Git revision.')
  const start = Date.now(),
    shown = new Set<string>()
  let previous = ''
  while (Date.now() - start < timeout * 1000) {
    const app = await get()
    if (!json && process.stdout.isTTY) process.stdout.write('\r\x1b[K')
    const state = watchState(app, sha)
    const { d } = state
    if (
      !d &&
      app.upstream &&
      app.upstream !== sha &&
      git('merge-base', sha, app.upstream) === sha
    ) {
      state.code = 3
      state.detail = 'Branch already advanced to ' + short(app.upstream)
    }
    const key = JSON.stringify({ sha, ...state })
    if (json && key !== previous) console.log(key)
    if (!json) {
      if (!previous)
        console.log(
          '\n  orchard · ' +
            app.name +
            ' · ' +
            app.target +
            '\n\n  ' +
            short(sha) +
            '  ' +
            (d?.message || clean(git('log', '-1', '--format=%s', sha))) +
            '\n',
        )
      const once = (id: string, line: string) => {
        if (!shown.has(id)) {
          shown.add(id)
          console.log('  ' + line)
        }
      }
      if (!d) once('wait', '· Waiting for deployment…')
      if (app.syncError) once('sync', app.syncError)
      if (d) {
        once(
          'trigger',
          '✓ ' +
            {
              webhook: 'GitHub webhook received',
              sync: 'Branch reconciled',
              deploy: 'Manual deployment',
              rollback: 'Rollback',
              restart: 'Restart',
            }[d.trigger],
        )
        for (const step of d.steps) {
          if (step.end)
            once(
              step.stage,
              (step.error ? '✗ ' : '✓ ') +
                labels[step.stage].padEnd(26) +
                duration(step.end - step.start),
            )
          else if (process.stdout.isTTY)
            process.stdout.write(
              '  ⠿ ' + labels[step.stage] + '  ' + duration(Date.now() - step.start),
            )
        }
      }
      if (state.code !== undefined) {
        if (state.code === 1) console.log(d?.log.slice(-8).join('\n') || '')
        console.log('\n  ' + state.detail + (d?.end ? ' in ' + duration(d.end - d.start) : ''))
        if (state.code === 0 && app.domain) console.log('  https://' + app.domain)
      }
    }
    if (state.code !== undefined) return state.code
    previous = key
    await sleep(900)
  }
  console.error('Timed out waiting for ' + short(sha))
  return 124
}
function historyRow(d: Deployment) {
  return [
    short(d.sha),
    d.status.padEnd(11),
    new Date(d.start).toLocaleString(),
    d.trigger,
    d.message,
    d.error || '',
  ].join('  ')
}
async function localManifest() {
  const path = 'orchard.toml'
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > maxBytes)
    throw Error('Expected a regular orchard.toml up to 32 KiB')
  return parseManifest(readFileSync(path, 'utf8'))
}

async function doctor(app: Application, repo: string | undefined, client: ControlClient) {
  const errors: string[] = [],
    warnings: string[] = []
  for (const path of ['flake.nix', 'flake.lock']) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
      errors.push('Missing regular ' + path)
  }
  const manifest = await localManifest().catch((error) => {
    errors.push(clean(error.message))
  })
  if (!manifest) return { name: app.name, ok: false, errors, warnings }
  const policy = await client({ op: 'policy', name: app.name }).catch((e) => {
    if (e.message === 'Invalid action') throw Error('Update Orchard on the host to enable doctor')
    throw e
  })
  errors.push(...policyErrors(manifest, { ...app, policy }))
  if (repo && repo !== app.repo.toLowerCase())
    warnings.push('Git origin differs from the configured repository')
  if (git('rev-parse', '--is-inside-work-tree') !== 'true')
    warnings.push('Run from the application Git checkout before pushing')
  else {
    if (git('branch', '--show-current') !== app.branch)
      warnings.push('Host tracks branch ' + app.branch)
    if (
      git(
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored',
        '--',
        'orchard.toml',
        'flake.nix',
        'flake.lock',
      )
    )
      warnings.push('Commit local manifest or flake changes before pushing')
  }
  if (manifest.port && app.port && manifest.port !== app.port)
    warnings.push('Host overrides port with ' + app.port)
  if (app.paused) warnings.push('Automatic deployments paused')
  if (app.hold) warnings.push('Rollback hold on ' + short(app.hold))
  if (app.syncError)
    errors.push('Host cannot reconcile the configured branch. Check orchard status')
  if (app.recovery || app.projecting) errors.push('Host is recovering or publishing a release')
  if (app.current && !app.stats.active) warnings.push('Current service is inactive')
  for (const task of app.tasks ?? [])
    if (task.kind === 'job' && !Object.hasOwn(manifest.jobs, task.name))
      warnings.push('Deployment would remove scheduled job ' + task.name)
  return { name: app.name, ok: errors.length === 0, errors, warnings }
}

async function main() {
  const args = process.argv.slice(2)
  function flag(name: string) {
    const index = args.indexOf(name)
    if (index === -1) return false
    args.splice(index, 1)
    return true
  }
  function option(name: string) {
    const index = args.indexOf(name)
    if (index === -1) return
    if (!args[index + 1] || args[index + 1].startsWith('-'))
      throw Error('Missing value for ' + name)
    return args.splice(index, 2)[1]
  }
  const json = flag('--json'),
    follow = flag('-f') || flag('--follow'),
    host = option('--host'),
    ssh = option('--ssh'),
    sha = option('--sha'),
    timeout = Number(option('--timeout') ?? 3600)
  if (!args.length || flag('--help') || flag('-h')) return console.log(help)
  if (flag('--version')) return console.log('orchard 0.1.0 · protocol v1')
  const [op, first, extra] = args
  if (op === 'init' || op === 'validate') {
    if (args.length !== 1) throw Error('Expected orchard ' + op)
    const path = 'orchard.toml'
    if (op === 'init') {
      writeFileSync(
        path,
        'version = 1\n\n[service]\n# command = ["serve"]\n# healthCheck = "/health"\n',
        { flag: 'wx' },
      )
    }
    const manifest = await localManifest()
    const result = {
      valid: true,
      jobs: Object.keys(manifest.jobs),
      commands: Object.keys(manifest.commands),
    }
    console.log(
      json
        ? JSON.stringify(result)
        : 'orchard.toml is valid. Host permissions are checked on deployment.',
    )
    return
  }
  const name = op === 'run' && !extra ? undefined : first
  if (op === 'completion') {
    const words = commands.join(' ')
    if (name === 'bash') return console.log("complete -W '" + words + "' orchard")
    if (name === 'zsh')
      return console.log(
        "_orchard() { _arguments '1:command:(" + words + ")' }\ncompdef _orchard orchard",
      )
    if (name === 'fish') return console.log("complete -c orchard -f -a '" + words + "'")
    throw Error('Expected bash, zsh or fish')
  }
  const cfg = hostConfig()
  if (op === 'host') return hostCommand(cfg, first, extra, ssh, json)
  if (
    !commands.includes(op) ||
    (op === 'run' ? !first || args.length > 3 : args.length > 2) ||
    !(timeout > 0)
  )
    throw Error('Invalid arguments. See orchard --help')
  const key = host || cfg.active
  if (!key || !Object.hasOwn(cfg.hosts, key))
    throw Error('Choose a host with orchard host add prod --ssh web01')
  const { client, close } = connect(cfg.hosts[key])
  try {
    const snapshot = await client({ op: 'list' })
    const print = (data: unknown, formatted: string) =>
      console.log(json ? JSON.stringify(data) : formatted)
    const row = (a: Application) =>
      [
        a.name.padEnd(22),
        a.stats.active ? 'active  ' : 'inactive',
        short(a.current?.sha),
        short(a.upstream),
        a.history[0]?.status || 'waiting',
        a.paused ? 'paused' : a.hold ? 'held' : '',
      ].join('  ')
    if (op === 'list')
      return print(
        snapshot,
        'APP                     SERVICE   CURRENT  BRANCH   LATEST\n' +
          snapshot.apps.map(row).join('\n'),
      )
    const repo = repoFrom(git('remote', 'get-url', 'origin'))
    const matches = snapshot.apps.filter((a) =>
      name ? a.name === name : a.repo.toLowerCase() === repo,
    )
    if (matches.length !== 1)
      throw Error(
        'No unique matching application. Check orchard list and specify a configured app name',
      )
    const app = matches[0]
    if (op === 'doctor') {
      const report = await doctor(app, repo, client)
      if (!report.ok) process.exitCode = 1
      return print(
        report,
        [
          app.name + ' · ' + (report.ok ? 'Manifest and host checks passed' : 'Preflight failed'),
          ...report.errors.map((e) => 'Error · ' + e),
          ...report.warnings.map((w) => 'Warning · ' + w),
        ].join('\n'),
      )
    }
    const get = async () => {
      const a = (
        await client({ op: 'list', log: op === 'build-logs' ? 'latest' : undefined })
      ).apps.find((a) => a.name === app.name)
      if (!a) throw Error('Application removed')
      return a
    }
    if (op === 'jobs') {
      const rows = (app.tasks ?? []).map((task) => ({
        ...task,
        last: app.runs?.find((r) => r.name === task.name && r.kind === task.kind),
      }))
      return print(
        rows,
        rows
          .map((t) =>
            [
              t.name,
              t.schedule ? t.schedule + ' UTC' : 'manual',
              t.last?.status ?? 'never',
              t.last ? new Date(t.last.start).toISOString() : '',
            ].join('  '),
          )
          .join('\n') || 'No verified jobs or commands',
      )
    }
    if (op === 'run') {
      const task = extra ?? first
      const response = await client({ op: 'run', name: app.name, task })
      const run = response.apps.find((a) => a.name === app.name)?.runs?.[0]
      if (!run || run.name !== task) throw Error('Missing task status')
      return print(
        run,
        app.name + ' · ' + task + ' · ' + run.status + ' (orchard jobs ' + app.name + ')',
      )
    }
    if (op === 'status')
      return print(
        app,
        [
          app.name + ' · ' + app.target + ' · ' + (app.stats.active ? 'active' : 'inactive'),
          app.repo + ' · ' + app.branch,
          'Verified   ' + short(app.current?.sha) + '  ' + (app.current?.message || ''),
          'Previous   ' + short(app.previous?.sha),
          'Upstream   ' + short(app.upstream),
          app.paused ? 'Automatic deployments paused' : '',
          app.hold ? 'Holding ' + short(app.hold) + ' after rollback' : '',
          app.recovery ? 'Recovering verified release' : '',
          app.history[0] ? 'Latest     ' + historyRow(app.history[0]) : '',
          app.syncError,
          app.reporting ? app.reporting + ' GitHub updates pending' : '',
          app.domain ? 'https://' + app.domain : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    if (op === 'deployments') return print(app.history, app.history.map(historyRow).join('\n'))
    if (op === 'watch') {
      const target =
        sha || (repo === app.repo.toLowerCase() ? git('rev-parse', 'HEAD') : app.upstream)
      process.exitCode = await watch(get, target || '', timeout, json)
      return
    }
    if (op === 'logs' || op === 'build-logs') {
      let cursor: string | undefined,
        last = ''
      do {
        if (op === 'logs') {
          const page = await client({ op: 'logs', name: app.name, cursor })
          for (const line of page.lines) print({ line }, line)
          cursor = page.cursor
        } else {
          const d = (await get()).history[0]
          const text = d?.log.join('\n') ?? ''
          if (text !== last) {
            print(d, text.startsWith(last) ? text.slice(last.length).trim() : text)
            last = text
          }
        }
        if (follow) await sleep(1000)
      } while (follow)
      return
    }
    const next = await client({ op: op as (typeof actions)[number], name: app.name })
    print(
      next.apps.find((a) => a.name === app.name),
      app.name + ' · ' + op + (op === 'pause' || op === 'resume' ? ' applied' : ' queued'),
    )
  } finally {
    close()
  }
}
if (import.meta.main)
  main().catch((e) => {
    console.error('orchard: ' + clean(e.message))
    process.exitCode = 2
  })
