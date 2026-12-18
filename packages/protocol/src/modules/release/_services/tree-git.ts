import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, hash, type Hash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  showPath,
  TREE_LIMITS,
  TreeFault,
  treeFaultText,
  treeId,
  treeListingFault,
  type TreeEntry,
  type TreeFaultCode,
} from '../_domain/tree.ts'

/**
 * The Git reader of `tree1` (the guide docs/packages/protocol/tree1.md, 'The Git reader'). It reads the tree of a
 * commit from a clone or from a bare repository and gives its `tree1` ID.
 *
 * It runs the `git` of the person on a folder that any program can write. So it trusts no object that Git gives:
 * it computes the Git hash of the commit, of each tree and of each blob, and refuses an object whose hash is not its
 * ID. It walks the trees itself through one `git cat-file --batch` process (no `ls-tree`, no Git recursion). Each
 * Git call gets an environment of its own (an allow-list) and options that turn off each program that Git can start
 * from a setting: fsmonitor, hooks, a pager, ssh, a remote helper, a lazy fetch, replace refs. A Git call that is
 * silent for `idleMs` while the reader waits for it, or a read that takes more than `totalMs`, ends with SIGKILL.
 *
 * Memory: per entry the reader keeps only the path bytes, the mode, the raw ID and the size in compact
 * arrays. The running size of the record (F7, 16 MiB) bounds the path bytes of the files; the entry limit (F1,
 * 100 000) bounds the tree bytes that the walk holds (each entry of a tree that the walk holds counts, and each name
 * is at most 1 024 bytes, so at most about 106 MiB in the worst case). A blob goes through the hashes in chunks of
 * the pipe (at most 64 KiB); a tree or a commit is held whole, at most 16 MiB. Stderr keeps its first 64 KiB.
 */

export interface GitTreeOptions {
  /** The object format that the repository must use (the release names it). */
  algorithm?: 'sha1' | 'sha256'
  /** A Git call that is silent this long while the reader waits gets SIGKILL. Default 30 000. */
  idleMs?: number
  /** The whole read stops after this time. Default 600 000. */
  totalMs?: number
}

export interface GitTree {
  tree: string
  commit: string
  algorithm: 'sha1' | 'sha256'
  /** The number of files and links of the tree (the entries of the record). */
  entries: number
  /** The sum of the sizes of the entries. */
  fileBytes: number
}

/** A list of entries in compact arrays. */
export interface TreeWalk {
  readonly count: number
  path(i: number): Uint8Array
  mode(i: number): string
  id(i: number): Uint8Array
  size(i: number): number
}

/** The walk of a commit: each entry also gives the SHA-256 of its blob (of the target bytes for a link). */
export interface CommitWalk extends TreeWalk {
  sha256(i: number): Uint8Array
}

export type GitReadCode =
  | 'git-old'
  | 'not-top'
  | 'not-bare'
  | 'object-format'
  | 'no-commit'
  | 'missing'
  | 'changed'
  | 'dubious'
  | 'failed'
  | 'signal'
  | 'timeout'

/**
 * A refusal of the Git reader that is not a fault of the paths (those are `TreeFault`). `detail` fills the text of
 * the CLI (S1-S10, V3-V8, V16, V18, V19):
 * - `git-old`: the version that Git gives (`2.39.5`); `object-format`: the object format of the repository.
 * - `not-top`, `not-bare`: the folder that Git names, or the first line of its error.
 * - `no-commit`: the revision that was asked.
 * - `missing`, `changed`: where the object is: `commit <id>`, `/` for the top tree, else the path through
 *   `showPath`. A tree or commit over 16 MiB is `changed` too.
 * - `dubious`, `failed`: the first line of the error of Git, as Git wrote it (the CLI passes it through `plain()`).
 * - `signal`: the name of the signal; `timeout`: `idle` or `total`.
 */
export class GitReadFault extends Error {
  readonly code: GitReadCode
  readonly detail: string

  constructor(code: GitReadCode, detail: string) {
    super(code + ': ' + detail)
    this.name = 'GitReadFault'
    this.code = code
    this.detail = detail
  }
}

const IDLE_MS = 30000
const TOTAL_MS = 600000
/** 2.44 is the first Git with `--no-lazy-fetch`. */
const MIN_GIT: readonly [number, number] = [2, 44]
const STDERR_BYTES = 65536
/** The output of a small command (version, rev-parse). */
const SMALL_OUTPUT = 65536
/** A tree or a commit object is held whole up to this size. */
const OBJECT_BYTES = TREE_LIMITS.recordBytes
/** A header line of `cat-file`: `<id> <type> <size>`. */
const HEADER_BYTES = 256
/** One record of `ls-files --stage -z`, and all their path bytes. */
const INDEX_RECORD_BYTES = 65536
const INDEX_PATH_BYTES = TREE_LIMITS.recordBytes

const FOLDER_MODE = '40000'
const SUBMODULE_MODE = '160000'
const FILE_MODES = new Set(['100644', '100755', '120000'])
const LINK_MODE = '120000'

type Algorithm = 'sha1' | 'sha256'
const ID_BYTES: Record<Algorithm, number> = { sha1: 20, sha256: 32 }

interface Context {
  /** `realpath` of the folder, as given to `-C`. */
  dir: string
  /** The same, as bytes, to compare with the folder that Git names. */
  real: Buffer
  env: Record<string, string>
  home: string
  idleMs: number
  deadline: number
  /** The Git calls whose pipes are still open. */
  running: Set<ChildProcess>
}

