import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  GitReadFault,
  TreeFault,
  isPackedPath,
  readWorkTree,
  runGit,
  showPath,
  type CommitWalk,
  type Release,
  type TreeWalk,
} from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { RAW_BYTES } from '../_domain/release.ts'
import { plain } from '../../shared/_domain/plain.ts'

/**
 * The source of a release (the guide docs/tooling/cli.md, 'The source tree of a release'): the commit at HEAD, the
 * `tree1` digest of exactly that commit, and each way in which the folder or the Git index does not hold that commit as
 * it is. Every Git call goes through the reader of `@xpscapes/protocol/tree-git`: an allow-list environment, no program
 * from a setting, no fetch, time limits.
 */

/** The paths of a Scape folder that a package can hold. */
export const PACKED = ['scape.pal', 'content', 'statements']

/**
 * One way in which the folder or the index differs from the commit (cli.md, 'What `sign` refuses', S6). The word is the
 * first word of its line.
 */
export type DirtyWord = 'staged' | 'missing' | 'kind' | 'special' | 'mode' | 'changed' | 'new'
export type Dirty = { word: DirtyWord; path: Uint8Array }

export type Source = {
  commit: Release['commit']
  sourceTree: string
  /** Each difference, one for each path, in the order of the bytes of the paths. Empty for a clean folder. */
  dirty: Dirty[]
}

/**
 * Why the tool cannot name a source: the states before a commit (no Git, no repository, a Scape inside a larger
 * repository, no commit), or `refused` with the text of S2 to S5 or S7 to S10.
 */
export type SourceProblem =
  | { state: 'missing-git' }
  | { state: 'none' }
  | { state: 'nested'; top: string }
  | { state: 'no-top'; reason: string }
  | { state: 'empty' }
  | { state: 'refused'; text: string }

/** A refusal of the source. The message is the text for a person; `problem` is the state for `xpscapes doctor`. */
export class SourceFailure extends Failure {
  readonly problem: SourceProblem
  constructor(problem: SourceProblem) {
    super(problemText(problem))
    this.problem = problem
  }
}

/** The detail of the reader when `spawn` finds no `git`. */
const GIT_MISSING = 'Git is not installed.'

/** The texts of the states. S1 keeps the texts of the check of the top folder that the tool had before. */
function problemText(problem: SourceProblem): string {
  switch (problem.state) {
    case 'missing-git':
      return 'Git is not installed. A release names a commit as its source.'
    case 'none':
      return 'This folder is not in a Git repository. A release names a commit as its source: run git init, git add -A and git commit.'
    case 'nested':
      return (
        `This Scape is inside a larger Git repository (${plain(problem.top, 2000)}). A release names a commit of the ` +
        'whole repository, and a push sends all of it. Make the Scape folder its own repository: run git init in it.'
      )
    case 'no-top':
      return `Git cannot find the top folder of this repository: ${plain(problem.reason)}`
    case 'empty':
      return 'This repository has no commit yet. Run git add -A and git commit.'
    case 'refused':
      return problem.text
  }
}

/** The nearest folder above `root` that holds `.git`, or undefined. It reads the folders only (no Git). */
function gitAbove(root: string): string | undefined {
  let folder = dirname(root)
  for (;;) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false }) !== undefined) return folder
    const up = dirname(folder)
    if (up === folder) return undefined
    folder = up
  }
}

/**
 * The state of a refusal of G1 (S1). The reader sets the ceiling of Git at the parent of the folder, so Git never
 * finds a larger repository: the tool looks for its `.git` itself, to say what the person must do.
 */
export function topProblem(root: string, detail: string): SourceProblem {
  if (/not a git repository/.test(detail)) {
    const top = gitAbove(root)
    return top === undefined ? { state: 'none' } : { state: 'nested', top }
  }
  // Git names another folder as the top: a `core.worktree` setting, or a `.git` file of another work tree.
  if (detail.startsWith('/') || /^[A-Za-z]:[\\/]/.test(detail)) return { state: 'nested', top: detail }
  return { state: 'no-top', reason: detail }
}

