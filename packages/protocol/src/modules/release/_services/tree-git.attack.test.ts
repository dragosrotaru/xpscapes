import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { createDeflate, deflateSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { TreeFault } from '../_domain/tree.ts'
import { GitReadFault, readBareRepository, readWorkTree, type GitReadCode } from './tree-git.ts'

// Attacks on the Git reader (the guide docs/packages/protocol/tree1.md, 'The Git reader'). Each test builds a
// throwaway repository in the temp folder of the test. Raw trees come from `git hash-object -t tree --literally`;
// forged objects are written as loose files or into the index of a pack, as a person with write access to the folder
// can.

const base = mkdtempSync(join(tmpdir(), 'xpscapes-tree-git-attack-'))
const home = join(base, 'home')
mkdirSync(home)
// The folders can hold 100 000 files: the removal can take more than the default 10 s on a loaded computer.
afterAll(() => rmSync(base, { recursive: true, force: true }), 600000)

const EXAMPLE_ID = 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38'
const PATH = process.env.PATH ?? ''
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { env: { PATH } }).stdout.toString().trim()
const MiB = 1024 * 1024

// A test that bounds the growth of memory runs one more time when it fails. The measure depends on when the
// garbage collector runs, and under a high load of the computer one run can pass the bound; a reader that
// really holds too much passes it each time.
const MEASURED = { retry: 1 } as const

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
// An input larger than this goes to Git from a file, not through a pipe. A synchronous write of 8 MiB into the pipe
// of Git once waited without end, with Git idle.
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
      maxBuffer: 64 * MiB,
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

type Raw = readonly [mode: string | Buffer, name: string | Buffer, id: string]

function treeBytes(entries: readonly Raw[]): Buffer {
  return Buffer.concat(
    entries.flatMap(([mode, name, id]) => [
      Buffer.from(mode),
      Buffer.from(' '),
      Buffer.from(name),
      Buffer.from([0]),
      Buffer.from(id, 'hex'),
    ]),
  )
}

const tree = (repo: string, entries: readonly Raw[]) =>
  git(repo, ['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'], treeBytes(entries))

function commit(repo: string, treeId: string): string {
  const id = git(repo, ['commit-tree', '-m', 'x', treeId])
  git(repo, ['update-ref', 'refs/heads/main', id])
  return id
}

function exampleTree(repo: string): string {
  const target = blob(repo, 'README.md')
  return tree(repo, [
    ['100644', 'README.md', blob(repo, 'hi\n')],
    ['120000', 'link', target],
    ['100755', 'run.sh', blob(repo, '#!/bin/sh\n')],
    ['100644', 'same.txt', target],
  ])
}

function example(name: string): { repo: string; commit: string } {
  const repo = init(name)
  return { repo, commit: commit(repo, exampleTree(repo)) }
}

const looseFile = (repo: string, id: string) => join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2))

function forge(repo: string, id: string, type: string, body: Buffer): void {
  const file = looseFile(repo, id)
  rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(type + ' ' + body.length + '\0'), body])))
}

/** Writes a loose blob of `size` zero bytes as a stream (the zlib form of zeros is small) and gives its ID. */
async function zeroBlob(repo: string, size: number): Promise<string> {
  const temp = join(repo, '.git', 'objects', 'zero.tmp')
  const sha = createHash('sha1')
  const fd = openSync(temp, 'w')
  const deflate = createDeflate({ level: 1 })
  deflate.on('data', (chunk: Buffer) => writeSync(fd, chunk))
  const ended = new Promise((resolve) => deflate.on('end', resolve))
  const write = (bytes: Buffer) =>
    new Promise<void>((resolve) => {
      sha.update(bytes)
      if (deflate.write(bytes)) resolve()
      else deflate.once('drain', resolve)
    })
  await write(Buffer.from('blob ' + size + '\0'))
  const zero = Buffer.alloc(4 * MiB)
  for (let left = size; left > 0; left -= zero.length) await write(zero.subarray(0, Math.min(left, zero.length)))
  deflate.end()
  await ended
  closeSync(fd)
  const id = sha.digest('hex')
  mkdirSync(dirname(looseFile(repo, id)), { recursive: true })
  renameSync(temp, looseFile(repo, id))
  return id
}

async function outcome(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    (value) => value,
    (e: unknown) => e,
  )
}

async function refused(work: Promise<unknown>, code: GitReadCode): Promise<GitReadFault> {
  const error = await outcome(work)
  expect(error).toBeInstanceOf(GitReadFault)
  expect((error as GitReadFault).code).toBe(code)
  return error as GitReadFault
}

async function faulted(work: Promise<unknown>, code: string): Promise<TreeFault> {
  const error = await outcome(work)
  expect(error).toBeInstanceOf(TreeFault)
  expect((error as TreeFault).code).toBe(code)
  return error as TreeFault
}

/** Gives the answer of `work`, or the text 'no answer' when it does not end in `ms`. */
async function within(ms: number, work: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('no answer'), ms)
  })
  try {
    return await Promise.race([outcome(work), late])
  } finally {
    clearTimeout(timer)
  }
}

