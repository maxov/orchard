import { createHash, randomBytes } from 'node:crypto'

export type OAuthSettings = {
  clientId: string
  allowedUserIds: number[]
}
export type OAuth = OAuthSettings & { clientSecret: string }

const api = 'https://api.github.com'
const nonce = () => randomBytes(32).toString('base64url')
const headers = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2026-03-10',
  'User-Agent': 'orchard',
}
type Flow = { state: string; verifier: string; expires: number; route: string }
export const callback = '/auth/github/callback'

export function githubLogin(config: OAuth, origin: string, request = fetch) {
  const { clientId, clientSecret, allowedUserIds } = config
  if (
    new URL(origin).origin !== origin ||
    !origin.startsWith('https://') ||
    !/^[A-Za-z0-9._-]+$/.test(clientId) ||
    !clientSecret ||
    !allowedUserIds.length ||
    !allowedUserIds.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    throw Error('Invalid GitHub sign-in configuration')

  const redirect = origin + callback
  const pending = new Map<string, Flow>()
  function start(hash: unknown) {
    const binding = nonce()
    const verifier = nonce()
    const state = nonce()
    const route = typeof hash === 'string' && /^#\/[a-zA-Z0-9/_-]{0,256}$/.test(hash) ? hash : '#/'
    const now = Date.now()
    for (const [key, flow] of pending) {
      if (flow.expires > now && pending.size < 256) break
      pending.delete(key)
    }
    pending.set(binding, { state, verifier, route, expires: now + 600_000 })
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      scope: 'read:user',
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    return { binding, url: 'https://github.com/login/oauth/authorize?' + params }
  }

  async function exchange(code: string, verifier: string) {
    const response = await request('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirect,
        code,
        code_verifier: verifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw Error('GitHub exchange failed')
    const token = (await response.json()).access_token
    if (typeof token !== 'string' || !token) throw Error('Missing token')
    return token
  }

  async function permitted(token: string) {
    try {
      const response = await request(api + '/user', {
        headers: { ...headers, Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) throw Error('GitHub profile unavailable')
      const user = await response.json()
      return allowedUserIds.includes(user.id) && user.two_factor_authentication === true
    } finally {
      // Revoke only this sign-in token. The deployment App uses separate credentials.
      const basic = Buffer.from(clientId + ':' + clientSecret).toString('base64')
      const revoked = await request(api + '/applications/' + clientId + '/token', {
        method: 'DELETE',
        headers: {
          ...headers,
          Authorization: 'Basic ' + basic,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: token }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (revoked.status !== 204) throw Error('Token revocation failed')
    }
  }

  async function finish(binding: string, params: URLSearchParams) {
    const flow = pending.get(binding)
    if (
      !flow ||
      flow.expires <= Date.now() ||
      params.getAll('state').length !== 1 ||
      params.get('state') !== flow.state
    )
      return { error: 'expired', route: '#/' }
    pending.delete(binding)
    const { route, verifier } = flow
    const code = params.get('code')
    if (params.has('error') || !code || params.getAll('code').length !== 1)
      return { error: 'cancelled', route }
    try {
      const allowed = await permitted(await exchange(code, verifier))
      return { error: allowed ? '' : 'denied', route }
    } catch {
      // Never return provider payloads, codes, tokens or request details to the browser.
      return { error: 'unavailable', route }
    }
  }
  return { start, finish }
}
