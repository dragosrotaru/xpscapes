import { readTitle, resolveScapeRoot } from '@xpscapes/scape-core/scape/content'
import { classifyScapeFile, classifyScapeFiles } from '@xpscapes/scape-core/scape/inventory'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const usage = `pnpm work:new <task> [--from <ref>] [--skip-install]
pnpm work:scape <name> [--from <ref>] [--skip-install]
pnpm work:setup [task] [--skip-install]
pnpm work:list [--prs] [--json]
pnpm work:delta [--json]
pnpm work:path <task>
pnpm work:open [task] [--no-browser] [--lan]
pnpm work:check [task] [--site | --all]
pnpm work:handoff [task]
pnpm work:remove <task>`

function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}
function run(cwd, command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  requireThat(result.status === 0, `${command} ${args.join(' ')} stopped (${result.signal ?? result.status}).`)
}
function read(cwd, command, args) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  })
}
const git = (cwd, ...args) => read(cwd, 'git', args).trimEnd()
const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
const settings = (cwd) => join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'xpscapes.json')
const valid = (name) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(name)
const playerDir = (cwd) => join(cwd, 'apps', 'player')
const siteDir = (cwd) => join(cwd, 'apps', 'site')

function inventory() {
  const records = read(root, 'git', ['worktree', 'list', '--porcelain', '-z']).split('\0\0')
  return records.filter(Boolean).map((record, i) => {
    const fields = record.split('\0')
    const path = fields[0].slice('worktree '.length)
    const branch = fields.find((s) => s.startsWith('branch '))?.slice('branch refs/heads/'.length)
    const head = fields.find((s) => s.startsWith('HEAD '))?.slice(5)
    const missing = !existsSync(join(path, '.git'))
    const file = missing || i === 0 ? null : settings(path)
    const info = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    return {
      path,
      branch,
      head,
      missing,
      info,
      locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
      primary: i === 0,
      name: info?.name ?? (i === 0 ? (branch === 'main' ? 'main' : 'primary') : (branch ?? head?.slice(0, 10))),
      port: info?.port ?? (i === 0 ? 5181 : null),
    }
  })
}
function find(name) {
  const matches = inventory().filter((w) => (name ? w.name === name : w.path === root))
  requireThat(matches.length === 1 && !matches[0].missing, 'Cannot identify the workspace. Run pnpm work:list.')
  return matches[0]
}

// Serialize changes to the set of reserved ports. Installs can run in parallel.
async function locked(action) {
  const lock = join(common, 'xpscapes.lock')
  const deadline = Date.now() + 10000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      requireThat(Date.now() < deadline, `Another workspace operation holds ${lock}. Check it before retrying.`)
      await wait(50)
    }
  }
  try {
    return await action()
  } finally {
    rmdirSync(lock)
  }
}
function available(port, host) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(false)
      else if (host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) resolve(true)
      else reject(error)
    })
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)))
  })
}
async function free(port) {
  return (await available(port, '127.0.0.1')) && (await available(port, '::1'))
}
async function nextPort() {
  const leased = new Set(inventory().map((w) => w.port))
  for (let port = 5182; port < 6182; port++) if (!leased.has(port) && (await free(port))) return port
  throw new Error('No preview port available.')
}