/** A folder with a script named `git` in front of the PATH. `body` runs before the real Git. */
function fakeGit(name: string, body: string): string {
  const dir = fresh('fake-' + name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'git'), '#!/bin/sh\n' + body)
  chmodSync(join(dir, 'git'), 0o755)
  return dir + ':' + PATH
}

async function withPath<T>(path: string, work: () => Promise<T>): Promise<T> {
  const before = process.env.PATH
  process.env.PATH = path
  try {
    return await work()
  } finally {
    process.env.PATH = before
  }
}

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

/** Swaps the pack index entries (offset and CRC) of two objects, so that Git gives the bytes of one for the other. */
function swapInPack(repo: string, a: string, b: string): void {
  const packs = join(repo, '.git', 'objects', 'pack')
  const name = readdirSync(packs).find((f) => f.endsWith('.idx'))!
  const idx = readFileSync(join(packs, name))
  const count = idx.readUInt32BE(8 + 255 * 4)
  const ids = 8 + 1024
  const crcs = ids + count * 20
  const offsets = crcs + count * 4
  const at = (id: string) => {
    for (let i = 0; i < count; i++) if (idx.subarray(ids + i * 20, ids + i * 20 + 20).toString('hex') === id) return i
    throw new Error('not in the pack: ' + id)
  }
  const [i, j] = [at(a), at(b)]
  for (const table of [crcs, offsets]) {
    const x = idx.readUInt32BE(table + i * 4)
    idx.writeUInt32BE(idx.readUInt32BE(table + j * 4), table + i * 4)
    idx.writeUInt32BE(x, table + j * 4)
  }
  chmodSync(join(packs, name), 0o644)
  writeFileSync(join(packs, name), idx)
}

const order = (p: string, q: string) =>
  'The tree lists ' + p + ' after ' + q + '. A Git tree lists each path once, in the order of its bytes.'

/** A fake Git that runs `body` for the `cat-file --batch` calls and the real Git for the others. */
const onBatch = (body: string) =>
  'case " $* " in *" cat-file --batch "*) ' + body + ' ;; esac\nexec "' + REAL_GIT + '" "$@"\n'

