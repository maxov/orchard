import { duration, labels, short, type Application, type Deployment } from '../src/model.ts'
import { html } from './html.ts'
import { brand, icon, mark, type Icon } from './icons.ts'
import {
  activity,
  recovering,
  matches,
  matchesAttempt,
  outcomes,
  selected,
  status,
  triggers,
  ui,
  visible,
} from './state.ts'

export const path = (a: Application, d?: Deployment) => '#/apps/' + a.name + (d ? '/' + d.id : '')
export const button = (cmd: string, label: string, glyph: Icon) =>
  html`<button class="square" data-cmd="${cmd}" title="${label}" aria-label="${label}">
    ${icon(glyph, 17)}
  </button>`
export function search(id: string, placeholder: string, value = '') {
  return html`<label class="search"
    >${icon('search')}<input
      type="search"
      id="${id}"
      placeholder="${placeholder}"
      aria-label="${placeholder}"
      autocomplete="off"
      value="${value}"
  /></label>`
}
function empty(title: string, body: string) {
  return html`<div class="empty">
    <h2>${title}</h2>
    ${body}
  </div>`
}
function age(time: number) {
  const sec = Math.max(0, Math.floor((Date.now() - time) / 1000))
  return sec < 60
    ? 'Just now'
    : sec < 3600
      ? Math.floor(sec / 60) + 'm ago'
      : sec < 86400
        ? Math.floor(sec / 3600) + 'h ago'
        : Math.floor(sec / 86400) + 'd ago'
}
function when(time: number) {
  return html`<time title="${new Date(time).toLocaleString()}">${age(time)}</time>`
}
const repo = (a: Application) => (a.repo.startsWith('file:') ? '' : 'https://github.com/' + a.repo)
function external(url: string, text: string) {
  return url
    ? html`<a class="external" href="${url}" target="_blank" rel="noopener noreferrer"
        >${text}${icon('external', 13)}</a
      >`
    : html`${text}`
}
function domain(a: Application) {
  return a.domain
    ? external('https://' + a.domain, a.domain)
    : html`${a.port ? 'Port ' + a.port : 'Background worker'}`
}
function commit(a: Application, sha?: string) {
  if (!sha) return html`—`
  const label = html`${icon('commit')}<code>${short(sha)}</code>`
  return repo(a)
    ? html`<a
        class="commit"
        href="${repo(a)}/commit/${sha}"
        title="${sha}"
        target="_blank"
        rel="noopener noreferrer"
        >${label}</a
      >`
    : html`<span class="commit" title="${sha}">${label}</span>`
}
function health(a: Application) {
  return html`<span class="health"
    ><i class="dot ${a.stats.active ? '' : 'off'}"></i
    >${a.stats.active ? 'Running' : 'Inactive'}</span
  >`
}
function metrics(a: Application) {
  const { cpu, memory } = a.stats
  return html`<span class="cpu">${cpu == null ? '—' : cpu.toFixed(1) + '%'}</span
    ><span class="memory">${memory == null ? '—' : Math.round(memory / 1048576) + ' MB'}</span>`
}
function outcome(d: Deployment) {
  return html`<span class="outcome ${d.status}">${icon(d.status, 16)}${status(d)}</span>`
}
function latest(a: Application) {
  const d = a.history[0]
  if (!d) return html`<span class="latest muted">${a.pending ? 'Pending' : 'No deployments'}</span>`
  return html`<a
    href="${path(a, d)}"
    class="latest"
    aria-label="${a.name} · ${status(d)} · ${d.message}"
  >
    <span class="line">${outcome(d)}<span class="sep">·</span>${when(d.start)}</span>
    <span class="sub clip">${d.message || short(d.sha)}</span>
  </a>`
}

