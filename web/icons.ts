import { html } from './html.ts'

const paths = {
  apps: 'M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm10 1a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1Zm-11 11a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Zm11 0a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1Z',
  layers: 'm2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  terminal: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Zm3 5 3 3-3 3m6 0h4',
  panel: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Zm5 0v16',
  search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM16 16l5 5',
  keyboard:
    'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Zm2 4h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M9 15h6',
  logout: 'M10 4H5Q3 4 3 6v12q0 2 2 2h5m-1-8h12m-5-5 5 5-5 5',
  server:
    'M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm0 11h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM7 6.5h.4M7 17.5h.4',
  refresh: 'M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6m-5 5a8 8 0 0 0 14 4l3-3m0 6v-6h-6',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  moon: 'M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z',
  filter: 'M3 6h18M6 12h12m-9 6h6',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.8M3 12h.8M3 19h.8',
  more: 'M5 12a.7.7 0 1 1-1.4 0 .7.7 0 1 1 1.4 0m7.7 0a.7.7 0 1 1-1.4 0 .7.7 0 1 1 1.4 0m7.7 0a.7.7 0 1 1-1.4 0 .7.7 0 1 1 1.4 0',
  external: 'M6 18 18 6M7 6h11v11',
  branch: 'M6 3v12m3 3a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM18 9q0 8-9 9',
  commit: 'M2 12h5m10 0h5m-5 0a5 5 0 1 1-10 0 5 5 0 1 1 10 0Z',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  menu: 'M3 5h18M3 12h18M3 19h18',
  close: 'M6 6l12 12M6 18 18 6',
  pause: 'M8 5v14m8-14v14',
  resume: 'M6 4v16l13-8Z',
  success: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6',
  failed: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-12-3 6 6m-6 0 6-6',
  superseded: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM6 18 18 6',
  running: 'M21 12a9 9 0 1 1-9-9',
  check: 'm5 12 5 5L20 7',
  deploy: 'M12 21V3M4 11l8-8 8 8',
  rollback: 'M4 4v6h6M4 10a9 9 0 1 1 1 7',
  restart: 'M21 4v6h-6m6 0a9 9 0 1 0-1 7',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4',
  alert: 'M12 3 2 20h20ZM12 9v4m0 3v.3',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
}
export type Icon = keyof typeof paths
export function icon(name: Icon, size = 16) {
  return html`<svg
    aria-hidden="true"
    class="icon ${name}"
    width="${size}"
    height="${size}"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path d="${paths[name]}" />
  </svg>`
}
export const brand = html`<a href="#/" class="brand"><span></span>Orchard</a>`

// Stable geometric marks keep the same application recognizable in every view.
const marks = [
  ['#df8934', 'M2 7 12 2l10 5-10 5Zm0 2 9 5v8l-9-5Zm20 0v8l-9 5v-8Z'],
  ['#188eaa', 'M2 8h12l-3-4h5l6 6H2Zm20 8H10l3 4H8l-6-6h20Z'],
  ['#64748b', 'M2 4h20v5H2Zm2 7h16v10H4Zm5 2v2h6v-2Z'],
  ['#8063db', 'M1 20 11 3h3L4 20Zm6 0 9-15 7 15h-5l-3-6-4 6Z'],
  ['#aa5c90', 'M3 12a9 9 0 1 1 18 0H3v9h18v-7H3Z'],
  ['#309667', 'M11 20C3 20 2 15 2 9c7 0 9 4 9 11Zm2 0c0-7-1-15 9-17 0 10-1 15-9 17Z'],
  ['#4375a9', 'M12 2 22 8v8l-10 6-10-6V8Zm0 5-6 3v4l6 3 6-3v-4Z'],
  ['#b87532', 'M3 3h8v8H3Zm10 0h8v8h-8ZM3 13h8v8H3Zm10 0h8v8h-8Z'],
  ['#60697c', 'M2 4h20v5H2Zm2 7h16v10H4Zm5 2v2h6v-2Z'],
  ['#4976ed', 'M1 17 6 7h4L5 17Zm6 3 8-16h4l-8 16Zm8-3 5-10h4l-5 10Z'],
]
export function mark(name: string, size = 32) {
  let hash = 0
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) >>> 0
  const [color, path] = marks[hash % marks.length]
  return html`<span aria-hidden="true" class="mark" style="--size:${size}px;background:${color}"
    ><svg viewBox="0 0 24 24" width="72%" height="72%" fill="white" fill-rule="evenodd">
      <path d="${path}" /></svg
  ></span>`
}
