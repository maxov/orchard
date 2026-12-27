import './style.css'
import {
  actions,
  short,
  type Application,
  type Action,
  type Client,
  type Query,
  type Snapshot,
} from '../src/model.ts'
import { html, render } from './html.ts'
import { brand, icon } from './icons.ts'
import { ui, filters, preference, route, selected, unavailable, verbs } from './state.ts'
import { dashboard, navigation, path } from './views.ts'
import {
  actionsFor,
  confirmation,
  dialog,
  filter,
  jump,
  open,
  results,
  revision,
  shortcuts,
} from './dialogs.ts'

const root = document.getElementById('root')!
const notice = document.getElementById('notice')!
const mobile = matchMedia('(max-width: 800px)')
const dark = matchMedia('(prefers-color-scheme: dark)')
let theme = preference('theme')
function setTheme() {
  document.documentElement.dataset.theme = theme || (dark.matches ? 'dark' : 'light')
}
setTheme()
dark.addEventListener('change', () => {
  setTheme()
  draw()
})

const expired = new Error('Session expired. Sign in again.')
let github = false
function signInMessage() {
  const reason = new URLSearchParams(location.search).get('signin')
  if (!reason) return ''
  history.replaceState(null, '', '/' + location.hash)
  switch (reason) {
    case 'denied':
      return 'Access denied. Check that you chose an approved GitHub account and enabled 2FA.'
    case 'expired':
      return 'This sign-in link has expired. Try again.'
    case 'cancelled':
      return 'GitHub sign-in was cancelled.'
    default:
      return 'Could not verify your GitHub account. Try again.'
  }
}
async function post(url: string, body: object) {
  const response = await fetch('/api/' + url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  })
  const method = response.headers.get('X-Orchard-Auth')
  if (method) github = method === 'github'
  if (response.status === 401 && url !== 'login') throw expired
  if (!response.ok) throw Error((await response.text()).slice(0, 300) || 'Request failed')
  return response.json()
}
const client: Client = import.meta.env.DEV
  ? (await import('./fixture.ts')).demo
  : (q: Query) => post('v1', q)

let session = 0,
  request = 0,
  loggedOut = false,
  sending = false,
  reading = false,
  loading = false
let dismiss: number
function notify(message: string, persistent = false) {
  window.clearTimeout(dismiss)
  render(
    notice,
    html`<span>${message}</span
      ><button data-cmd="dismiss" aria-label="Dismiss">${icon('close')}</button>`,
  )
  if (!persistent) dismiss = window.setTimeout(() => notice.replaceChildren(), 6000)
}
function errorText(e: unknown) {
  return e instanceof Error ? e.message : 'Request failed'
}
function login(message = '') {
  loggedOut = true
  session++
  request++
  dialog.close()
  dialog.replaceChildren()
  notice.replaceChildren()
  tracking.clear()
  ui.data = undefined
  ui.follow = true
  ui.error = ''
  ui.filters = filters()
  ui.stream = { lines: [], cursor: undefined, error: '' }
  ui.loadedLog = ''
  document.title = 'Orchard'
  render(
    root,
    html`<div class="auth">
      <form id="login">
        ${brand}
        <h1>Sign in to Orchard</h1>
        ${
          github
            ? html`<p>Use an approved GitHub account with two‑factor authentication enabled.</p>`
            : !import.meta.env.DEV &&
              html`<label for="key">Operator access key</label
                ><input id="key" type="password" required autocomplete="off" />`
        }
        <button class="btn primary">
          ${github ? 'Continue with GitHub' : import.meta.env.DEV ? 'Open demo' : 'Sign in'}
          ${icon('arrow')}
        </button>
        <div role="alert">${message}</div>
      </form>
    </div>`,
  )
  root.querySelector<HTMLElement>('input, button')?.focus()
}
root.addEventListener('submit', async (e) => {
  e.preventDefault()
  const input = root.querySelector('input')
  const submit = root.querySelector('button')!
  if (submit.disabled) return
  submit.disabled = true
  try {
    if (github) {
      const { url } = await post('login', { provider: 'github', route: location.hash })
      if (new URL(url).origin !== 'https://github.com') throw Error('Unexpected sign-in address')
      location.assign(url)
      return
    }
    if (input) {
      const pending = post('login', { password: input.value })
      input.value = ''
      await pending
    }
    loggedOut = false
    await refresh()
  } catch (err) {
    login(errorText(err))
  }
})

