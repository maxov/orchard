import { sign, createHmac, timingSafeEqual } from 'node:crypto'
import type { CheckReport, Store, Report } from './store.ts'
import type { Engine } from './engine.ts'
import { duration, labels, shaPattern, type Push } from './model.ts'

export function signed(secret: string, body: Uint8Array, signature: string) {
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(body).digest('hex'))
  const got = Buffer.from(signature)
  return got.length === expected.length && timingSafeEqual(got, expected)
}
export function acceptPush(db: Store, apps: Engine[], push: Push) {
  if (
    !push ||
    typeof push.repo !== 'string' ||
    typeof push.id !== 'string' ||
    !/^[-\w]{1,100}$/.test(push.id) ||
    typeof push.sha !== 'string' ||
    !shaPattern.test(push.sha)
  )
    throw Error('Malformed delivery')
  db.transaction(() => {
    if (!db.receive(push.id)) return
    for (const app of apps) {
      const c = app.config
      if (
        !c.repo.startsWith('file:') &&
        c.repo.toLowerCase() === push.repo.toLowerCase() &&
        'refs/heads/' + c.branch === push.ref
      ) {
        app.state.received = [push.sha, ...(app.state.received ?? [])].slice(0, 32)
        app.queue('webhook')
      }
    }
  })
}

