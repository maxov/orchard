import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dashboard, webhook } from '../src/http.ts'
import { GitHub } from '../src/github.ts'
import { Store } from '../src/store.ts'
import { Engine, type Runtime } from '../src/engine.ts'
import { clean, type Client, type Config, type Deployment, type Push } from '../src/model.ts'

test('hook checks raw bytes, only forwards push identity, exposes no management route', async () => {
  const pushes: Push[] = []
  const hook = webhook('test', async (p) => pushes.push(p))
  const body = JSON.stringify({
    ref: 'refs/heads/main',
    after: 'a'.repeat(40),
    repository: { full_name: 'sample/notes' },
    ignored: 'private',
  })
  const headers = {
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'test').update(body).digest('hex'),
    'x-github-event': 'push',
    'x-github-delivery': 'one',
  }
  const req = (data: string) => hook.request('/github', { method: 'POST', headers, body: data })
  assert.equal((await req(body + ' ')).status, 403)
  assert.equal((await req(body)).status, 202)
  assert.equal(pushes.length, 1)
  assert.equal(JSON.stringify(pushes).includes('private'), false)
  assert.equal((await hook.request('/api/v1')).status, 404)
})
test('dashboard requires a secure session, strict origin and explicit operation', async () => {
  let calls = 0
  const app = dashboard(
    (async () => {
      calls++
      return { apps: [], version: 1, host: 'demo' }
    }) as Client,
    'https://orchard.example.org',
    'example',
    '.',
  )
  const post = (path: string, data: unknown, cookie = '', origin = 'https://orchard.example.org') =>
    app.request('/api/' + path, {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  const q = { op: 'restart', name: 'notes' }
  assert.equal((await post('v1', q)).status, 401)
  assert.equal((await post('login', { password: 'bad' })).status, 401)
  const res = await post('login', { password: 'example' })
  const cookie = res.headers.get('set-cookie')!
  for (const flag of ['Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(cookie.includes(flag))
  assert.equal((await post('v1', q, cookie, 'https://other.example.org')).status, 403)
  assert.equal((await post('v1', { op: 'exec' }, cookie)).status, 400)
  assert.equal((await post('v1', q, cookie)).status, 200)
  await post('logout', {}, cookie)
  assert.equal((await post('v1', q, cookie)).status, 401)
  assert.equal(calls, 1)
})
test('dashboard restart preserves granted sessions, expiry, eviction and revocation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const dir = mkdtempSync(join(tmpdir(), 'orchard-sessions-'))
  const path = join(dir, 'sessions.sqlite')
  const origin = 'https://orchard.example.org'
  const key = 'synthetic-dashboard-credential'
  const client = (async () => ({ apps: [], version: 1, host: 'demo' })) as Client
  let db: DatabaseSync
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open(password = key) {
    db?.close()
    db = new DatabaseSync(path)
    return dashboard(client, origin, password, '.', fetch, db)
  }
  let app = open()
  const post = (path: string, cookie: string, body: object = { op: 'list' }) =>
    app.request('/api/' + path, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  async function login(cookie = '') {
    const response = await post('login', cookie, { password: key })
    assert.equal(response.status, 200)
    const header = response.headers.get('set-cookie')!
    assert.match(header, /Max-Age=43200/)
    return header.split(';')[0]
  }
  const cookies = []
  for (let i = 0; i < 10; i++) cookies.push(await login())
  const replacement = await login(cookies[1])
  app = open()
  const bytes = readFileSync(path)
  assert.ok(!bytes.includes(key))
  assert.ok(!bytes.includes(replacement.split('=')[1]))
  assert.equal((await post('v1', cookies[1])).status, 401)
  assert.equal((await post('v1', cookies[0])).status, 200)
  await login()
  assert.equal((await post('v1', cookies[0])).status, 401)
  assert.equal((await post('logout', replacement)).status, 200)
  t.mock.timers.tick(43_200_000 - 1)
  app = open()
  assert.equal((await post('v1', replacement)).status, 401)
  assert.equal((await post('v1', cookies[2])).status, 200)
  t.mock.timers.tick(1)
  assert.equal((await post('v1', cookies[2])).status, 401)
  const fresh = await login()
  app = open('rotated-key')
  assert.equal((await post('v1', fresh)).status, 401)
  app = open()
  assert.equal((await post('v1', fresh)).status, 401)
})
test('GitHub scopes credentials, retries failed status posts in order, and resumes with saved remote ID', async () => {
  const db = new Store(':memory:')
  const e = new Engine(
    {
      name: 'notes',
      repo: 'example/notes',
      domain: 'notes.example.org',
      target: 'production',
    } as Config,
    db,
    {} as Runtime,
  )
  const d = { sha: 'b'.repeat(40), id: 'abc', trigger: 'rollback', status: 'running' } as Deployment
  e.state.history.push(d)
  e.save(d, 'Rolling back')
  d.status = 'success'
  e.save(d, 'Rolled back')
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const requests: { url: string; data: any }[] = []
  let unavailable = true
  const gh = new GitHub(
    42,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    async (input, opts) => {
      const url = String(input),
        data = JSON.parse(String(opts?.body ?? '{}'))
      requests.push({ url, data })
      if (url.endsWith('/installation')) return Response.json({ id: 12 })
      if (url.endsWith('/access_tokens'))
        return Response.json({
          token: 'demo',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        })
      if (url.endsWith('/deployments')) return Response.json({ id: 345 }, { status: 201 })
      if (url.endsWith('/statuses')) return Response.json({}, { status: unavailable ? 503 : 201 })
      throw Error('Unexpected request')
    },
  )
  db.markActive(
    { app: 'notes', repo: e.config.repo, target: 'production' } as import('../src/store.ts').Report,
    123,
  )
  await gh.token(e.config.repo)
  await gh.send(e)
  assert.equal(db.count('notes'), 2)
  assert.equal(db.read('notes').history[0].githubId, 345)
  assert.equal(db.next('notes'), undefined)
  db.db.exec('UPDATE mail SET due=0')
  unavailable = false
  for (let i = 0; i < 2; i++) await gh.send(e, 'https://orchard.example.org')
  assert.equal(db.count('notes'), 0)
  const body = (suffix: string) => requests.filter((r) => r.url.endsWith(suffix)).map((r) => r.data)
  assert.deepEqual(
    body('/access_tokens').map((b) => b.permissions),
    [{ contents: 'read' }, { deployments: 'write' }],
  )
  assert.equal(body('/deployments').length, 1)
  assert.equal(body('/deployments')[0].ref, d.sha)
  assert.equal(body('/deployments')[0].auto_merge, false)
  assert.deepEqual(body('/deployments')[0].required_contexts, [])
  assert.deepEqual(
    body('/statuses').map((b) => b.state),
    ['in_progress', 'in_progress', 'success', 'inactive'],
  )
  assert.equal(body('/statuses').at(-2).log_url, 'https://orchard.example.org/#/apps/notes/abc')
  assert.equal(body('/statuses').at(-2).environment_url, 'https://notes.example.org')
})
test('a lost deployment creation response is reconciled by attempt ID after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orchard-report-'))
  const file = join(dir, 'state.sqlite')
  const config = { name: 'notes', repo: 'example/notes', target: 'test', domain: null } as Config
  const sha = 'b'.repeat(40)
  const d: Deployment = {
    id: 'retry',
    sha,
    trigger: 'deploy',
    status: 'running',
    message: 'Retry build',
    start: Date.now(),
    steps: [],
    log: [],
  }
  let db = new Store(file)
  t.after(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let engine = new Engine(config, db, {} as Runtime)
  engine.state.history.push(d)
  engine.save(d)
  d.status = 'success'
  d.end = Date.now()
  engine.save(d)

  // A different attempt for the same commit must never receive the retry's statuses.
  const remote = [{ id: 10, payload: { orchard: 'earlier' } }]
  const statuses: [string, string][] = []
  const base = 'https://api.github.com/repos/example/notes/deployments'
  const gh = new GitHub(42, '', async (input, opts) => {
    const url = String(input)
    const body = JSON.parse(String(opts?.body ?? '{}'))
    if (url === base && opts?.method === 'POST') {
      remote.push({ id: 11, payload: body.payload })
      throw Error('Connection closed after creation')
    }
    if (url === base + '?sha=' + sha + '&per_page=100') return Response.json(remote)
    statuses.push([url, body.state])
    return Response.json({}, { status: 201 })
  })
  gh.token = async () => 'synthetic'
  await gh.send(engine)
  assert.equal(db.count(config.name), 2)
  assert.equal(db.next(config.name), undefined)
  assert.equal(db.read(config.name).history[0].githubId, undefined)
  db.db.close()

  db = new Store(file)
  engine = new Engine(config, db, {} as Runtime)
  db.db.exec('UPDATE mail SET due=0')
  await gh.send(engine)
  assert.equal(db.next(config.name)?.remote, 11)
  await gh.send(engine)
  assert.equal(db.count(config.name), 0)
  assert.equal(db.read(config.name).history[0].githubId, 11)
  assert.equal(remote.length, 2)
  assert.deepEqual(statuses, [
    [base + '/11/statuses', 'in_progress'],
    [base + '/11/statuses', 'success'],
  ])
})
test('untrusted terminal controls, common tokens and oversized lines are filtered', () => {
  const s = clean('\x1b[31m\u202etest token=example ghp_abcdef ' + 'x'.repeat(3000))
  assert.doesNotMatch(s, /\x1b|\u202e|example|abcdef/)
  assert.ok(s.length <= 1500)
})

const checkConfig = {
  name: 'notes',
  repo: 'example/notes',
  target: 'production',
  githubChecks: true,
} as Config
const start = Date.UTC(2026, 6, 1)
function checkAttempt(): Deployment {
  return {
    id: 'orchard-attempt',
    sha: 'c'.repeat(40),
    start,
    trigger: 'deploy',
    status: 'running',
    steps: [{ stage: 'build', start }],
    message: 'private commit',
    log: ['private build log'],
  }
}

test('an in-flight check creation preserves the latest snapshot and uses only Checks write', async () => {
  const db = new Store(':memory:')
  const app = new Engine(checkConfig, db, {} as Runtime)
  const d = checkAttempt()
  app.save(d, 'Build Nix package')
  const origin = 'https://orchard.example.org'
  const requests: { method?: string; path: string; data: any }[] = []
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const gh = new GitHub(
    42,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    async (input, opts) => {
      const path = new URL(String(input)).pathname
      const data = JSON.parse(String(opts?.body ?? '{}'))
      requests.push({ method: opts?.method, path, data })
      if (path.endsWith('/installation')) return Response.json({ id: 12 })
      if (path.endsWith('/access_tokens'))
        return Response.json({
          token: 'synthetic',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        })
      if (path.endsWith('/check-runs')) {
        d.status = 'failed'
        d.steps[0].error = 'private diagnostic'
        d.end = d.steps[0].end = start + 2345
        app.save(d, 'Build Nix package failed')
      }
      return Response.json({ id: 555 })
    },
  )
  await gh.sendCheck(app, origin)
  assert.equal(db.nextCheck('notes')?.remote, 555)
  await gh.sendCheck(app, origin)
  assert.equal(db.nextCheck('notes'), undefined)
  assert.equal(db.count('notes'), 2) // only deployment reports remain
  assert.deepEqual(requests[1].data, { repositories: ['notes'], permissions: { checks: 'write' } })
  const [, , create, patch] = requests
  assert.equal(create.method, 'POST')
  assert.equal(create.path, '/repos/example/notes/check-runs')
  assert.equal(create.data.name, 'Orchard · notes · production')
  assert.equal(create.data.external_id, d.id)
  assert.equal(create.data.head_sha, d.sha)
  assert.equal(create.data.status, 'in_progress')
  assert.equal(create.data.started_at, new Date(start).toISOString())
  assert.equal(create.data.details_url, origin + '/#/apps/notes/' + d.id)
  assert.equal(create.data.conclusion, undefined)
  assert.equal(patch.method, 'PATCH')
  assert.equal(patch.path, create.path + '/555')
  assert.equal(patch.data.status, 'completed')
  assert.equal(patch.data.conclusion, 'failure')
  assert.equal(patch.data.completed_at, new Date(start + 2345).toISOString())
  assert.match(patch.data.output.summary, /Build Nix package · failed · 2.3s/)
  assert.doesNotMatch(JSON.stringify(requests), /private/)
})

test('lost check creation reconciles by App, SHA and attempt after SQLite restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orchard-check-'))
  const path = join(dir, 'state.sqlite')
  let db = new Store(path)
  t.after(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let app = new Engine(checkConfig, db, {} as Runtime)
  const d = checkAttempt()
  app.save(d, 'Build Nix package')
  const run = { id: 22, external_id: d.id, head_sha: d.sha, app: { id: 42 } }
  const calls: string[] = []
  const gh = new GitHub(42, '', async (input, opts) => {
    const url = new URL(String(input))
    calls.push(opts?.method + ' ' + url.pathname + url.search)
    if (opts?.method === 'POST') throw Error('Response lost')
    if (opts?.method === 'GET')
      return Response.json({
        check_runs: [
          { ...run, id: 19, external_id: 'other' },
          { ...run, id: 20, app: { id: 7 } },
          { ...run, id: 21, head_sha: 'b'.repeat(40) },
          run,
        ],
      })
    assert.equal(JSON.parse(String(opts?.body)).conclusion, 'cancelled')
    return Response.json(run)
  })
  gh.token = async () => 'synthetic'
  await gh.sendCheck(app)
  assert.equal(db.nextCheck('notes'), undefined)
  db.db.close()
  db = new Store(path)
  app = new Engine(checkConfig, db, {} as Runtime)
  d.status = 'superseded'
  d.steps[0].end = d.end = start + 1000
  app.save(d, 'Newer revision available')
  assert.equal(db.nextCheck('notes'), undefined)
  db.db.exec('UPDATE checks SET due=0')
  await gh.sendCheck(app)
  assert.equal(db.nextCheck('notes'), undefined)
  assert.equal(db.count('notes'), 2)
  assert.deepEqual(calls, [
    'POST /repos/example/notes/check-runs',
    'GET /repos/example/notes/commits/' +
      d.sha +
      '/check-runs?filter=all&app_id=42&per_page=100&page=1',
    'PATCH /repos/example/notes/check-runs/22',
  ])
})