function open(dir: string, options: GitTreeOptions, refusal: GitReadCode): Context {
  let real: Buffer
  try {
    real = realpathSync.native(dir, { encoding: 'buffer' })
  } catch (error) {
    throw new GitReadFault(refusal, (error as Error).message)
  }
  const top = real.toString()
  const home = mkdtempSync(join(tmpdir(), 'xpscapes-git-home-'))
  // An allow-list: nothing else from the environment of the caller reaches Git (GIT_DIR, GIT_CONFIG_PARAMETERS,
  // GIT_EXEC_PATH and all others).
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: dirname(top),
  }
  if (process.platform === 'win32' && process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot
  return {
    dir: top,
    real,
    env,
    home,
    idleMs: options.idleMs ?? IDLE_MS,
    deadline: Date.now() + (options.totalMs ?? TOTAL_MS),
    running: new Set(),
  }
}

function close(ctx: Context): void {
  // The reader can end (an error, a fault of the tree) while a Git call still runs: end it and its group.
  for (const child of ctx.running) kill(child)
  ctx.running.clear()
  rmSync(ctx.home, { recursive: true, force: true })
}

/** True where each Git call gets a process group of its own (POSIX). */
const GROUPS = process.platform !== 'win32'

/**
 * Ends a Git call with SIGKILL: on POSIX its whole process group (a wrapper script and each child of it), on
 * Windows the first process only. A group that has ended already is no error.
 */
function kill(child: ChildProcess): void {
  if (GROUPS && child.pid !== undefined)
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // The group has ended. The first process can still be there as a zombie: kill() below is harmless.
    }
  child.kill('SIGKILL')
}

/** The options before each Git command. Never `-c safe.directory=*`. */
function pre(dir: string): string[] {
  return [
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
    dir,
  ]
}

function firstLine(bytes: Buffer): string {
  const text = bytes.toString('utf8')
  const lf = text.indexOf('\n')
  return (lf < 0 ? text : text.slice(0, lf)).trimEnd()
}

interface Run {
  write(data: string): void
  end(): void
  /** The idle limit runs only while the reader waits for Git. */
  wait(on: boolean): void
  /** Ends Git with SIGKILL; `done` then rejects with this error. */
  stop(error: Error): void
  /** The stderr of Git so far (its first 64 KiB), as Latin-1 text. */
  errors(): string
  done: Promise<void>
}

/**
 * Starts one Git call. `onStdout` gets each chunk of stdout as a Buffer; when it throws, Git gets SIGKILL and `done`
 * rejects with that error. `done` resolves only when Git ends with exit code 0.
 */
function start(ctx: Context, args: readonly string[], onStdout: (chunk: Buffer) => void, withPre = true): Run {
  const child = spawn('git', withPre ? [...pre(ctx.dir), ...args] : [...args], {
    // The type of the website makes NODE_ENV necessary. The allow-list does not give it to Git.
    env: ctx.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    // On a POSIX system Git starts in a process group of its own, so a stop ends each process that it or a
    // wrapper script started. On Windows there are no process groups: a stop ends the first process only.
    detached: GROUPS,
  })
  ctx.running.add(child)
  child.once('close', () => ctx.running.delete(child))
  const stderr: Buffer[] = []
  let stderrBytes = 0
  let failure: Error | null = null
  let waiting = true
  let idle: ReturnType<typeof setTimeout> | undefined
  let settle: ((error: Error | null) => void) | null = null
  const stop = (error: Error) => {
    failure ??= error
    kill(child)
    // On Windows a program that Git started, or a wrapper script that runs Git as its child, can keep the pipes
    // open after SIGKILL, so the 'close' event may never come. The reader does not wait for it after a stop.
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    settle?.(failure)
  }
  const arm = () => {
    clearTimeout(idle)
    if (waiting && failure === null) idle = setTimeout(() => stop(new GitReadFault('timeout', 'idle')), ctx.idleMs)
  }
  const total = setTimeout(() => stop(new GitReadFault('timeout', 'total')), Math.max(0, ctx.deadline - Date.now()))
  arm()
  child.stdout.on('data', (chunk: Buffer) => {
    arm()
    if (failure !== null) return
    try {
      onStdout(chunk)
    } catch (error) {
      stop(error as Error)
    }
  })
  child.stderr.on('data', (chunk: Buffer) => {
    arm()
    if (stderrBytes < STDERR_BYTES) {
      const part = chunk.subarray(0, STDERR_BYTES - stderrBytes)
      stderr.push(part)
      stderrBytes += part.length
    }
  })
  // Git can end before it reads all of stdin; its exit code tells what happened.
  child.stdin.on('error', () => undefined)
  const done = new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(idle)
      clearTimeout(total)
      if (error) reject(error)
      else resolve()
    }
    settle = finish
    if (failure !== null) finish(failure)
    child.once('error', (error: NodeJS.ErrnoException) =>
      finish(failure ?? new GitReadFault('failed', error.code === 'ENOENT' ? 'Git is not installed.' : error.message)),
    )
    child.once('close', (code, signal) => {
      if (failure !== null) return finish(failure)
      if (signal !== null) return finish(new GitReadFault('signal', signal))
      if (code !== 0) {
        const first = firstLine(Buffer.concat(stderr))
        if (/dubious ownership/.test(Buffer.concat(stderr).toString('utf8')))
          return finish(new GitReadFault('dubious', first))
        return finish(new GitReadFault('failed', first === '' ? 'Git ended with exit code ' + code + '.' : first))
      }
      finish(null)
    })
  })
  return {
    write: (data) => {
      child.stdin.write(data)
    },
    end: () => {
      child.stdin.end()
    },
    wait: (on) => {
      waiting = on
      arm()
    },
    stop,
    errors: () => Buffer.concat(stderr).toString('latin1'),
    done,
  }
}

