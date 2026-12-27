// Optional macOS/Linux smoke test. Uses local builders only and ephemeral files.
import { execFileSync, spawn } from 'node:child_process'
import { realpathSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { Source, command, Linux } from '../src/runtime.ts'
import type { Config } from '../src/model.ts'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orchard-local-')))
const nix = (...args: string[]) =>
  execFileSync('nix', [...args, '--builders', ''], { encoding: 'utf8', timeout: 300000 }).trim()
try {
  const server = nix('build', '.#server', '--no-link', '--print-out-paths')
  const cli = nix('build', '.#cli', '--no-link', '--print-out-paths')
  assert.match(
    execFileSync(cli + '/bin/orchard', ['--version'], { encoding: 'utf8' }),
    /protocol v1/,
  )
  const password = randomBytes(32).toString('hex')
  const webPort = 18797,
    origin = 'http://localhost:' + webPort
  writeFileSync(join(dir, 'password'), password, { mode: 0o600 })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ webPort, origin }))
  const state = join(dir, 'web-state')
  mkdirSync(state, { mode: 0o700 })
  const url = 'http://127.0.0.1:' + webPort
  const headers = { origin, 'content-type': 'application/json' }
  async function withDashboard(check: () => Promise<void>) {
    const child = spawn(server + '/bin/orchard-server', ['web', join(dir, 'config.json')], {
      env: { CREDENTIALS_DIRECTORY: dir, STATE_DIRECTORY: state },
    })
    child.stderr.pipe(process.stderr)
    try {
      for (let n = 0; n < 50; n++) {
        if (child.exitCode !== null) throw Error('packaged server exited')
        if (await fetch(url).catch(() => false)) break
        await sleep(100)
      }
      assert.match(await (await fetch(url)).text(), /<title>Orchard<\/title>/)
      await check()
    } finally {
      if (child.exitCode === null) {
        child.kill()
        await once(child, 'exit')
      }
    }
  }
  let cookie = ''
  await withDashboard(async () => {
    const response = await fetch(url + '/api/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({ password }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('set-cookie')!, /HttpOnly/)
    cookie = response.headers.get('set-cookie')!.split(';')[0]
    const runtime = new Linux(
      { port: webPort, healthCheck: '/', healthTimeout: 3 } as Config,
      async () => '',
    )
    runtime.ctl = async () => '42'
    await runtime.verify('42')
    await assert.rejects(runtime.verify('1'), /exited/)
    runtime.c.healthCheck = '/unknown'
    await assert.rejects(runtime.verify('42'), /HTTP 404/)
  })
  const logout = () =>
    fetch(url + '/api/logout', { method: 'POST', headers: { ...headers, cookie }, body: '{}' })
  await withDashboard(async () => assert.equal((await logout()).status, 200))
  await withDashboard(async () => assert.equal((await logout()).status, 401))
  console.log('Packaged dashboard, session persistence, loopback health probes and CLI OK')
  const system = nix('eval', '--impure', '--raw', '--expr', 'builtins.currentSystem')
  for (const format of ['sha1', 'sha256']) {
    const cwd = join(dir, format),
      repo = join(cwd, 'repo')
    mkdirSync(repo, { recursive: true })
    mkdirSync(join(cwd, 'tree'))
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], {
        cwd: repo,
        env: { HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
      })
    git('init', '-q', '-b', 'main', '--object-format=' + format)
    writeFileSync(join(repo, 'flake.lock'), readFileSync('flake.lock'))
    writeFileSync(
      join(repo, 'flake.nix'),
      `{
     inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
     outputs = { self, nixpkgs }: {
       packages.${system}.default = nixpkgs.legacyPackages.${system}.writeShellScriptBin "demo" "echo ${format}";
     };
   }`,
    )
    git('add', '.')
    git('commit', '-qm', 'sample')
    const src = new Source(
      { repo: 'file://' + repo, branch: 'main' } as Config,
      async () => '',
      (args, opts) => command('git', args, { cwd, env: opts.env }),
    )
    const sha = await src.head()
    await src.checkout(sha)
    const url = await src.lockedURL(sha, cwd)
    const path = nix(
      'build',
      '--no-update-lock-file',
      '--no-accept-flake-config',
      '--out-link',
      join(cwd, 'out'),
      '--print-out-paths',
      url + '#default',
    )
    assert.equal(execFileSync(path + '/bin/demo', { encoding: 'utf8' }).trim(), format)
    console.log('Verified local Git → Nix → binary for ' + format)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
