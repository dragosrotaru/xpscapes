import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { deflateSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { TreeFault } from '../_domain/tree.ts'
import { GitReadFault, readBareRepository, readWorkTree, type GitReadCode } from './tree-git.ts'

// Throwaway repositories in the temp folder of the test. Raw trees come from `git hash-object -t tree --literally`
// where a rule needs a tree that Git would not make.

const base = mkdtempSync(join(tmpdir(), 'xpscapes-tree-git-'))
const home = join(base, 'home')
mkdirSync(home)
// The folders can hold 100 000 files: the removal can take more than the default 10 s on a loaded computer.
afterAll(() => rmSync(base, { recursive: true, force: true }), 600000)

const EXAMPLE_ID = 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38'
const PATH = process.env.PATH ?? ''

const ENV: NodeJS.ProcessEnv = {
  PATH,
  HOME: home,
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '1700000000 +0000',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_DATE: '1700000000 +0000',
}

let made = 0
const fresh = (name: string) => join(base, String(++made) + '-' + name)

// A synchronous Git call has a time limit: a Git that stops ends the test, not the whole run of the tests.
const GIT_LIMIT_MS = 120000
// An input larger than this goes to Git from a file, not through a pipe. A synchronous write of many MiB into the
// pipe of Git once waited without end, with Git idle.
const PIPE_INPUT_MAX = 64 * 1024
// The same limit for a direct call of Git that reads its output without the helper.
const LIMIT = { timeout: GIT_LIMIT_MS, killSignal: 'SIGKILL' } as const
let inputs = 0

function git(
  cwd: string,
  args: readonly string[],
  input?: string | Buffer,
  env: NodeJS.ProcessEnv = ENV,
  limitMs: number = GIT_LIMIT_MS,
): string {
  const size = typeof input === 'string' ? Buffer.byteLength(input) : (input?.length ?? 0)
  const file = size > PIPE_INPUT_MAX ? join(base, 'git-input-' + String(++inputs)) : undefined
  let fd: number | undefined
  try {
    if (file) {
      writeFileSync(file, input!)
      fd = openSync(file, 'r')
    }
    const result = spawnSync('git', args, {
      cwd,
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: limitMs,
      killSignal: 'SIGKILL',
      ...(fd === undefined ? { input } : { stdio: [fd, 'pipe', 'pipe'] }),
    })
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
      throw new Error('git ' + args[0] + ': no answer in ' + String(limitMs / 1000) + ' s (the time limit ended it)')
    if (result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + String(result.stderr))
    return result.stdout.toString('latin1').trim()
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (file) rmSync(file, { force: true })
  }
}

function init(name: string, format: 'sha1' | 'sha256' = 'sha1'): string {
  const repo = fresh(name)
  git(base, ['init', '-q', '-b', 'main', '--object-format=' + format, repo])
  return repo
}

const blob = (repo: string, bytes: string | Buffer) => git(repo, ['hash-object', '-w', '--stdin'], bytes)

type Raw = readonly [mode: string, name: string | Buffer, id: string]

function tree(repo: string, entries: readonly Raw[]): string {
  const data = Buffer.concat(
    entries.flatMap(([mode, name, id]) => [
      Buffer.from(mode + ' '),
      Buffer.from(name),
      Buffer.from([0]),
      Buffer.from(id, 'hex'),
    ]),
  )
  return git(repo, ['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'], data)
}

/** A commit of `treeId` on `main`. */
function commit(repo: string, treeId: string, parent?: string): string {
  const id = git(repo, ['commit-tree', ...(parent ? ['-p', parent] : []), '-m', 'x', treeId])
  git(repo, ['update-ref', 'refs/heads/main', id])
  return id
}

/** The tree of the example of the guide (docs/packages/protocol/tree1.md, 'The record'). */
function exampleTree(repo: string): string {
  const readme = blob(repo, 'hi\n')
  const target = blob(repo, 'README.md')
  return tree(repo, [
    ['100644', 'README.md', readme],
    ['120000', 'link', target],
    ['100755', 'run.sh', blob(repo, '#!/bin/sh\n')],
    ['100644', 'same.txt', target],
  ])
}

function example(name: string, format: 'sha1' | 'sha256' = 'sha1'): { repo: string; commit: string } {
  const repo = init(name, format)
  return { repo, commit: commit(repo, exampleTree(repo)) }
}

/** The loose object file of `id`. */
function looseFile(repo: string, id: string): string {
  return join(repo, git(repo, ['rev-parse', '--git-path', 'objects']), id.slice(0, 2), id.slice(2))
}

/** Writes the loose object of `id` with other content, as an attacker with write access to the folder can. */
function forge(repo: string, id: string, type: string, body: Buffer): void {
  const file = looseFile(repo, id)
  rmSync(file, { force: true })
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(type + ' ' + body.length + '\0'), body])))
}