/** Runs a small Git command and gives its stdout after exit code 0. */
async function run(ctx: Context, args: readonly string[], withPre = true): Promise<Buffer> {
  const out: Buffer[] = []
  let bytes = 0
  const git = start(
    ctx,
    args,
    (chunk) => {
      bytes += chunk.length
      if (bytes > SMALL_OUTPUT) throw new GitReadFault('failed', 'Git gave more output than expected.')
      out.push(chunk)
    },
    withPre,
  )
  git.end()
  await git.done
  return Buffer.concat(out)
}

/**
 * Runs one Git command in `dir` with the environment, the options and the time limits of this reader (tree1.md, 'The
 * Git reader'), and gives its stdout after exit code 0. The CLI reads its other Git facts through it, so no Git call of
 * the tool can start a program from a setting or fetch an object. `input` goes to stdin. Output over `maxBytes`
 * (default 64 KiB) is `failed`. It throws `GitReadFault`. It runs G0 first: a Git older than 2.44 is `git-old`
 * (S10/V19), never the error of Git about an option that it does not know.
 */
export async function runGit(
  dir: string,
  args: readonly string[],
  options: GitTreeOptions & { input?: string; maxBytes?: number } = {},
): Promise<Buffer> {
  const ctx = open(dir, options, 'failed')
  try {
    await checkVersion(ctx)
    const max = options.maxBytes ?? SMALL_OUTPUT
    const out: Buffer[] = []
    let bytes = 0
    const git = start(ctx, args, (chunk) => {
      bytes += chunk.length
      if (bytes > max) throw new GitReadFault('failed', 'Git gave more output than expected.')
      out.push(chunk)
    })
    if (options.input !== undefined) git.write(options.input)
    git.end()
    await git.done
    return Buffer.concat(out)
  } finally {
    close(ctx)
  }
}

/** What Git says when the folder is not the kind of repository that the command needs. */
const NOT_THIS_KIND = /not a git repository|must be run in a work tree/

/**
 * Gives the fault of `code` when Git finds no repository of the right kind in the folder. Choice where the text does
 * not decide: any other failure of G1 or G1b (a bad config line, `include.path` to /dev/zero) stays `failed`
 * (S8/V16), so the person sees the error of Git; `dubious`, `signal` and `timeout` stay too.
 */
async function refuseAs<T>(code: GitReadCode, work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (error instanceof GitReadFault && error.code === 'failed' && NOT_THIS_KIND.test(error.detail))
      throw new GitReadFault(code, error.detail)
    throw error
  }
}

/**
 * G0. It runs without the options of `pre`: a Git older than 2.44 does not know `--no-lazy-fetch` and would give an
 * error instead of its version. `git version` reads no repository, and the environment is the allow-list.
 */
async function checkVersion(ctx: Context): Promise<void> {
  const out = firstLine(await run(ctx, ['version'], false))
  const match = /^git version (\d+)\.(\d+)/.exec(out)
  const shown = out.replace(/^git version /, '')
  if (!match) throw new GitReadFault('git-old', shown)
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) throw new GitReadFault('git-old', shown)
}

/** The output of rev-parse without its last LF, as bytes. */
function line(out: Buffer): Buffer {
  return out.length > 0 && out[out.length - 1] === 0x0a ? out.subarray(0, out.length - 1) : out
}

function sameFolder(ctx: Context, named: Buffer): boolean {
  try {
    return realpathSync.native(named, { encoding: 'buffer' }).equals(ctx.real)
  } catch {
    return false
  }
}

/** G1: the folder is the top of a work tree. A `.git` file of a worktree is fine; `core.worktree` is not. */
async function checkTop(ctx: Context): Promise<void> {
  const top = line(await refuseAs('not-top', run(ctx, ['rev-parse', '--show-toplevel'])))
  if (!sameFolder(ctx, top)) throw new GitReadFault('not-top', top.toString())
}

/** G1b: the folder is a bare repository. */
async function checkBare(ctx: Context): Promise<void> {
  const out = await refuseAs('not-bare', run(ctx, ['rev-parse', '--is-bare-repository', '--absolute-git-dir']))
  const lf = out.indexOf(0x0a)
  const bare = lf < 0 ? '' : out.subarray(0, lf).toString('latin1')
  const gitDir = line(out.subarray(lf + 1))
  if (bare !== 'true') throw new GitReadFault('not-bare', 'Git reads a repository with a work folder.')
  if (!sameFolder(ctx, gitDir)) throw new GitReadFault('not-bare', gitDir.toString())
}

/** G2. */
async function objectFormat(ctx: Context, want: Algorithm | undefined): Promise<Algorithm> {
  const format = line(await run(ctx, ['rev-parse', '--show-object-format'])).toString('latin1')
  if (format !== 'sha1' && format !== 'sha256') throw new GitReadFault('object-format', format)
  if (want !== undefined && format !== want) throw new GitReadFault('object-format', format)
  return format
}

/**
 * G3. The revision is `HEAD` (sign) or the full ID in lower-case hex (verify, countersign, the node), and Git must
 * give that ID back. Choice where the text does not decide: any other revision (a branch name, a short ID, a text
 * that starts with `-`) is refused before Git sees it, so a branch that has the name of an ID cannot stand in for it.
 */