function prepare(cwd, name, branch, port, base) {
  const state = { name, branch, base, port }
  writeFileSync(settings(cwd), JSON.stringify(state) + '\n', { flag: 'wx' })
}
function checkName(name) {
  requireThat(
    name && valid(name) && !['main', 'primary'].includes(name),
    'Use a task name such as spatial-audio. The names main and primary are reserved.',
  )
}
function resolveBase(from) {
  let ref = from
  if (!ref) {
    if (git(root, 'remote').split('\n').includes('origin')) {
      run(root, 'git', ['fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main'])
      ref = 'refs/remotes/origin/main'
    } else ref = 'refs/heads/main'
  }
  return git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
}
function hasCommittedScape(base, prefix = '') {
  const contentPath = prefix ? `${prefix}/content` : 'content'
  const headerPath = prefix ? `${prefix}/scape.pal` : 'scape.pal'
  const entries = git(root, 'ls-tree', base, '--', contentPath, headerPath).split('\n').filter(Boolean)
  const hasContent = entries.some((line) => line.includes(' tree ') && line.endsWith('\t' + contentPath))
  const hasHeader = entries.some((line) => line.includes(' blob ') && line.endsWith('\t' + headerPath))
  return hasContent && hasHeader
}
async function create(name, args, scape = false) {
  checkName(name)
  const branch = (scape ? 'scape/' : 'work/') + name
  const parent = join(homedir(), '.codex', 'worktrees', name)
  const path = join(parent, basename(inventory()[0].path))
  const current = git(root, 'branch', '--show-current')
  const existing = scape && git(root, 'branch', '--list', branch)
  const remote = scape && git(root, 'branch', '-r', '--list', 'origin/' + branch)
  requireThat(!args.from || (!existing && !remote), 'That Scape already exists. Omit --from to open it.')
  const parentRef = !scape && current.startsWith('scape/') ? current : undefined
  const ref = existing ? 'refs/heads/' + branch : remote ? 'refs/remotes/origin/' + branch : (args.from ?? parentRef)
  const base = resolveBase(ref)
  requireThat(
    hasCommittedScape(base, 'examples/first-light') || hasCommittedScape(base),
    'Choose a commit with examples/first-light/ or root content/ and scape.pal. Use --from <branch>.',
  )
  await locked(async () => {
    requireThat(
      !inventory().some((w) => w.name === name || w.branch === branch) && !existsSync(path),
      'Task or path already in use.',
    )
    const port = await nextPort()
    const checkout = existing
      ? [path, branch]
      : remote
        ? ['--track', '-b', branch, path, 'refs/remotes/origin/' + branch]
        : ['-b', branch, path, base]
    run(root, 'git', ['worktree', 'add', ...checkout])
    prepare(path, name, branch, port, base)
  })
  return find(name)
}

async function setup(name) {
  const current = find()
  requireThat(!current.primary && current.branch, 'Run setup in a linked task worktree on a branch.')
  if (current.info) {
    requireThat(!name || name === current.name, 'Setup cannot rename a task.')
  } else {
    const task = name ?? (current.branch === 'main' ? 'architecture' : current.branch.split('/').at(-1))
    checkName(task)
    await locked(async () => {
      requireThat(!inventory().some((w) => w.path !== root && w.name === task), 'Task name in use.')
      prepare(root, task, current.branch, await nextPort(), current.head)
    })
  }
  return find()
}
async function finish(work, args) {
  console.log(
    `${work.name}  ${work.branch}  ${work.path}\nBase ${work.info.base}\nPreview http://localhost:${work.port}/`,
  )
  if (!args['skip-install']) {
    try {
      run(work.path, 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline'])
    } catch (e) {
      throw new Error(e.message + ' The checkout is intact. Run pnpm work:setup there to retry.')
    }
  }
  console.log('Open the folder in your editor. Run pnpm work:open ' + work.name + ' from the project.')
}
async function status(work) {
  if (work.missing) return 'missing'
  if (!work.port) return 'unassigned'
  if (await free(work.port)) return 'stopped'
  try {
    const res = await fetch('http://localhost:' + work.port + '/live/workspace', {
      signal: AbortSignal.timeout(750),
      redirect: 'error',
    })
    const expected = createHash('sha256')
      .update(realpathSync(playerDir(work.path)))
      .digest('hex')
    if (res.ok && (await res.text()) === expected) return 'running'
  } catch {
    /* An unrelated service can hold the port. */
  }
  return 'busy'
}
function scapeDir(work) {
  if (process.env.XPSCAPES_SCAPE?.trim()) return resolveScapeRoot(work.path)
  if (work.branch?.startsWith('scape/') && existsSync(join(work.path, 'scape.pal'))) return work.path
  const starter = resolveScapeRoot(work.path, {})
  if (existsSync(join(starter, 'scape.pal'))) return starter
  if (existsSync(join(work.path, 'scape.pal'))) return work.path
  return null
}
function scapeName(work) {
  const dir = scapeDir(work)
  if (!dir) return null
  try {
    return readTitle(dir)
  } catch {
    return 'Invalid scape.pal'
  }
}
async function list(args) {
  const prs = new Map()
  if (args.prs) {
    const data = read(root, 'gh', [
      'pr',
      'list',
      '--state',
      'open',
      '--limit',
      '200',
      '--json',
      'headRefName,number,isDraft',
    ])
    for (const pr of JSON.parse(data)) prs.set(pr.headRefName, '#' + pr.number + (pr.isDraft ? ' draft' : ''))
  }
  const rows = await Promise.all(
    inventory().map(async (work) => {
      const { name, branch, head, port, path, missing } = work
      const dirty = !missing && !!git(path, 'status', '--porcelain', '--untracked-files=normal')
      return {
        name,
        branch: branch ?? 'detached',
        head: head?.slice(0, 10),
        port,
        state: await status(work),
        dirty,
        locked: work.locked,
        scape: scapeName(work),
        pr: prs.get(branch) ?? null,
        path,
      }
    }),
  )
  if (args.json) console.log(JSON.stringify(rows, null, 2))
  else
    for (const row of rows) {
      const fields = [
        row.name,
        row.branch + '@' + row.head,
        row.port ? row.state + ' :' + row.port : row.state,
        row.state === 'missing' ? null : row.dirty ? 'Git changes' : 'Git clean',
        row.scape,
        row.locked && 'locked',
        row.pr,
      ]
      console.log(fields.filter(Boolean).join('  ') + '\n  ' + row.path)
    }
}
function check(work, args) {
  requireThat(!(args.site && args.all), 'Use either --site or --all.')
  const steps = ['format:check', 'typecheck', 'lint']
  if (!args.site) {
    const tests = ['tooling/workspace/work.test.mjs', 'tooling/workspace/team.test.mjs']
    run(work.path, process.execPath, ['--test', ...tests])
    for (const step of [...steps, 'test', 'build']) run(work.path, 'pnpm', [step])
  }
  if (args.site || args.all) {
    const site = siteDir(work.path)
    const sitePkg = JSON.parse(readFileSync(join(site, 'package.json'), 'utf8'))
    const siteSteps = sitePkg.scripts?.test ? [...steps, 'test', 'build'] : [...steps, 'build']
    for (const step of siteSteps) run(site, 'pnpm', [step])
  }
}
// A cached origin ref can outlive a deleted branch. Check the actual remote for handoff.
function publication(work) {
  if (!work.branch) return 'Detached HEAD. No branch to verify.'
  if (!git(work.path, 'remote').split('\n').includes('origin')) return 'No origin remote. Publication unverified.'
  const ref = 'refs/heads/' + work.branch
  const result = spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', ref], {
    cwd: work.path,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 10000,
  })
  const target = 'origin/' + work.branch
  if (result.status === 2) return target + ' is missing. This branch is local only.'
  if (result.status !== 0) return 'Could not verify ' + target + '. Check access and connectivity.'
  const hash = result.stdout.trim().split(/\s+/)[0]
  if (hash !== work.head) return target + ' points to ' + hash + '. Fetch and compare before sharing.'
  return target + ' matches HEAD.'
}

