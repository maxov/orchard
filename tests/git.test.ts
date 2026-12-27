import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, symlinkSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Source, command } from '../src/runtime.ts'
import type { Config } from '../src/model.ts'
for (const format of ['sha1', 'sha256']) {
  test('exact shallow fetch of ' + format + ' after branch advances', async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchard-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const repo = join(cwd, 'upstream')
    mkdirSync(repo)
    mkdirSync(join(cwd, 'tree'))
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args],
        { cwd: repo, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } },
      )
    git('init', '-q', '-b', 'release', '--object-format=' + format)
    for (const file of ['flake.lock', 'flake.nix']) writeFileSync(join(repo, file), '{}')
    const text = 'version = 1\n[service]\ncommand = ["serve"]\n'
    writeFileSync(join(repo, 'orchard.toml'), text)
    git('add', '.')
    git('commit', '-qm', 'first')
    const src = new Source(
      { repo: 'file://' + repo, branch: 'release' } as Config,
      async () => {
        throw Error('unexpected token')
      },
      (args, opts) => command('git', args, { cwd, env: opts.env, raw: opts.raw }),
    )
    const sha = await src.head()
    git('rm', 'flake.lock', 'orchard.toml')
    symlinkSync('flake.nix', join(repo, 'orchard.toml'))
    git('add', 'orchard.toml')
    git('commit', '-qm', 'second')
    assert.notEqual(await src.head(), sha)
    assert.equal(await src.checkout(sha), 'first')
    assert.equal(await src.manifest(sha), text)
    const url = await src.lockedURL(sha, cwd)
    if (format === 'sha256')
      assert.equal(readFileSync(join(cwd, 'tree', 'flake.lock'), 'utf8'), '{}')
    else assert.ok(url.endsWith('rev=' + sha))
    await assert.rejects(src.checkout('HEAD'))
    rmSync(join(cwd, 'source'), { recursive: true })
    const next = await src.head()
    await src.checkout(next)
    await assert.rejects(src.manifest(next), /regular file/)
    await assert.rejects(src.lockedURL(next, cwd), /flake.lock/)
  })
}
test('private clone credential is scoped to Git environment, never in URL or argv', async () => {
  const sha = 'a'.repeat(40)
  const s = new Source(
    { repo: 'example/demo', branch: 'main' } as Config,
    async () => 'test-secret',
    async (args, opts) => {
      assert.equal(args.includes('https://github.com/example/demo.git'), true)
      assert.doesNotMatch(args.join(' '), /secret|Authorization|Basic/)
      assert.match(opts.env!.GIT_CONFIG_VALUE_0, /^Authorization: Basic /)
      return sha + '\trefs/heads/main'
    },
  )
  assert.equal(await s.head(), sha)
})