async function resolveCommit(ctx: Context, rev: string, algorithm: Algorithm, headAllowed: boolean): Promise<string> {
  const hex = new RegExp('^[0-9a-f]{' + ID_BYTES[algorithm] * 2 + '}$')
  if (!(hex.test(rev) || (headAllowed && rev === 'HEAD'))) throw new GitReadFault('no-commit', rev)
  let out: string
  try {
    out = line(await run(ctx, ['rev-parse', '--verify', '--end-of-options', rev + '^{commit}'])).toString('latin1')
  } catch (error) {
    if (!(error instanceof GitReadFault) || error.code !== 'failed') throw error
    // Git checks the hash of a commit that it parses: a forged commit object ends here.
    const forged = /^error: hash mismatch ([0-9a-f]+)$/.exec(error.detail)
    if (forged) throw new GitReadFault('changed', 'commit ' + forged[1])
    throw new GitReadFault('no-commit', rev)
  }
  if (!hex.test(out) || (rev !== 'HEAD' && out !== rev)) throw new GitReadFault('no-commit', rev)
  return out
}

/** Entries in compact arrays: the path bytes in one buffer, raw IDs in another. */
class CompactWalk implements TreeWalk {
  count = 0
  pathBytes = Buffer.alloc(4096)
  pathUsed = 0
  ends = new Uint32Array(1024)
  modes = new Uint8Array(1024)
  modeNames: string[] = []
  ids: Buffer
  sizes = new Float64Array(1024)
  readonly idBytes: number

  constructor(idBytes: number) {
    this.idBytes = idBytes
    this.ids = Buffer.alloc(1024 * idBytes)
  }

  add(path: Uint8Array, mode: string, id: Uint8Array, size: number): void {
    if (this.count === this.ends.length) {
      const n = this.count * 2
      const ends = new Uint32Array(n)
      ends.set(this.ends)
      this.ends = ends
      const modes = new Uint8Array(n)
      modes.set(this.modes)
      this.modes = modes
      const sizes = new Float64Array(n)
      sizes.set(this.sizes)
      this.sizes = sizes
      const ids = Buffer.alloc(n * this.idBytes)
      this.ids.copy(ids)
      this.ids = ids
    }
    if (this.pathUsed + path.length > this.pathBytes.length) {
      const bytes = Buffer.alloc(Math.max(this.pathBytes.length * 2, this.pathUsed + path.length))
      this.pathBytes.copy(bytes, 0, 0, this.pathUsed)
      this.pathBytes = bytes
    }
    this.pathBytes.set(path, this.pathUsed)
    this.pathUsed += path.length
    this.ends[this.count] = this.pathUsed
    let m = this.modeNames.indexOf(mode)
    if (m < 0) {
      m = this.modeNames.length
      this.modeNames.push(mode)
    }
    this.modes[this.count] = m
    this.ids.set(id, this.count * this.idBytes)
    this.sizes[this.count] = size
    this.count++
  }

  path(i: number): Uint8Array {
    return this.pathBytes.subarray(i === 0 ? 0 : this.ends[i - 1]!, this.ends[i]!)
  }

  mode(i: number): string {
    return this.modeNames[this.modes[i]!]!
  }

  id(i: number): Uint8Array {
    return this.ids.subarray(i * this.idBytes, (i + 1) * this.idBytes)
  }

  size(i: number): number {
    return this.sizes[i]!
  }
}

/** A commit walk over the compact arrays and the digests that G5 computed for `tree1` (no second read). */
class DigestWalk implements CommitWalk {
  private readonly walk: CompactWalk
  private readonly blobs: Blobs

  constructor(walk: CompactWalk, blobs: Blobs) {
    this.walk = walk
    this.blobs = blobs
  }

  get count(): number {
    return this.walk.count
  }

  path(i: number): Uint8Array {
    return this.walk.path(i)
  }

  mode(i: number): string {
    return this.walk.mode(i)
  }

  id(i: number): Uint8Array {
    return this.walk.id(i)
  }

  size(i: number): number {
    return this.walk.size(i)
  }

  sha256(i: number): Uint8Array {
    const b = this.blobs.of[i]!
    return this.blobs.sha256.subarray(b * 32, b * 32 + 32)
  }
}

function treeFault(code: TreeFaultCode, path?: Uint8Array, other?: Uint8Array): TreeFault {
  return new TreeFault(code, treeFaultText(code, path, other))
}

function gitHash(algorithm: Algorithm, type: string, size: number): Hash {
  return createHash(algorithm).update(type + ' ' + size + '\0')
}

/**
 * The fault of a `cat-file` call that fails while it still owes the object `id`. Git stops on a damaged object and
 * names it ("unable to stream <id>", "corrupt loose object '<id>'"): that object is missing or damaged (S4/V7,
 * tree1.md, 'The Git reader', the code `missing`), not another failure of Git. Any other failure keeps its code and the
 * error line of Git (S8/V16).
 */
function owed(error: Error, git: Run, id: string, where: string): Error {
  const damaged = error instanceof GitReadFault && error.code === 'failed' && git.errors().includes(id)
  return damaged ? new GitReadFault('missing', where) : error
}

/** Parses `<id> <type> <size>`, `<id> missing` or `<id> ambiguous`, and checks the ID. */
function parseHeader(head: Buffer, id: string, where: string): { type: string; size: number } {
  const text = head.toString('latin1')
  if (text === id + ' missing' || text === id + ' ambiguous') throw new GitReadFault('missing', where)
  const match = /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(text)
  if (!match || match[1] !== id || match[3]!.length > 15) throw new GitReadFault('changed', where)
  return { type: match[2]!, size: Number(match[3]) }
}

