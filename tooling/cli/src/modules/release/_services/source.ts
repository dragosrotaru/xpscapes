import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileRole, type Release } from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'

type Vars = Readonly<Record<string, string | undefined>>

function environment(vars: Vars): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) out[name] = value
  return out
}

/** Runs Git in a folder and gives its output. Nothing here starts a shell. */
function git(root: string, vars: Vars, args: readonly string[], input?: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', root, ...args], { env: environment(vars), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (out.length < 16 * 1024 * 1024) out += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (err.length < 64 * 1024) err += chunk
    })
    child.once('error', (error) =>
      resolve({
        ok: false,
        out: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Git is not installed.' : error.message,
      }),
    )
    child.once('close', (code) => resolve({ ok: code === 0, out: (code === 0 ? out : err || out).trimEnd() }))
    child.stdin.on('error', () => undefined)
    child.stdin.end(input ?? '')
  })
}

/** The paths of a Scape folder that a package can hold. */
export const PACKED = ['scape.pal', 'content', 'statements']

function packable(path: string): boolean {
  try {
    return ['header', 'entry', 'media', 'statement'].includes(fileRole(path))
  } catch {
    return false
  }
}

/**
 * Refuses a Scape folder that is not the top folder of its own repository. A release names a commit of the whole
 * repository, and a push sends the whole repository: a Scape inside a larger one would carry the rest of it.
 */
export async function ownRepository(root: string, vars: Vars): Promise<void> {
  const top = await git(root, vars, ['rev-parse', '--show-toplevel'])
  if (!top.ok) throw new Failure(`Git cannot find the top folder of this repository: ${plain(top.out)}`)
  if (realpathSync(top.out) !== realpathSync(root))
    throw new Failure(
      `This Scape is inside a larger Git repository (${top.out}). A release names a commit of the whole repository, ` +
        'and a push sends all of it. Make the Scape folder its own repository: run git init in it.',
    )
}

/**
 * The commit that a release names as its source, and each packed file that the commit does not hold as it is in
 * the folder. A release of files that are not in the commit would point a reader to the wrong source.
 *
 * - The Scape folder must be the top folder of its own repository. A release names a commit of the whole
 *   repository, and a push sends the whole repository: a Scape inside a larger one would carry the rest of it.
 * - The check compares each packed file with the commit itself. So it also finds a file that Git ignores.
 */
export async function sourceCommit(
  root: string,
  vars: Vars,
  packed: readonly string[],
): Promise<{ commit: Release['commit']; changed: string[] }> {
  const inside = await git(root, vars, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.out !== 'true')
    throw new Failure(
      inside.out === 'Git is not installed.'
        ? 'Git is not installed. A release names a commit as its source.'
        : 'This folder is not in a Git repository. A release names a commit as its source: run git init, git add -A and git commit.',
    )
  await ownRepository(root, vars)
  const head = await git(root, vars, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (!head.ok) throw new Failure('This repository has no commit yet. Run git add -A and git commit.')
  const format = await git(root, vars, ['rev-parse', '--show-object-format'])
  const algorithm = format.ok && format.out === 'sha256' ? 'sha256' : 'sha1'
  if (!(algorithm === 'sha1' ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/).test(head.out))
    throw new Failure('Git gave a commit ID that this tool cannot read.')

  // What the commit holds: the ID of each plain file under the packed paths.
  const tree = await git(root, vars, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD', '--', ...PACKED])
  if (!tree.ok) throw new Failure(`Git cannot list the files of the commit: ${plain(tree.out)}`)
  const committed = new Map<string, string>()
  for (const row of tree.out.split('\0')) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(row)
    if (match) committed.set(match[3]!, match[2]!)
  }
  // What the folder holds: the ID that Git gives each packed file now, with the filters of the repository.
  const hashed = await git(root, vars, ['hash-object', '--stdin-paths'], packed.join('\n') + '\n')
  const ids = hashed.out.split('\n')
  if (!hashed.ok || ids.length !== packed.length)
    throw new Failure(`Git cannot compare the files with the commit: ${plain(hashed.out)}`)
  const changed: string[] = []
  packed.forEach((path, at) => {
    const before = committed.get(path)
    if (before === undefined) changed.push(`${path} (not in the last commit)`)
    else if (before !== ids[at]) changed.push(`${path} (differs from the last commit)`)
  })
  const here = new Set(packed)
  for (const path of committed.keys())
    if (!here.has(path) && packable(path)) changed.push(`${path} (in the last commit, not in the folder)`)
  return { commit: { algorithm, id: head.out }, changed: changed.toSorted() }
}