export function navigation() {
  const p = ui.page
  const nav = (url: string, label: string, glyph: Icon, current: boolean) =>
    html`<a
      href="${url}"
      aria-current="${current ? 'page' : 'false'}"
      class="nav ${current ? 'active' : ''}"
      >${icon(glyph, 17)}${label}</a
    >`
  return html`<div class="brand-row">${brand}${button('collapse', 'Toggle sidebar', 'panel')}</div>
    <button data-cmd="jump" class="jump">${icon('search')}Search<kbd>/</kbd></button>
    <nav>
      ${nav('#/', 'Applications', 'apps', !p.section)}${nav('#/deployments', 'Deployments', 'layers', p.section === 'deployments')}${nav('#/logs', 'Service logs', 'terminal', p.section === 'logs')}
    </nav>
    <div class="quick">
      ${
        ui.data?.apps.length
          ? html`<h3>Quick access</h3>
              ${ui.data.apps.map((a) => html`<a href="${path(a)}" data-key="${a.name}" class="nav ${p.app && p.name === a.name ? 'active' : ''}">${mark(a.name, 18)}${a.name}</a>`)}`
          : ''
      }
    </div>
    <div class="tools">
      <button class="nav" data-cmd="keys">${icon('keyboard', 17)}Keyboard shortcuts</button
      ><button class="nav" data-cmd="logout">${icon('logout', 17)}Sign out</button>
    </div>`
}
export function dashboard() {
  const p = ui.page,
    a = selected(),
    data = ui.data!
  const title =
    p.section === 'logs'
      ? 'Service logs'
      : p.section === 'deployments'
        ? 'Deployments'
        : 'Applications'
  const dark = document.documentElement.dataset.theme === 'dark'
  const content = p.app
    ? a
      ? detail(a)
      : empty('Application unavailable', 'This application is no longer configured.')
    : p.history
      ? history(data.apps)
      : p.logs
        ? serviceLogs(a)
        : applications(data.apps)
  return html`<aside>${navigation()}</aside>
    <div class="workspace">
      <header>
        <div class="line crumbs">
          <span class="expand">${button('collapse', 'Open navigation', 'panel')}</span
          >${icon('server', 16)}<span class="clip" title="${data.host}">${data.host}</span
          ><span class="slash">/</span><a href="${p.app ? '#/' : '#/' + p.section}">${title}</a>
          ${p.app && a && html`<span class="slash">/</span><a class="clip" href="${path(a)}">${a.name}</a>`}
        </div>
        <div class="line utilities">
          <span class="find">${button('jump', 'Quick search', 'search')}</span
          ><span class="fresh" title="Last updated ${new Date(ui.last).toLocaleTimeString()}"
            ><i class="dot ${ui.error ? 'off' : ''}"></i>${ui.error ? 'Offline' : 'Live'}</span
          >${button('refresh', 'Refresh', 'refresh')}<span class="divider"></span
          >${button('theme', dark ? 'Use light mode' : 'Use dark mode', dark ? 'sun' : 'moon')}
        </div>
      </header>
      <main tabindex="-1">
        <div>
          ${ui.error && html`<div class="warning" role="alert">${ui.error} · Last updated ${when(ui.last)}. Retrying… <button data-cmd="refresh">Retry now</button></div>`}
        </div>
        <section data-key="${location.hash}">${content}</section>
      </main>
    </div>`
}

