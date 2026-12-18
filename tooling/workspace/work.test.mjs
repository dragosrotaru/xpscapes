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
function fixture(t, layout = 'starter') {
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
  const scapeDir = layout === 'starter' ? join(repo, 'examples', 'first-light') : repo
  const content = join(scapeDir, 'content')
  mkdirSync(content, { recursive: true })
  writeFileSync(join(scapeDir, 'scape.pal'), layout === 'starter' ? '(scape "First Light")' : '(scape "Starter")')
  writeFileSync(join(content, 'picture.pal'), '(garden)')
  writeFileSync(join(repo, '.gitignore'), '.scape-live/\nnode_modules/\n.env\n')
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'Test')
  git('add', '.')
  git('commit', '-qm', 'Starter')
  return { home, repo, env, run, git, call, fails, rows }
}

test('delta separates the piece from shared edits and updates on main', (t) => {
  const { repo, git, run } = fixture(t)
  git('switch', '-qc', 'scape/music')
  mkdirSync(join(repo, 'content'), { recursive: true })
  for (const name of ['content/tempo.pal', 'voice.ts', 'shared.ts', 'same.ts']) writeFileSync(join(repo, name), '1')
  git('add', '.')
  git('commit', '-qm', 'Scape')
  git('update-ref', 'refs/remotes/origin/scape/music', 'HEAD')
  git('switch', '-q', 'main')
  for (const name of ['shared.ts', 'other.ts']) writeFileSync(join(repo, name), '2')
  writeFileSync(join(repo, 'same.ts'), '1')
  git('add', '.')
  git('commit', '-qm', 'Core')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const {
    scapes: [row],
  } = JSON.parse(run('delta', '--json'))
  assert.equal(row.branch, 'scape/music')
  assert.deepEqual(row.classes, { entry: ['content/tempo.pal'], media: [], author: [], program: [] })
  assert.deepEqual(row.introduced, ['shared.ts', 'voice.ts'])
  assert.deepEqual(row.behind, ['other.ts'])
  assert.deepEqual(row.both, ['shared.ts'])
})

test('delta classifies entry, media, author and program files and flags executable programs', (t) => {
  const { repo, git, run } = fixture(t)
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '-qc', 'scape/screen-demo')
  mkdirSync(join(repo, 'content', 'audio'), { recursive: true })
  mkdirSync(join(repo, 'content', 'embed'), { recursive: true })
  mkdirSync(join(repo, 'author'), { recursive: true })
  mkdirSync(join(repo, 'public', 'screens', 'demo'), { recursive: true })
  writeFileSync(join(repo, 'content/tempo.pal'), '112')
  writeFileSync(join(repo, 'content/audio/kick.wav'), 'RIFF')
  writeFileSync(join(repo, 'author/notes.md'), '# Author notes')
  writeFileSync(join(repo, 'public/screens/demo/index.html'), '<h1>demo</h1>')
  writeFileSync(join(repo, 'content/embed/app.js'), 'console.log(1)')
  git('add', '.')
  git('commit', '-qm', 'Screen demo')
  git('update-ref', 'refs/remotes/origin/scape/screen-demo', 'HEAD')
  git('switch', '-q', 'main')

  const {
    scapes: [row],
  } = JSON.parse(run('delta', '--json'))
  assert.equal(row.branch, 'scape/screen-demo')
  assert.equal(row.hasProgram, true)
  assert.deepEqual(row.classes, {
    entry: ['content/tempo.pal'],
    media: ['content/audio/kick.wav'],
    author: ['author/notes.md'],
    program: ['content/embed/app.js', 'public/screens/demo/index.html'],
  })
  assert.deepEqual(row.unplayable, [])
  assert.deepEqual(row.introduced, [])
  assert.match(run('delta'), /piece 5  programs 2/)
})

test('two sessions can start tasks at the same time', async (t) => {
  const { repo, env, rows } = fixture(t)
  const start = (name) =>
    promisify(execFile)(process.execPath, [cli, 'new', name, '--skip-install'], { cwd: repo, env, timeout: 20000 })
  await Promise.all([start('birds'), start('waves')])
  const tasks = rows().filter((row) => row.name !== 'main')
  assert.equal(tasks.length, 2)
  assert.notEqual(tasks[0].port, tasks[1].port)
})

test('a linked main checkout gets its own port and cannot be removed as a task', (t) => {
  const { home, git, call, rows, fails } = fixture(t)
  git('switch', '-qc', 'scape/river')
  const main = join(home, 'architecture')
  git('worktree', 'add', '-q', main, 'main')
  call(main, process.execPath, [cli, 'setup', '--skip-install'])
  const work = rows().find((row) => row.name === 'architecture')
  assert.equal(work.branch, 'main')
  assert.ok(work.port > 5181)
  fails(/original branch/, 'remove', 'architecture')
  assert.equal(existsSync(join(main, 'examples/first-light/scape.pal')), true)
})

