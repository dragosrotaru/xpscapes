import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const cli = fileURLToPath(new URL('work.mjs', import.meta.url))
function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'xp work test ')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const repo = join(home, 'project')
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  // Also keep Git hooks and checkout-specific variables outside the fixture.
  for (const key of Object.keys(env))
    if (
      /^GIT_(DIR|INDEX_FILE|COMMON_DIR|WORK_TREE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT)$/.test(key)
    )
      delete env[key]
  function call(cwd, command, args, error) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 20000 })
    assert.ifError(result.error)
    if (error) {
      assert.notEqual(result.status, 0, result.stdout)
      assert.match(result.stderr, error)
    } else assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const git = (...args) => call(repo, 'git', args)
  const run = (...args) => call(repo, process.execPath, [cli, ...args])
  const fails = (error, ...args) => call(repo, process.execPath, [cli, ...args], error)
  const rows = () => JSON.parse(run('list', '--json'))
  const show = join(repo, 'harness', 'shows', 'thermae')
  mkdirSync(show, { recursive: true })
  writeFileSync(join(show, 'picture.pal'), '(garden)')
  writeFileSync(join(repo, '.gitignore'), 'harness/live/\nnode_modules/\n.env\n')
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'Test')
  git('add', '.')
  git('commit', '-qm', 'Starter')
  return { home, repo, env, run, git, call, fails, rows }
}

test('two sessions can start tasks at the same time', async (t) => {
  const { repo, env, rows } = fixture(t)
  const start = (name) =>
    promisify(execFile)(process.execPath, [cli, 'new', name, '--skip-install'], { cwd: repo, env, timeout: 20000 })
  await Promise.all([start('birds'), start('waves')])
  const tasks = rows().filter((row) => row.name !== 'main')
  assert.equal(tasks.length, 2)
  assert.notEqual(tasks[0].port, tasks[1].port)
})

test('a Git lock protects the worktree and its live folder from removal', (t) => {
  const { run, git, fails } = fixture(t)
  run('new', 'in-use', '--skip-install')
  const path = run('path', 'in-use')
  git('worktree', 'lock', '--reason', 'live session', path)
  fails(/locked/, 'remove', 'in-use', '--archive')
  assert.equal(readFileSync(join(path, 'harness/live/picture.pal'), 'utf8'), '(garden)')
})

test('two tasks keep different ports, live files, branches and checkpoints', (t) => {
  const { repo, run, git, call, rows, fails } = fixture(t)
  writeFileSync(join(repo, 'owner.txt'), 'local only')
  run('new', 'strings', '--skip-install')
  const a = run('path', 'strings')
  const first = rows().find((w) => w.name === 'strings')
  assert.equal(first.branch, 'work/strings')
  assert.ok(first.port > 5181)
  assert.equal(first.state, 'stopped')
  assert.equal(existsSync(join(a, 'owner.txt')), false)
  call(a, process.execPath, [cli, 'new', 'pads', '--skip-install'])
  const b = run('path', 'pads')
  const all = rows()
  assert.equal(new Set(all.map((r) => r.port)).size, 3)
  assert.equal(all[0].dirty, true)
  assert.equal(all[1].dirty, false)
  assert.equal(call(b, process.execPath, [cli, 'path', 'strings']), a)
  writeFileSync(join(a, 'harness/live/picture.pal'), '(oculus)')
  assert.equal(readFileSync(join(b, 'harness/live/picture.pal'), 'utf8'), '(garden)')
  assert.match(run('handoff', 'strings'), /modified \(outside Git\)/)
  assert.equal(rows().find((row) => row.name === 'strings').live, 'modified')
  fails(/live Scape changed/, 'remove', 'strings')
  const backup = run('remove', 'strings', '--archive').match(/saved at (.*)/)[1]
  assert.equal(readFileSync(join(backup, 'picture.pal'), 'utf8'), '(oculus)')
  assert.equal(existsSync(a), false)
  assert.equal(git('rev-parse', 'work/strings'), git('rev-parse', 'main'))
  mkdirSync(join(b, 'node_modules'))
  writeFileSync(join(b, 'node_modules/file'), 'build')
  run('remove', 'pads')
  assert.equal(rows().length, 1)
})

test('preserves untracked, tracked and ignored work and rejects unsafe names', (t) => {
  const { run, repo, fails, git } = fixture(t)
  for (const bad of ['../bad', 'name/slash', 'main', 'foo bar']) fails(/task name/, 'new', bad, '--skip-install')
  fails(/task name/, 'remove', 'main')
  fails(/folder name/, 'new', 'bad', '--skip-install', '--show', '../other')
  fails(/Saved Scape absent does not exist/, 'new', 'missing', '--show', 'absent', '--skip-install')
  run('new', 'first', '--skip-install')
  fails(/already in use/, 'new', 'first', '--skip-install')
  const path = run('path', 'first')
  for (const file of ['notes', '.env', 'harness/shows/thermae/picture.pal']) {
    writeFileSync(join(path, file), 'keep')
    fails(/save|Save/, 'remove', 'first', '--archive')
    assert.equal(readFileSync(join(path, file), 'utf8'), 'keep')
    if (file !== 'harness/shows/thermae/picture.pal') rmSync(join(path, file))
  }
  assert.equal(git('branch', '--show-current'), 'main')
  assert.equal(run('path', 'main'), repo)
})

test('uses the fetched main or an explicit local commit, never the caller branch by accident', (t) => {
  const { repo, home, run, git } = fixture(t)
  const origin = join(home, 'origin.git')
  git('clone', '--bare', repo, origin)
  git('remote', 'add', 'origin', origin)
  git('switch', '-c', 'idea')
  writeFileSync(join(repo, 'experiment'), 'experimental')
  mkdirSync(join(repo, 'harness/shows/river'))
  writeFileSync(join(repo, 'harness/shows/river/picture.pal'), '(water)')
  git('add', 'experiment', 'harness/shows/river')
  git('commit', '-qm', 'Idea')
  run('new', 'clean', '--skip-install')
  assert.equal(existsSync(join(run('path', 'clean'), 'experiment')), false)
  run('new', 'followup', '--from', 'idea', '--show', 'river', '--skip-install')
  assert.equal(readFileSync(join(run('path', 'followup'), 'experiment'), 'utf8'), 'experimental')
  assert.equal(readFileSync(join(run('path', 'followup'), 'harness/live/picture.pal'), 'utf8'), '(water)')
})

test('can register an existing worktree without overwriting its live show', (t) => {
  const { home, git, call, fails, run } = fixture(t)
  const dir = join(home, 'existing')
  git('worktree', 'add', '-b', 'experiment/glow', dir)
  fails(/identify the workspace/, 'remove', 'glow')
  mkdirSync(join(dir, 'harness/live'))
  writeFileSync(join(dir, 'harness/live/test.pal'), '42')
  const setup = () => call(dir, process.execPath, [cli, 'setup', '--skip-install'])
  setup()
  setup()
  assert.equal(run('path', 'glow'), dir)
  assert.equal(readFileSync(join(dir, 'harness/live/test.pal'), 'utf8'), '42')
  call(dir, 'git', ['switch', '-c', 'another'])
  fails(/original branch/, 'remove', 'glow', '--archive')
})

test('a listening port is reserved even when a different service owns it', async (t) => {
  const { run, rows, fails } = fixture(t)
  run('new', 'test', '--skip-install')
  const port = rows().find((r) => r.name === 'test').port
  const server = createServer((socket) => socket.destroy())
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  t.after(() => server.close())
  fails(/Stop the preview/, 'remove', 'test')
  fails(/is in use/, 'open', 'test', '--no-browser')
})