async function refused(work: Promise<unknown>, code: GitReadCode): Promise<GitReadFault> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(GitReadFault)
  expect((error as GitReadFault).code).toBe(code)
  return error as GitReadFault
}

async function faulted(work: Promise<unknown>, code: string): Promise<TreeFault> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(TreeFault)
  expect((error as TreeFault).code).toBe(code)
  return error as TreeFault
}

/** A shell script that writes a marker file when a program starts it. */
function markerScript(dir: string, name: string, marker: string): string {
  const file = join(dir, name)
  writeFileSync(file, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n')
  chmodSync(file, 0o755)
  return file
}

/** A folder with a script named `git` in front of the PATH: it gives `PATH` for the environment. */
function fakeGit(name: string, body: string): string {
  const dir = fresh('fake-' + name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'git'), '#!/bin/sh\n' + body)
  chmodSync(join(dir, 'git'), 0o755)
  return dir + ':' + PATH
}

/** Runs `work` with changes to `process.env`, then restores each variable. */
async function withEnv<T>(vars: Record<string, string>, work: () => Promise<T>): Promise<T> {
  const before = new Map(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try {
    return await work()
  } finally {
    for (const [k, v] of before)
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
}

/**
 * The growth of the RSS of this process while `work` runs. A worker thread samples the RSS of the process every
 * 2 ms, so a peak inside synchronous code counts too.
 */
async function rssGrowth<T>(work: () => Promise<T>): Promise<{ result: T; growth: number }> {
  const peak = new Float64Array(new SharedArrayBuffer(8))
  const sampler = new Worker(
    "const a = new Float64Array(require('node:worker_threads').workerData);" +
      'setInterval(() => { a[0] = Math.max(a[0], process.memoryUsage().rss) }, 2)',
    { eval: true, workerData: peak.buffer },
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const before = process.memoryUsage().rss
    peak[0] = before
    const result = await work()
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { result, growth: Math.max(peak[0]!, process.memoryUsage().rss) - before }
  } finally {
    await sampler.terminate()
  }
}

const MiB = 1024 * 1024

// A test that bounds the growth of memory runs one more time when it fails. The measure depends on when the
// garbage collector runs, and under a high load of the computer one run can pass the bound; a reader that
// really holds too much passes it each time.
const MEASURED = { retry: 1 } as const

describe('readWorkTree and readBareRepository', { timeout: 120000 }, () => {
  it('gives the ID of the example of the guide for a sha1 and a sha256 repository', async () => {
    for (const format of ['sha1', 'sha256'] as const) {
      const { repo, commit: id } = example('example-' + format, format)
      const read = await readWorkTree(repo, 'HEAD', { algorithm: format })
      expect(read).toMatchObject({ tree: EXAMPLE_ID, commit: id, algorithm: format, entries: 4, fileBytes: 31 })
      expect(read.index).toBeNull()
      const paths = Array.from({ length: read.walk.count }, (_, i) => Buffer.from(read.walk.path(i)).toString())
      expect(paths).toEqual(['README.md', 'link', 'run.sh', 'same.txt'])
      expect(read.walk.mode(1)).toBe('120000')
      expect(read.walk.size(1)).toBe(9)
      expect(read.walk.id(0)).toHaveLength(format === 'sha1' ? 20 : 32)
      expect((await readWorkTree(repo, id)).tree).toBe(EXAMPLE_ID)
    }
  })

  it('gives the SHA-256 of the blob of each entry, for files and links, in a sha1 and a sha256 repository', async () => {
    for (const format of ['sha1', 'sha256'] as const) {
      const { repo } = example('digests-' + format, format)
      const { walk } = await readWorkTree(repo, 'HEAD', { algorithm: format })
      const bytes = ['hi\n', 'README.md', '#!/bin/sh\n', 'README.md']
      expect(walk.count).toBe(bytes.length)
      for (let i = 0; i < walk.count; i++) {
        // The raw bytes that Git stores for the entry: the content of a file, the target of a link.
        const id = Buffer.from(walk.id(i)).toString('hex')
        const stored = spawnSync('git', ['cat-file', 'blob', id], { cwd: repo, env: ENV, ...LIMIT }).stdout
        expect(stored.toString()).toBe(bytes[i])
        expect(Buffer.from(walk.sha256(i)).toString('hex')).toBe(createHash('sha256').update(stored).digest('hex'))
      }
      expect(walk.mode(1)).toBe('120000')
      // The link and the file with the same bytes share one blob, so they give one digest.
      expect(Buffer.from(walk.sha256(1)).equals(walk.sha256(3))).toBe(true)
    }
  })

  it('gives the same ID for a commit made by git add and commit, and the index of stage 0 when asked', async () => {
    const repo = init('checkout')
    writeFileSync(join(repo, 'README.md'), 'hi\n')
    spawnSync('ln', ['-s', 'README.md', join(repo, 'link')])
    writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(repo, 'same.txt'), 'README.md')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'x'])
    const read = await readWorkTree(repo, 'HEAD', { index: true })
    expect(read.tree).toBe(EXAMPLE_ID)
    const index = read.index!
    expect(index.count).toBe(read.walk.count)
    for (let i = 0; i < index.count; i++) {
      expect(index.path(i)).toEqual(read.walk.path(i))
      expect(index.mode(i)).toBe(read.walk.mode(i))
      expect(index.id(i)).toEqual(read.walk.id(i))
      expect(index.size(i)).toBe(-1)
    }
    writeFileSync(join(repo, 'README.md'), 'changed\n')
    git(repo, ['add', 'README.md'])
    const staged = (await readWorkTree(repo, 'HEAD', { index: true })).index!
    expect(staged.id(0)).not.toEqual(read.walk.id(0))
  })

  it('reads a bare clone as readWorkTree reads the clone, and each refuses the other kind', async () => {
    for (const format of ['sha1', 'sha256'] as const) {
      const { repo, commit: id } = example('bare-src-' + format, format)
      const bare = fresh('bare-' + format + '.git')
      git(base, ['clone', '-q', '--bare', repo, bare])
      const fromBare = await readBareRepository(bare, id, { algorithm: format })
      const { walk: _walk, index: _index, ...fromClone } = await readWorkTree(repo, id)
      expect(fromBare).toEqual(fromClone)
      expect(fromBare.tree).toBe(EXAMPLE_ID)
      await refused(readBareRepository(repo, id), 'not-bare')
      await refused(readBareRepository(join(repo, '.git'), id), 'not-bare')
      await refused(readWorkTree(bare, id), 'not-top')
      await refused(readBareRepository(bare, id, { algorithm: format === 'sha1' ? 'sha256' : 'sha1' }), 'object-format')
    }
  })

  it('refuses a folder below the top of the repository and core.worktree', async () => {
    const { repo } = example('below')
    mkdirSync(join(repo, 'sub'))
    await refused(readWorkTree(join(repo, 'sub'), 'HEAD'), 'not-top')
    const other = fresh('elsewhere')
    mkdirSync(other)
    git(repo, ['config', 'core.worktree', other])
    await refused(readWorkTree(repo, 'HEAD'), 'not-top')
    await refused(readWorkTree(join(base, 'no-such-folder'), 'HEAD'), 'not-top')
  })

  it('reads a worktree whose .git is a file', async () => {
    const { repo } = example('main-of-worktree')
    const worktree = fresh('worktree')
    git(repo, ['worktree', 'add', '-q', '--detach', worktree, 'main'])
    expect((await readWorkTree(worktree, 'HEAD')).tree).toBe(EXAMPLE_ID)
  })

  it('refuses a commit ID that is a branch name, a short ID or a text that starts with a dash', async () => {
    const { repo, commit: id } = example('revisions')
    for (const rev of ['main', id.slice(0, 12), '--output=x', '-h', 'HEAD~0', id.toUpperCase(), ''])
      await refused(readWorkTree(repo, rev), 'no-commit')
    await refused(readBareRepository(repo, 'HEAD'), 'not-bare')
    // A branch with the name of an ID that is not an object here: Git would read the branch.
    const fake = 'ab'.repeat(20)
    git(repo, ['branch', fake, 'main'])
    const fault = await refused(readWorkTree(repo, fake), 'no-commit')
    expect(fault.detail).toBe(fake)
    // A tree ID is not a commit.
    await refused(readWorkTree(repo, git(repo, ['rev-parse', 'main^{tree}'])), 'no-commit')
  })

  it('refuses a forged blob, a forged subtree and a forged commit object', async () => {
    const repo = init('forged')
    const inner = tree(repo, [['100644', 'x', blob(repo, 'x\n')]])
    const file = blob(repo, 'original\n')
    const top = tree(repo, [
      ['100644', 'a', file],
      ['40000', 'd', inner],
    ])
    const id = commit(repo, top)
    expect((await readWorkTree(repo, 'HEAD')).entries).toBe(2)

    forge(repo, file, 'blob', Buffer.from('forged!!!\n'))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('a')
    forge(repo, file, 'blob', Buffer.from('original\n'))

    const other = tree(repo, [['100644', 'y', blob(repo, 'y\n')]])
    forge(
      repo,
      inner,
      'tree',
      Buffer.from(spawnSync('git', ['cat-file', 'tree', other], { cwd: repo, env: ENV, ...LIMIT }).stdout),
    )
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('d')

    const third = fresh('forged-commit')
    git(base, ['init', '-q', '-b', 'main', third])
    const real = commit(third, exampleTree(third))
    const elsewhere = tree(third, [['100644', 'z', blob(third, 'z\n')]])
    const body = spawnSync('git', ['cat-file', 'commit', real], { cwd: third, env: ENV, ...LIMIT }).stdout.toString(
      'latin1',
    )
    forge(third, real, 'commit', Buffer.from(body.replace(/^tree [0-9a-f]+/, 'tree ' + elsewhere), 'latin1'))
    expect((await refused(readWorkTree(third, real), 'changed')).detail).toBe('commit ' + real)
    expect(id).toMatch(/^[0-9a-f]{40}$/)
  })

  it('refuses a forged subtree in an alternate object store, and reads the store when it holds true objects', async () => {
    const { repo, commit: id } = example('alternate-src')
    const shared = fresh('alternate')
    git(base, ['clone', '-q', '--shared', repo, shared])
    expect((await readWorkTree(shared, id)).tree).toBe(EXAMPLE_ID)
    const blobId = git(repo, ['rev-parse', 'main:README.md'])
    forge(repo, blobId, 'blob', Buffer.from('ho\n'))
    expect((await refused(readWorkTree(shared, id), 'changed')).detail).toBe('README.md')
  })

  it('refuses a tree object that is a blob, a blob that is a tree, and bad tree bytes', async () => {
    const repo = init('types')
    const file = blob(repo, 'x\n')
    const sub = tree(repo, [['100644', 'x', file]])
    commit(repo, tree(repo, [['100644', 'f', sub]]))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('f')
    commit(repo, tree(repo, [['40000', 'd', file]]))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('d')
    // An entry cut short: the raw ID has 19 bytes.
    const cut = git(
      repo,
      ['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'],
      Buffer.concat([Buffer.from('100644 a\0'), Buffer.from(file, 'hex').subarray(0, 19)]),
    )
    commit(repo, cut)
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('/')
  })

  it('stops a tree bomb of shared empty subtrees at the first empty tree, and one of files at entry 100 001', async () => {
    const repo = init('bomb')
    const empty = tree(repo, [])
    let level = empty
    for (let depth = 0; depth < 3; depth++)
      level = tree(
        repo,
        Array.from({ length: 1000 }, (_, i) => ['40000', 'd' + String(i).padStart(4, '0'), level] as const),
      )
    commit(repo, level)
    const started = Date.now()
    const fault = await faulted(readWorkTree(repo, 'HEAD'), 'empty-folder')
    expect(fault.text).toBe(
      'The folder d0000/d0000/d0000 is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.',
    )
    expect(Date.now() - started).toBeLessThan(60000)

    let full = tree(repo, [['100644', 'f', blob(repo, '')]])
    for (let depth = 0; depth < 3; depth++)
      full = tree(
        repo,
        Array.from({ length: 1000 }, (_, i) => ['40000', 'd' + String(i).padStart(4, '0'), full] as const),
      )
    commit(repo, full)
    const at = Date.now()
    await faulted(readWorkTree(repo, 'HEAD'), 'entries')
    expect(Date.now() - at).toBeLessThan(80000)
  })

  it('refuses an empty tree, a submodule, a mode that is not canonical, and a name that is empty or holds a slash', async () => {
    const repo = init('rules')
    const file = blob(repo, 'x\n')
    commit(repo, tree(repo, []))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'empty-folder')).text).toBe(
      'The tree of the commit is empty. A release must hold files.',
    )
    commit(
      repo,
      tree(repo, [
        ['40000', 'e', tree(repo, [])],
        ['100644', 'f', file],
      ]),
    )
    await faulted(readWorkTree(repo, 'HEAD'), 'empty-folder')
    commit(
      repo,
      tree(repo, [
        ['100644', 'a', file],
        ['160000', 'sm', git(repo, ['rev-parse', 'HEAD'])],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'submodule')).text).toBe(
      'The path sm is a submodule. A release cannot hold a submodule.',
    )
    for (const mode of ['100664', '100600', '120755', '040000', '0', '777777', '140000']) {
      commit(
        repo,
        tree(repo, [
          ['100644', 'a', file],
          [mode, 'f', file],
        ]),
      )
      expect((await faulted(readWorkTree(repo, 'HEAD'), 'mode')).text).toBe(
        'The path f has the Git mode ' + mode + '. A release holds only the modes 100644, 100755 and 120000.',
      )
    }
    commit(repo, tree(repo, [['100644', 'a/b', file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'tree-name')).text).toBe(
      'A Git tree in a/b holds a name that is empty or holds "/". Git does not make such a tree.',
    )
    commit(repo, tree(repo, [['100644', '', file]]))
    await faulted(readWorkTree(repo, 'HEAD'), 'tree-name')
  })

  it('keeps the stored order: an unsorted tree and a duplicate entry are F15', async () => {
    const repo = init('order')
    const file = blob(repo, 'x\n')
    commit(
      repo,
      tree(repo, [
        ['100644', 'b', file],
        ['100644', 'a', file],
      ]),
    )
    await faulted(readWorkTree(repo, 'HEAD'), 'order')
    commit(
      repo,
      tree(repo, [
        ['100644', 'a', file],
        ['100644', 'a', file],
      ]),
    )
    await faulted(readWorkTree(repo, 'HEAD'), 'order')
  })

  it('carries a newline and bytes that are not UTF-8 as bytes into the refusal', async () => {
    const repo = init('bytes')
    const file = blob(repo, 'x\n')
    commit(repo, tree(repo, [['100644', 'a\nb', file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'control')).text).toBe(
      'The path a\\u{A}b holds a control character.',
    )
    commit(repo, tree(repo, [['100644', Buffer.from([0x63, 0x61, 0x66, 0xe9]), file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'utf8')).text).toBe('The path caf\\xE9 is not UTF-8.')
    commit(
      repo,
      tree(repo, [
        ['100644', 'Strasse.ts', file],
        ['100644', 'Straße.ts', file],
      ]),
    )
    await faulted(readWorkTree(repo, 'HEAD'), 'collision')
  })

  it('refuses a link whose target holds a NUL byte, and a path over 1024 bytes before the walk enters it', async () => {
    const repo = init('link-nul')
    commit(repo, tree(repo, [['120000', 'l', blob(repo, Buffer.from('abc\0def'))]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'link-nul')).text).toBe(
      'The link l holds a NUL byte in its target. No disk can hold this link.',
    )
    // Six folders of 200 bytes: the walk refuses the sixth before it reads its tree.
    let deep = tree(repo, [['100644', 'f', blob(repo, '')]])
    for (let i = 0; i < 6; i++) deep = tree(repo, [['40000', 'a'.repeat(200), deep]])
    commit(repo, deep)
    const fault = await faulted(readWorkTree(repo, 'HEAD'), 'path-long')
    expect(fault.text).toBe('The path ' + Array(6).fill('a'.repeat(200)).join('/') + ' is longer than 1024 bytes.')
  })

  it('refuses a missing object and a damaged one, and never fetches', async () => {
    const { repo } = example('missing')
    const readme = git(repo, ['rev-parse', 'main:README.md'])
    rmSync(looseFile(repo, readme))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'missing')).detail).toBe('README.md')
    writeFileSync(looseFile(repo, readme), Buffer.from('not zlib'))
    await refused(readWorkTree(repo, 'HEAD'), 'missing')
  })

  it('reads a shallow clone', async () => {
    const { repo, commit: first } = example('shallow-src')
    const second = commit(repo, exampleTree(repo), first)
    const shallow = fresh('shallow')
    git(base, ['clone', '-q', '--depth', '1', 'file://' + repo, shallow])
    expect(git(shallow, ['rev-parse', '--is-shallow-repository'])).toBe('true')
    expect((await readWorkTree(shallow, second)).tree).toBe(EXAMPLE_ID)
  })

  it('refuses a partial clone with missing blobs and starts no remote helper', async () => {
    const { repo } = example('promisor-src')
    git(repo, ['config', 'uploadpack.allowFilter', 'true'])
    const partial = fresh('partial')
    git(base, ['clone', '-q', '--no-checkout', '--filter=blob:none', 'file://' + repo, partial])
    const bin = fresh('helper-bin')
    mkdirSync(bin)
    const marker = join(bin, 'helper-ran')
    markerScript(bin, 'git-remote-xmarker', marker)
    git(partial, ['config', 'remote.origin.url', 'xmarker::nowhere'])
    // The helper runs when Git fetches without the options of the reader.
    spawnSync('git', ['fetch', 'origin'], { cwd: partial, env: { ...ENV, PATH: bin + ':' + PATH }, ...LIMIT })
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
    await withEnv({ PATH: bin + ':' + PATH }, async () => {
      await refused(readWorkTree(partial, 'HEAD'), 'missing')
      const bare = fresh('partial-bare.git')
      git(base, ['clone', '-q', '--bare', '--filter=blob:none', 'file://' + repo, bare])
      git(bare, ['config', 'remote.origin.url', 'xmarker::nowhere'])
      await refused(readBareRepository(bare, git(bare, ['rev-parse', 'main'])), 'missing')
    })
    expect(existsSync(marker)).toBe(false)
  })

  it('ignores replace refs and a grafts file', async () => {
    const { repo, commit: id } = example('replace')
    const readme = git(repo, ['rev-parse', 'main:README.md'])
    git(repo, ['replace', readme, blob(repo, 'replaced\n')])
    const other = commit(repo, tree(repo, [['100644', 'other', blob(repo, 'o\n')]]))
    git(repo, ['update-ref', 'refs/heads/main', id])
    git(repo, ['replace', '-f', id, other])
    writeFileSync(join(repo, '.git', 'info', 'grafts'), id + ' ' + other + '\n')
    expect(git(repo, ['cat-file', 'blob', readme])).toBe('replaced')
    expect((await readWorkTree(repo, id)).tree).toBe(EXAMPLE_ID)
    expect((await readWorkTree(repo, 'HEAD')).tree).toBe(EXAMPLE_ID)
  })

  it('starts no program of a hostile config', async () => {
    const { repo, commit: id } = example('hostile')
    const bin = fresh('hostile-bin')
    mkdirSync(join(bin, 'hooks'), { recursive: true })
    const marker = (name: string) => join(bin, name + '-ran')
    const settings: [string, string][] = [
      ['core.fsmonitor', markerScript(bin, 'fsmonitor', marker('fsmonitor'))],
      ['core.hooksPath', join(bin, 'hooks')],
      ['core.pager', markerScript(bin, 'pager', marker('pager'))],
      ['pager.cat-file', markerScript(bin, 'pager2', marker('pager2'))],
      ['alias.cat-file', '!' + markerScript(bin, 'alias', marker('alias'))],
      ['alias.version', '!' + markerScript(bin, 'alias2', marker('alias2'))],
      ['core.sshCommand', markerScript(bin, 'ssh', marker('ssh'))],
      ['gpg.program', markerScript(bin, 'gpg', marker('gpg'))],
      ['log.showSignature', 'true'],
      ['core.askPass', markerScript(bin, 'askpass', marker('askpass'))],
    ]
    for (const name of ['post-checkout', 'pre-commit', 'reference-transaction', 'post-index-change'])
      markerScript(join(bin, 'hooks'), name, marker('hook-' + name))
    for (const [key, value] of settings) git(repo, ['config', key, value])
    const read = await readWorkTree(repo, id, { index: true })
    expect(read.tree).toBe(EXAMPLE_ID)
    const bare = fresh('hostile.git')
    git(base, ['clone', '-q', '--bare', repo, bare])
    for (const [key, value] of settings) git(bare, ['config', key, value])
    expect((await readBareRepository(bare, id)).tree).toBe(EXAMPLE_ID)
    const ran = [
      'fsmonitor',
      'pager',
      'pager2',
      'alias',
      'alias2',
      'ssh',
      'gpg',
      'askpass',
      ...['post-checkout', 'pre-commit', 'reference-transaction', 'post-index-change'].map((n) => 'hook-' + n),
    ].filter((n) => existsSync(marker(n)))
    expect(ran).toEqual([])
  })

  it('gives hostile GIT_ variables of the caller no effect', async () => {
    const { repo, commit: id } = example('env')
    git(repo, ['read-tree', 'main'])
    const decoy = init('env-decoy')
    commit(decoy, tree(decoy, [['100644', 'decoy', blob(decoy, 'decoy\n')]]))
    const bin = fresh('env-bin')
    mkdirSync(bin)
    const marker = join(bin, 'fsmonitor-ran')
    const script = markerScript(bin, 'fsmonitor', marker)
    const decoyGit = join(decoy, '.git')
    const read = await withEnv(
      {
        GIT_DIR: decoyGit,
        GIT_WORK_TREE: decoy,
        GIT_OBJECT_DIRECTORY: join(decoyGit, 'objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(decoyGit, 'objects'),
        GIT_INDEX_FILE: join(decoyGit, 'index'),
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='" + script + "'",
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: script,
        GIT_CONFIG: join(decoyGit, 'config'),
        GIT_REPLACE_REF_BASE: 'refs/heads/',
        GIT_GRAFT_FILE: join(bin, 'grafts'),
        GIT_EXEC_PATH: bin,
        GIT_NAMESPACE: 'x',
        GIT_COMMON_DIR: decoyGit,
        GIT_SSH_COMMAND: script,
        GIT_PAGER: script,
        GIT_TRACE: join(bin, 'trace'),
      },
      () => readWorkTree(repo, id, { index: true }),
    )
    expect(read.tree).toBe(EXAMPLE_ID)
    expect(read.index!.count).toBe(4)
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(bin, 'trace'))).toBe(false)
  })

  it('stops a Git that waits on a FIFO in place of a config file: the idle limit and the total limit', async () => {
    const { repo, commit: id } = example('fifo')
    rmSync(join(repo, '.git', 'config'))
    spawnSync('mkfifo', [join(repo, '.git', 'config')])
    let started = Date.now()
    expect((await refused(readWorkTree(repo, id, { idleMs: 500 }), 'timeout')).detail).toBe('idle')
    expect(Date.now() - started).toBeLessThan(60000)
    started = Date.now()
    expect((await refused(readWorkTree(repo, id, { totalMs: 700 }), 'timeout')).detail).toBe('total')
    expect(Date.now() - started).toBeLessThan(60000)

    const alternates = example('fifo-alternates')
    spawnSync('mkfifo', [join(alternates.repo, '.git', 'objects', 'info', 'alternates')])
    await refused(readWorkTree(alternates.repo, alternates.commit, { idleMs: 500 }), 'timeout')
  })

  it('refuses a Git older than 2.44, dubious ownership and a Git that ends on a signal', async () => {
    const { repo } = example('fake-git')
    await withEnv({ PATH: fakeGit('old', 'echo "git version 2.39.5"\n') }, async () => {
      expect((await refused(readWorkTree(repo, 'HEAD'), 'git-old')).detail).toBe('2.39.5')
    })
    const later = 'if [ "$1" = version ]; then echo "git version 2.54.0 (Apple Git-150)"; exit 0; fi\n'
    await withEnv(
      {
        PATH: fakeGit(
          'dubious',
          later + 'echo "fatal: detected dubious ownership in repository at \'/x\'" >&2\nexit 128\n',
        ),
      },
      async () => {
        const fault = await refused(readWorkTree(repo, 'HEAD'), 'dubious')
        expect(fault.detail).toBe("fatal: detected dubious ownership in repository at '/x'")
      },
    )
    await withEnv({ PATH: fakeGit('signal', later + 'kill -KILL $$\n') }, async () => {
      expect((await refused(readWorkTree(repo, 'HEAD'), 'signal')).detail).toBe('SIGKILL')
    })
    await withEnv({ PATH: fakeGit('failed', later + 'echo "fatal: something" >&2\nexit 1\n') }, async () => {
      expect((await refused(readBareRepository(repo, 'ab'.repeat(20)), 'failed')).detail).toBe('fatal: something')
    })
  })

  it('gives the error of Git when a config includes /dev/zero', async () => {
    const { repo, commit: id } = example('include-zero')
    git(repo, ['config', 'include.path', '/dev/zero'])
    const fault = await refused(readWorkTree(repo, id), 'failed')
    expect(fault.detail).toBe('fatal: bad config line 1 in file /dev/zero')
  })

  it('keeps 100 000 entries inside the memory bound of the reader', { timeout: 600000, ...MEASURED }, async () => {
    const repo = init('many')
    // 100 folders of 999 files with paths of about 100 bytes, each file with a blob of its own: 100 000 entries.
    const count = 99900
    const lines: string[] = []
    for (let i = 0; i < count; i++) lines.push('blob', 'mark :' + (i + 1), 'data ' + (String(i).length + 1), String(i))
    lines.push('commit refs/heads/main', 'committer Test <test@example.invalid> 1700000000 +0000', 'data 1', 'x')
    for (let i = 0; i < count; i++) {
      const folder = 'folder-of-the-scape-number-' + String(Math.floor(i / 999)).padStart(3, '0')
      const name = 'a-file-with-a-long-name-for-the-memory-test-' + String(i).padStart(6, '0') + '-of-the-scape.txt'
      lines.push('M 100644 :' + (i + 1) + ' ' + folder + '/' + name)
    }
    // About 10 MiB of input for 100 000 objects: the limit of the test itself, not the 120 s of one call.
    git(repo, ['fast-import', '--quiet'], lines.join('\n') + '\n', ENV, 600000)
    const { result, growth } = await rssGrowth(() => readWorkTree(repo, 'HEAD'))
    expect(result.entries).toBe(count)
    expect(growth).toBeLessThan(256 * MiB)
  })

  it('streams a 300 MiB blob inside the memory bound', { timeout: 300000, ...MEASURED }, async () => {
    const repo = init('big')
    const file = join(base, 'big.bin')
    const fd = openSync(file, 'w')
    const chunk = Buffer.alloc(MiB, 0x61)
    for (let i = 0; i < 300; i++) writeSync(fd, chunk)
    closeSync(fd)
    const big = git(repo, ['hash-object', '-w', file], undefined, ENV, 300000)
    rmSync(file)
    commit(repo, tree(repo, [['100644', 'big.bin', big]]))
    const { result, growth } = await rssGrowth(() => readWorkTree(repo, 'HEAD'))
    expect(result.fileBytes).toBe(300 * MiB)
    expect(growth).toBeLessThan(256 * MiB)
  })
})
