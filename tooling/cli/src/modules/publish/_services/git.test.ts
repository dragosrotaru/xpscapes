import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../../deps.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { findSshKeygen } from '../../identity/_services/signer.ts'
import { currentBranch, pushSigned, readSource } from './git.ts'

const exec = promisify(execFile)

type GitService = {
  createRepository(root: string, name: string, options: { owners: Record<string, string[]>; signers: string }): string
  serve(root: string): Promise<{ url: string; stop(): Promise<void> }>
}

let t: TestEnv
let served: { url: string; stop(): Promise<void> } | undefined

beforeEach(() => {
  t = testEnv()
})
afterEach(async () => {
  await served?.stop()
  served = undefined
  t.cleanup()
})

const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...t.env.vars } })

async function keyFile(name: string): Promise<{ path: string; line: string }> {
  const path = join(t.dir, 'keys', name)
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path], { env: { ...t.env.vars } })
  const { stdout } = await exec('ssh-keygen', ['-y', '-f', path], { env: { ...t.env.vars } })
  return { path, line: stdout.trim().split(' ').slice(0, 2).join(' ') }
}

async function workFolder(): Promise<string> {
  const folder = join(t.dir, 'work')
  mkdirSync(folder)
  await git(folder, 'init', '--quiet', '-b', 'main')
  writeFileSync(join(folder, 'scape.pal'), '(scape "Night Walk")\n')
  await git(folder, 'add', '--all')
  await git(folder, 'commit', '--quiet', '-m', 'Night Walk')
  return folder
}

describe('the Git calls of publish', () => {
  it('reads the commit and the branch, and refuses a folder with no commit', async () => {
    const empty = join(t.dir, 'empty')
    mkdirSync(empty)
    await expect(readSource(empty, t.env.vars)).rejects.toThrow('not in a Git repository with a commit')
    expect(await currentBranch(empty, t.env.vars)).toBeUndefined()
    const folder = await workFolder()
    const { stdout } = await git(folder, 'rev-parse', 'HEAD')
    expect(await readSource(folder, t.env.vars)).toEqual({ commit: stdout.trim(), branch: 'main' })
    await git(folder, 'checkout', '--quiet', '--detach')
    await expect(readSource(folder, t.env.vars)).rejects.toThrow('HEAD is on no branch')
  })

  it('shows the refusal of the server from its remote lines', async () => {
    const service = (await import(join(ROOT, 'apps', 'node', 'service.mjs'))) as GitService
    const root = join(t.dir, 'served')
    mkdirSync(root)
    const owner = await keyFile('owner')
    const stranger = await keyFile('stranger')
    service.createRepository(root, 'night.git', {
      owners: { 'refs/heads/main': ['owner'] },
      signers: `owner ${owner.line}\n`,
    })
    served = await service.serve(root)
    const push = {
      folder: await workFolder(),
      vars: t.env.vars,
      terminal: false,
      sshKeygen: findSshKeygen(t.env.vars),
      url: `${served.url}/night.git`,
      branch: 'main',
    }
    await expect(pushSigned({ ...push, keyPath: stranger.path })).rejects.toThrow(
      'Git did not push the source: The push is signed by a key that this server does not know',
    )
    expect(await pushSigned({ ...push, keyPath: owner.path })).toEqual([])
  }, 60_000)
})