interface Ask {
  id: string
  type: 'commit' | 'tree'
  where: string
  resolve: (body: Buffer) => void
  reject: (error: Error) => void
}

/**
 * G4: one `git cat-file --batch` process for the commit and every tree. Each answer is checked: the ID, the type,
 * the size (at most 16 MiB) and the Git hash of the bytes.
 */
class ObjectReader {
  readonly git: Run
  readonly algorithm: Algorithm
  asks: Ask[] = []
  head: Buffer[] = []
  headBytes = 0
  body: Buffer | null = null
  filled = 0
  type = ''
  failed: Error | null = null

  constructor(ctx: Context, algorithm: Algorithm) {
    this.algorithm = algorithm
    this.git = start(ctx, ['cat-file', '--batch'], (chunk) => this.feed(chunk))
    this.git.wait(false)
    this.git.done.then(
      () => this.drop(null),
      (error: Error) => this.drop(error),
    )
  }

  /** Git ended: with exit code 0 (`null`) or a fault. An object that Git still owed is missing or damaged. */
  drop(error: Error | null): void {
    const ask = this.asks[0]
    if (ask === undefined) this.failed ??= error ?? new GitReadFault('failed', 'Git ended before it gave all objects.')
    else
      this.failed ??= error === null ? new GitReadFault('missing', ask.where) : owed(error, this.git, ask.id, ask.where)
    for (const pending of this.asks.splice(0)) pending.reject(this.failed)
  }

  read(id: string, type: 'commit' | 'tree', where: string): Promise<Buffer> {
    if (this.failed) return Promise.reject(this.failed)
    return new Promise((resolve, reject) => {
      this.asks.push({ id, type, where, resolve, reject })
      this.git.wait(true)
      this.git.write(id + '\n')
    })
  }

  feed(chunk: Buffer): void {
    let at = 0
    while (at < chunk.length) {
      const ask = this.asks[0]
      if (ask === undefined) throw new GitReadFault('failed', 'Git gave output that the reader did not ask for.')
      if (this.body === null) {
        const lf = chunk.indexOf(0x0a, at)
        const end = lf < 0 ? chunk.length : lf
        this.headBytes += end - at
        if (this.headBytes > HEADER_BYTES) throw new GitReadFault('changed', ask.where)
        this.head.push(chunk.subarray(at, end))
        at = end
        if (lf < 0) return
        at++
        const { type, size } = parseHeader(Buffer.concat(this.head), ask.id, ask.where)
        this.head = []
        this.headBytes = 0
        if (type !== ask.type || size > OBJECT_BYTES) throw new GitReadFault('changed', ask.where)
        this.type = type
        // One more byte for the LF after the object.
        this.body = Buffer.alloc(size + 1)
        this.filled = 0
      }
      const take = Math.min(this.body.length - this.filled, chunk.length - at)
      chunk.copy(this.body, this.filled, at, at + take)
      this.filled += take
      at += take
      if (this.filled < this.body.length) return
      const body = this.body.subarray(0, this.body.length - 1)
      if (this.body[body.length] !== 0x0a) throw new GitReadFault('changed', ask.where)
      this.body = null
      const digest = gitHash(this.algorithm, this.type, body.length).update(body).digest('hex')
      if (digest !== ask.id) throw new GitReadFault('changed', ask.where)
      this.asks.shift()
      if (this.asks.length === 0) this.git.wait(false)
      ask.resolve(body)
    }
  }

  async finish(): Promise<void> {
    this.git.end()
    this.git.wait(true)
    await this.git.done
  }
}

/** The list of the walk and the running checks of phase 1. */
interface Walked {
  walk: CompactWalk
  /** Each entry of each tree object read so far (F1). */
  treeEntries: number
  /** The running size of the record (F7). */
  recordBytes: number
}

const RECORD_FRAME_BYTES = 41
const entryBytes = (pathBytes: number) => 55 + pathBytes + String(pathBytes + 1).length

const SLASH = Buffer.from('/')
/** The longest canonical mode (`100644`). A longer mode shows cut to this length and `...` (tree1.md). */
const MODE_BYTES = 6
const CUT = Buffer.from('...')

function shownMode(mode: Buffer): Buffer {
  return mode.length > MODE_BYTES ? Buffer.concat([mode.subarray(0, MODE_BYTES), CUT]) : mode
}

function joinPath(prefix: Buffer | null, name: Buffer): Buffer {
  return prefix === null ? Buffer.from(name) : Buffer.concat([prefix, SLASH, name])
}

/**
 * The walk of the Git reader (tree1.md, 'The Git reader'), depth-first in the stored order of each tree. A tree is
 * parsed whole first: each of its entries counts toward F1 then, and a cut entry is `changed`, so the trees that the
 * walk holds have at most 100 000 entries together. Choice where the text does not decide: a name over 1 024 bytes is
 * F4 when its tree is read, before the entries of that tree that come before it (its path is over 1 024 bytes in any
 * case); a mode over 6 bytes is F3 then too; so a held tree has at most 6 + 1 024 bytes of mode and name per entry. The
 * parse also raises F14e and F15 (the order of Git in each tree object). Then each entry in order: F2/F3 (the raw
 * mode), F4, F7 for a file; a folder is read when the walk enters it, so its first fault comes before the next entry of
 * its parent.
 */