describe('attacks on the Git reader', { timeout: 180000 }, () => {
  it('refuses a tree that lists one folder name two or three times, at the top and deep (F15)', async () => {
    const repo = init('dup-folder')
    const bx = blob(repo, 'x\n')
    const by = blob(repo, 'y\n')
    const x = tree(repo, [['100644', 'x', bx]])
    const y = tree(repo, [['100644', 'y', by]])
    const z = tree(repo, [['100644', 'z', blob(repo, 'z\n')]])
    commit(
      repo,
      tree(repo, [
        ['40000', 'a', x],
        ['40000', 'a', y],
      ]),
    )
    // Git itself shows the two folders as one: ls-tree -r lists a/x and a/y.
    expect(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).toEqual(['a/x', 'a/y'])
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a/', 'a/'))
    // The joined tree (what a checkout shows) is a valid tree of its own.
    const joined = tree(repo, [
      [
        '40000',
        'a',
        tree(repo, [
          ['100644', 'x', bx],
          ['100644', 'y', by],
        ]),
      ],
    ])
    commit(repo, joined)
    const good = (await readWorkTree(repo, 'HEAD')).tree
    commit(
      repo,
      tree(repo, [
        ['40000', 'a', x],
        ['40000', 'a', y],
        ['40000', 'a', z],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a/', 'a/'))
    const deep = tree(repo, [
      [
        '40000',
        'd',
        tree(repo, [
          ['40000', 'e', x],
          ['40000', 'e', y],
        ]),
      ],
      ['100644', 'f', blob(repo, 'f\n')],
    ])
    commit(repo, tree(repo, [['40000', 'top', deep]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('top/d/e/', 'top/d/e/'))
    // The bare reader gives the same answer.
    const id = git(repo, ['rev-parse', 'HEAD'])
    const bare = fresh('dup-bare.git')
    git(base, ['clone', '-q', '--bare', '--no-local', repo, bare])
    expect((await faulted(readBareRepository(bare, id), 'order')).text).toBe(order('top/d/e/', 'top/d/e/'))
    expect(good).toMatch(/^tree1:/)
  })

  it('a folder before a file of the same name and an unsorted tree are F15; Git order passes', async () => {
    const repo = init('git-order')
    const file = blob(repo, 'x\n')
    const sub = tree(repo, [['100644', 'x', file]])
    commit(
      repo,
      tree(repo, [
        ['40000', 'a', sub],
        ['100644', 'a', file],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a', 'a/'))
    commit(
      repo,
      tree(repo, [
        ['40000', 'b', sub],
        ['100644', 'a', file],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a', 'b/'))
    commit(
      repo,
      tree(repo, [
        ['100644', 'b', file],
        ['100644', 'a', file],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a', 'b'))
    // F15 comes when the tree is parsed: before a fault inside a folder that comes first.
    commit(
      repo,
      tree(repo, [
        ['40000', 'b', tree(repo, [['160000', 'sm', file]])],
        ['100644', 'a', file],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'order')).text).toBe(order('a', 'b/'))
    // File `a` then folder `a` is in Git order: the file and the folder collide (F16).
    commit(
      repo,
      tree(repo, [
        ['100644', 'a', file],
        ['40000', 'a', sub],
      ]),
    )
    await faulted(readWorkTree(repo, 'HEAD'), 'collision')
    // Trees that Git writes pass: `a.txt` < folder `a` (as `a/`) < `a0`.
    const real = init('git-order-real')
    mkdirSync(join(real, 'a'))
    for (const name of ['a.txt', 'a/x', 'a0', 'a-b', 'b/c/d', 'b.c']) {
      mkdirSync(dirname(join(real, name)), { recursive: true })
      writeFileSync(join(real, name), name)
    }
    git(real, ['add', '-A'])
    git(real, ['commit', '-q', '-m', 'x'])
    const read = await readWorkTree(real, 'HEAD')
    const paths = Array.from({ length: read.walk.count }, (_, i) => Buffer.from(read.walk.path(i)).toString())
    expect(paths).toEqual(['a-b', 'a.txt', 'a/x', 'a0', 'b.c', 'b/c/d'])
  })

  it('a mode field of 1 MiB shows cut to 6 bytes in the F3 text', async () => {
    const repo = init('long-mode')
    const file = blob(repo, 'x\n')
    commit(repo, tree(repo, [['1'.repeat(MiB), 'f', file]]))
    const fault = await faulted(readWorkTree(repo, 'HEAD'), 'mode')
    expect(fault.text).toBe(
      'The path f has the Git mode 111111.... A release holds only the modes 100644, 100755 and 120000.',
    )
    expect(fault.text.length).toBeLessThan(4096)
    commit(repo, tree(repo, [['1006440', 'f', file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'mode')).text).toContain('the Git mode 100644...')
    commit(repo, tree(repo, [[Buffer.from([0x31, 0x0a, 0x5c, 0xe9, 0x31, 0x31, 0x31]), 'f', file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'mode')).text).toContain('the Git mode 1\\u{A}\\u{5C}\\xE911...')
    commit(repo, tree(repo, [['10064', 'f', file]]))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'mode')).text).toContain('the Git mode 10064.')
  })

  it(
    'holds no more than about 100 MiB of trees: a chain of trees whose last entry has a mode of 8 MiB',
    MEASURED,
    async () => {
      // Each tree: folder `a` (the next tree), then `z` with a mode of 8 MiB. Without a bound on the mode, the walk
      // holds every tree of the chain while it walks into `a` (32 x 8 MiB).
      const repo = init('mode-chain')
      const file = blob(repo, 'x\n')
      const longMode = Buffer.alloc(8 * MiB, 0x31)
      let level = tree(repo, [['100644', 'f', file]])
      for (let i = 0; i < 32; i++)
        level = tree(repo, [
          ['40000', 'a', level],
          [longMode, 'z', file],
        ])
      commit(repo, level)
      const { result, growth } = await rssGrowth(() => outcome(readWorkTree(repo, 'HEAD')))
      expect(result).toBeInstanceOf(TreeFault)
      expect((result as TreeFault).code).toBe('mode')
      expect((result as TreeFault).text.length).toBeLessThan(4096)
      expect(growth).toBeLessThan(128 * MiB)
    },
  )

  it('refuses a forged blob, tree and commit inside a pack (the index points at other bytes)', async () => {
    const repo = init('pack')
    const a = blob(repo, 'aaaa\n')
    const b = blob(repo, 'bbbb\n')
    const sa = tree(repo, [['100644', 'x', a]])
    const sb = tree(repo, [['100644', 'x', b]])
    const top = tree(repo, [
      ['100644', 'a', a],
      ['100644', 'b', b],
      ['40000', 'sa', sa],
      ['40000', 'sb', sb],
    ])
    const id = commit(repo, top)
    const other = git(repo, ['commit-tree', '-m', 'other', sb])
    git(repo, ['update-ref', 'refs/heads/other', other])
    git(repo, ['repack', '-a', '-d', '-q'])
    git(repo, ['prune-packed'])
    const good = (await readWorkTree(repo, id)).tree

    swapInPack(repo, a, b)
    expect(git(repo, ['cat-file', 'blob', a])).toBe('bbbb')
    expect((await refused(readWorkTree(repo, id), 'changed')).detail).toBe('a')
    swapInPack(repo, a, b)
    expect((await readWorkTree(repo, id)).tree).toBe(good)

    swapInPack(repo, sa, sb)
    const shown = spawnSync('git', ['cat-file', 'tree', sa], { cwd: repo, env: ENV, ...LIMIT }).stdout
    expect(shown.includes(Buffer.from(b, 'hex'))).toBe(true)
    expect((await refused(readWorkTree(repo, id), 'changed')).detail).toBe('sa')
    swapInPack(repo, sa, sb)

    swapInPack(repo, id, other)
    const fault = await outcome(readWorkTree(repo, id))
    expect(fault).toBeInstanceOf(GitReadFault)
    expect(['changed', 'no-commit']).toContain((fault as GitReadFault).code)
  })

  it('reads the commit object itself: a commit-graph that names another tree has no effect', async () => {
    const repo = init('commit-graph')
    const file = blob(repo, 'x\n')
    const real = tree(repo, [['100644', 'x', file]])
    const lie = tree(repo, [['100644', 'y', file]])
    commit(repo, real)
    const good = (await readWorkTree(repo, 'HEAD')).tree
    git(repo, ['commit-graph', 'write', '--reachable'])
    const graphFile = join(repo, '.git', 'objects', 'info', 'commit-graph')
    const graph = readFileSync(graphFile)
    let cdat = -1
    for (let i = 0; i < graph[6]!; i++)
      if (graph.subarray(8 + i * 12, 12 + i * 12).toString() === 'CDAT')
        cdat = Number(graph.readBigUInt64BE(12 + i * 12))
    expect(graph.subarray(cdat, cdat + 20).toString('hex')).toBe(real)
    Buffer.from(lie, 'hex').copy(graph, cdat)
    chmodSync(graphFile, 0o644)
    writeFileSync(graphFile, graph)
    // Git believes the graph.
    expect(git(repo, ['log', '-1', '--format=%T', 'HEAD'])).toBe(lie)
    expect((await readWorkTree(repo, 'HEAD')).tree).toBe(good)
  })

  it('ignores a replace ref for a tree, and refuses forged trees and commits in an alternate store', async () => {
    const { repo, commit: id } = example('replace-tree')
    const top = git(repo, ['rev-parse', 'main^{tree}'])
    git(repo, ['replace', top, tree(repo, [['100644', 'other', blob(repo, 'o\n')]])])
    expect(git(repo, ['ls-tree', '--name-only', id])).toBe('other')
    expect((await readWorkTree(repo, id)).tree).toBe(EXAMPLE_ID)

    const source = init('alternate-src')
    const inner = tree(source, [['100644', 'x', blob(source, 'x\n')]])
    const id2 = commit(source, tree(source, [['40000', 'd', inner]]))
    const shared = fresh('alternate')
    git(base, ['clone', '-q', '--shared', source, shared])
    const good = (await readWorkTree(shared, id2)).tree
    forge(source, inner, 'tree', treeBytes([['100644', 'y', blob(source, 'y\n')]]))
    expect((await refused(readWorkTree(shared, id2), 'changed')).detail).toBe('d')
    forge(source, inner, 'tree', treeBytes([['100644', 'x', blob(source, 'x\n')]]))
    expect((await readWorkTree(shared, id2)).tree).toBe(good)
    const body = Buffer.from(git(source, ['cat-file', 'commit', id2]) + '\n')
    forge(source, id2, 'commit', Buffer.concat([body, Buffer.from('extra\n')]))
    const fault = await refused(readWorkTree(shared, id2), 'changed')
    expect(fault.detail).toBe('commit ' + id2)
  })

  it('gives missing (S4/V7) for a damaged loose blob or tree on which Git stops', async () => {
    const big = Buffer.alloc(200000, 0x61)
    const cases: [string, (raw: Buffer) => Buffer][] = [
      ['cut', (raw) => raw.subarray(0, raw.length >> 1)],
      [
        'flipped',
        (raw) => {
          const copy = Buffer.from(raw)
          copy[copy.length >> 1]! ^= 0xff
          return copy
        },
      ],
      ['longer', () => deflateSync(Buffer.concat([Buffer.from('blob 300000\0'), big]))],
    ]
    for (const [name, damage] of cases) {
      const repo = init('damaged-' + name)
      const file = blob(repo, big)
      const sub = tree(repo, [['100644', 'f', file]])
      commit(repo, tree(repo, [['40000', 'd', sub]]))
      const raw = readFileSync(looseFile(repo, file))
      chmodSync(looseFile(repo, file), 0o644)
      writeFileSync(looseFile(repo, file), damage(raw))
      expect([name, (await refused(readWorkTree(repo, 'HEAD'), 'missing')).detail]).toEqual([name, 'd/f'])
    }
    // A tree object whose zlib stream is cut in the middle.
    const repo = init('damaged-tree')
    const names = Array.from(
      { length: 3000 },
      (_, i) => ['100644', 'f' + String(i).padStart(4, '0'), blob(repo, '')] as const,
    )
    const sub = tree(repo, names)
    commit(repo, tree(repo, [['40000', 'd', sub]]))
    const raw = readFileSync(looseFile(repo, sub))
    chmodSync(looseFile(repo, sub), 0o644)
    writeFileSync(looseFile(repo, sub), raw.subarray(0, raw.length >> 1))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'missing')).detail).toBe('d')
  })

  it('refuses a partial clone without trees (--filter=tree:0) and fetches nothing', async () => {
    const source = init('tree0-src')
    commit(source, tree(source, [['40000', 'd', tree(source, [['100644', 'x', blob(source, 'x\n')]])]]))
    git(source, ['config', 'uploadpack.allowFilter', 'true'])
    const partial = fresh('tree0')
    git(base, ['clone', '-q', '--bare', '--filter=tree:0', 'file://' + source, partial])
    const id = git(partial, ['rev-parse', 'main'])
    const objects = () => spawnSync('find', [join(partial, 'objects'), '-type', 'f']).stdout.toString()
    const before = objects()
    expect((await refused(readBareRepository(partial, id), 'missing')).detail).toBe('/')
    expect(objects()).toBe(before)
  })

  it('rows 3, 10, 15, 26, 37: a/b beside folder a, a forged root tree, FIFOs, a record over 16 MiB, CAFÉ', async () => {
    const repo = init('more-rows')
    const file = blob(repo, 'x\n')
    const sub = tree(repo, [['100644', 'x', file]])
    commit(
      repo,
      tree(repo, [
        ['40000', 'a', sub],
        ['100644', 'a/b', file],
      ]),
    )
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'tree-name')).text).toBe(
      'A Git tree in a/b holds a name that is empty or holds "/". Git does not make such a tree.',
    )
    // A rewritten root tree.
    const top = tree(repo, [['40000', 'a', sub]])
    const id = commit(repo, top)
    forge(repo, top, 'tree', treeBytes([['40000', 'b', sub]]))
    expect((await refused(readWorkTree(repo, id), 'changed')).detail).toBe('/')
    forge(repo, top, 'tree', treeBytes([['40000', 'a', sub]]))
    // 16 000 names of 1 000 bytes: the record passes 16 MiB while the walk runs (F7), before any blob byte.
    const long = Array.from({ length: 16000 }, (_, i) => ['100644', String(i).padStart(1000, '0'), file] as const)
    commit(repo, tree(repo, long))
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'record-big')).text).toBe(
      'The record of the tree is larger than 16 MiB.',
    )
    // FIFOs at .git/HEAD and at include.path: the idle limit.
    for (const where of ['HEAD', 'include']) {
      const { repo: waits, commit: at } = example('fifo-' + where)
      if (where === 'HEAD') rmSync(join(waits, '.git', 'HEAD'))
      else git(waits, ['config', 'include.path', join(waits, '.git', 'include')])
      spawnSync('mkfifo', [join(waits, '.git', where)])
      const fault = await within(20000, readWorkTree(waits, at, { idleMs: 500 }))
      expect([where, (fault as GitReadFault).code]).toEqual([where, 'timeout'])
    }
    // The folder typed with other case and another Unicode form (case-insensitive APFS): G1 passes by realpath.
    const parent = fresh('case')
    mkdirSync(parent)
    const cafe = join(parent, 'Café')
    git(base, ['init', '-q', '-b', 'main', cafe])
    commit(cafe, exampleTree(cafe))
    const typed = join(parent, 'CAFÉ')
    if (existsSync(typed)) expect((await readWorkTree(typed, 'HEAD')).tree).toBe(EXAMPLE_ID)
  })

  it('refuses a tree that would contain itself (a forged loose object)', async () => {
    const repo = init('self')
    const inner = tree(repo, [['100644', 'x', blob(repo, 'x\n')]])
    commit(repo, tree(repo, [['40000', 'a', inner]]))
    forge(repo, inner, 'tree', treeBytes([['40000', 'a', inner]]))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('a')
  })

  it('stops tree bombs: a subtree listed 100 000 times, a wide tree, a tree over 16 MiB, a deep chain', async () => {
    const repo = init('bombs')
    const sub = tree(repo, [['100644', 'f', blob(repo, '')]])
    const many = (n: number) =>
      tree(
        repo,
        Array.from({ length: n }, (_, i) => ['40000', 'd' + String(i).padStart(6, '0'), sub] as const),
      )
    commit(repo, many(100000))
    let started = Date.now()
    expect((await faulted(readWorkTree(repo, 'HEAD'), 'entries')).text).toBe(
      'The tree has more than 100000 entries (files and folders).',
    )
    expect(Date.now() - started).toBeLessThan(80000)
    // 50 000 folders of one file: exactly 100 000 entries, read with 50 000 reads of one subtree.
    commit(repo, many(50000))
    started = Date.now()
    const read = await readWorkTree(repo, 'HEAD')
    expect(read.entries).toBe(50000)
    expect(Date.now() - started).toBeLessThan(240000)
    commit(repo, many(50001))
    await faulted(readWorkTree(repo, 'HEAD'), 'entries')

    // 500 000 entries in one tree object of 15.3 MiB: F1 while the tree is parsed.
    const file = blob(repo, 'w\n')
    const wide: Raw[] = []
    for (let i = 0; i < 500000; i++) wide.push(['100644', i.toString(36).padStart(4, '0'), file])
    commit(repo, tree(repo, wide))
    started = Date.now()
    await faulted(readWorkTree(repo, 'HEAD'), 'entries')
    expect(Date.now() - started).toBeLessThan(80000)
    // A tree object over 16 MiB is not read.
    commit(repo, tree(repo, [['100644', 'n'.repeat(16 * MiB), file]]))
    expect((await refused(readWorkTree(repo, 'HEAD'), 'changed')).detail).toBe('/')

    // 520 nested folders `a`: the walk stops at the 513th (path of 1 025 bytes) before it reads it.
    let level = sub
    for (let i = 0; i < 520; i++) level = tree(repo, [['40000', 'a', level]])
    commit(repo, level)
    const fault = await faulted(readWorkTree(repo, 'HEAD'), 'path-long')
    expect(fault.text).toBe('The path ' + Array(513).fill('a').join('/') + ' is longer than 1024 bytes.')
  })

  it('refuses a blob of 2 GiB by its size, before one byte of it is read (time and RSS)', MEASURED, async () => {
    const repo = init('two-gib')
    const big = await zeroBlob(repo, 2 * 1024 * MiB)
    commit(repo, tree(repo, [['100644', 'big.bin', big]]))
    const started = Date.now()
    const { result, growth } = await rssGrowth(() => outcome(readWorkTree(repo, 'HEAD')))
    const ms = Date.now() - started
    expect(result).toBeInstanceOf(TreeFault)
    expect((result as TreeFault).text).toBe('The file big.bin is larger than 1 GiB.')
    expect(ms).toBeLessThan(20000)
    expect(growth).toBeLessThan(64 * MiB)
  })

  it('passes exactly the allow-list environment and the options of the Git reader to each Git call', async () => {
    const { repo, commit: id } = example('spy')
    const log = fresh('spy-log')
    mkdirSync(log)
    const path = fakeGit(
      'spy',
      'n=$(ls "' +
        log +
        '" | grep -c args)\n' +
        'env > "' +
        log +
        '/$n.env"\n' +
        'printf "%s\\n" "$@" > "' +
        log +
        '/$n.args"\n' +
        'exec "' +
        REAL_GIT +
        '" "$@"\n',
    )
    const hostile = fresh('hostile-home')
    mkdirSync(join(hostile, '.config', 'git'), { recursive: true })
    const marker = join(hostile, 'ran')
    writeFileSync(join(hostile, '.gitconfig'), '[core]\n\tfsmonitor = touch ' + marker + '\n[safe]\n\tdirectory = *\n')
    writeFileSync(join(hostile, '.config', 'git', 'config'), '[core]\n\tpager = touch ' + marker + '\n')
    const read = await withPath(path, () =>
      withEnv(
        {
          HOME: hostile,
          XDG_CONFIG_HOME: join(hostile, '.config'),
          GIT_CONFIG_SYSTEM: join(hostile, '.gitconfig'),
          GIT_ASKPASS: marker,
          GIT_EXTERNAL_DIFF: marker,
          DYLD_INSERT_LIBRARIES: join(hostile, 'x.dylib'),
          LD_PRELOAD: join(hostile, 'x.so'),
          GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        },
        () => readWorkTree(repo, id, { index: true }),
      ),
    )
    expect(read.tree).toBe(EXAMPLE_ID)
    expect(existsSync(marker)).toBe(false)
    const calls = readdirSync(log).filter((f) => f.endsWith('.args')).length
    expect(calls).toBe(8)
    const top = Buffer.from(spawnSync('realpath', [repo]).stdout)
      .toString()
      .trim()
    const pre = [
      '--no-pager',
      '--no-replace-objects',
      '--no-lazy-fetch',
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.sshCommand=false',
      '-c',
      'protocol.allow=never',
      '-c',
      'log.showSignature=false',
      '-C',
      top,
    ]
    const homes = new Set<string>()
    for (let n = 0; n < calls; n++) {
      const args = readFileSync(join(log, n + '.args'), 'utf8')
        .split('\n')
        .slice(0, -1)
      if (n === 0) expect(args).toEqual(['version'])
      else expect(args.slice(0, pre.length)).toEqual(pre)
      if (args.includes('--verify')) expect(args.slice(-2)).toEqual(['--end-of-options', id + '^{commit}'])
      const env = new Map(
        readFileSync(join(log, n + '.env'), 'utf8')
          .split('\n')
          .filter((l) => l.includes('='))
          .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const),
      )
      for (const shell of ['PWD', 'SHLVL', '_', 'OLDPWD']) env.delete(shell)
      expect([...env.keys()].toSorted()).toEqual(
        [
          'PATH',
          'HOME',
          'LC_ALL',
          'GIT_CONFIG_NOSYSTEM',
          'GIT_CONFIG_GLOBAL',
          'GIT_ATTR_NOSYSTEM',
          'GIT_NO_LAZY_FETCH',
          'GIT_NO_REPLACE_OBJECTS',
          'GIT_OPTIONAL_LOCKS',
          'GIT_TERMINAL_PROMPT',
          'GIT_CEILING_DIRECTORIES',
        ].toSorted(),
      )
      expect(env.get('GIT_CEILING_DIRECTORIES')).toBe(dirname(top))
      expect(env.get('GIT_CONFIG_GLOBAL')).toBe('/dev/null')
      expect(env.get('HOME')).not.toBe(hostile)
      homes.add(env.get('HOME')!)
    }
    // One empty home for the read, removed after it.
    expect(homes.size).toBe(1)
    expect(existsSync([...homes][0]!)).toBe(false)
  })

  it('does not use the safe.directory of the person: a repository of another owner is dubious', async () => {
    const { repo, commit: id } = example('owner')
    // A Git that believes another user owns every repository (the test switch of Git), as a second user would see it.
    const path = fakeGit('other-owner', 'GIT_TEST_ASSUME_DIFFERENT_OWNER=1 exec "' + REAL_GIT + '" "$@"\n')
    const person = fresh('person-home')
    mkdirSync(person)
    writeFileSync(join(person, '.gitconfig'), '[safe]\n\tdirectory = *\n')
    git(repo, ['config', 'safe.directory', '*'])
    const fault = await withPath(path, () =>
      withEnv({ HOME: person }, () => refused(readWorkTree(repo, id), 'dubious')),
    )
    expect(fault.detail).toMatch(/dubious ownership/)
    const bare = fresh('owner.git')
    git(base, ['clone', '-q', '--bare', repo, bare])
    await withPath(path, () => refused(readBareRepository(bare, id), 'dubious'))
  })

  it('starts no program of more hostile settings: filters, hooks of pack, ext and helper promisors', async () => {
    const { repo, commit: id } = example('hostile-more')
    const bin = fresh('hostile-more-bin')
    mkdirSync(bin)
    const marker = join(bin, 'ran')
    const script = join(bin, 'run')
    writeFileSync(script, '#!/bin/sh\ntouch "' + marker + '"\ncat\n')
    chmodSync(script, 0o755)
    writeFileSync(join(repo, '.gitattributes'), '* filter=x diff=x merge=x\n')
    git(repo, ['add', '.gitattributes'])
    const settings: [string, string][] = [
      ['filter.x.clean', script],
      ['filter.x.smudge', script],
      ['filter.x.process', script],
      ['diff.x.textconv', script],
      ['diff.external', script],
      ['core.editor', script],
      ['credential.helper', '!' + script],
      ['core.gitProxy', script],
      ['core.alternateRefsCommand', script],
      ['uploadpack.packObjectsHook', script],
      ['core.untrackedCache', 'true'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.url', 'ext::' + script],
      ['protocol.ext.allow', 'always'],
    ]
    for (const [key, value] of settings) git(repo, ['config', key, value])
    const read = await readWorkTree(repo, id, { index: true })
    expect(read.tree).toBe(EXAMPLE_ID)
    // A missing object of a promisor with an ext:: URL is not fetched.
    rmSync(looseFile(repo, git(repo, ['rev-parse', id + ':README.md'])))
    await refused(readWorkTree(repo, id), 'missing')
    expect(existsSync(marker)).toBe(false)
  })

  it('reads a .git link and a .git file that name another repository; refuses bad commit IDs', async () => {
    const { repo, commit: id } = example('linked-src')
    const linked = fresh('linked')
    mkdirSync(linked)
    symlinkSync(join(repo, '.git'), join(linked, '.git'))
    expect((await readWorkTree(linked, id)).tree).toBe(EXAMPLE_ID)
    const filed = fresh('filed')
    mkdirSync(filed)
    writeFileSync(join(filed, '.git'), 'gitdir: ' + join(repo, '.git') + '\n')
    expect((await readWorkTree(filed, id)).tree).toBe(EXAMPLE_ID)
    // A .git file that names a FIFO: Git waits, the idle limit stops it.
    const waits = fresh('fifo-gitfile')
    mkdirSync(waits)
    spawnSync('mkfifo', [join(waits, '.git')])
    const fault = await outcome(readWorkTree(waits, id, { idleMs: 500 }))
    expect(fault).toBeInstanceOf(GitReadFault)

    const tag = git(
      repo,
      ['mktag'],
      'object ' + id + '\ntype commit\ntag v1\ntagger T <t@example.invalid> 1700000000 +0000\n\nv\n',
    )
    const sha256Length = 'a'.repeat(64)
    for (const rev of [
      id + '\n',
      ' ' + id,
      id + ' ',
      id + '^{tree}',
      id + ':',
      '@',
      'HEAD^{commit}',
      'main~0',
      sha256Length,
      id.slice(0, 39),
      id + '0',
      tag,
      '٣'.repeat(40),
      id.replace(/[0-9]/g, '٠'),
    ])
      await refused(readWorkTree(repo, rev), 'no-commit')
    const sha256 = init('sha256-ids', 'sha256')
    const id256 = commit(sha256, exampleTree(sha256))
    expect((await readWorkTree(sha256, id256)).tree).toBe(EXAMPLE_ID)
    await refused(readWorkTree(sha256, id), 'no-commit')
    await refused(readWorkTree(repo, id256), 'no-commit')
  })

  it('refuses a Git that gives an unexpected line at each step', async () => {
    const { repo, commit: id } = example('odd-lines')
    const wrap = (name: string, test: string, out: string) =>
      fakeGit(name, 'case " $* " in *' + test + '*) ' + out + ' ;; esac\nexec "' + REAL_GIT + '" "$@"\n')
    const cases: [string, string, string, GitReadCode][] = [
      ['version', '" version "', 'echo "warning: x"; echo "git version 2.56.1"; exit 0', 'git-old'],
      ['version-odd', '" version "', 'echo "git version two"; exit 0', 'git-old'],
      ['toplevel', '" --show-toplevel "', 'echo "' + repo + '"; echo "/"; exit 0', 'not-top'],
      ['format', '" --show-object-format "', 'echo sha1; echo sha256; exit 0', 'object-format'],
      ['verify', '" --verify "', 'echo ' + id + '; echo ' + id + '; exit 0', 'no-commit'],
      ['batch-check', '" --batch-check "', '"' + REAL_GIT + '" "$@"; echo extra; exit 0', 'failed'],
      ['batch-type', '" --batch-check "', 'read x; echo "$x tree 3"; exit 0', 'changed'],
      ['batch-more', '" cat-file --batch "', '"' + REAL_GIT + '" "$@"; echo extra; exit 0', 'failed'],
    ]
    for (const [name, test, out, code] of cases) {
      const fault = await withPath(wrap(name, test, out), () => outcome(readWorkTree(repo, id)))
      expect([name, fault instanceof GitReadFault ? fault.code : String(fault)]).toEqual([name, code])
    }
  })

  it('ends a Git that never answers: the idle limit, the total limit, and a wrapper whose child keeps the pipes', async () => {
    const { repo, commit: id } = example('never')
    let started = Date.now()
    const silent = await withPath(fakeGit('silent', onBatch('exec sleep 1000')), () =>
      within(20000, readWorkTree(repo, id, { idleMs: 500 })),
    )
    expect(silent).toBeInstanceOf(GitReadFault)
    expect((silent as GitReadFault).detail).toBe('idle')
    expect(Date.now() - started).toBeLessThan(40000)
    started = Date.now()
    const trickle = await withPath(fakeGit('trickle', onBatch('while :; do printf x; sleep 0.1; done')), () =>
      within(20000, readWorkTree(repo, id, { idleMs: 1000, totalMs: 1500 })),
    )
    expect(trickle).toBeInstanceOf(GitReadFault)
    expect(['changed', 'timeout']).toContain((trickle as GitReadFault).code)
    expect(Date.now() - started).toBeLessThan(40000)

    // A wrapper that runs Git as a child (not with exec). SIGKILL ends the wrapper, but the child Git waits on a
    // FIFO and keeps the pipes open: the reader must still answer.
    const fifo = example('wrapped-fifo')
    rmSync(join(fifo.repo, '.git', 'config'))
    spawnSync('mkfifo', [join(fifo.repo, '.git', 'config')])
    started = Date.now()
    try {
      const wrapped = await withPath(fakeGit('wrapper', '"' + REAL_GIT + '" "$@"\n'), () =>
        within(20000, readWorkTree(fifo.repo, fifo.commit, { idleMs: 500, totalMs: 3000 })),
      )
      expect(wrapped).toBeInstanceOf(GitReadFault)
      expect((wrapped as GitReadFault).code).toBe('timeout')
      expect(Date.now() - started).toBeLessThan(40000)
    } finally {
      // Let the Git that waits on the FIFO end.
      for (let i = 0; i < 5; i++)
        try {
          closeSync(openSync(join(fifo.repo, '.git', 'config'), constants.O_WRONLY | constants.O_NONBLOCK))
        } catch {
          break
        }
    }
  })

  it('refuses a read whose Git process is killed in the middle of a blob', async () => {
    const repo = init('killed')
    const big = await zeroBlob(repo, 768 * MiB)
    commit(repo, tree(repo, [['100644', 'big.bin', big]]))
    const pids = join(fresh('pids'), 'list')
    mkdirSync(dirname(pids))
    writeFileSync(pids, '')
    const path = fakeGit(
      'pid',
      'case " $* " in *" cat-file --batch "*) echo $$ >> "' + pids + '" ;; esac\nexec "' + REAL_GIT + '" "$@"\n',
    )
    const stop = { now: false }
    const killer = (async () => {
      while (!stop.now) {
        const lines = readFileSync(pids, 'utf8').split('\n').filter(Boolean)
        // The second `cat-file --batch` is G5, which streams the blob.
        if (lines.length >= 2) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          spawn('kill', ['-KILL', lines[1]!])
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })()
    const fault = await withPath(path, () => outcome(readWorkTree(repo, 'HEAD')))
    stop.now = true
    await killer
    expect(fault).toBeInstanceOf(GitReadFault)
    expect((fault as GitReadFault).code).toBe('signal')
    expect((fault as GitReadFault).detail).toBe('SIGKILL')
  })
})