const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * The full ID that HEAD names, read ONCE before the reader starts (the ref only; the object is read by the reader).
 * The reader then reads exactly this commit, and each text and the release name it: a commit made while the tool
 * runs cannot change which commit a text names. Undefined when HEAD names no commit yet (Git ends with exit code 1
 * and says nothing). Any other failure of Git throws its `GitReadFault`.
 */
async function headId(root: string): Promise<string | undefined> {
  let out: Buffer
  try {
    out = await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD'])
  } catch (error) {
    if (error instanceof GitReadFault && error.code === 'failed' && error.detail === 'Git ended with exit code 1.')
      return undefined
    throw error
  }
  const id = out.toString('latin1').trim()
  if (!COMMIT_ID.test(id)) throw new GitReadFault('failed', 'Git gave no commit ID for HEAD.')
  return id
}

/**
 * The text of S2 to S5 and S7 to S10 (cli.md, 'What `sign` refuses') for a refusal of the reader. `id` gives the commit
 * for S3 and S4. Each text of Git passes through `plain`; each path came through `showPath`.
 */
export async function readerText(error: GitReadFault | TreeFault, id: () => Promise<string>): Promise<string> {
  if (error instanceof TreeFault)
    return `Commit ${await id()} has a path that a release cannot hold. ${error.text} Change it in Git, commit, and sign again.`
  switch (error.code) {
    case 'object-format':
      return `Git reports the object format ${plain(error.detail)}. The tool knows only sha1 and sha256.`
    case 'missing':
      return (
        `The clone does not hold all objects of commit ${await id()}, or one is damaged. The tool does not fetch ` +
        'them. Run git fsck. Make a full clone with no --filter, and sign there.'
      )
    case 'changed':
      return (
        `Git gave bytes for ${plain(error.detail, 2000)} that do not have their Git ID. The repository is damaged or ` +
        'changed. Run git fsck, and sign from a fresh clone.'
      )
    case 'dubious':
      return (
        'Git does not trust this folder, because another user owns it. The tool does not use your safe.directory ' +
        'setting. Sign as that user, or in a clone that you own.'
      )
    case 'signal':
      return `Git stopped with signal ${plain(error.detail)}.`
    case 'timeout':
      // Choice where the text does not decide: one text for both limits, as the text of S9 in cli.md writes it.
      return (
        'Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a file in the ' +
        'repository can make Git wait. Sign from a fresh clone.'
      )
    case 'git-old':
      return `This tool needs Git 2.44 or later. This computer has Git ${plain(error.detail)}.`
    default:
      return `Git failed: ${plain(error.detail)}`
  }
}

/**
 * The state of a refusal of `headId` (with no `id`) or of `readWorkTree` at the commit `id` that HEAD named. An error
 * that is not of the reader goes on. S3 and S4 name `id`, never an ID that Git gives later.
 */
async function sourceProblem(root: string, error: unknown, id: string | undefined): Promise<SourceProblem> {
  if (error instanceof GitReadFault) {
    if (error.code === 'failed' && error.detail === GIT_MISSING) return { state: 'missing-git' }
    if (error.code === 'not-top') return topProblem(root, error.detail)
    // Before the reader runs G1, a folder with no repository fails at the resolution of HEAD.
    if (id === undefined && error.code === 'failed' && /not a git repository/.test(error.detail))
      return topProblem(root, error.detail)
    // HEAD names the ID, but Git cannot read its commit (missing or damaged): S4, with that ID.
    if (error.code === 'no-commit' && id !== undefined) error = new GitReadFault('missing', id)
  } else if (!(error instanceof TreeFault)) throw error
  const text = await readerText(error as GitReadFault | TreeFault, async () => id ?? 'HEAD')
  return { state: 'refused', text }
}