test('a Git lock protects the worktree and its content from removal', (t) => {
  const { run, git, fails } = fixture(t)
  run('new', 'in-use', '--skip-install')
  const path = run('path', 'in-use')
  git('worktree', 'lock', '--reason', 'live session', path)
  fails(/locked/, 'remove', 'in-use')
  assert.equal(readFileSync(join(path, 'examples/first-light/content/picture.pal'), 'utf8'), '(garden)')
})

test('two tasks keep different ports, tracked content, branches and checkpoints', (t) => {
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
  writeFileSync(join(a, 'examples/first-light/content/picture.pal'), '(oculus)')
  assert.equal(readFileSync(join(b, 'examples/first-light/content/picture.pal'), 'utf8'), '(garden)')
  assert.match(run('handoff', 'strings'), /M examples\/first-light\/content\/picture\.pal/)
  const changed = rows().find((row) => row.name === 'strings')
  assert.equal(changed.dirty, true)
  assert.equal(changed.scape, 'First Light')
  fails(/save all changes/, 'remove', 'strings')
  call(a, 'git', ['commit', '-qam', 'Edit the picture'])
  run('remove', 'strings')
  assert.equal(existsSync(a), false)
  assert.equal(git('show', 'work/strings:examples/first-light/content/picture.pal'), '(oculus)')
  mkdirSync(join(b, 'node_modules'))
  writeFileSync(join(b, 'node_modules/file'), 'build')
  run('remove', 'pads')
  assert.equal(rows().length, 1)
})