function draw() {
  if (!ui.data) return
  render(root, dashboard())
  const box = root.querySelector('.console')
  if (box && ui.follow) box.scrollTop = box.scrollHeight
}
const tracking = new Map<string, { op: Action; before: string[]; id?: string; origin: string }>()
function observe(a: Application) {
  const task = tracking.get(a.name)
  if (!task) return
  const d = task.id
    ? a.history.find((d) => d.id === task.id)
    : a.history.findLast((d) => d.trigger === task.op && !task.before.includes(d.id))
  if (!d) {
    if (a.pending === task.op) return
    notify(
      a.name + ' · ' + (a.syncError || 'Unable to confirm outcome. Check deployment history.'),
      true,
    )
  } else {
    if (!task.id && location.hash === task.origin) {
      location.hash = path(a, d)
    }
    task.id = d.id
    if (d.status === 'running') return
    notify(
      a.name + ' · ' + (d.status === 'success' ? 'Verified ' + short(d.sha) : d.error || d.status),
      d.status !== 'success',
    )
  }
  tracking.delete(a.name)
}

function receive(data: Snapshot, log?: string) {
  if (data.version !== 1 || !Array.isArray(data.apps)) throw Error('Incompatible Orchard response')
  const lastSource = selected()?.name
  ui.data = data
  if (ui.page.logs && lastSource !== selected()?.name)
    ui.stream = { lines: [], cursor: undefined, error: '' }
  ui.last = Date.now()
  ui.error = ''
  ui.loadedLog = log || ''
  data.apps.forEach(observe)
  draw()
}
async function refresh(manual = false) {
  if (loggedOut || sending) return
  const id = ++request
  const log = ui.page.attempt
  loading = true
  if (manual) document.body.classList.add('refreshing')
  try {
    const data = await client({ op: 'list', log })
    if (id !== request) return
    receive(data, log)
    if (manual || ui.stream.cursor === undefined) void readLogs()
  } catch (e) {
    if (id !== request) return
    if (e === expired) return login(ui.data ? expired.message : signInMessage())
    ui.error = errorText(e)
    if (ui.data) draw()
    else
      render(
        root,
        html`<div class="auth">
          <div>
            ${brand}
            <p role="alert">${ui.error} · Retrying…</p>
            <button class="btn" data-cmd="refresh">Retry now</button>
          </div>
        </div>`,
      )
  } finally {
    if (id === request) loading = false
    if (manual) window.setTimeout(() => document.body.classList.remove('refreshing'), 500)
  }
}
async function readLogs() {
  const a = selected(),
    stream = ui.stream
  if (!a || !ui.page.logs || reading || loggedOut || document.hidden) return
  reading = true
  try {
    const result = await client({ op: 'logs', name: a.name, cursor: stream.cursor })
    if (stream !== ui.stream) return
    stream.lines = stream.lines.concat(result.lines).slice(-500)
    stream.cursor = result.cursor
    stream.error = ''
  } catch (e) {
    if (stream !== ui.stream) return
    if (e === expired) return login(expired.message)
    stream.error = errorText(e)
  } finally {
    reading = false
  }
  draw()
}
async function perform(a: Application, op: Action, expected?: string) {
  if (sending) return notify('Waiting for the previous request. Try again shortly.')
  const reason = unavailable(a, op)
  if (reason || revision(a, op) !== expected || ui.error)
    return notify(reason || 'Refresh and confirm the current state before continuing.', true)
  const token = session,
    origin = location.hash
  const before = a.history.map((d) => d.id)
  sending = true
  request++
  loading = false
  try {
    const data = await client({ op, name: a.name })
    if (session !== token) return
    if (op === 'pause' || op === 'resume') {
      const paused = data.apps.find((app) => app.name === a.name)?.paused
      notify(
        a.name +
          ' · ' +
          (paused === (op === 'pause')
            ? paused
              ? 'Automation paused'
              : 'Automation resumed'
            : 'Request accepted'),
      )
    } else {
      tracking.set(a.name, { op, before, origin })
      notify(a.name + ' · ' + verbs[op] + ' requested')
    }
    // Action responses omit full output. Keep an open reader intact
    // until the follow-up list includes its selected attempt again.
    const log = ui.loadedLog
    if (log) {
      const prior = selected()?.history.find((d) => d.id === log)
      const after = data.apps
        .find((app) => app.name === ui.page.name)
        ?.history.find((d) => d.id === log)
      if (prior && after) after.log = prior.log
    }
    receive(data, log)
  } catch (e) {
    if (session !== token) return
    if (e === expired) return login(expired.message)
    notify(a.name + ' · ' + errorText(e), true)
  } finally {
    sending = false
    void refresh()
  }
}
async function logout() {
  if (sending) return notify('Waiting for the previous request. Try again shortly.')
  sending = true
  request++
  loading = false
  try {
    if (!import.meta.env.DEV) await post('logout', {})
    login()
  } catch (e) {
    if (e === expired) login()
    else notify('Could not sign out · ' + errorText(e), true)
  } finally {
    sending = false
  }
}

