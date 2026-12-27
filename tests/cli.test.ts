import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { repoFrom } from '../src/cli.ts'

test('repository matching accepts GitHub SSH and HTTPS, rejects lookalikes', () => {
  for (const url of [
    'git@github.com:Org/notes.git',
    'https://github.com/org/notes',
    'ssh://git@github.com/org/notes.git',
  ])
    assert.equal(repoFrom(url), 'org/notes')
  assert.equal(repoFrom('git@github.com.attacker.com:Org/notes.git'), undefined)
})
test('CLI uses a fixed SSH command, host selection, NDJSON and commit-specific exit codes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'orchard-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(
    join(cwd, 'ssh'),
    `#!${process.execPath}
 const readline=require('node:readline')
 if(process.argv.slice(2).join(' ')!=='-T -- laptop-test orchard-rpc v1')process.exit(2)
 readline.createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line)
  if(request.v!==1)process.exit(1)
  const sha='a'.repeat(40)
  if(request.q.op==='policy'){
    if(JSON.stringify(request.q)!==JSON.stringify({op:'policy',name:'notes'}))process.exit(4)
    return console.log(JSON.stringify({v:1,data:{custom:false,commands:[],jobs:{},credentials:[],cpuQuota:100}}))
  }
  const runs=[]
  if(request.q.op==='run'){
    if(JSON.stringify(request.q)!==JSON.stringify({op:'run',name:'notes',task:'backup'}))process.exit(3)
    runs.push({name:'backup',kind:'command',status:'running',sha,start:1})
  }
  console.log(JSON.stringify({v:1,data:{apps:[{name:'notes',runs,tasks:[{kind:'command',name:'backup'}],repo:'org/notes',stats:{active:true},current:{sha},history:[{sha:'b'.repeat(40),status:'failed',start:0,error:'broken',steps:[],log:[]}]}]}}))
 })
 `,
    { mode: 0o755 },
  )
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('src/cli.ts'), ...args], {
      cwd,
      env: { PATH: cwd + ':' + process.env.PATH, XDG_CONFIG_HOME: cwd, HOME: cwd },
      encoding: 'utf8',
      timeout: 5000,
    })
  assert.equal(run('init').status, 0)
  assert.equal(run('init').status, 2)
  assert.equal(JSON.parse(run('validate', '--json').stdout).valid, true)
  writeFileSync(join(cwd, 'orchard.toml'), 'version=99')
  assert.equal(run('validate').status, 2)
  assert.equal(run('host', 'add', 'local', '--ssh', 'laptop-test').status, 0)
  assert.equal(run('host', 'add', 'bad', '--ssh', 'bad;id').status, 2)
  assert.equal(run('host', 'use', 'local').status, 0)
  assert.equal(JSON.parse(run('status', 'notes', '--json').stdout).name, 'notes')
  assert.equal(JSON.parse(run('doctor', 'notes', '--json').stdout).ok, false)
  writeFileSync(
    join(cwd, 'orchard.toml'),
    'version=1\nresources.cpuPercent=101\ncommands.backup.command=["backup"]',
  )
  const denied = run('doctor', 'notes', '--json')
  assert.equal(denied.status, 1)
  assert.equal(JSON.parse(denied.stdout).errors.length, 4)
  for (const f of ['flake.nix', 'flake.lock']) writeFileSync(join(cwd, f), '{}')
  writeFileSync(join(cwd, 'orchard.toml'), 'version=1\nresources.cpuPercent=100')
  assert.equal(JSON.parse(run('doctor', 'notes', '--json').stdout).ok, true)
  assert.equal(JSON.parse(run('jobs', 'notes', '--json').stdout)[0].name, 'backup')
  assert.equal(JSON.parse(run('run', 'notes', 'backup', '--json').stdout).status, 'running')
  assert.equal(run('run', 'notes', 'backup', 'extra').status, 2)
  assert.equal(run('watch', 'notes', '--sha', 'a'.repeat(40), '--json').status, 0)
  assert.equal(run('watch', 'notes', '--sha', 'b'.repeat(40), '--json').status, 1)
})