function activityChart(apps: Application[]) {
  const { series, totals, partial } = activity(apps, ui.days)
  const step = Math.max(1, Math.ceil(Math.max(...series.map((d) => d.total)) / 4))
  const keys = Object.keys(totals) as Deployment['status'][]
  const legend = { ...outcomes, success: 'Successful' }
  const format = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
  return html`<section class="activity">
    <div class="row">
      <h2>Deployment activity</h2>
      <label class="select"
        >${icon('calendar', 15)}Last ${ui.days} days${icon('down', 14)}
        <select id="days" aria-label="Activity range">
          ${[7, 14, 30].map((n) => html`<option value="${n}" ${ui.days === n ? 'selected' : ''}>Last ${n} days</option>`)}
        </select></label
      >
    </div>
    <div class="legend">
      ${keys.filter((k) => totals[k] || k === 'success' || k === 'failed').map((k) => html`<span><i class="swatch ${k}"></i>${legend[k]} <b>${totals[k]}</b></span>`)}
    </div>
    <div class="chart" data-days="${ui.days}" aria-label="Daily deployment outcomes">
      ${[0, 1, 2, 3, 4].map((i) => html`<div class="guide" style="bottom:${i * 25}%"><span>${step * i}</span></div>`)}
      ${series.map(({ date, counts, total }, i) => {
        const day = format.format(date)
        const show =
          ui.days === 7 ||
          i === ui.days - 1 ||
          (i % (ui.days === 30 ? 5 : 2) === 0 && i < ui.days - 2)
        const text =
          keys
            .filter((k) => counts[k])
            .map((k) => legend[k] + ' ' + counts[k])
            .join(' · ') || 'No deployments'
        return html`<div
          class="column"
          tabindex="${i === 0 ? '0' : '-1'}"
          role="img"
          aria-label="${day} · ${text}"
        >
          <div class="bar" style="height:${(total * 25) / step}%">
            ${keys.map((k) => (counts[k] ? html`<span class="${k}" style="flex:${counts[k]}"></span>` : ''))}
          </div>
          ${show && html`<span class="date">${day}</span>`}
          <span class="tip" style="--pos:${(i / (series.length - 1)) * 100}%"
            ><b>${day}</b>${text}</span
          >
        </div>`
      })}
    </div>
    ${partial && html`<p class="sub">Partial totals · Only the last 50 attempts per application are retained.</p>`}
  </section>`
}
function actionMenu(a: Application) {
  return html`<button
    class="square"
    aria-label="Actions for ${a.name}"
    title="Actions for ${a.name}"
    data-cmd="actions"
    data-app="${a.name}"
  >
    ${icon('more', 18)}
  </button>`
}
function appRow(a: Application) {
  const alerts = [
    a.hold && 'Rollback hold',
    recovering(a) && 'Recovering',
    a.syncError && 'Sync error',
    a.reporting > 0 && 'Pending GitHub reports · ' + a.reporting,
    a.pending && 'Pending',
  ]
    .filter(Boolean)
    .join(' · ')
  return html`<article data-key="${a.name}" class="app item" data-link="${path(a)}">
    <div class="identity">
      ${mark(a.name, 21)}
      <div>
        <div class="line">
          <a class="name clip" href="${path(a)}">${a.name}</a>
          ${a.paused && html`<span class="paused" title="Automatic deployments paused" role="img" aria-label="Automatic deployments paused">${icon('pause', 14)}</span>`}
        </div>
        <div class="sub clip">${domain(a)}</div>
      </div>
    </div>
    ${health(a)}
    <div class="current">
      ${a.current ? commit(a, a.current.sha) : 'No release'}
      <div class="sub clip" title="${a.branch}">${icon('branch', 13)}${a.branch}</div>
    </div>
    ${latest(a)} ${metrics(a)}${actionMenu(a)}
    ${ui.grid && html`<div class="meta clip">${external(repo(a), a.repo)} · ${a.target}</div>`}
    ${alerts && html`<div class="alerts">${alerts}</div>`}
  </article>`
}
function applications(apps: Application[]) {
  const shown = apps.filter(visible)
  const { service, deployment, search } = ui.filters
  const active = [service, deployment, search].filter(Boolean).length
  return html`<div class="row title">
      <h1>Applications <span class="count">${shown.length}</span></h1>
      <div class="line">
        <button class="btn" data-cmd="filter">
          ${icon('filter', 17)}Filter${active ? ' · ' + active : ''}
        </button>
        <div class="switch">
          <button
            data-cmd="list"
            aria-label="List view"
            title="List view"
            aria-pressed="${String(!ui.grid)}"
          >
            ${icon('list', 17)}</button
          ><button
            data-cmd="grid"
            aria-label="Grid view"
            title="Grid view"
            aria-pressed="${String(ui.grid)}"
          >
            ${icon('apps', 16)}
          </button>
        </div>
      </div>
    </div>
    ${active > 0 && html`<button class="btn reset" data-cmd="clear">Clear filters ${icon('close', 14)}</button>`}
    ${
      shown.length
        ? html`<div class="${ui.grid ? 'cards' : 'table'}">
              ${!ui.grid && html`<div class="app headings"><span>Application</span><span>Service</span><span>Current release</span><span>Latest deployment</span><span class="cpu">CPU</span><span class="memory">Memory</span></div>`}
              ${shown.map(appRow)}
            </div>
            ${activityChart(shown)}`
        : apps.length
          ? empty('No matching applications', 'Adjust your filters to see more applications.')
          : empty('No applications', 'Declare applications in services.orchard.apps on this host.')
    }`
}

function elapsed(d: Deployment) {
  return duration(Math.max(0, (d.end ?? Date.now()) - d.start))
}

export function selectOptions(options: Record<string, string>, value: string) {
  return Object.entries(options).map(
    ([id, label]) =>
      html`<option value="${id}" ${id === value ? 'selected' : ''}>${label}</option>`,
  )
}