// The dirty check (S6 in cli.md, 'What `sign` refuses'). It reads the folder itself and never runs `git status`: that
// runs clean filters and misses assume-unchanged, skip-worktree and `core.fileMode=false`.

const READ_BYTES = 65536
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const SLASH = 0x2f
const LINK = '120000'
const EXECUTABLE = '100755'

const key = (path: Uint8Array) => Buffer.from(path.buffer, path.byteOffset, path.byteLength).toString('latin1')
const hex = (id: Uint8Array) => Buffer.from(id.buffer, id.byteOffset, id.byteLength).toString('hex')

/** True when the regular file at `path` (its `lstat` is `seen`) does not have the size and the SHA-256 of the blob. */
function fileDiffers(path: Buffer, seen: BigIntStats, size: number, sha256: string): boolean {
  if (seen.size !== BigInt(size)) return true
  let fd: number
  try {
    fd = openSync(path, OPEN_FLAGS)
  } catch {
    return true
  }
  try {
    // The check of the copy form (tree1.md, 'The copy form', step 3): the open file is the file of the `lstat`, and it
    // does not change while the tool reads it.
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.dev !== seen.dev || before.ino !== seen.ino || before.size !== seen.size) return true
    const buffer = Buffer.alloc(READ_BYTES)
    let read = 0n
    const hash = createHash('sha256')
    for (;;) {
      const n = readSync(fd, buffer, 0, READ_BYTES, null)
      if (n === 0) break
      read += BigInt(n)
      // A file that grows is a change: stop at the first byte after the size.
      if (read > seen.size) break
      hash.update(buffer.subarray(0, n))
    }
    const after = fstatSync(fd, { bigint: true })
    if (read !== seen.size || after.size !== before.size) return true
    if (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return true
    return hash.digest('hex') !== sha256
  } catch {
    return true
  } finally {
    closeSync(fd)
  }
}

/** The first difference of one walk entry with the folder. The folders on its path were checked before. */
function entryFault(root: Buffer, walk: CommitWalk, i: number): DirtyWord | undefined {
  const path = Buffer.concat([root, Buffer.from('/'), walk.path(i)])
  let seen: BigIntStats | undefined
  try {
    seen = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  } catch {
    // Choice: a path that the tool cannot read (EACCES, ENOTDIR) is a change, never a clean file.
    return 'changed'
  }
  if (seen === undefined) return 'missing'
  if (seen.isFIFO() || seen.isSocket() || seen.isBlockDevice() || seen.isCharacterDevice()) return 'special'
  const mode = walk.mode(i)
  if (mode === LINK) {
    if (!seen.isSymbolicLink()) return 'kind'
    try {
      const target = readlinkSync(path, { encoding: 'buffer' })
      return target.length === walk.size(i) && createHash('sha256').update(target).digest('hex') === hex(walk.sha256(i))
        ? undefined
        : 'changed'
    } catch {
      return 'changed'
    }
  }
  if (!seen.isFile()) return 'kind'
  if (((seen.mode & 0o100n) !== 0n) !== (mode === EXECUTABLE)) return 'mode'
  return fileDiffers(path, seen, walk.size(i), hex(walk.sha256(i))) ? 'changed' : undefined
}

/**
 * The differences of the folder with the walk (part (b) of the dirty check). A plain `lstat` of `root/a/b` follows a
 * link at `a`, so each folder on the path is checked with `lstat` first: a link or a file there is `kind`, nothing
 * there is `missing`. The walk is in the order of the bytes of the paths, so the entries of one folder come together:
 * each folder is checked once, when the walk enters it. Work per entry: linear in the length of its path (16 MiB of
 * paths at most, F7), one `lstat` per entry and per folder, and the bytes of each file once.
 */