function handoff(work) {
  console.log(`${work.name}  ${work.branch ?? 'detached'}  ${work.path}\nHEAD ${work.head}`)
  if (work.port) console.log('Preview http://localhost:' + work.port + '/')
  if (work.info) {
    console.log('Base ' + work.info.base)
    run(work.path, 'git', ['log', '--oneline', work.info.base + '..HEAD'])
  }
  console.log('Scape', scapeName(work) ?? 'unavailable')
  console.log(publication(work))
  if (git(work.path, 'status', '--porcelain', '--untracked-files=normal'))
    console.log('Uncommitted changes stay in this worktree. They are outside the shared commit.')
  run(work.path, 'git', ['status', '--short', '--branch'])
}
async function serve(work, args) {
  requireThat(work.port, 'Run pnpm work:setup in that linked checkout first.')
  requireThat(await free(work.port), 'Port ' + work.port + ' is in use. Run pnpm work:list to check the preview.')
  requireThat(
    existsSync(playerDir(work.path)),
    'This checkout has no apps/player folder. Merge main into its branch, then run pnpm work:open again.',
  )
  const flags = ['--port', String(work.port), '--strictPort']
  flags.push('--host', args.lan ? '0.0.0.0' : 'localhost')
  if (!args['no-browser']) flags.push('--open')
  const dir = scapeDir(work)
  const env =
    !process.env.XPSCAPES_SCAPE?.trim() && dir === work.path ? { ...process.env, XPSCAPES_SCAPE: '.' } : process.env
  console.log(`${work.name}  http://localhost:${work.port}/`)
  run(playerDir(work.path), 'pnpm', ['exec', 'vite', ...flags], env)
}

