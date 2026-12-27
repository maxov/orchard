import { createServer } from 'node:https'
import { spawnSync } from 'node:child_process'
import { serve } from '@hono/node-server'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { dashboard } from '../src/http.ts'
import type { Application, Client, Query } from '../src/model.ts'
import { test, expect, type Page, type TestInfo } from '@playwright/test'

async function screenshot(page: Page, info: TestInfo, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
  await page.screenshot({
    path: 'test-results/' + info.project.name + '-' + name + '.png',
    animations: 'disabled',
    fullPage: true,
  })
}
async function menu(page: Page) {
  if (await page.getByRole('button', { name: 'Open navigation' }).isVisible())
    await page.getByRole('button', { name: 'Open navigation' }).click()
}

test('sign-in preserves a GitHub link, survives reload, recovers and revokes the session', async ({
  page,
}, info) => {
  let app: ReturnType<typeof dashboard>
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => app.fetch(req) })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('No local address')
    const origin = 'http://localhost:' + address.port
    const key = randomBytes(32).toString('hex')
    const hostile = '<img src=x onerror=alert(1)>'
    const item: Application = {
      name: 'notes',
      repo: 'example/notes',
      branch: 'main',
      package: 'default',
      executable: 'notes',
      unit: 'notes.service',
      port: null,
      domain: null,
      healthCheck: null,
      healthTimeout: 30,
      target: 'test',
      paused: false,
      reporting: 1,
      stats: { active: false },
      history: [
        {
          id: 'test-id',
          message: 'First push',
          status: 'failed',
          sha: 'd'.repeat(40),
          start: Date.now(),
          trigger: 'webhook',
          steps: [],
          log: [],
        },
      ],
    }
    let offline = false
    let accept = false
    const apps = [item]
    const client = (async (q: Query) => {
      if (offline) throw Error('Controller disconnected')
      if (q.op === 'logs') return { cursor: 'end', lines: q.cursor ? [] : [hostile] }
      if (q.op === 'deploy' && accept) item.pending = 'deploy'
      else if (q.op !== 'list') throw Error('Another request is in progress')
      item.history[0].log = q.op === 'list' && q.log === 'test-id' ? [hostile] : []
      return { host: 'sandbox', version: 1, apps }
    }) as Client
    app = dashboard(client, origin, key, 'dist')
    await page.goto(origin + '/#/apps/notes/test-id')
    const input = page.getByLabel('Operator access key')
    const signIn = async (password: string) => {
      await input.fill(password)
      await page.getByRole('button', { name: 'Sign in' }).click()
    }
    await expect(input).toBeFocused()
    await screenshot(page, info, 'entry')
    await signIn('incorrect')
    await expect(page.getByRole('alert')).toContainText('Incorrect access key')
    await expect(input).toHaveValue('')
    await signIn(key)
    const output = page.locator('.console')
    await expect(output).toHaveText(hostile)
    await expect(page.locator('img')).toHaveCount(0)
    await page.reload()
    await expect(output).toHaveText(hostile)
    await expect(page.getByText(/Awaiting first verified release/)).toBeVisible()
    await page.getByRole('button', { name: 'Actions for notes' }).click()
    await expect(page.getByText('No previous verified release')).toBeVisible()
    await expect(page.getByText('No verified release', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Redeploy' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Redeploy' }).click()
    await expect(page.getByRole('status')).toContainText('Another request is in progress')
    accept = true
    await page.getByRole('button', { name: 'Redeploy' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Redeploy' }).click()
    await expect(page.getByRole('status')).toContainText('Redeploy requested')
    await expect(page.locator('.subject')).toContainText('Failed')
    delete item.pending
    item.syncError = 'Cannot read branch tip'
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(page.getByRole('status')).toContainText(item.syncError)
    await page.getByRole('link', { name: 'Service logs', exact: true }).last().click()
    await expect(output).toHaveText(hostile)
    await page.goto(origin + '/#/apps/notes/expired')
    await expect(page.getByText('Deployment unavailable')).toBeVisible()
    offline = true
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(page.getByRole('alert')).toContainText('Controller disconnected')
    offline = false
    await page.getByRole('button', { name: 'Retry now' }).click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.context().clearCookies()
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(page.getByRole('alert')).toContainText('Session expired')
    apps.pop()
    await signIn(key)
    await page.goto(origin + '/#/')
    await expect(page.getByText('No applications')).toBeVisible()
    await menu(page)
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(input).toBeVisible()
    await page.reload()
    await expect(input).toBeVisible()
    expect(
      await page.evaluate(
        async () =>
          (
            await fetch('/api/v1', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ op: 'list' }),
            })
          ).status,
      ),
    ).toBe(401)
  } finally {
    server.close()
  }
})