function folderDifferences(root: string, walk: CommitWalk): Dirty[] {
  const base = Buffer.from(root)
  const out: Dirty[] = []
  // The folders of the entry before: the end of each one in its path, and the first fault on the way to it.
  let ends: number[] = []
  let faults: (DirtyWord | undefined)[] = []
  let before: Uint8Array = new Uint8Array(0)
  for (let i = 0; i < walk.count; i++) {
    const path = walk.path(i)
    let same = 0
    while (same < path.length && same < before.length && path[same] === before[same]) same++
    // Keep the folders that this path shares with the path before.
    let keep = 0
    while (keep < ends.length && ends[keep]! < same) keep++
    ends = ends.slice(0, keep)
    faults = faults.slice(0, keep)
    let fault = keep === 0 ? undefined : faults[keep - 1]
    for (let at = keep === 0 ? 0 : ends[keep - 1]! + 1; at < path.length; at++) {
      if (path[at] !== SLASH) continue
      if (fault === undefined) {
        let seen
        try {
          seen = lstatSync(Buffer.concat([base, Buffer.from('/'), path.subarray(0, at)]), { throwIfNoEntry: false })
        } catch {
          seen = null
        }
        fault = seen === undefined ? 'missing' : seen === null ? 'changed' : seen.isDirectory() ? undefined : 'kind'
      }
      ends.push(at)
      faults.push(fault)
    }
    before = path
    const word = fault ?? entryFault(base, walk, i)
    if (word !== undefined) out.push({ word, path })
  }
  return out
}

/**
 * The differences of the index (stage 0) with the walk (part (a) of the dirty check): a path whose mode or ID differs,
 * or that one lacks.
 */
function indexDifferences(walk: TreeWalk, index: TreeWalk): Dirty[] {
  const staged = new Map<string, { entry: string; path: Uint8Array }>()
  for (let i = 0; i < index.count; i++)
    staged.set(key(index.path(i)), { entry: index.mode(i) + ' ' + hex(index.id(i)), path: index.path(i) })
  const out: Dirty[] = []
  for (let i = 0; i < walk.count; i++) {
    const path = walk.path(i)
    const one = staged.get(key(path))
    if (one === undefined || one.entry !== walk.mode(i) + ' ' + hex(walk.id(i))) out.push({ word: 'staged', path })
    staged.delete(key(path))
  }
  for (const { path } of staged.values()) out.push({ word: 'staged', path })
  return out
}

/** A row of the package: its path, `sha256:` and the 64 hex digits of its bytes, and its size (`Packed.rows`). */
export type PackedRow = readonly [path: string, digest: string, size: number]

/**
 * The source of a release from the Scape folder `root`: the ID that HEAD names, read once, then G0-G6 on exactly that
 * commit, the checks of the paths, the blobs and the `tree1` ID (S1-S5 and S7-S10 throw a `SourceFailure`), then the
 * dirty check (S6 in cli.md, 'What `sign` refuses'). It changes nothing. The dirty check has three parts: (a) the index
 * against the commit, (b) the folder against the commit, (c) the rows of the package against the commit.
 *
 * `packed` gives the rows that `unpack` checked against the bytes of the package. The pack reads the folder before the
 * reader runs, so a program that writes a file in that time (the live player, an editor) can make the package differ
 * from a folder that is clean when the check reads it. So the check compares the packed bytes too, by their SHA-256
 * and size, with the digests that the reader computed for `tree1`: no second read and no second hash. It also checks
 * the other way: each file of the commit at a path that the tool packs must be in the package (`missing` if not).
 */