test('preserves untracked, tracked and ignored work and rejects unsafe names', (t) => {
  const { run, repo, fails, git } = fixture(t)
  for (const bad of ['../bad', 'name/slash', 'main', 'foo bar']) fails(/task name/, 'new', bad, '--skip-install')
  fails(/task name/, 'remove', 'main')
  fails(/task name/, 'scape', '../other', '--skip-install')
  fails(/Unknown option/, 'new', 'bad', '--skip-install', '--show', 'absent')
  run('new', 'first', '--skip-install')
  fails(/already in use/, 'new', 'first', '--skip-install')
  const path = run('path', 'first')
  for (const file of ['notes', '.env', 'examples/first-light/content/picture.pal']) {
    writeFileSync(join(path, file), 'keep')
    fails(/save|Save/, 'remove', 'first')
    assert.equal(readFileSync(join(path, file), 'utf8'), 'keep')
    if (file !== 'examples/first-light/content/picture.pal') rmSync(join(path, file))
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
  writeFileSync(join(repo, 'examples/first-light/content/picture.pal'), '(water)')
  git('add', 'experiment', 'examples')
  git('commit', '-qm', 'Idea')
  run('new', 'clean', '--skip-install')
  assert.equal(existsSync(join(run('path', 'clean'), 'experiment')), false)
  run('new', 'followup', '--from', 'idea', '--skip-install')
  assert.equal(readFileSync(join(run('path', 'followup'), 'experiment'), 'utf8'), 'experimental')
  assert.equal(
    readFileSync(join(run('path', 'followup'), 'examples/first-light/content/picture.pal'), 'utf8'),
    '(water)',
  )
})

test('can register an existing worktree twice and remove it only on its original branch', (t) => {
  const { home, git, call, fails, run } = fixture(t)
  const dir = join(home, 'existing')
  git('worktree', 'add', '-b', 'experiment/glow', dir)
  fails(/identify the workspace/, 'remove', 'glow')
  const setup = () => call(dir, process.execPath, [cli, 'setup', '--skip-install'])
  setup()
  setup()
  assert.equal(run('path', 'glow'), dir)
  call(dir, 'git', ['switch', '-c', 'another'])
  fails(/original branch/, 'remove', 'glow')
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

test('open names the missing player folder of a checkout', (t) => {
  const { run, rows, fails } = fixture(t)
  run('new', 'test', '--skip-install')
  rmSync(join(rows().find((r) => r.name === 'test').path, 'apps', 'player'), { recursive: true, force: true })
  fails(/has no apps\/player folder/, 'open', 'test', '--no-browser')
})

test('a Scape keeps its own history and tasks inherit that branch', (t) => {
  const { run, call, git, fails } = fixture(t)
  run('scape', 'river', '--skip-install')
  const path = run('path', 'river')
  assert.equal(call(path, 'git', ['branch', '--show-current']), 'scape/river')
  writeFileSync(join(path, 'examples/first-light/scape.pal'), '(scape "River")')
  writeFileSync(join(path, 'examples/first-light/content/picture.pal'), '(ocean)')
  call(path, 'git', ['commit', '-qam', 'River'])
  call(path, process.execPath, [cli, 'new', 'tides', '--skip-install'])
  assert.equal(git('rev-parse', 'work/tides'), git('rev-parse', 'scape/river'))
  assert.notEqual(git('rev-parse', 'main'), git('rev-parse', 'scape/river'))
  run('remove', 'river')
  fails(/already exists/, 'scape', 'river', '--from', 'main', '--skip-install')
  run('scape', 'river', '--skip-install')
  assert.equal(readFileSync(join(run('path', 'river'), 'examples/first-light/content/picture.pal'), 'utf8'), '(ocean)')
})

test('removal takes the live folder and refuses other ignored folders', (t) => {
  const { run, fails } = fixture(t)
  run('new', 'tune', '--skip-install')
  const path = run('path', 'tune')
  mkdirSync(join(path, 'examples/first-light/.scape-live'))
  writeFileSync(join(path, 'examples/first-light/.scape-live/tune.pal'), '42')
  mkdirSync(join(path, '.scape-live'))
  writeFileSync(join(path, '.scape-live/tune.pal'), '42')
  mkdirSync(join(path, 'node_modules/cache'), { recursive: true })
  writeFileSync(join(path, 'node_modules/cache/kept'), '42')
  writeFileSync(join(path, '.env'), 'local')
  fails(/Save these ignored files.*\.env/, 'remove', 'tune')
  rmSync(join(path, '.env'))
  run('remove', 'tune')
  assert.equal(existsSync(path), false)
})

test('handoff checks the published branch even when the local tracking ref is stale', (t) => {
  const { home, repo, run, git, call } = fixture(t)
  run('scape', 'river', '--skip-install')
  const dir = run('path', 'river')
  const report = () => run('handoff', 'river')
  assert.match(report(), /No origin remote/)
  const origin = join(home, 'origin.git')
  git('init', '--bare', origin)
  git('remote', 'add', 'origin', origin)
  assert.match(report(), /local only/)
  git('push', 'origin', 'scape/river')
  assert.ok(report().includes('origin/scape/river matches HEAD'))
  writeFileSync(join(dir, 'examples/first-light/scape.pal'), '(scape "River")')
  assert.match(report(), /Uncommitted changes/)
  call(dir, 'git', ['commit', '-qam', 'Name River'])
  assert.match(report(), /Fetch and compare/)
  git('push', 'origin', 'scape/river')
  assert.match(report(), /matches HEAD/)
  call(repo, 'git', ['--git-dir', origin, 'update-ref', '-d', 'refs/heads/scape/river'])
  assert.match(report(), /local only/)
  git('remote', 'set-url', 'origin', join(home, 'missing.git'))
  assert.match(report(), /Could not verify/)
})

test('a Scape from a fresh clone tracks its published branch', (t) => {
  const { home, repo, run, git, call } = fixture(t)
  const origin = join(home, 'origin.git')
  git('clone', '--bare', repo, origin)
  git('remote', 'add', 'origin', origin)
  git('push', 'origin', 'main:refs/heads/scape/river')
  git('fetch', 'origin')
  run('scape', 'river', '--skip-install')
  const dir = run('path', 'river')
  assert.equal(call(dir, 'git', ['rev-parse', '--abbrev-ref', '@{upstream}']), 'origin/scape/river')
  assert.match(run('handoff', 'river'), /matches HEAD/)
})

test('supports root-layout scape branches via --from and rejects commits with no Scape', (t) => {
  const { repo, run, rows, fails, git } = fixture(t, 'root')
  git('switch', '-qc', 'scape/aurora')
  writeFileSync(join(repo, 'scape.pal'), '(scape "Aurora")\n')
  git('commit', '-qam', 'Aurora')
  git('update-ref', 'refs/remotes/origin/scape/aurora', 'HEAD')
  git('switch', '-q', 'main')

  run('new', 'bells', '--from', 'origin/scape/aurora', '--skip-install')
  const bellsPath = run('path', 'bells')
  assert.equal(rows().find((row) => row.name === 'bells').scape, 'Aurora')
  assert.match(run('handoff', 'bells'), /Scape Aurora/)
  mkdirSync(join(bellsPath, '.scape-live'))
  writeFileSync(join(bellsPath, '.scape-live/tune.pal'), '1')
  run('remove', 'bells')
  assert.equal(existsSync(bellsPath), false)

  // A scape/* branch that also contains examples/first-light/ after merging main keeps its root Scape title.
  git('switch', '-q', 'scape/aurora')
  mkdirSync(join(repo, 'examples/first-light/content'), { recursive: true })
  writeFileSync(join(repo, 'examples/first-light/scape.pal'), '(scape "First Light")\n')
  writeFileSync(join(repo, 'examples/first-light/content/picture.pal'), '(garden)\n')
  git('add', 'examples')
  git('commit', '-qm', 'Merge starter')
  git('switch', '-q', 'main')
  run('scape', 'aurora', '--skip-install')
  assert.equal(rows().find((row) => row.name === 'aurora').scape, 'Aurora')
  run('remove', 'aurora')

  // A commit with neither examples/first-light/ nor root scape.pal + content/ is rejected.
  git('switch', '-qc', 'empty')
  git('rm', '-qr', 'content', 'scape.pal')
  writeFileSync(join(repo, 'README.md'), 'platform only\n')
  git('add', 'README.md')
  git('commit', '-qm', 'No scape')
  fails(/content\/ and scape\.pal/, 'new', 'missing-scape', '--from', 'empty', '--skip-install')
})
