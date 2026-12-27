import { DatabaseSync } from 'node:sqlite'
import type { State, Config, Deployment, Stage } from './model.ts'

export type Report = {
  repo: string
  app: string
  target: string
  domain: string | null
  id: string
  sha: string
  trigger: string
  status: Deployment['status'] | 'queued' | 'error'
  description: string
}
export type Mail = { seq: number; body: string; attempts: number; remote: number | null }
export type CheckReport = Report & {
  start: number
  end?: number
  steps: { stage: Stage; elapsed?: number; failed: boolean }[]
}

function retryAt(m: Mail, delay: number) {
  return Date.now() + Math.max(delay, Math.min(900000, 5000 * 2 ** m.attempts))
}

export class Store {
  db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS apps(name TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS environments(app TEXT,repo TEXT,target TEXT,remote INTEGER, PRIMARY KEY(app,repo,target));
      CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS mail(seq INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, id TEXT, body TEXT, remote INTEGER, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS ordered ON mail(app,seq);
      CREATE TABLE IF NOT EXISTS checks(
        seq INTEGER PRIMARY KEY, app TEXT, id TEXT UNIQUE, body TEXT NOT NULL, remote INTEGER,
        attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, pending INTEGER DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS pending_checks ON checks(app,pending,seq);
    `)
  }
  // No await inside a transaction. A failed durable write must stop the
  // controller before it can perform another external side effect.
  transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  read(name: string): State {
    const row = this.db.prepare('SELECT data FROM apps WHERE name=?').get(name)
    return row ? JSON.parse(String(row.data)) : { paused: false, history: [] }
  }
  save(name: string, state: State) {
    this.db.prepare('INSERT OR REPLACE INTO apps VALUES (?,?)').run(name, JSON.stringify(state))
  }
  receive(id: string) {
    const fresh = this.db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?)').run(id).changes
    this.db.exec('DELETE FROM deliveries WHERE rowid <= (SELECT max(rowid)-4096 FROM deliveries)')
    return fresh
  }
  report(c: Config, d: Deployment, description: string, status: Report['status'] = d.status) {
    if (c.repo.startsWith('file:') || d.trigger === 'restart') return
    const body: Report = {
      app: c.name,
      repo: c.repo,
      target: c.target,
      domain: c.domain,
      id: d.id,
      sha: d.sha,
      trigger: d.trigger,
      status,
      description,
    }
    this.db
      .prepare('INSERT INTO mail(app,id,body,remote) VALUES (?,?,?,?)')
      .run(c.name, d.id, JSON.stringify(body), d.githubId ?? null)
    // Keep the last snapshot per attempt. A restart with Checks disabled can
    // still record the outcome of an interrupted run for later delivery.
    if (!c.githubChecks && !this.db.prepare('SELECT 1 FROM checks WHERE id=?').get(d.id)) return
    const check: CheckReport = {
      ...body,
      start: d.start,
      end: d.end,
      steps: d.steps
        .filter((s) => s.stage !== 'drain')
        .map((s) => ({
          stage: s.stage,
          elapsed: s.end === undefined ? undefined : Math.max(0, s.end - s.start),
          failed: s.error !== undefined,
        })),
    }
    this.db
      .prepare(
        `INSERT INTO checks(app,id,body) VALUES (?,?,?)
         ON CONFLICT(id) DO UPDATE SET body=excluded.body,pending=1`,
      )
      .run(c.name, d.id, JSON.stringify(check))
  }
  count(name: string) {
    return Number(
      this.db
        .prepare(
          `SELECT (SELECT count(*) FROM mail WHERE app=?) +
           (SELECT count(*) FROM checks WHERE app=? AND pending=1) AS n`,
        )
        .get(name, name)?.n,
    )
  }
  next(name: string): Mail | undefined {
    return this.db
      .prepare('SELECT * FROM mail WHERE seq=(SELECT min(seq) FROM mail WHERE app=?) AND due<=?')
      .get(name, Date.now()) as Mail | undefined
  }
  bind(id: string, remote: number) {
    this.db.prepare('UPDATE mail SET remote=? WHERE id=?').run(remote, id)
  }
  retry(m: Mail, delay = 0) {
    this.db
      .prepare('UPDATE mail SET attempts=attempts+1,due=? WHERE seq=?')
      .run(retryAt(m, delay), m.seq)
  }
  nextCheck(name: string): Mail | undefined {
    return this.db
      .prepare(
        `SELECT * FROM checks WHERE seq=(
           SELECT min(seq) FROM checks WHERE app=? AND pending=1) AND due<=?`,
      )
      .get(name, Date.now()) as Mail | undefined
  }
  creatingCheck(m: Mail) {
    // If the process dies during POST, look up the external ID on restart.
    this.db.prepare('UPDATE checks SET attempts=attempts+1 WHERE seq=?').run(m.seq)
  }
  checkSent(m: Mail, remote: number, completed: boolean) {
    // A newer stage may have arrived while the request was in flight.
    if (completed) {
      this.db.prepare('DELETE FROM checks WHERE seq=? AND body=?').run(m.seq, m.body)
    } else {
      this.db
        .prepare('UPDATE checks SET remote=?, pending=(body<>?), attempts=0, due=0 WHERE seq=?')
        .run(remote, m.body, m.seq)
    }
  }
  retryCheck(m: Mail, delay: number) {
    this.db
      .prepare('UPDATE checks SET attempts=?, due=? WHERE seq=?')
      .run(m.attempts + 1, retryAt(m, delay), m.seq)
  }
  active(r: Report) {
    return this.db
      .prepare('SELECT remote FROM environments WHERE app=? AND repo=? AND target=?')
      .get(r.app, r.repo, r.target)?.remote
  }
  markActive(r: Report, id: number) {
    this.db
      .prepare('INSERT OR REPLACE INTO environments VALUES (?,?,?,?)')
      .run(r.app, r.repo, r.target, id)
  }
  done(m: Mail) {
    this.db.prepare('DELETE FROM mail WHERE seq=?').run(m.seq)
  }
}