async function walkTree(
  reader: ObjectReader,
  state: Walked,
  id: string,
  prefix: Buffer | null,
  idBytes: number,
): Promise<void> {
  const body = await reader.read(id, 'tree', prefix === null ? '/' : showPath(prefix))
  if (body.length === 0) throw treeFault('empty-folder', prefix ?? undefined)
  // Parse: offsets of the space and the NUL of each entry.
  const marks: number[] = []
  let at = 0
  // The name of the entry before, with `/` at its end for a folder (the order of Git), and its path for F15.
  let before: Buffer | null = null
  let beforePath: Buffer | null = null
  while (at < body.length) {
    const space = body.indexOf(0x20, at)
    const nul = space < 0 ? -1 : body.indexOf(0x00, space + 1)
    if (nul < 0 || nul + 1 + idBytes > body.length || space === at)
      throw new GitReadFault('changed', prefix === null ? '/' : showPath(prefix))
    state.treeEntries++
    if (state.treeEntries > TREE_LIMITS.entries) throw treeFault('entries')
    const name = body.subarray(space + 1, nul)
    // Choice where the text does not decide: a mode field over 6 bytes is F3 when its tree is read, before the
    // entries of that tree that come before it (it is F3 in any case). So a held tree has at most 6 bytes of mode
    // per entry: with the name bound below, the trees that the walk holds stay near 106 MiB.
    if (space - at > MODE_BYTES) throw treeFault('mode', joinPath(prefix, name), shownMode(body.subarray(at, space)))
    if (nul - space - 1 > TREE_LIMITS.pathBytes) throw treeFault('path-long', joinPath(prefix, name))
    // F14e before F15: an empty name or one with `/` is not in any order. Choice where the text does not decide:
    // `<p>` of F14e is the path that the entry would have (the folder of the tree, "/" and the bad name).
    if (name.length === 0 || name.includes(0x2f)) throw treeFault('tree-name', joinPath(prefix, name))
    // Each entry comes after the entry before it in the order of Git, so no name is in a tree twice.
    const folder = space - at === FOLDER_MODE.length && body.toString('latin1', at, space) === FOLDER_MODE
    const key = folder ? Buffer.concat([name, SLASH]) : name
    const keyPath = folder ? Buffer.concat([joinPath(prefix, name), SLASH]) : joinPath(prefix, name)
    if (before !== null && Buffer.compare(before, key) >= 0) throw treeFault('order', keyPath, beforePath!)
    before = key
    beforePath = keyPath
    marks.push(at, space, nul)
    at = nul + 1 + idBytes
  }
  for (let k = 0; k < marks.length; k += 3) {
    const from = marks[k]!
    const space = marks[k + 1]!
    const nul = marks[k + 2]!
    const modeBytes = body.subarray(from, space)
    const mode = modeBytes.toString('latin1')
    const name = body.subarray(space + 1, nul)
    const raw = body.subarray(nul + 1, nul + 1 + idBytes)
    const path = joinPath(prefix, name)
    if (mode === SUBMODULE_MODE) throw treeFault('submodule', path)
    if (mode !== FOLDER_MODE && !FILE_MODES.has(mode)) throw treeFault('mode', path, shownMode(modeBytes))
    if (path.length > TREE_LIMITS.pathBytes) throw treeFault('path-long', path)
    if (mode === FOLDER_MODE) {
      await walkTree(reader, state, raw.toString('hex'), path, idBytes)
      continue
    }
    state.recordBytes += entryBytes(path.length)
    if (state.recordBytes > TREE_LIMITS.recordBytes) throw treeFault('record-big')
    state.walk.add(path, mode, raw, -1)
  }
}

/** G4: the commit, then its tree. */
async function walkCommit(ctx: Context, commit: string, algorithm: Algorithm): Promise<CompactWalk> {
  const idBytes = ID_BYTES[algorithm]
  const reader = new ObjectReader(ctx, algorithm)
  const where = 'commit ' + commit
  try {
    const body = await reader.read(commit, 'commit', where)
    const first = body.subarray(0, 5 + idBytes * 2 + 1).toString('latin1')
    const match = new RegExp('^tree ([0-9a-f]{' + idBytes * 2 + '})\n$').exec(first)
    if (!match) throw new GitReadFault('changed', where)
    const state: Walked = { walk: new CompactWalk(idBytes), treeEntries: 0, recordBytes: RECORD_FRAME_BYTES }
    await walkTree(reader, state, match[1]!, null, idBytes)
    await reader.finish()
    return state.walk
  } catch (error) {
    reader.git.stop(error as Error)
    await reader.git.done.catch(() => undefined)
    throw error
  }
}

/** The distinct blobs of the walk, in the order of their first entry. */
interface Blobs {
  count: number
  ids: string[]
  /** The index of the blob of each entry. */
  of: Uint32Array
  /** The first entry of each blob, for the path in a refusal. */
  first: Uint32Array
  /** 1 when a link (mode 120000) uses the blob. */
  link: Uint8Array
  sizes: Float64Array
  sha256: Buffer
}

function distinctBlobs(walk: CompactWalk): Blobs {
  const index = new Map<string, number>()
  const ids: string[] = []
  const of = new Uint32Array(walk.count)
  const first: number[] = []
  const link: number[] = []
  for (let i = 0; i < walk.count; i++) {
    const hex = walk.ids.toString('hex', i * walk.idBytes, (i + 1) * walk.idBytes)
    let b = index.get(hex)
    if (b === undefined) {
      b = ids.length
      index.set(hex, b)
      ids.push(hex)
      first.push(i)
      link.push(0)
    }
    of[i] = b
    if (walk.mode(i) === LINK_MODE) link[b] = 1
  }
  return {
    count: ids.length,
    ids,
    of,
    first: Uint32Array.from(first),
    link: Uint8Array.from(link),
    sizes: new Float64Array(ids.length),
    sha256: Buffer.alloc(ids.length * 32),
  }
}

