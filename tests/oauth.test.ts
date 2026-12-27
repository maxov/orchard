import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dashboard } from '../src/http.ts'
import { callback } from '../src/oauth.ts'
import type { Client } from '../src/model.ts'

const origin = 'https://orchard.example.org'
const config = { clientId: 'demo', clientSecret: 'synthetic-secret', allowedUserIds: [15] }
const client = (async () => ({ apps: [], version: 1, host: 'test' })) as Client
function fixture(
  profile: unknown = { id: 15, two_factor_authentication: true },
  revokeStatus = 204,
  db?: DatabaseSync,
) {
  const calls: string[] = []
  let exchange: URLSearchParams | undefined
  const app = dashboard(
    client,
    origin,
    config,
    '.',
    async (url, init) => {
      calls.push(String(url))
      assert.equal(init?.redirect, 'error')
      if (url === 'https://github.com/login/oauth/access_token') {
        exchange = init.body as URLSearchParams
        return Response.json({ access_token: 'test-token' })
      }
      if (url === 'https://api.github.com/user') {
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token')
        if (!profile) throw Error('synthetic network error')
        return Response.json(profile)
      }
      assert.equal(url, 'https://api.github.com/applications/demo/token')
      assert.equal(init.method, 'DELETE')
      assert.deepEqual(JSON.parse(String(init.body)), { access_token: 'test-token' })
      return new Response(null, { status: revokeStatus })
    },
    db,
  )
  const post = (path: string, body: object, cookie = '', from = origin) =>
    app.request('/api/' + path, {
      method: 'POST',
      headers: { origin: from, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  async function start(route = '#/apps/notes/test-id') {
    const res = await post('login', { provider: 'github', route })
    assert.equal(res.status, 200)
    const binding = res.headers.get('set-cookie')!
    assert.match(binding, /^__Host-orchard-flow=/)
    for (const flag of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600'])
      assert.ok(binding.includes(flag))
    const url = new URL((await res.json()).url)
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize')
    assert.equal(url.searchParams.get('scope'), 'read:user')
    assert.equal(url.searchParams.get('redirect_uri'), origin + callback)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert(!url.href.includes(config.clientSecret))
    const state = url.searchParams.get('state')!
    return {
      cookie: binding.split(';')[0],
      state,
      challenge: url.searchParams.get('code_challenge'),
    }
  }
  const finish = (cookie: string, state: string, extra = '&code=test-code') =>
    app.request(callback + '?state=' + state + extra, { headers: { cookie } })
  return { post, start, finish, calls, exchange: () => exchange }
}

test('OAuth binds a single use callback to its browser, uses PKCE and revokes the token before sign-in', async () => {
  const f = fixture()
  const { cookie, state, challenge } = await f.start()
  const other = await f.start()
  for (const res of [
    await f.finish(other.cookie, state),
    await f.finish(cookie, 'bad'),
    await f.finish('', state),
    await f.finish(cookie, state, '&state=duplicate&code=x'),
  ]) {
    assert.equal(res.headers.get('location'), '/?signin=expired#/')
    assert.doesNotMatch(res.headers.get('set-cookie')!, /__Host-orchard=/)
  }
  assert.equal(f.calls.length, 0)
  const res = await f.finish(cookie, state)
  assert.equal(res.status, 303)
  assert.equal(res.headers.get('location'), '/#/apps/notes/test-id')
  const session = res.headers.getSetCookie().find((value) => value.startsWith('__Host-orchard='))!
  assert.match(session, /SameSite=Strict/)
  assert.doesNotMatch(session, /test-token|test-code/)
  assert.equal(f.exchange()!.get('redirect_uri'), origin + callback)
  assert.equal(f.exchange()!.get('client_secret'), config.clientSecret)
  assert.equal(
    createHash('sha256').update(f.exchange()!.get('code_verifier')!).digest('base64url'),
    challenge,
  )
  assert.equal((await f.finish(cookie, state)).headers.get('location'), '/?signin=expired#/')
  assert.equal(f.calls.length, 3)
  const sid = session.split(';')[0]
  assert.equal((await f.post('v1', { op: 'list' }, sid)).status, 200)
  assert.equal((await f.post('logout', {}, sid)).status, 200)
  assert.equal((await f.post('v1', { op: 'list' }, sid)).status, 401)
})
test('GitHub sessions survive dashboard restart until the allowlist changes', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const f = fixture(undefined, 204, db)
  const { cookie, state } = await f.start()
  const res = await f.finish(cookie, state)
  const sid = res.headers
    .getSetCookie()
    .find((value) => value.startsWith('__Host-orchard='))!
    .split(';')[0]
  const restarted = fixture(undefined, 204, db)
  assert.equal((await restarted.post('v1', { op: 'list' }, sid)).status, 200)
  assert.equal(restarted.calls.length, 0)
  dashboard(client, origin, { ...config, allowedUserIds: [99] }, '.', fetch, db)
  const restored = fixture(undefined, 204, db)
  assert.equal((await restored.post('v1', { op: 'list' }, sid)).status, 401)
})
test('OAuth cannot fall back to a key, start cross-origin or redirect outside Orchard', async () => {
  const f = fixture()
  assert.equal((await f.post('login', { password: config.clientSecret })).status, 400)
  assert.equal(
    (await f.post('login', { provider: 'github' }, '', 'https://other.example.org')).status,
    403,
  )
  const { cookie, state } = await f.start('//other.example.org')
  const res = await f.finish(cookie, state, '&error=access_denied')
  assert.equal(res.headers.get('location'), '/?signin=cancelled#/')
  assert.equal(f.calls.length, 0)
  assert.throws(() => dashboard(client, origin, { ...config, allowedUserIds: [] }, '.'))
  assert.throws(() => dashboard(client, 'http://example.org', config, '.'))
})
test('OAuth fails closed on wrong account, unknown or disabled 2FA and provider failures', async () => {
  for (const profile of [
    { id: 99, two_factor_authentication: true },
    { id: 15 },
    { id: 15, two_factor_authentication: false },
    { id: 15, two_factor_authentication: 'true' },
    null,
    undefined,
  ]) {
    const f = fixture(profile, profile === undefined ? 500 : 204)
    const { cookie, state } = await f.start()
    const res = await f.finish(cookie, state)
    assert.equal(
      res.headers.get('location'),
      '/?signin=' + (profile ? 'denied' : 'unavailable') + '#/apps/notes/test-id',
    )
    assert.doesNotMatch(res.headers.get('set-cookie')!, /__Host-orchard=/)
    assert.equal(f.calls.at(-1), 'https://api.github.com/applications/demo/token')
  }
})
test('OAuth expires pending requests after ten minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 })
  const f = fixture()
  const { cookie, state } = await f.start()
  t.mock.timers.tick(600001)
  assert.equal((await f.finish(cookie, state)).headers.get('location'), '/?signin=expired#/')
  assert.equal(f.calls.length, 0)
})