function history(apps: Application[]) {
  const f = ui.filters
  const rows = apps
    .flatMap((a) =>
      a.history
        .filter(
          (d) => (!f.deployment || d.status === f.deployment) && matchesAttempt(a, d, f.search),
        )
        .map((d) => ({ a, d })),
    )
    .sort((x, y) => y.d.start - x.d.start)
  return html`${!ui.page.app && html`<div class="title"><h1>Deployments</h1></div>`}
    <div class="row history-tools">
      ${search('search', 'Search deployments', f.search)}
      <select id="deployment" aria-label="Deployment state">
        ${selectOptions({ '': 'All outcomes', ...outcomes, success: 'Successful' }, f.deployment)}
      </select>
    </div>
    ${apps.some((a) => a.history.length >= 50) && html`<p class="sub">Results include up to 50 attempts per application.</p>`}
    ${
      rows.length
        ? html`<div class="table">
              <div class="attempt headings">
                <span>Application</span><span>Outcome</span><span>Commit</span><span>Trigger</span
                ><span>Duration</span><span>Started</span>
              </div>
              ${rows.slice(0, f.limit).map(
                ({ a, d }) =>
                  html`<a class="attempt item" data-key="${d.id}" href="${path(a, d)}">
                    <span class="line">${mark(a.name, 18)}<b class="clip">${a.name}</b></span
                    >${outcome(d)}
                    <div>
                      <div class="clip">${d.message || '—'}</div>
                      <code class="sub">${short(d.sha)}</code>
                    </div>
                    <span>${triggers[d.trigger]}</span><span>${elapsed(d)}</span>${when(d.start)}
                  </a>`,
              )}
            </div>
            ${rows.length > f.limit && html`<button data-cmd="more" class="btn more">Show more</button>`}`
        : empty(
            'No deployments found',
            f.search || f.deployment
              ? 'Try a different search or outcome.'
              : 'No deployment attempts have been recorded.',
          )
    }`
}
function serviceLogs(a?: Application) {
  if (!a)
    return empty(
      'No application available',
      'Select a configured application to follow its service.',
    )
  return html`<div class="row title log-title">
      ${!ui.page.app && html`<h1>Service logs</h1>`}
      <select id="app" aria-label="Log source">
        ${selectOptions(Object.fromEntries(ui.data!.apps.map((x) => [x.name, x.name])), a.name)}
      </select>
      <code class="clip muted">${a.unit}</code>
    </div>
    <div>
      ${ui.stream.error && html`<p role="alert" class="warning">${ui.stream.error} · Retrying…</p>`}
    </div>
    ${output(ui.stream.lines, true)}`
}
function output(lines: string[], service = false) {
  const filtered = lines.filter((line) => matches(line, ui.filters.output))
  return html`<div class="output" data-key="output">
      <div class="row">
        ${search('output', 'Search ' + (service ? 'service logs' : 'build output'), ui.filters.output)}
        <button class="btn" data-cmd="follow">
          ${icon(ui.follow ? 'pause' : 'resume', 14)}${ui.follow ? 'Pause scrolling' : 'Resume following'}
        </button>
      </div>
      <div
        class="console ${service ? 'runtime' : ''}"
        tabindex="0"
        aria-label="${service ? 'Service logs' : 'Build output'}"
      >
        ${filtered.length ? filtered.map((line) => html`<div class="${/(^|\s)error:/i.test(line) ? 'failed' : ''}">${line || ' '}</div>`) : html`<span class="muted">${lines.length ? 'No matching lines' : service ? 'Waiting for service logs…' : 'No build output'}</span>`}
      </div>
    </div>
    <p class="sub">
      ${service ? 'Recent journal entries · Up to 500 lines · High-volume bursts can skip lines.' : 'Last 200 build lines'}
    </p>`
}