class ApiError extends Error {
  delay = 0
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
function details(r: Report, origin?: string) {
  return origin ? origin + '/#/apps/' + r.app + '/' + r.id : undefined
}
function checkUpdate(r: CheckReport, origin?: string) {
  const queued = r.status === 'queued'
  const conclusion = {
    queued: undefined,
    running: undefined,
    superseded: 'cancelled',
    success: 'success',
    failed: 'failure',
    error: 'failure',
  }[r.status]
  const summary = [`${r.trigger} · ${r.target}`]
  if (r.end !== undefined) summary.push('Total time ' + duration(Math.max(0, r.end - r.start)))
  for (const step of r.steps) {
    const result = step.failed ? 'failed' : step.elapsed === undefined ? 'in progress' : 'passed'
    const time = step.elapsed === undefined ? '' : ' · ' + duration(step.elapsed)
    summary.push(`- ${labels[step.stage]} · ${result}${time}`)
  }
  return {
    status: conclusion ? 'completed' : queued ? 'queued' : 'in_progress',
    started_at: queued ? undefined : new Date(r.start).toISOString(),
    completed_at: r.end === undefined ? undefined : new Date(r.end).toISOString(),
    conclusion,
    details_url: details(r, origin),
    output: {
      title: (r.status === 'error' ? 'Infrastructure error · ' : '') + r.description,
      summary: summary.join('\n\n'),
    },
  }
}
export class GitHub {
  issuer: number
  key: string
  request: typeof fetch
  cache = new Map<string, { expires: number; token: string }>()
  constructor(appId: number, key: string, request = fetch) {
    this.issuer = appId
    this.key = key
    this.request = request
  }
  jwt() {
    const now = Math.floor(Date.now() / 1000)
    const content =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({ iss: this.issuer, iat: now - 60, exp: now + 540 })
    return content + '.' + sign('RSA-SHA256', Buffer.from(content), this.key).toString('base64url')
  }
  async api(path: string, token: string, body?: unknown, method = body ? 'POST' : 'GET') {
    const res = await this.request('https://api.github.com' + path, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'Content-Type': 'application/json',
        'User-Agent': 'orchard',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok || res.status === 202) {
      if (res.status === 401) this.cache.clear()
      const error = new ApiError('GitHub HTTP ' + res.status)
      error.delay = Math.max(
        0,
        Number(res.headers.get('retry-after')) * 1000 || 0,
        res.headers.get('x-ratelimit-remaining') === '0'
          ? Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now()
          : 0,
      )
      throw error
    }
    return res.json()
  }
  async token(repo: string, scope: 'contents' | 'deployments' | 'checks' = 'contents') {
    const key = repo + ':' + scope
    const hit = this.cache.get(key)
    if (hit && hit.expires > Date.now() + 120000) return hit.token
    const jwt = this.jwt()
    const { id } = await this.api('/repos/' + repo + '/installation', jwt)
    const result = await this.api('/app/installations/' + id + '/access_tokens', jwt, {
      repositories: [repo.split('/')[1]],
      permissions: { [scope]: scope === 'contents' ? 'read' : 'write' },
    })
    if (!result.token) throw Error('Missing token')
    this.cache.set(key, { token: result.token, expires: Date.parse(result.expires_at) })
    return String(result.token)
  }
  private async findCheck(r: CheckReport, token: string) {
    const base = `/repos/${r.repo}/commits/${r.sha}/check-runs?filter=all&app_id=${this.issuer}&per_page=100`
    for (let page = 1; ; page++) {
      const { check_runs: runs, total_count } = await this.api(base + '&page=' + page, token)
      for (const run of runs) {
        if (run.external_id === r.id && run.head_sha === r.sha && run.app?.id === this.issuer)
          return run.id
      }
      if (runs.length < 100 || page * 100 >= total_count) return
    }
  }
  async sendCheck(app: Engine, origin?: string) {
    if (!app.config.githubChecks) return
    const db = app.db,
      m = db.nextCheck(app.config.name)
    if (!m) return
    const r: CheckReport = JSON.parse(m.body)
    const base = '/repos/' + r.repo + '/check-runs'
    try {
      const token = await this.token(r.repo, 'checks')
      const update = checkUpdate(r, origin)
      let id = m.remote
      if (!id && m.attempts) id = await this.findCheck(r, token)
      if (id) {
        if (!Number.isSafeInteger(id) || id < 1) throw Error('Invalid check run')
        await this.api(base + '/' + id, token, update, 'PATCH')
      } else {
        db.creatingCheck(m)
        const created = await this.api(base, token, {
          name: `Orchard · ${r.app} · ${r.target}`,
          head_sha: r.sha,
          external_id: r.id,
          ...update,
        })
        id = created.id
        if (!id || !Number.isSafeInteger(id) || id < 1) throw Error('Invalid check run')
      }
      db.checkSent(m, id, update.status === 'completed')
    } catch (e) {
      db.retryCheck(m, e instanceof ApiError ? e.delay : 0)
      console.warn(
        'GitHub check deferred for',
        r.app,
        e instanceof ApiError ? e.message : 'request failed',
      )
    }
  }
  async send(app: Engine, origin?: string) {
    const db = app.db,
      m = db.next(app.config.name)
    if (!m) return
    const r: Report = JSON.parse(m.body)
    const base = '/repos/' + r.repo + '/deployments'
    try {
      const token = await this.token(r.repo, 'deployments')
      let id = m.remote
      if (!id) {
        if (m.attempts) {
          // A timeout may mean the deployment already exists on GitHub.
          const existing = await this.api(base + '?sha=' + r.sha + '&per_page=100', token)
          id = existing.find(
            (x: { payload?: { orchard?: string } }) => x.payload?.orchard === r.id,
          )?.id
        }
        if (!id) {
          const created = await this.api(base, token, {
            ref: r.sha,
            environment: r.target,
            auto_merge: false,
            required_contexts: [],
            production_environment: true,
            payload: { orchard: r.id },
            description: 'Orchard · ' + r.app + ' · ' + r.trigger,
          })
          id = created.id
        }
        if (!id || !Number.isSafeInteger(id)) throw Error('Invalid deployment')
        const remote = id
        db.transaction(() => {
          db.bind(r.id, remote)
          const d = app.state.history.find((d) => d.id === r.id)
          if (d) {
            d.githubId = remote
            app.save()
          }
        })
      }
      await this.api(base + '/' + id + '/statuses', token, {
        state: {
          queued: 'queued',
          running: 'in_progress',
          error: 'error',
          success: 'success',
          failed: 'failure',
          superseded: 'inactive',
        }[r.status],
        description: r.description.slice(0, 140),
        environment: r.target,
        environment_url: r.domain ? 'https://' + r.domain : undefined,
        log_url: details(r, origin),
        auto_inactive: false,
      })
      if (r.status === 'success') {
        // GitHub does not automatically deactivate prior production
        // deployments. Touch only IDs previously reported by this app.
        const last = db.active(r)
        if (last && last !== id)
          await this.api(base + '/' + last + '/statuses', token, {
            state: 'inactive',
            description: 'Replaced by ' + r.sha.slice(0, 12),
            auto_inactive: false,
          })
        db.markActive(r, id)
      }
      db.done(m)
    } catch (e) {
      db.retry(m, e instanceof ApiError ? e.delay : 0)
      console.warn(
        'GitHub report deferred for',
        r.app,
        e instanceof ApiError ? e.message : 'request failed',
      )
    }
  }
}