/** Splits the stdout of Git into lines of at most `max` bytes. */
function lines(max: number, where: () => string, onLine: (line: Buffer) => void): (chunk: Buffer) => void {
  let head: Buffer[] = []
  let bytes = 0
  return (chunk) => {
    let at = 0
    while (at < chunk.length) {
      const lf = chunk.indexOf(0x0a, at)
      const end = lf < 0 ? chunk.length : lf
      bytes += end - at
      if (bytes > max) throw new GitReadFault('changed', where())
      head.push(chunk.subarray(at, end))
      if (lf < 0) return
      at = lf + 1
      const one = Buffer.concat(head)
      head = []
      bytes = 0
      onLine(one)
    }
  }
}

/** G4b: the size of each blob before any blob byte. */
async function blobSizes(ctx: Context, walk: CompactWalk, blobs: Blobs): Promise<void> {
  let k = 0
  const where = () => showPath(walk.path(blobs.first[Math.min(k, blobs.count - 1)]!))
  const git = start(
    ctx,
    ['cat-file', '--batch-check'],
    lines(HEADER_BYTES, where, (one) => {
      if (k >= blobs.count) throw new GitReadFault('failed', 'Git gave output that the reader did not ask for.')
      const { type, size } = parseHeader(one, blobs.ids[k]!, where())
      if (type !== 'blob') throw new GitReadFault('changed', where())
      blobs.sizes[k] = size
      k++
    }),
  )
  git.write(blobs.ids.join('\n') + '\n')
  git.end()
  await git.done.catch((error: Error) => {
    throw k < blobs.count ? owed(error, git, blobs.ids[k]!, where()) : error
  })
  if (k !== blobs.count) throw new GitReadFault('missing', where())
}

/**
 * G5: every blob, hashed as a stream into SHA-256 (for tree1) and the Git hash (against its ID). Stdin is written
 * while stdout is read. The reader holds one chunk of the pipe and two hash states.
 */
async function hashBlobs(ctx: Context, algorithm: Algorithm, walk: CompactWalk, blobs: Blobs): Promise<Uint8Array> {
  const nul = new Uint8Array(blobs.count)
  let k = 0
  let head: Buffer[] = []
  let headBytes = 0
  let left = -1
  let size = 0
  let sha: Hash | null = null
  let git: Hash | null = null
  // A blob that is whole in one chunk is hashed in one call (no hash object per blob); the Git hash then reads the
  // header and the bytes from this buffer (at most one chunk of the pipe and a header).
  let scratch = Buffer.alloc(0)
  const where = () => showPath(walk.path(blobs.first[Math.min(k, blobs.count - 1)]!))
  const done = (gitHex: string, sha256: Buffer) => {
    if (gitHex !== blobs.ids[k]) throw new GitReadFault('changed', where())
    sha256.copy(blobs.sha256, k * 32)
    k++
    left = -1
  }
  const batch = start(ctx, ['cat-file', '--batch'], (chunk) => {
    let at = 0
    while (at < chunk.length) {
      if (k >= blobs.count) throw new GitReadFault('failed', 'Git gave output that the reader did not ask for.')
      if (left < 0) {
        const lf = chunk.indexOf(0x0a, at)
        const end = lf < 0 ? chunk.length : lf
        headBytes += end - at
        if (headBytes > HEADER_BYTES) throw new GitReadFault('changed', where())
        head.push(chunk.subarray(at, end))
        if (lf < 0) return
        at = lf + 1
        const header = parseHeader(Buffer.concat(head), blobs.ids[k]!, where())
        head = []
        headBytes = 0
        if (header.type !== 'blob' || header.size !== blobs.sizes[k]) throw new GitReadFault('changed', where())
        size = header.size
        // The bytes of the blob and its LF.
        left = size + 1
        if (at + left <= chunk.length) {
          const data = chunk.subarray(at, at + size)
          if (chunk[at + size] !== 0x0a) throw new GitReadFault('changed', where())
          if (blobs.link[k] === 1 && data.includes(0x00)) nul[k] = 1
          const prefix = Buffer.from('blob ' + size + '\0')
          if (scratch.length < prefix.length + size) scratch = Buffer.alloc(prefix.length + size)
          prefix.copy(scratch, 0)
          data.copy(scratch, prefix.length)
          at += left
          done(hash(algorithm, scratch.subarray(0, prefix.length + size), 'hex'), hash('sha256', data, 'buffer'))
          continue
        }
        sha = createHash('sha256')
        git = gitHash(algorithm, 'blob', size)
      }
      const take = Math.min(left - 1, chunk.length - at)
      if (take > 0) {
        const part = chunk.subarray(at, at + take)
        sha!.update(part)
        git!.update(part)
        if (blobs.link[k] === 1 && part.includes(0x00)) nul[k] = 1
        at += take
        left -= take
      }
      if (left === 1 && at < chunk.length) {
        if (chunk[at] !== 0x0a) throw new GitReadFault('changed', where())
        at++
        done(git!.digest('hex'), sha!.digest())
      }
    }
  })
  batch.write(blobs.ids.join('\n') + '\n')
  batch.end()
  await batch.done.catch((error: Error) => {
    throw k < blobs.count ? owed(error, batch, blobs.ids[k]!, where()) : error
  })
  if (k !== blobs.count) throw new GitReadFault('missing', where())
  return nul
}

