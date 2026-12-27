import { short, type Application, type Action } from '../src/model.ts'
import { html, render } from './html.ts'
import { icon, mark } from './icons.ts'
import { matchesApp, matchesAttempt, ui, status, verbs, unavailable, outcomes } from './state.ts'
import { path, search, selectOptions, button } from './views.ts'

export const dialog = document.querySelector('dialog')!
export function open(content: ReturnType<typeof html>, style = '', anchor?: HTMLElement) {
  if (dialog.open) dialog.close()
  dialog.replaceChildren()
  render(dialog, content)
  dialog.className = style
  dialog.removeAttribute('style')
  dialog.showModal()
  if (anchor) {
    const { right, bottom, top } = anchor.getBoundingClientRect()
    dialog.style.left = Math.max(10, right - dialog.offsetWidth) + 'px'
    dialog.style.top =
      Math.max(
        10,
        bottom + dialog.offsetHeight + 14 > innerHeight
          ? top - dialog.offsetHeight - 5
          : bottom + 5,
      ) + 'px'
  }
}
export function shortcuts() {
  open(
    html`<div class="row">
        <h2 id="dialog-title">Keyboard shortcuts</h2>
        ${button('close', 'Close', 'close')}
      </div>
      ${[
        ['Quick search', '/'],
        ['Search apps and deployments', '⌘ K / Ctrl K'],
        ['Navigate results or activity', '← ↑ ↓ →'],
        ['Open result', 'Enter'],
        ['Close dialog', 'Esc'],
        ['Refresh', 'R'],
        ['Toggle sidebar', '['],
        ['Keyboard shortcuts', '?'],
      ].map(([key, cmd]) => html`<div class="row shortcut">${key}<kbd>${cmd}</kbd></div>`)}`,
  )
}
export function jump() {
  open(
    html`<h2 class="sr" id="dialog-title">Quick search</h2>
      ${search('jump', 'Search apps and deployments…')}
      <div id="results"></div>`,
    'palette',
  )
  results('')
}
export function results(q: string) {
  const apps = ui.data!.apps
  const found = apps.filter((a) => matchesApp(a, q))
  const history = q
    ? apps
        .flatMap((a) => a.history.filter((d) => matchesAttempt(a, d, q)).map((d) => ({ a, d })))
        .sort((x, y) => y.d.start - x.d.start)
        .slice(0, 12)
    : []
  render(
    dialog.querySelector('#results')!,
    html`${
      found.length
        ? html`<h3>Applications</h3>
            ${found.map((a) => html`<a href="${path(a)}">${mark(a.name, 20)}<b>${a.name}</b><span class="clip muted">${a.domain || a.repo}</span></a>`)}`
        : ''
    }
    ${
      history.length
        ? html`<h3>Deployments</h3>
            ${history.map(({ a, d }) => html`<a href="${path(a, d)}">${icon(d.status)}${a.name}<code>${short(d.sha)}</code><span class="clip">${d.message || status(d)}</span></a>`)}`
        : ''
    }
    ${!found.length && !history.length && html`<p>No results</p>`}`,
  )
  dialog.querySelector('a')?.classList.add('highlight')
  dialog.querySelector('#results')!.scrollTop = 0
}
export function filter(anchor: HTMLElement) {
  const f = ui.filters
  open(
    html`<div class="row">
        <h2 id="dialog-title">Filter applications</h2>
        ${button('close', 'Close', 'close')}
      </div>
      ${search('search', 'Name, repository or domain', f.search)}
      <label
        >Service &amp; automation<select id="service">
          ${selectOptions({ '': 'All states', active: 'Running', inactive: 'Inactive', paused: 'Paused', hold: 'Rollback hold', first: 'No verified release', sync: 'Sync error', recovery: 'Recovering', reporting: 'Pending GitHub reports' }, f.service)}
        </select></label
      >
      <label
        >Latest deployment<select id="deployment">
          ${selectOptions({ '': 'All outcomes', ...outcomes, success: 'Successful' }, f.deployment)}
        </select></label
      >
      <div class="row">
        <button data-cmd="clear">Reset</button
        ><button class="btn primary" data-cmd="close">Done</button>
      </div>`,
    'popover filters',
    anchor,
  )
  dialog.querySelector('input')!.focus()
}
export function actionsFor(a: Application, anchor: HTMLElement) {
  const ops: Action[] = ['deploy', 'restart', 'rollback', a.paused ? 'resume' : 'pause']
  open(
    html`<h3 id="dialog-title">${a.name}</h3>
      ${ops.map((op) => {
        const reason = unavailable(a, op)
        return html`<button data-app="${a.name}" data-cmd="${op}" ${reason ? 'disabled' : ''}>
          ${icon(op)}<span>${verbs[op]}${reason && html`<small>${reason}</small>`}</span>
        </button>`
      })}
      <hr />
      <a href="${path(a)}/logs">${icon('terminal')}Service logs</a
      ><a href="${path(a)}">${icon('apps')}Open application</a>`,
    'popover menu',
    anchor,
  )
}

export function confirmation(a: Application, op: Action) {
  const reason = unavailable(a, op)
  const routed = a.deploymentStrategy === 'blue-green'
  const effect = {
    deploy: routed
      ? `Build the latest commit on ${a.branch} in the inactive slot. Switch traffic only after verification and clear any rollback hold.`
      : `Read the latest tip of ${a.branch}, build it again and restart the service to verify it. A successful deployment clears any rollback hold.`,
    restart: routed
      ? `Start the current release (${short(a.current?.sha)}) in the inactive slot and switch traffic after verification.`
      : `Restart and verify the current release (${short(a.current?.sha)}) without rebuilding. The service will be briefly interrupted.`,
    rollback: `Switch to the previous verified release (${short(a.previous?.sha)}) and hold the observed branch tip. Application data stays changed.`,
    pause:
      'Suspend automatic deployments. Branch tracking and manual actions remain available. An automatic build may be superseded before activation.',
    resume: 'Check the branch and resume automatic deployments. Any rollback hold stays in effect.',
  }
  open(
    html`<h2 id="dialog-title">${verbs[op]} ${a.name}?</h2>
      <p>${a.target} · ${ui.data!.host}</p>
      <p>${reason || effect[op]}</p>
      <footer>
        <button class="btn" data-cmd="close">Cancel</button
        >${!reason && html`<button class="btn primary" data-cmd="confirm" data-action="${op}" data-app="${a.name}" data-revision="${revision(a, op)}">${verbs[op]}</button>`}
      </footer>`,
  )
}

export function revision(a: Application, op: Action) {
  return JSON.stringify([
    ui.data?.host,
    a.target,
    a.repo,
    a.branch,
    op === 'restart'
      ? [a.current?.sha, a.current?.at]
      : op === 'rollback'
        ? [a.previous?.sha, a.previous?.at]
        : null,
  ])
}