async function remove(name) {
  checkName(name)
  await locked(async () => {
    const w = find(name)
    requireThat(
      !w.primary && w.info && w.branch === w.info.branch && w.branch !== 'main',
      'Remove only a registered task on its original branch.',
    )
    requireThat(w.path !== root, 'Run removal from a different checkout.')
    requireThat(!w.locked, 'Git has locked this worktree. Leave it in place.')
    requireThat(await free(w.port), 'Stop the preview first.')
    requireThat(
      !git(w.path, 'status', '--porcelain', '--untracked-files=normal'),
      'Commit or save all changes before removal.',
    )
    // Git removes ignored files too. Refuse unknown local state, including credentials.
    const ignored = read(w.path, 'git', ['status', '--porcelain', '--ignored=matching', '-z'])
      .split('\0')
      .filter((line) => line.startsWith('!! '))
      .map((line) => line.slice(3))
    const unknown = ignored.filter(
      (file) =>
        ![
          'node_modules/',
          'apps/player/node_modules/',
          'apps/player/dist/',
          'apps/site/node_modules/',
          'apps/site/.next/',
          'apps/site/next-env.d.ts',
          'apps/site/tsconfig.tsbuildinfo',
          'apps/node/node_modules/',
          'apps/vault/node_modules/',
          'packages/protocol/node_modules/',
          'packages/scape-core/node_modules/',
          'packages/plugins/node_modules/',
          'tooling/cli/node_modules/',
          'tooling/workspace/node_modules/',
          '.scape-live/',
          'examples/first-light/.scape-live/',
        ].includes(file) && basename(file) !== '.DS_Store',
    )
    requireThat(!unknown.length, 'Save these ignored files outside the checkout first: ' + unknown.join(', '))
    run(root, 'git', ['worktree', 'remove', w.path])
    console.log('Kept branch ' + w.branch)
  })
}

// Compare the two tips first. Use their common ancestor only to attribute differences.
function delta(json) {
  const base = git(root, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}')
  const rows = git(root, 'for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/scape/')
  const changes = (a, b) =>
    git(root, 'diff', '-z', '--name-only', '--no-renames', a, b, '--').split('\0').filter(Boolean)
  const report = rows
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [branch, head] = line.split(' ')
      const ancestor = git(root, 'merge-base', base, head)
      const files = changes(base, head)
      const own = new Set(changes(ancestor, head))
      const upstream = new Set(changes(ancestor, base))
      const { entry, media, author, program, unplayable, hasProgram } = classifyScapeFiles(files)
      const classes = { entry, media, author, program }
      const shared = files.filter((path) => classifyScapeFile(path) === null)
      const introduced = shared.filter((path) => own.has(path))
      const behind = shared.filter((path) => !own.has(path))
      const both = introduced.filter((path) => upstream.has(path))
      return { branch, head, ancestor, classes, unplayable, hasProgram, introduced, behind, both }
    })
  if (json) return console.log(JSON.stringify({ base, scapes: report }, null, 2))
  console.log('Fetched origin/main ' + base.slice(0, 8))
  for (const row of report) {
    console.log(
      row.branch +
        '@' +
        row.head.slice(0, 8) +
        '  piece ' +
        Object.values(row.classes).flat().length +
        (row.hasProgram ? '  programs ' + row.classes.program.length : '') +
        '  shared changes ' +
        row.introduced.length +
        '  updates from main ' +
        row.behind.length,
    )
    for (const file of row.introduced) console.log('  ' + file + (row.both.includes(file) ? ' (both changed)' : ''))
  }
}

async function main() {
  const [action, ...argv] = process.argv.slice(2)
  const options = {
    from: 'string',
    'skip-install': 'boolean',
    json: 'boolean',
    prs: 'boolean',
    'no-browser': 'boolean',
    lan: 'boolean',
    site: 'boolean',
    all: 'boolean',
  }
  const allowed = {
    new: ['from', 'skip-install'],
    scape: ['from', 'skip-install'],
    setup: ['skip-install'],
    list: ['json', 'prs'],
    delta: ['json'],
    path: [],
    open: ['no-browser', 'lan'],
    check: ['site', 'all'],
    handoff: [],
    remove: [],
  }
  requireThat(Object.hasOwn(allowed, action), usage)
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries(allowed[action].map((k) => [k, { type: options[k] }])),
  })
  const [task] = positionals
  requireThat(positionals.length <= (['list', 'delta'].includes(action) ? 0 : 1), usage)
  switch (action) {
    case 'new':
      return finish(await create(task, values), values)
    case 'scape':
      return finish(await create(task, values, true), values)
    case 'setup':
      return finish(await setup(task), values)
    case 'list':
      return list(values)
    case 'delta':
      return delta(values.json)
    case 'path':
      console.log(find(task).path)
      return
    case 'open':
      return serve(find(task), values)
    case 'check':
      return check(find(task), values)
    case 'handoff':
      return handoff(find(task))
    case 'remove':
      return remove(task)
  }
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
