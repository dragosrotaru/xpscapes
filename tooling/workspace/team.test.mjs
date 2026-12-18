import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { docker, dockerArgs, sandbox } from './sandbox.mjs'
import { checkReview, profile } from './review.mjs'

const cli = join(import.meta.dirname, 'team.mjs')
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'scape team '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = {
    HOME: home,
    USER: 'artist',
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const dir = join(home, 'project')
  mkdirSync(dir)
  function call(program, args, fail) {
    const r = spawnSync(program, args, { cwd: dir, env, encoding: 'utf8', timeout: 15000 })
    assert.ifError(r.error)
    if (fail) {
      assert.notEqual(r.status, 0)
      assert.match(r.stderr, fail)
    } else assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const git = (...args) => call('git', args)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.org')
  git('init', '--bare', '-q', join(home, 'origin'))
  git('remote', 'add', 'origin', join(home, 'origin'))
  function publish(branch, value) {
    writeFileSync(join(dir, 'song.pal'), value + '\n')
    git('add', 'song.pal')
    git('commit', '-qm', value)
    git('push', '-q', 'origin', 'HEAD:refs/heads/' + branch)
    return git('rev-parse', 'HEAD')
  }
  const base = publish('main', 'first')
  git('checkout', '-qb', 'work/keys')
  const head = publish('work/keys', 'second')
  return {
    home,
    dir,
    env,
    git,
    publish,
    head,
    base,
    team: (...args) => call(process.execPath, [cli, ...args]),
    fails: (error, ...args) => call(process.execPath, [cli, ...args], error),
  }
}

test('only a complete commit is sent to the runner and each run gets a fresh name', async () => {
  const calls = []
  const backend = { run: async (request) => calls.push(request) }
  await assert.rejects(sandbox('main', [], backend), /Pin/)
  const hash = 'a'.repeat(40)
  await sandbox(hash, ['node', '-v'], backend)
  await sandbox(hash, [], backend)
  assert.notEqual(calls[0].name, calls[1].name)
  assert.deepEqual(calls[0], { name: calls[0].name, revision: hash, command: ['node', '-v'], timeout: 600 })
  const args = dockerArgs('test', 600, ['node', '-e', 'console.log("a; b")'])
  assert.equal(args[args.indexOf('--network') + 1], 'none')
  assert.equal(args[args.indexOf('--user') + 1], 'node')
  assert.ok(args.includes('--read-only') && args.includes('--rm'))
  assert.equal(
    args.some((a) => ['-v', '--volume', '--mount', '--privileged', '--env-file'].includes(a)),
    false,
  )
  assert.deepEqual(args.slice(-3), ['node', '-e', 'console.log("a; b")'])
})

test('the runner refuses a commit with no apps/player before it starts Docker', async (t) => {
  const { dir, git } = fixture(t)
  mkdirSync(join(dir, 'harness'))
  writeFileSync(join(dir, 'harness/package.json'), '{}\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  git('add', 'harness/package.json', 'package.json')
  git('commit', '-qm', 'A player outside apps/')
  const revision = git('rev-parse', 'HEAD')
  const cwd = process.cwd()
  process.chdir(dir)
  t.after(() => process.chdir(cwd))
  await assert.rejects(docker.run({ name: 'unused', revision, timeout: 1, command: [] }), /The commit has no player\./)
})

test('forged labels, ambiguous identities and option injection fail before network access', (t) => {
  const { fails } = fixture(t)
  assert.throws(() => profile('--scope'))
  fails(/another reviewer/, 'codex', 'request', 'codex', 'work/keys', 'main')
  fails(/Invalid review branch/, 'codex', 'request', 'claude', '--help', 'main')
  fails(/Unknown channel/, 'codex', 'read', '--url')
  assert.throws(
    () =>
      checkReview(
        {
          channel: 'reviews',
          by: { profile: 'codex', principal: 'local' },
          task: { for: 'local+unexpected' },
          labels: { head: 'a', base: 'b', ancestor: 'c', author: 'codex', reviewer: 'claude' },
        },
        'claude',
      ),
    /assignment/,
  )
})

test('the hosted Board uses only its Bitwarden key and stops if it is absent', (t) => {
  const { home, env, fails } = fixture(t)
  env.XP_BOARD_TEAM = 'example'
  env.XP_HOMELAB = home
  env.BOARD_TOKEN = 'must-not-pass'
  mkdirSync(join(home, 'scripts'))
  const record = join(home, 'arguments')
  writeFileSync(
    join(home, 'scripts/secrets-run.sh'),
    `#!/bin/sh
test -z "$BOARD_TOKEN" || exit 20
printf '%s ' "$1" "$2" "$3" "$4" > "$HOME/arguments"
shift 4
exec "$@"
`,
    { mode: 0o700 },
  )
  fails(/did not supply BOARD_TOKEN/, 'codex', 'inbox')
  assert.equal(readFileSync(record, 'utf8'), 'xpscapes --only BOARD_TOKEN -- ')
})

test('private board delivers reviews, serializes claims and checks both live Git tips', async (t) => {
  const { dir, env, team, head, base, fails, publish, git } = fixture(t)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((resolve) => listener.close(resolve))
  env.XP_BOARD_PORT = String(port)
  const server = spawn(
    process.execPath,
    [
      join(import.meta.dirname, '../../node_modules/@vercel/board/dist/cli.mjs'),
      'serve',
      '--no-inspect',
      '--port',
      String(port),
      '--dir',
      join(dir, '.git', 'xpscapes-board'),
    ],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const done = once(server, 'close')
      server.kill()
      await done
    }
  })
  const ready = await Promise.race([
    once(server.stdout, 'data'),
    once(server.stderr, 'data'),
    delay(8000, [], { ref: false }),
  ])
  assert.match(String(ready[0]), /serving a local board/)
  team('init')
  team('init')
  team('link')
  team('link')
  assert.match(git('xp'), /pnpm xp/)
  git('config', 'alias.xp', 'status')
  fails(/existing git xp/, 'link')
  assert.equal(git('config', '--get', 'alias.xp'), 'status')
  const item = team('owner', 'task', 'claude', 'Try a new cadence')
  team('claude', 'claim', item)
  team('claude', 'release', item)
  team('claude', 'claim', item)
  team('claude', 'finish', item, 'Cadence recorded')
  const id = team('codex', 'request', 'claude', 'work/keys', 'main')
  assert.match(id, /^\d+$/)
  assert.match(team('claude', 'inbox'), /reviews/)
  team('claude', 'ack', id)
  assert.match(team('claude', 'diff', id), /\+second/)
  assert.deepEqual(JSON.parse(team('claude', 'verify', id)), {
    branch: 'work/keys',
    target: 'main',
    base,
    head,
    ancestor: base,
  })
  fails(/belongs to/, 'codex', 'claim', id)
  fails(/Claim the review/, 'claude', 'finish', id, 'too early')
  team('claude', 'claim', id)
  team('claude', 'finish', id, 'Reviewed the new chord.')
  assert.match(team('codex', 'read', id), /Reviewed the new chord/)
  fails(/Claim the review/, 'claude', 'finish', id, 'duplicate')
  const next = team('claude', 'request', 'codex', 'work/keys', 'main')
  team('codex', 'claim', next)
  publish('work/keys', 'third')
  fails(/stale/, 'codex', 'finish', next, 'wrong revision')
  team('claude', 'cancel', next, 'Branch changed')
  const last = team('codex', 'request', 'claude', 'work/keys', 'main')
  git('checkout', '-q', 'main')
  publish('main', 'fourth')
  fails(/stale/, 'claude', 'verify', last)
  git('push', '-q', 'origin', '--delete', 'work/keys')
  fails(/Not published/, 'claude', 'verify', last)
  assert.equal(existsSync(join(dir, '.board')), false)
  assert.equal(git('status', '--porcelain'), '')
})