/** G4, G4b, the checks of the paths, G5, then the ID. */
async function readTree(ctx: Context, commit: string, algorithm: Algorithm): Promise<GitTree & { walk: CommitWalk }> {
  const walk = await walkCommit(ctx, commit, algorithm)
  const blobs = distinctBlobs(walk)
  await blobSizes(ctx, walk, blobs)
  // One object per entry, for both the listing and the record: its sha256 is a view of the digest of its blob,
  // which G5 fills in.
  const entries: TreeEntry[] = []
  let fileBytes = 0
  for (let i = 0; i < walk.count; i++) {
    const b = blobs.of[i]!
    const size = blobs.sizes[b]!
    walk.sizes[i] = size
    fileBytes += size
    entries.push({ path: walk.path(i), mode: walk.mode(i), size, sha256: blobs.sha256.subarray(b * 32, b * 32 + 32) })
  }
  const found = treeListingFault(entries)
  if (found) throw new TreeFault(found.code, found.text)
  const nul = await hashBlobs(ctx, algorithm, walk, blobs)
  for (let i = 0; i < walk.count; i++)
    if (walk.mode(i) === LINK_MODE && nul[blobs.of[i]!] === 1) throw treeFault('link-nul', walk.path(i))
  const tree = await treeId(entries)
  return { tree, commit, algorithm, entries: walk.count, fileBytes, walk: new DigestWalk(walk, blobs) }
}

/**
 * G6: the index, stage 0 only (an entry in conflict is not in the list, so the list differs from the walk). The
 * index holds no blob size, so `size(i)` is -1. Choice where the text does not decide: an index with more than
 * 100 000 entries, more than 16 MiB of paths or a record over 64 KiB is `failed`; a clean index of a valid tree
 * is far below each bound.
 */
async function readIndex(ctx: Context, algorithm: Algorithm): Promise<TreeWalk> {
  const idBytes = ID_BYTES[algorithm]
  const index = new CompactWalk(idBytes)
  const pattern = new RegExp('^([0-7]+) ([0-9a-f]{' + idBytes * 2 + '}) ([0-3])\t')
  let head: Buffer[] = []
  let bytes = 0
  let records = 0
  let pathBytes = 0
  const big = () => new GitReadFault('failed', 'The Git index holds more entries or longer paths than a release can.')
  const git = start(ctx, ['ls-files', '--stage', '-z'], (chunk) => {
    let at = 0
    while (at < chunk.length) {
      const nul = chunk.indexOf(0x00, at)
      const end = nul < 0 ? chunk.length : nul
      bytes += end - at
      if (bytes > INDEX_RECORD_BYTES) throw big()
      head.push(chunk.subarray(at, end))
      if (nul < 0) return
      at = nul + 1
      const record = Buffer.concat(head)
      head = []
      bytes = 0
      records++
      if (records > TREE_LIMITS.entries) throw big()
      const tab = record.indexOf(0x09)
      const match = tab < 0 ? null : pattern.exec(record.subarray(0, tab + 1).toString('latin1'))
      if (!match) throw new GitReadFault('failed', 'Git gave an index entry that the reader cannot read.')
      if (match[3] !== '0') continue
      const path = record.subarray(tab + 1)
      pathBytes += path.length
      if (pathBytes > INDEX_PATH_BYTES) throw big()
      index.add(path, match[1]!, Buffer.from(match[2]!, 'hex'), -1)
    }
  })
  git.end()
  await git.done
  if (bytes > 0) throw new GitReadFault('failed', 'Git gave an index entry that the reader cannot read.')
  return index
}

/**
 * The tree of a commit in a clone with a work folder (sign, countersign, doctor, verify): G0-G5, and G6 when
 * `index` is true. `rev` is `HEAD` or the full commit ID. It reads Git objects only, never the files of the folder.
 * It throws `TreeFault` for a fault of the paths, else `GitReadFault`.
 */
export async function readWorkTree(
  root: string,
  rev: string,
  options: GitTreeOptions & { index?: boolean } = {},
): Promise<GitTree & { walk: CommitWalk; index: TreeWalk | null }> {
  const ctx = open(root, options, 'not-top')
  try {
    await checkVersion(ctx)
    await checkTop(ctx)
    const algorithm = await objectFormat(ctx, options.algorithm)
    const commit = await resolveCommit(ctx, rev, algorithm, true)
    const read = await readTree(ctx, commit, algorithm)
    const index = options.index === true ? await readIndex(ctx, algorithm) : null
    return { ...read, index }
  } finally {
    close(ctx)
  }
}

/**
 * The tree of a commit in a bare repository (the node, the publisher of the companion app): G0, G1b, G2-G5. For the
 * same objects it gives the same answer as `readWorkTree`. `commitId` is the full ID in lower-case hex.
 */
export async function readBareRepository(
  gitDir: string,
  commitId: string,
  options: GitTreeOptions = {},
): Promise<GitTree> {
  const ctx = open(gitDir, options, 'not-bare')
  try {
    await checkVersion(ctx)
    await checkBare(ctx)
    const algorithm = await objectFormat(ctx, options.algorithm)
    const commit = await resolveCommit(ctx, commitId, algorithm, false)
    const { tree, entries, fileBytes } = await readTree(ctx, commit, algorithm)
    return { tree, commit, algorithm, entries, fileBytes }
  } finally {
    close(ctx)
  }
}
