import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { signingVars } from '../../identity/_services/signer.ts'
import { own, type Bytes } from '../../shared/_domain/bytes.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { plain } from './node.ts'

/**
 * The Git calls of the publish command. Each one starts `git` with a list of arguments, never a shell. The
 * environment of the person goes to Git, so that Git reads the settings of the person.
 */

type Vars = Readonly<Record<string, string | undefined>>

const run = promisify(execFile)
const MAX_OUTPUT = 64 * 1024

function vars(input: Vars): NodeJS.ProcessEnv {
  return { ...input }
}

async function git(folder: string, environment: Vars, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', args, {
      cwd: folder,
      env: vars(environment),
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT,
    })
    return stdout.trim()
  } catch {
    return undefined
  }
}

/** The commit and the branch of HEAD in a folder. */
export type Source = { commit: string; branch: string }

/** The current branch name, or nothing when the folder is not in a Git repository or HEAD is on no branch. */
export async function currentBranch(folder: string, environment: Vars): Promise<string | undefined> {
  return (await git(folder, environment, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) || undefined
}

/** Reads HEAD. The folder must be in a Git repository with a commit, and HEAD must be on a branch. */
export async function readSource(folder: string, environment: Vars): Promise<Source> {
  const commit = await git(folder, environment, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (!commit)
    throw new Failure(
      'This folder is not in a Git repository with a commit. Commit the Scape first, or publish with --no-git.',
    )
  const branch = await currentBranch(folder, environment)
  if (!branch) throw new Failure('HEAD is on no branch. Check out a branch, then run the command again.')
  return { commit, branch }
}

export type Push = {
  folder: string
  vars: Vars
  /** True when a person is at a terminal. A hardware key then asks for the PIN and the touch there. */
  terminal: boolean
  /** The key file that signs the push certificate. */
  keyPath: string
  /** The full path of `ssh-keygen`. */
  sshKeygen: string
  /** The address of the repository. */
  url: string
  branch: string
}

const MIRROR_RETRY = /A mirror needs a retry/

/**
 * Sends HEAD to a branch of the node with a signed push certificate. Git starts `ssh-keygen` to sign it. The
 * push never forces and never deletes a ref. Gives the warnings of the server.
 *
 * Git follows no redirect, so the source goes only to the address of the node. Git stops when the node sends
 * less than one byte per second for 60 seconds. The time for the PIN and the touch is not in it: Git signs
 * between two requests.
 */
export async function pushSigned(push: Push): Promise<string[]> {
  const args = [
    '-c',
    'http.followRedirects=false',
    '-c',
    'http.lowSpeedLimit=1',
    '-c',
    'http.lowSpeedTime=60',
    '-c',
    'gpg.format=ssh',
    '-c',
    `user.signingkey=${push.keyPath}`,
    '-c',
    `gpg.ssh.program=${push.sshKeygen}`,
    'push',
    '--signed',
    push.url,
    `HEAD:refs/heads/${push.branch}`,
  ]
  const result = await new Promise<{ code: number | null; stderr: string; error?: string }>((resolve) => {
    const child = spawn('git', args, {
      cwd: push.folder,
      // Git must never ask for a user name or a password: a node has no accounts.
      env: { ...signingVars(push.vars), GIT_TERMINAL_PROMPT: '0' },
      // At a terminal, the key asks the person directly. The messages of Git stay readable for the tool.
      stdio: push.terminal ? ['inherit', 'inherit', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stdout?.resume()
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk
    })
    child.once('error', (error) => resolve({ code: null, stderr, error: error.message }))
    child.once('close', (code) => resolve({ code, stderr }))
  })
  const lines = result.stderr
    .split(/\r?\n/)
    .map((line) => plain(line))
    .filter(Boolean)
  const warnings = lines.filter((line) => MIRROR_RETRY.test(line))
  if (result.code === 0) return warnings
  const remote = lines
    .filter((line) => line.startsWith('remote:') && !MIRROR_RETRY.test(line))
    .map((line) => line.slice('remote:'.length).trim())
    .filter(Boolean)
  const detail = remote.length
    ? remote.join('. ')
    : (result.error ?? lines.at(-1) ?? `git stopped with code ${result.code}`)
  const hint = /old or for another server/.test(result.stderr)
    ? ' Touch the key at once when it blinks: the server allows only a short time.'
    : ''
  throw new Failure(`Git did not push the source: ${plain(detail)}.${hint}`)
}

/**
 * Packs HEAD into a portable Git bundle with zero signing prompts (used with release-proof-authorized uploads).
 */
export async function createGitBundle(folder: string, environment: Vars): Promise<Bytes> {
  const dir = mkdtempSync(join(tmpdir(), 'xpscapes-bundle-'))
  const bundlePath = join(dir, 'source.bundle')
  try {
    await run('git', ['bundle', 'create', bundlePath, 'HEAD'], {
      cwd: folder,
      env: { ...vars(environment), GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT,
    })
    return own(readFileSync(bundlePath))
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Failure(`Git could not build the source bundle: ${plain(msg)}.`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
