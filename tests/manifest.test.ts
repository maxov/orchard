import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { planFile } from '../src/runtime.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Policy } from '../src/model.ts'
import { authorize, parseManifest, policyErrors } from '../src/manifest.ts'
import { due } from '../src/schedule.ts'

const sample = `version = 1
[service]
command = ["serve", "two words", "$HOME"]
port = 8081
healthCheck = "/health"
[storage]
persistent = true
requiredFiles = ["data.sqlite"]
[environment]
PUBLIC = "default"
[jobs.offsite]
command = ["offsite"]
schedule = "0 */6 * * *"
timeout = "10m"
credentials = ["upload-key"]
[deploy]
strategy = "restart"
beforeDeploy = ["backup"]
[commands.backup]
command = ["backup"]
`
const policy = {
  custom: false,
  jobs: { offsite: { credentials: ['upload-key'], maxTimeout: 600 } },
  commands: ['backup'],
  beforeDeploy: ['backup'],
}
test('manifest TOML parses a full app, checking every requested grant', async () => {
  const m = await parseManifest(sample)
  assert.deepEqual(m.command, ['serve', 'two words', '$HOME'])
  assert.equal(m.jobs.offsite.seconds, 600)
  authorize(m, { policy, port: 8081 })
  const patches: Partial<Policy>[] = [
    { custom: true },
    { jobs: {} },
    { commands: [] },
    { beforeDeploy: ['other'] },
    { jobs: { offsite: { credentials: [], maxTimeout: 600 } } },
    { jobs: { offsite: { credentials: ['upload-key'], maxTimeout: 599 } } },
  ]
  for (const patch of patches) {
    assert.throws(
      () => authorize(m, { port: 8081, policy: { ...policy, ...patch } }),
      /orchard.toml/,
    )
  }
  assert.throws(() => authorize(m, { policy, port: null }), /port/)
})
test('manifest rejects unsupported keys, invalid types, paths and untrusted capabilities', async () => {
  for (const body of [
    'version = 2',
    'version=1.0',
    'version=1\nversion=1',
    'version=1\n' + ' '.repeat(33000),
    ...[
      'unknown = true',
      'service.command = "hello"',
      'service.command = ["serve", 42]',
      'service.command = [""]',
      'environment.HOST="localhost"',
      'storage.requiredFiles=["../secret"]',
      'storage.requiredFiles=["/etc"]',
      'deploy.strategy="shell"',
      'jobs.test.allowOutbound=true',
      'jobs.test={command=["ok"],schedule="* * * * *",timeout="1y"}',
      'commands.constructor.command=["boom"]',
      'commands.backup.command=["a"]\njobs.backup.command=["b"]',
      'service.healthCheck="//outside"',
      'service.port=80',
      'service.credentials=["/run/key"]',
      'service.domain="https://example.org"',
      'service.credentials=["key","key"]',
      'resources.memoryMiB=0',
      'resources.cpuPercent="10"',
      'service.user="root"',
    ].map((s) => 'version=1\n' + s),
  ]) {
    await assert.rejects(parseManifest(body), /orchard.toml/)
  }
})
test('UTC cron coalesces missed occurrences, rejects invalid ranges and uses day OR weekday', () => {
  const now = Date.UTC(2026, 0, 1, 6, 0)
  assert.equal(due('0 */6 * * *', now - 1000, now + 5000), true)
  assert.equal(due('0 */6 * * *', now, now + 1000), false)
  assert.equal(due('0 1,6-8 2 1 4', now - 1, now), true)
  for (const bad of ['@yearly', '60 * * * *', '*/0 * * * *', '0 0 * 13 *', '0 0 * * 8'])
    assert.throws(() => due(bad, 0, now), /cron/)
})

test('root-owned plans preserve arguments, host defaults and verified fallback and fail closed on missing data', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'orchard-launch-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const current = join(cwd, 'current'),
    candidate = join(cwd, 'candidate')
  const run = () =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {launch} from "${new URL('../src/launch.ts', import.meta.url).href}"
    launch('candidate','current','unused',['guard'])
  `,
      ],
      { cwd, encoding: 'utf8', env: { SAMPLE: 'host' } },
    )
  const plan = {
    binary: process.execPath,
    args: [
      '-e',
      'console.log(JSON.stringify([process.env.SAMPLE, process.env.EXTRA,...process.argv.slice(1)]))',
      '--',
      'old',
    ],
    environment: { SAMPLE: 'app', EXTRA: 'default' },
    requiredFiles: ['state'],
  }
  planFile(current, plan)
  assert.notEqual(run().status, 0)
  writeFileSync(join(cwd, 'guard'), '')
  symlinkSync('guard', join(cwd, 'state'))
  assert.notEqual(run().status, 0)
  rmSync(join(cwd, 'state'))
  writeFileSync(join(cwd, 'state'), '')
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), ['host', 'default', 'old'])
  const args = ['two words', '--candidate', '$HOME', ';echo *', '']
  planFile(candidate, { ...plan, args: [...plan.args.slice(0, -1), ...args] })
  assert.deepEqual(JSON.parse(run().stdout), ['host', 'default', ...args])
  planFile(candidate)
  assert.deepEqual(JSON.parse(run().stdout), ['host', 'default', 'old'])
})

test('service requirements compare against host grants without changing them', async () => {
  const m = await parseManifest(
    sample
      .replace(
        '[service]',
        `[resources]
cpuPercent=100
memoryMiB=1024
[service]
domain="records.example.org"
credentials=["session"]`,
      )
      .replace('[jobs.offsite]', '[jobs.offsite]\noutbound=true'),
  )
  const approved = {
    ...policy,
    credentials: ['session'],
    memoryMax: '1G',
    cpuQuota: 100,
    jobs: { offsite: { ...policy.jobs.offsite, allowOutbound: true } },
  }
  const c = { domain: 'records.example.org', port: 8081, policy: approved }
  assert.equal(m.persistent, true)
  authorize(m, c)
  for (const memoryMax of ['infinity', '1024M', '1073741824', '1048576K', '1T'])
    authorize(m, { ...c, policy: { ...approved, memoryMax } })
  const denied = {
    ...c,
    domain: null,
    policy: { ...approved, credentials: [], cpuQuota: 99, memoryMax: '1023M', jobs: policy.jobs },
  }
  assert.equal(policyErrors(m, denied).length, 5)
  assert.throws(() => authorize(m, denied), /domain/)
})