export async function readSource(root: string, packed: readonly PackedRow[]): Promise<Source> {
  let id: string | undefined
  try {
    id = await headId(root)
  } catch (error) {
    throw new SourceFailure(await sourceProblem(root, error, undefined))
  }
  if (id === undefined) throw new SourceFailure({ state: 'empty' })
  let read: Awaited<ReturnType<typeof readWorkTree>>
  try {
    // The reader gives back exactly this ID (G3), or it refuses.
    read = await readWorkTree(root, id, { index: true })
  } catch (error) {
    throw new SourceFailure(await sourceProblem(root, error, id))
  }
  const { walk, index, algorithm } = read
  const dirty = [...indexDifferences(walk, index!), ...folderDifferences(root, walk)]
  const tracked = new Map<string, number>()
  for (let i = 0; i < walk.count; i++) tracked.set(key(walk.path(i)), i)
  // Part (c), for each row of the package: a path that the commit does not hold (also a file that Git ignores) is
  // `new`; a path that the commit holds as a link is `kind`; bytes whose SHA-256 or size is not those of the blob of
  // the commit are `changed`. Work: one map lookup for each row (8192 rows at most).
  const rows = new Set<string>()
  for (const [path, digest, size] of packed) {
    const name = Buffer.from(path)
    rows.add(key(name))
    const i = tracked.get(key(name))
    if (i === undefined) dirty.push({ word: 'new', path: name })
    else if (walk.mode(i) === LINK) dirty.push({ word: 'kind', path: name })
    else if (digest !== 'sha256:' + hex(walk.sha256(i)) || size !== walk.size(i))
      dirty.push({ word: 'changed', path: name })
  }
  // Part (c), the other way: each entry of the commit at a path that the tool packs (`isPackedPath`, the name rule of
  // the selection) must be a row of the package. Else the package lacks a file of the commit: `missing`, or `kind`
  // for a link (a package never holds a link). A disk that ignores case (the folder holds `content/Tempo.pal` for the
  // commit's `content/tempo.pal`), or a program that moves a file away while the pack reads, makes such a package.
  // The predicate reads the path as Latin-1: its rules take ASCII bytes only, so a byte above 0x7f never matches.
  // Work: one predicate (linear in the path) and one set lookup for each entry of the walk.
  for (let i = 0; i < walk.count; i++) {
    const path = key(walk.path(i))
    if (rows.has(path) || !isPackedPath(path)) continue
    dirty.push({ word: walk.mode(i) === LINK ? 'kind' : 'missing', path: walk.path(i) })
  }
  // One line for each path: its first difference in the order of the parts (a, b, c, as the words were pushed).
  const shown = new Map<string, Dirty>()
  for (const one of dirty) if (!shown.has(key(one.path))) shown.set(key(one.path), one)
  return {
    commit: { algorithm, id: read.commit },
    sourceTree: read.tree,
    dirty: [...shown.values()].toSorted((a, b) => Buffer.compare(a.path, b.path)),
  }
}

/** The lines of the differences for a person: at most `max`, then the number of the others. */
export function dirtyLines(dirty: readonly Dirty[], max = 20): string[] {
  return [
    ...dirty.slice(0, max).map((one) => `  ${one.word} ${showPath(one.path)}`),
    ...(dirty.length > max ? [`  and ${dirty.length - max} more`] : []),
  ]
}

/** S6. */
export function dirtyText(dirty: readonly Dirty[]): string {
  return [
    'The folder does not hold the last commit as it is. Commit these files, or add --allow-dirty:',
    ...dirtyLines(dirty),
    RAW_BYTES,
  ].join('\n')
}

/**
 * Refuses a Scape folder that is not the top folder of its own repository (S1). A release names a commit of the
 * whole repository, and a push sends the whole repository: a Scape inside a larger one would carry the rest of it.
 */
export async function ownRepository(root: string): Promise<void> {
  let top: Buffer
  try {
    top = await runGit(root, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    if (!(error instanceof GitReadFault)) throw error
    if (error.code === 'failed' && error.detail === GIT_MISSING) throw new SourceFailure({ state: 'missing-git' })
    if (error.code === 'failed') throw new SourceFailure(topProblem(root, error.detail))
    throw new SourceFailure({ state: 'refused', text: await readerText(error, async () => 'HEAD') })
  }
  const named = top.toString('utf8').replace(/\n$/, '')
  // `runGit` gives Git the realpath of the folder, so the top that Git names is a realpath too.
  if (named !== realpathSync.native(root)) throw new SourceFailure({ state: 'nested', top: named })
}