test('compare services, filter, switch themes and jump by keyboard', async ({ page }, info) => {
  await page.goto('/')
  await expect(page.locator('article')).toHaveCount(6)
  await menu(page)
  if (info.project.name === 'mobile') {
    await page.getByRole('button', { name: 'Toggle sidebar' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await screenshot(page, info, 'applications')
  if (info.project.name === 'desktop') {
    const size = page.viewportSize()!
    await page.setViewportSize({ width: 820, height: size.height })
    const atlas = page.locator('article[data-key="atlas"]')
    await expect(atlas.locator('.current code')).toBeVisible()
    await expect(atlas.getByRole('link', { name: /Failed/ })).toBeVisible()
    await screenshot(page, info, 'tablet')
    await page.setViewportSize(size)
  }
  await page.getByLabel('Activity range').selectOption('14')
  await expect(page.locator('.column')).toHaveCount(14)
  await page.locator('.column').first().focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.column').nth(1)).toBeFocused()
  await page.getByLabel('Activity range').selectOption('7')
  await expect(page.locator('.column')).toHaveCount(7)
  await page.getByRole('button', { name: 'Filter' }).click()
  await page.locator('#deployment').selectOption('failed')
  await expect(page.locator('article')).toHaveCount(1)
  await page.locator('#service').selectOption('inactive')
  await expect(page.getByText('No matching applications')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await page.getByRole('button', { name: 'Use dark mode' }).click()
  await page.getByLabel('Activity range').selectOption('30')
  await screenshot(page, info, 'applications-dark')
  await page.getByRole('button', { name: 'Grid view' }).click()
  await page.reload()
  await expect(page.locator('.cards .app')).toHaveCount(6)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await screenshot(page, info, 'grid')
  await page.keyboard.press('/')
  const quick = page.getByRole('searchbox')
  await quick.fill('grove/garden')
  await expect(page.locator('#results a')).toHaveCount(1)
  await quick.fill('example.org')
  await quick.press('ArrowDown')
  await quick.press('Enter')
  await expect(page).toHaveURL(/#\/apps\/garden$/)
  await expect(page.getByRole('heading', { name: 'Releases' })).toBeVisible()
  await expect(page.getByText('Blue-green · green serving')).toBeVisible()
  await screenshot(page, info, 'overview')
  await page.getByRole('link', { name: /garden · Deployed/ }).click()
  await expect(page.locator('.stages > div > span')).toHaveText([
    'Fetch repository',
    'Build Nix package',
    'Start candidate',
    'Check health',
    'Switch traffic',
    'Drain previous release',
  ])
  await screenshot(page, info, 'blue-green')
  await page.getByRole('link', { name: 'Deployments', exact: true }).last().click()
  await page.getByRole('searchbox', { name: 'Search deployments' }).fill('winter')
  await expect(page.locator('a.attempt')).toHaveCount(1)
  await page.goto('/#/deployments')
  await page.getByRole('searchbox').fill('b719e24')
  await expect(page.locator('a.attempt')).toHaveCount(1)
  await page.locator('a.attempt').click()
  await expect(page.getByRole('heading', { name: 'Update map tile renderer' })).toBeVisible()
})
test('investigate a failed push, confirm retry and follow verification', async ({ page }, info) => {
  await page.clock.install()
  await page.goto('/')
  const atlas = page.locator('article[data-key="atlas"]')
  await expect(atlas).toContainText('Running')
  const current = await atlas.locator('code').textContent()
  await atlas.getByRole('link', { name: /Failed/ }).click()
  await expect(page.locator('.verified')).toContainText(current!)
  await expect(page.locator('.console')).toContainText('missing attribute tileServer')
  await screenshot(page, info, 'failed')
  await page.getByRole('searchbox').fill('tileServer')
  await expect(page.locator('.console > div')).toHaveCount(1)
  await page.getByRole('button', { name: 'Redeploy' }).click()
  await expect(page.getByRole('dialog')).toContainText('Redeploy atlas?')
  await page.getByRole('dialog').getByRole('button', { name: 'Redeploy' }).click()
  await expect(page.locator('.subject')).toContainText('Building')
  await expect(page.locator('.verified')).toContainText(current!)
  await page.getByRole('button', { name: 'Actions for atlas' }).click()
  await expect(page.getByRole('dialog').getByRole('button', { name: /Restart/ })).toBeDisabled()
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Pause' }).click()
  await expect(page.locator('.warning')).toContainText('Automatic deployments paused')
  await page.clock.fastForward(23000)
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.locator('.subject')).toContainText('Deployed')
  await expect(page.locator('.verified')).toContainText('b719e24')
  await expect(page.locator('.warning')).toContainText('Automatic deployments paused')
})

test('read and search the service tail independently, preserve focus during polling', async ({
  page,
}, info) => {
  await page.clock.install()
  await page.goto('/#/logs')
  await page.getByLabel('Log source').selectOption('atlas')
  await expect(page).toHaveURL(/#\/logs\/atlas$/)
  const lines = page.locator('.console>div')
  await expect(lines.first()).toBeVisible()
  await page.getByRole('button', { name: 'Pause scrolling' }).click()
  const count = await lines.count()
  await page.getByRole('searchbox').focus()
  await page.clock.fastForward(6000)
  await expect.poll(() => lines.count()).toBeGreaterThan(count)
  await expect(page.getByRole('searchbox')).toBeFocused()
  await page.getByRole('searchbox').fill('health')
  await expect(page.locator('.console')).not.toContainText('/api/entries')
  await page.getByRole('button', { name: 'Resume following' }).click()
  await screenshot(page, info, 'logs')
})

test('rollback, resume and restart preserve a held tip', async ({ page }) => {
  await page.clock.install()
  await page.goto('/#/apps/archive')
  const previous = await page.locator('.releases>div').nth(1).locator('code').innerText()
  async function choose(name: string) {
    await page.getByRole('button', { name: 'Actions for archive' }).click()
    await page.getByRole('dialog').getByRole('button', { name, exact: true }).click()
    await expect(page.getByRole('dialog')).toContainText(name + ' archive?')
  }
  const confirm = (name: string) =>
    page.getByRole('dialog').getByRole('button', { name, exact: true }).click()
  async function finish(outcome: string) {
    await expect(page.locator('.subject')).toContainText('Activating')
    await page.clock.fastForward(23000)
    await page.keyboard.press('r')
    await expect(page.locator('.subject')).toContainText(outcome)
    await expect(page.locator('.verified')).toContainText(previous)
    await expect(page.locator('.warning')).toContainText('Rollback hold')
    await expect(page.locator('.console')).toContainText('No build output')
  }
  await choose('Roll back')
  await expect(page.getByRole('dialog')).toContainText('Application data stays changed')
  await confirm('Roll back')
  await finish('Rolled back')
  await expect(page.locator('.warning')).toContainText('Automatic deployments paused')
  await choose('Resume')
  await confirm('Resume')
  await expect(page.locator('.warning')).not.toContainText('paused')
  await choose('Restart')
  await confirm('Restart')
  await finish('Restarted')
})

test.describe('Loopback HTTPS', () => {
  test.use({ ignoreHTTPSErrors: true })
  test('GitHub sign-in requires 2FA, preserves the route and signs out without a key fallback', async ({
    page,
  }, info) => {
    // Generate a disposable loopback certificate in memory for this browser test only.
    const { status, stdout: pem } = spawnSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-days',
      '1',
      '-keyout',
      '-',
      '-out',
      '-',
    ])
    if (status !== 0) throw Error('Could not generate a loopback certificate')
    let app: ReturnType<typeof dashboard>
    const server = serve({
      hostname: '127.0.0.1',
      port: 0,
      createServer,
      serverOptions: { key: pem, cert: pem },
      fetch: (req) => app.fetch(req),
    })
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('No address')
      const origin = 'https://127.0.0.1:' + address.port
      let enabled = false
      app = dashboard(
        (async () => ({ version: 1, host: 'sandbox', apps: [] })) as Client,
        origin,
        { clientId: 'example', clientSecret: 'synthetic', allowedUserIds: [123] },
        'dist',
        async (url, opts) => {
          if (url === 'https://github.com/login/oauth/access_token')
            return Response.json({ access_token: 'synthetic' })
          if (url === 'https://api.github.com/user')
            return Response.json({ id: 123, two_factor_authentication: enabled })
          if (opts?.method === 'DELETE') return new Response(null, { status: 204 })
          throw Error('Unexpected provider request')
        },
      )
      await page.route('https://github.com/**', async (route) => {
        const url = new URL(route.request().url())
        const redirect = url.searchParams.get('redirect_uri')
        expect(redirect).toBe(origin + '/auth/github/callback')
        const target = redirect + '?code=demo&state=' + url.searchParams.get('state')
        await route.fulfill({
          contentType: 'text/html',
          body: '<a href="' + target + '">Authorize</a>',
        })
      })
      const entry = origin + '/#/deployments'
      await page.goto(entry)
      const button = page.getByRole('button', { name: 'Continue with GitHub' })
      await expect(button).toBeFocused()
      await expect(page.locator('input')).toHaveCount(0)
      await screenshot(page, info, 'github')
      await page.keyboard.press('Enter')
      await page.getByText('Authorize').click()
      await expect(page.getByRole('alert')).toContainText('approved GitHub account')
      await expect(page).toHaveURL(entry)
      enabled = true
      await button.click()
      await page.getByText('Authorize').click()
      await expect(page).toHaveURL(entry)
      await expect(page.locator('main')).toBeVisible()
      await menu(page)
      await page.getByRole('button', { name: 'Sign out' }).click()
      await expect(button).toBeVisible()
      await page.reload()
      await expect(button).toBeVisible()
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
      await expect(page.locator('.auth .brand')).toHaveCSS('color', 'rgb(238, 241, 238)')
      await expect(button).toHaveCSS('background-color', 'rgb(173, 212, 185)')
      await screenshot(page, info, 'github-dark')
    } finally {
      server.close()
    }
  })
})