function collapse() {
  if (dialog.open) return dialog.close()
  if (mobile.matches) {
    open(
      html`<h2 id="dialog-title" class="sr">Navigation</h2>
        ${navigation()}`,
      'drawer',
    )
  } else document.body.classList.toggle('collapsed')
}
function command(btn: HTMLElement) {
  const { cmd, app, action } = btn.dataset
  const a = ui.data?.apps.find((a) => a.name === app)
  if (cmd === 'collapse') return collapse()
  if (dialog.open) dialog.close()
  const op = actions.find((op) => op === cmd)
  if (a && op) return confirmation(a, op)
  switch (cmd) {
    case 'dismiss':
      notice.replaceChildren()
      break
    case 'refresh':
      void refresh(true)
      break
    case 'jump':
      jump()
      break
    case 'keys':
      shortcuts()
      break
    case 'logout':
      void logout()
      break
    case 'filter':
      filter(btn)
      break
    case 'actions':
      if (a) actionsFor(a, btn)
      break
    case 'confirm':
      if (a && actions.includes(action as Action))
        void perform(a, action as Action, btn.dataset.revision)
      break
    case 'theme':
      theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
      preference('theme', theme)
      setTheme()
      draw()
      break
    case 'grid':
    case 'list':
      preference('view', cmd)
      ui.grid = cmd === 'grid'
      draw()
      break
    case 'clear':
      ui.filters = filters()
      draw()
      break
    case 'more':
      ui.filters.limit += 50
      draw()
      break
    case 'follow':
      ui.follow = !ui.follow
      draw()
      break
  }
}
document.addEventListener('click', (event) => {
  const target = event.target as Element
  if (target === dialog) {
    const r = dialog.getBoundingClientRect()
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      dialog.close()
    return
  }
  const btn = target.closest<HTMLElement>('[data-cmd]')
  if (btn) return command(btn)
  const link = target.closest('a')
  if (link) {
    dialog.close()
    return
  }
  const row = target.closest<HTMLElement>('[data-link]')
  if (row && !window.getSelection()?.toString()) location.hash = row.dataset.link!
})
document.addEventListener('input', (event) => {
  const { id, value } = event.target as HTMLInputElement
  if (id === 'jump') return results(value)
  if (id === 'app') {
    location.hash = ui.page.app ? '#/apps/' + value + '/logs' : '#/logs/' + value
    return
  }
  if (id === 'days') ui.days = Number(value)
  else if (id === 'search' || id === 'service' || id === 'deployment' || id === 'output') {
    ui.filters[id] = value
    ui.filters.limit = 50
  } else return
  draw()
})
root.addEventListener(
  'scroll',
  (event) => {
    const box = event.target as HTMLElement
    if (
      box.classList?.contains('console') &&
      ui.follow &&
      box.scrollHeight - box.clientHeight - box.scrollTop > 6
    ) {
      ui.follow = false
      draw()
    }
  },
  true,
)

document.addEventListener('keydown', (e) => {
  if (!ui.data || e.altKey || e.isComposing) return
  const target = e.target as HTMLElement
  const delta =
    e.key === 'ArrowDown' || e.key === 'ArrowRight'
      ? 1
      : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
        ? -1
        : 0
  if (dialog.open) {
    if (dialog.classList.contains('filters') && e.key === 'Enter' && target.id === 'search') {
      dialog.close()
      return
    }
    if (target.id === 'jump') {
      const links = Array.from(dialog.querySelectorAll('a'))
      const current = dialog.querySelector<HTMLAnchorElement>('.highlight')
      if (!current) return
      if (e.key === 'Enter') current.click()
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        current.classList.remove('highlight')
        const next = links[(links.indexOf(current) + delta + links.length) % links.length]
        next.classList.add('highlight')
        next.scrollIntoView({ block: 'nearest' })
      }
    }
    if (dialog.classList.contains('menu') && delta) {
      e.preventDefault()
      const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:enabled,a'))
      items[(items.indexOf(target) + delta + items.length) % items.length]?.focus()
    }
    return
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    jump()
    return
  }
  if (e.metaKey || e.ctrlKey || target.matches('input,select,textarea')) return
  if (target.matches('.column') && delta) {
    e.preventDefault()
    const next = delta > 0 ? target.nextElementSibling : target.previousElementSibling
    if (next?.matches('.column')) (next as HTMLElement).focus()
    return
  }
  if (e.key === '/') {
    e.preventDefault()
    jump()
  }
  if (e.key === '?') shortcuts()
  if (e.key === '[') collapse()
  if (e.key === 'r') void refresh(true)
})
dialog.addEventListener('close', () => {
  if (!dialog.open) dialog.replaceChildren()
})
window.addEventListener('hashchange', () => {
  dialog.close()
  ui.page = route()
  ui.filters = filters()
  ui.follow = true
  ui.stream = { lines: [], cursor: undefined, error: '' }
  draw()
  root.querySelector('main')?.focus({ preventScroll: true })
  window.scrollTo(0, 0)
  void refresh()
})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh()
})
window.addEventListener('online', () => void refresh())
window.setInterval(() => {
  if (!document.hidden && !loading) void refresh()
}, 4000)
window.setInterval(() => void readLogs(), 2000)
void refresh()