test('a Checks outage cannot block deployment status delivery or change a successful outcome', async () => {
  const db = new Store(':memory:')
  const app = new Engine(checkConfig, db, {} as Runtime)
  const d = checkAttempt()
  d.status = 'success'
  d.steps[0].end = d.end = start + 500
  app.save(d, 'Release verified')
  const results: string[] = []
  const gh = new GitHub(42, '', async (input, opts) => {
    const data = JSON.parse(String(opts?.body ?? '{}'))
    if (String(input).endsWith('/check-runs')) {
      results.push(data.conclusion)
      return new Response(null, { status: 403, headers: { 'Retry-After': '60' } })
    }
    if (data.state) results.push(data.state)
    return Response.json({ id: 123 })
  })
  gh.token = async () => 'synthetic'
  const before = Date.now()
  await gh.sendCheck(app)
  await gh.send(app)
  assert.deepEqual(results, ['success', 'success'])
  assert.equal(db.next('notes'), undefined)
  assert.equal(db.count('notes'), 1)
  assert.ok(Number(db.db.prepare('SELECT due FROM checks').get()?.due) >= before + 60000)
})

test('a delivered check stays bound through a failed update, disable and re-enable', async () => {
  const db = new Store(':memory:')
  const app = new Engine({ ...checkConfig }, db, {} as Runtime)
  const d = checkAttempt()
  const calls: string[] = []
  const gh = new GitHub(42, '', async (input, opts) => {
    const data = JSON.parse(String(opts?.body))
    calls.push(
      [opts?.method, new URL(String(input)).pathname, data.status, data.output.title].join(' '),
    )
    return Response.json({ id: 55 }, { status: calls.length === 2 ? 503 : 200 })
  })
  gh.token = async () => 'synthetic'
  app.save(d, 'Build Nix package')
  await gh.sendCheck(app)
  assert.equal(db.nextCheck('notes'), undefined)
  d.status = 'failed'
  d.end = d.steps[0].end = start + 500
  d.steps[0].error = 'Interrupted before promotion'
  app.save(d, 'Interrupted before promotion', 'error')
  await gh.sendCheck(app)
  db.db.exec('UPDATE checks SET due=0')
  app.config.githubChecks = false
  await gh.sendCheck(app)
  assert.equal(calls.length, 2)
  assert.equal(db.nextCheck('notes')?.remote, 55)
  app.config.githubChecks = true
  await gh.sendCheck(app)
  const patch =
    'PATCH /repos/example/notes/check-runs/55 completed Infrastructure error · Interrupted before promotion'
  assert.deepEqual(calls, [
    'POST /repos/example/notes/check-runs in_progress Build Nix package',
    patch,
    patch,
  ])
  assert.equal(db.count('notes'), 2)
})
