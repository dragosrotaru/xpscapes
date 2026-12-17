import { execFile } from 'node:child_process'
import type { Release } from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'

type Vars = Readonly<Record<string, string | undefined>>

function environment(vars: Vars): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) out[name] = value
  return out
}

/** Runs Git in a folder and gives its output. Nothing here starts a shell. */
function git(root: string, vars: Vars, args: readonly string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', root, ...args],
      { env: environment(vars), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT')
          resolve({ ok: false, out: 'Git is not installed.' })
        // Keep the start of each line: the first columns of a status line can be spaces.
        else resolve({ ok: !error, out: (error ? stderr || stdout : stdout).trimEnd() })
      },
    )
  })
}

/** The paths of a Scape folder that a package can hold. */
export const PACKED = ['scape.pal', 'content', 'statements']

/**
 * The commit that a release names as its source, and the packed files that differ from that commit. A release
 * of files that are not in the commit would point a reader to the wrong source.
 */
export async function sourceCommit(
  root: string,
  vars: Vars,
): Promise<{ commit: Release['commit']; changed: string[] }> {
  const inside = await git(root, vars, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.out !== 'true')
    throw new Failure(
      inside.out === 'Git is not installed.'
        ? 'Git is not installed. A release names a commit as its source.'
        : 'This folder is not in a Git repository. A release names a commit as its source: run git init, git add -A and git commit.',
    )
  const head = await git(root, vars, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (!head.ok) throw new Failure('This repository has no commit yet. Run git add -A and git commit.')
  const format = await git(root, vars, ['rev-parse', '--show-object-format'])
  const algorithm = format.ok && format.out === 'sha256' ? 'sha256' : 'sha1'
  if (!(algorithm === 'sha1' ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/).test(head.out))
    throw new Failure('Git gave a commit ID that this tool cannot read.')
  const status = await git(root, vars, ['status', '--porcelain=v1', '--untracked-files=all', '--', ...PACKED])
  if (!status.ok) throw new Failure(`Git cannot compare the files with the commit: ${status.out}`)
  const changed = status.out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3))
  return { commit: { algorithm, id: head.out }, changed }
}
