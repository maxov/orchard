// Executed by systemd as the application user. Never read executable instructions
// from the writable state directory. Plans live beside root-owned release links.
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

export type Plan = {
  binary: string
  args: string[]
  environment: Record<string, string>
  requiredFiles: string[]
  seconds?: number
}

export function checkFiles(root: string, files: string[]) {
  for (const file of files) {
    let path = root
    const parts = file.split('/')
    for (const part of parts) {
      path = join(path, part)
      const st = lstatSync(path, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink()) throw Error('Missing or unsafe required state file')
    }
    if (!lstatSync(path).isFile()) throw Error('Expected a regular state file')
  }
}

export function readPlan(path: string): Plan | undefined {
  if (!lstatSync(path + '.json', { throwIfNoEntry: false })) return
  return JSON.parse(readFileSync(path + '.json', 'utf8'))
}

export function launch(
  path: string,
  current: string | undefined,
  timeout: string,
  required: string[],
) {
  if (!process.getuid?.() || !process.execve) throw Error('Expected a non-root runtime')
  let plan = readPlan(path)
  if (!plan && current) {
    plan = readPlan(current)
    // Existing installations may boot before the upgraded controller publishes JSON.
    if (!plan && lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      plan = { binary: readlinkSync(current), args: [], environment: {}, requiredFiles: [] }
    if (!plan) return
  }
  if (!plan) throw Error('Missing launch plan')
  checkFiles(process.cwd(), [...required, ...plan.requiredFiles])
  const argv = [plan.binary, ...plan.args]
  if (plan.seconds) argv.unshift(timeout, '--kill-after=5s', String(plan.seconds))
  process.execve(argv[0], argv, { ...plan.environment, ...process.env } as Record<string, string>)
}
if (import.meta.main) {
  const [name, mode, timeout, port, ...required] = process.argv.slice(2)
  const current =
    mode === 'candidate' ? '/var/lib/orchard-releases/' + name + '/current' : undefined
  if (port !== '-') {
    process.env.PORT = port
    process.env.HOST = '127.0.0.1'
  }
  launch('/run/orchard-candidates/' + name + '/' + mode, current, timeout, required)
}
