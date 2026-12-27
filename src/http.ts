import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { serveStatic } from '@hono/node-server/serve-static'
import { signed } from './github.ts'
import { callback, githubLogin, type OAuth } from './oauth.ts'
import { actions, type Client, type Push } from './model.ts'

export function webhook(secret: string, deliver: (push: Push) => Promise<unknown>) {
  const app = new Hono()
  app.post('/github', bodyLimit({ maxSize: 5 * 1024 * 1024 }), async (c) => {
    const body = new Uint8Array(await c.req.arrayBuffer())
    if (!signed(secret, body, c.req.header('x-hub-signature-256') ?? ''))
      return c.text('Invalid signature', 403)
    if (c.req.header('x-github-event') !== 'push') return c.body(null, 204)
    let payload
    try {
      payload = JSON.parse(new TextDecoder().decode(body))
    } catch {
      return c.text('Invalid JSON', 400)
    }
    if (payload?.deleted) return c.body(null, 204)
    if (!payload?.repository?.full_name || !payload.ref || !payload.after)
      return c.text('Invalid push', 400)
    try {
      await deliver({
        id: c.req.header('x-github-delivery') ?? '',
        repo: payload.repository.full_name,
        ref: payload.ref,
        sha: payload.after,
      })
      return c.body(null, 202)
    } catch {
      return c.text('Unavailable', 503)
    }
  })
  return app
}

const digest = (value: string) => createHash('sha256').update(value).digest()
const sessionSeconds = 12 * 3600

function dashboardSessions(db: DatabaseSync, origin: string, auth: string | OAuth) {
  // Discard old grants on credential or policy changes, even if later rolled back.
  const key = typeof auth === 'string' ? auth : auth.clientSecret
  const policy =
    typeof auth === 'string' ? ['key'] : ['github', auth.clientId, auth.allowedUserIds.toSorted()]
  const scope = createHmac('sha256', key)
    .update(JSON.stringify([origin, policy]))
    .digest()
  db.exec(`CREATE TABLE IF NOT EXISTS sessions(
    seq INTEGER PRIMARY KEY, tokenHash BLOB UNIQUE NOT NULL, scope BLOB NOT NULL, expires INTEGER NOT NULL
  ) STRICT`)
  db.prepare('DELETE FROM sessions WHERE scope != ? OR expires <= ?').run(scope, Date.now())
  const lookup = db.prepare(
    'SELECT 1 FROM sessions WHERE tokenHash = ? AND scope = ? AND expires > ?',
  )
  const remove = db.prepare('DELETE FROM sessions WHERE tokenHash = ?')
  return {
    valid(id: string) {
      return !!id && !!lookup.get(digest(id), scope, Date.now())
    },
    revoke(id: string) {
      remove.run(digest(id))
    },
    issue(previous: string) {
      const id = randomBytes(32).toString('hex')
      const now = Date.now()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM sessions WHERE tokenHash = ? OR expires <= ?').run(
          digest(previous),
          now,
        )
        db.prepare('INSERT INTO sessions(tokenHash, scope, expires) VALUES (?, ?, ?)').run(
          digest(id),
          scope,
          now + sessionSeconds * 1000,
        )
        db.exec(
          'DELETE FROM sessions WHERE seq NOT IN (SELECT seq FROM sessions ORDER BY seq DESC LIMIT 10)',
        )
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      return id
    },
  }
}

export function dashboard(
  client: Client,
  origin: string,
  auth: string | OAuth,
  root: string,
  request = fetch,
  db = new DatabaseSync(':memory:'),
) {
  const app = new Hono()
  const oauth = typeof auth === 'string' ? undefined : githubLogin(auth, origin, request)
  const flowCookie = '__Host-orchard-flow'
  const cookie = '__Host-orchard'
  const sessions = dashboardSessions(db, origin, auth)
  let failures = 0,
    reset = 0
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    )
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    await next()
  })
  app.use('/api/*', bodyLimit({ maxSize: 4096 }), async (c, next) => {
    c.header('X-Orchard-Auth', oauth ? 'github' : 'key')
    if (
      c.req.method !== 'GET' &&
      (c.req.header('origin') !== origin || c.req.header('content-type') !== 'application/json')
    )
      return c.text('Forbidden', 403)
    if (c.req.path !== '/api/login' && !sessions.valid(getCookie(c, cookie) ?? ''))
      return c.text('Sign in', 401)
    await next()
  })
  function signIn(c: Context) {
    const id = sessions.issue(getCookie(c, cookie) ?? '')
    setCookie(c, cookie, id, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: sessionSeconds,
    })
  }
  if (oauth)
    app.get(callback, async (c) => {
      const binding = getCookie(c, flowCookie) ?? ''
      const { error, route } = await oauth.finish(binding, new URL(c.req.url).searchParams)
      deleteCookie(c, flowCookie, { path: '/', secure: true })
      if (!error) signIn(c)
      return c.redirect((error ? '/?signin=' + error : '/') + route, 303)
    })
  app.post('/api/login', async (c) => {
    const body = await c.req.json().catch(() => null)
    if (typeof auth !== 'string') {
      if (!oauth || body?.provider !== 'github' || 'password' in body)
        return c.text('GitHub sign-in required', 400)
      const { binding, url } = oauth.start(body.route)
      setCookie(c, flowCookie, binding, {
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: 600,
      })
      return c.json({ url })
    }
    if (Date.now() > reset) {
      reset = Date.now() + 60000
      failures = 0
    }
    if (failures >= 8) return c.text('Try again in a minute', 429)
    if (
      typeof body?.password !== 'string' ||
      !timingSafeEqual(digest(auth), digest(body.password))
    ) {
      failures++
      return c.text('Incorrect access key', 401)
    }
    signIn(c)
    return c.json({ ok: true })
  })
  app.post('/api/logout', (c) => {
    sessions.revoke(getCookie(c, cookie) ?? '')
    deleteCookie(c, cookie, { path: '/', secure: true })
    return c.json({ ok: true })
  })
  app.post('/api/v1', async (c) => {
    const q = await c.req.json()
    if (!q || !['list', 'logs', ...actions].includes(q.op)) return c.text('Unknown command', 400)
    try {
      return c.json(await client(q))
    } catch (e) {
      return c.text(e instanceof Error ? e.message : 'Controller unavailable', 503)
    }
  })
  app.use('/*', serveStatic({ root }))
  return app
}
