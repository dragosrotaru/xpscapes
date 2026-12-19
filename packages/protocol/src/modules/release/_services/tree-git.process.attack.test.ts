import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { GitReadFault, readWorkTree, runGit } from './tree-git.ts'

/**
 * A time limit ends each process that a Git call started, not only the first one. A wrapper script named `git` that
 * runs the real Git as its child (not with `exec`) must not leave that child behind. POSIX only: on Windows the
 * reader ends the first process alone.
 */

const base = mkdtempSync(join(tmpdir(), 'xpscapes-tree-git-process-'))
const home = join(base, 'home')
mkdirSync(home)
afterAll(() => rmSync(base, { recursive: true, force: true }), 60000)

const PATH = process.env.PATH ?? ''
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { env: { PATH } }).stdout.toString().trim()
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

function git(cwd: string, args: readonly string[], input?: string): string {
  const file = input !== undefined && Buffer.byteLength(input) > PIPE_INPUT_MAX ? fresh('git-input') : undefined
  let fd: number | undefined
  try {
    if (file) {
      writeFileSync(file, input!)
      fd = openSync(file, 'r')
    }
    const result = spawnSync('git', args, {
      cwd,
      env: ENV,
      timeout: GIT_LIMIT_MS,
      killSignal: 'SIGKILL',
      ...(fd === undefined ? { input } : { stdio: [fd, 'pipe', 'pipe'] }),
    })
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
      throw new Error(
        'git ' + args[0] + ': no answer in ' + String(GIT_LIMIT_MS / 1000) + ' s (the time limit ended it)',
      )
    if (result.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + String(result.stderr))
    return result.stdout.toString('latin1').trim()
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (file) rmSync(file, { force: true })
  }
}

/** A repository with one commit whose `.git/config` is a FIFO: each Git call in it waits for a writer. */
function waiting(name: string): { repo: string; commit: string } {
  const repo = fresh(name)
  git(base, ['init', '-q', '-b', 'main', repo])
  const blob = git(repo, ['hash-object', '-w', '--stdin'], 'hi\n')
  const tree = git(repo, ['mktree'], '100644 blob ' + blob + '\tREADME.md\n')
  const commit = git(repo, ['commit-tree', '-m', 'x', tree])
  git(repo, ['update-ref', 'refs/heads/main', commit])
  rmSync(join(repo, '.git', 'config'))
  spawnSync('mkfifo', [join(repo, '.git', 'config')])
  return { repo, commit }
}

/** A folder with a script named `git` in front of the PATH. */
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

/** The processes whose command line names this folder of the test. */
function left(folder: string): string[] {
  const marker = basename(folder)
  return spawnSync('ps', ['-axww', '-o', 'pid=,command='])
    .stdout.toString('utf8')
    .split('\n')
    .filter((line) => line.includes(marker) && !line.includes(' ps '))
}

/** Waits up to `ms` for the processes of the folder to end, and gives the ones that are left. */
async function settled(folder: string, ms = 3000): Promise<string[]> {
  const end = Date.now() + ms
  let now = left(folder)
  while (now.length && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    now = left(folder)
  }
  return now
}

/** Opens each FIFO for writing once, so a Git that still waits on it can end. */
function release(repo: string): void {
  for (let i = 0; i < 5; i++)
    try {
      closeSync(openSync(join(repo, '.git', 'config'), constants.O_WRONLY | constants.O_NONBLOCK))
    } catch {
      break
    }
}

const outcome = (work: Promise<unknown>) =>
  work.then(
    (value) => value,
    (error: unknown) => error,
  )

describe.skipIf(process.platform === 'win32')(
  'a time limit ends the whole process group of Git',
  { timeout: 60000 },
  () => {
    it('leaves no child of a wrapper script after the idle limit of readWorkTree', async () => {
      const { repo, commit } = waiting('wrapped-read')
      try {
        const fault = await withPath(fakeGit('wrapper', '"' + REAL_GIT + '" "$@"\n'), () =>
          outcome(readWorkTree(repo, commit, { idleMs: 500, totalMs: 3000 })),
        )
        expect(fault).toBeInstanceOf(GitReadFault)
        expect((fault as GitReadFault).code).toBe('timeout')
        expect(await settled(repo)).toEqual([])
      } finally {
        release(repo)
      }
    })

    it('leaves no child after the total limit of runGit, also for a grandchild of the wrapper', async () => {
      const { repo } = waiting('wrapped-run')
      try {
        // The wrapper starts a shell that starts Git: two levels below the process that the reader started.
        const path = fakeGit('nested', 'sh -c \'"$0" "$@"\' "' + REAL_GIT + '" "$@"\n')
        const fault = await withPath(path, () => outcome(runGit(repo, ['rev-parse', 'HEAD'], { totalMs: 1500 })))
        expect(fault).toBeInstanceOf(GitReadFault)
        expect((fault as GitReadFault).code).toBe('timeout')
        expect(await settled(repo)).toEqual([])
      } finally {
        release(repo)
      }
    })

    it('still reads a repository through a wrapper that ends normally', async () => {
      const repo = fresh('plain')
      git(base, ['init', '-q', '-b', 'main', repo])
      const out = await withPath(fakeGit('plain', '"' + REAL_GIT + '" "$@"\n'), () =>
        runGit(repo, ['rev-parse', '--is-inside-work-tree']),
      )
      expect(out.toString().trim()).toBe('true')
      expect(await settled(repo)).toEqual([])
    })
  },
)