function detail(a: Application) {
  const { tab, attempt } = ui.page
  const d = a.history.find((d) => d.id === attempt)
  const tabLink = (key: string, title: string) =>
    html`<a
      class="${(attempt ? 'deployments' : tab) === key ? 'chosen' : ''}"
      aria-current="${(attempt ? 'deployments' : tab) === key ? 'page' : 'false'}"
      href="${path(a)}${key ? '/' + key : ''}"
      >${title}</a
    >`
  const notices = [
    !a.current && 'Awaiting first verified release',
    a.paused && 'Automatic deployments paused',
    a.hold && 'Rollback hold · ' + short(a.hold),
    recovering(a) && 'Recovery in progress',
    a.projecting &&
      (a.history[0]?.steps.at(-1)?.stage === 'drain'
        ? 'Draining previous release'
        : 'Publishing verified release'),
    a.syncError && 'Sync error · ' + a.syncError,
    a.reporting > 0 && 'Pending GitHub reports · ' + a.reporting,
    a.pending && 'Pending · ' + triggers[a.pending],
  ]
    .filter(Boolean)
    .join('  /  ')
  return html`<div class="row title">
      <div class="line">
        ${mark(a.name, 26)}
        <h1 class="clip">${a.name}</h1>
        ${health(a)}
      </div>
      <div class="line">
        <button data-app="${a.name}" data-cmd="deploy" class="btn primary">
          ${icon('restart', 15)}Redeploy</button
        >${actionMenu(a)}
      </div>
    </div>
    <div class="details">
      ${domain(a)}<span>${external(repo(a), a.repo)}</span
      ><span>${icon('branch', 14)}${a.branch}</span><span>${a.target}</span>
    </div>
    <nav class="tabs">
      ${tabLink('', 'Overview')}${tabLink('deployments', 'Deployments')}${tabLink('logs', 'Service logs')}
    </nav>
    <div>${notices && html`<div class="warning">${notices}</div>`}</div>
    ${attempt ? (d ? inspection(a, d) : empty('Deployment unavailable', 'This link may have expired. Orchard keeps the latest 50 attempts per application.')) : tab === 'deployments' ? history([a]) : tab === 'logs' ? serviceLogs(a) : overview(a)}`
}
function overview(a: Application) {
  return html`<div class="row">
      <h2>Latest deployment</h2>
      <a class="line muted" href="${path(a)}/deployments">View history ${icon('arrow', 14)}</a>
    </div>
    <div class="latest-box">${latest(a)}${a.history[0] && commit(a, a.history[0].sha)}</div>
    <h2>Releases</h2>
    <div class="releases">
      ${(['current', 'previous'] as const).map((key) => html`<div><b>${key === 'current' ? 'Current verified' : 'Previous verified'}</b>${commit(a, a[key]?.sha)}<span class="clip muted">${a[key]?.message}</span>${a[key] && when(a[key].at)}</div>`)}
      <div><b>Upstream</b>${commit(a, a.upstream)}<span class="clip muted">${a.branch}</span></div>
    </div>
    <div class="row">
      <h2>Service</h2>
      <a class="line muted" href="${path(a)}/logs">Service logs ${icon('arrow', 14)}</a>
    </div>
    <div class="details service">
      <code>${a.unit}</code><span>CPU ${metrics(a)}</span
      ><span>Health check · ${a.healthCheck || 'Process'}</span>
      ${a.deploymentStrategy === 'blue-green' && html`<span>Blue-green · ${a.slot ? a.slot + ' serving' : 'Awaiting release'}</span>`}
    </div>
    ${activityChart([a])}`
}
function inspection(a: Application, d: Deployment) {
  return html`<div class="line subject">
      ${outcome(d)}
      <h2>${d.message || triggers[d.trigger]}</h2>
    </div>
    <div class="details">
      ${commit(a, d.sha)}<span>${triggers[d.trigger]}</span
      ><span>${new Date(d.start).toLocaleString()}</span>
      <span title="${d.end ? 'Finished ' + new Date(d.end).toLocaleString() : 'In progress'}"
        >${icon('clock', 14)}${elapsed(d)}</span
      >
      ${d.githubId && repo(a) ? external(repo(a) + '/deployments/' + a.target + '/' + d.githubId, 'GitHub deployment') : ''}
    </div>
    <div class="line verified">
      Current verified release ${a.current ? commit(a, a.current.sha) : 'None'}
    </div>
    <div>${d.error && html`<div class="warning failed">${d.error}</div>`}</div>
    <h2>Stages</h2>
    <div class="stages">
      ${
        d.steps.length
          ? d.steps.map(
              (s) =>
                html`<div>
                  ${icon(s.error ? 'failed' : s.end ? 'success' : 'running', 17)}<span
                    >${labels[s.stage]}</span
                  ><time title="${new Date(s.start).toLocaleString()}"
                    >${duration(Math.max(0, (s.end ?? Date.now()) - s.start))}</time
                  >
                  ${s.error && s.error !== d.error && html`<span class="failed">${s.error}</span>`}
                </div>`,
            )
          : 'No stages recorded'
      }
    </div>
    <h2>Build output</h2>
    ${ui.loadedLog === d.id ? output(d.log) : html`<p class="muted">Loading build output…</p>`}`
}
