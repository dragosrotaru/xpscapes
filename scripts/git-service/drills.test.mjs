// Drills for the Git service: who may push, clone, a mirror when the primary is gone, and a stale mirror.
// Run: node --test scripts/git-service/drills.test.mjs
// They need git and ssh-keygen, so they are not part of the default checks, which run without git.
// Set XPS_DRILL_REPO to a clone with origin/scape/horse-dream to push and clone a real Scape too.

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createRepository, mirror, serve, serveStatic } from './service.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'git-service-'))
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
// The server runs in this process, so a client that talks to it must not block the event loop.
const tries = (cwd, ...args) =>
  new Promise((resolve) =>
    execFile('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
    ),
  )
const clone = async (...args) => {
  const run = await tries(scratch, 'clone', '--quiet', ...args)
  assert.equal(run.status, 0, run.stderr)
}

function key(name) {
  mkdirSync(join(scratch, 'keys'), { recursive: true })
  const path = join(scratch, 'keys', name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path])
  return {
    path,
    line: readFileSync(path + '.pub', 'utf8')
      .split(' ')
      .slice(0, 2)
      .join(' '),
  }
}

function workRepo(name, signingKey) {
  const dir = join(scratch, name)
  git(scratch, 'init', '--quiet', '-b', 'main', dir)
  git(dir, 'config', 'user.name', name)
  git(dir, 'config', 'user.email', name + '@example')
  git(dir, 'config', 'gpg.format', 'ssh')
  if (signingKey) git(dir, 'config', 'user.signingkey', signingKey.path)
  return dir
}

function commit(dir, text) {
  writeFileSync(join(dir, 'scape.pal'), text + '\n')
  git(dir, 'add', 'scape.pal')
  git(dir, 'commit', '--quiet', '-m', text)
  return git(dir, 'rev-parse', 'HEAD')
}

describe('a Git service with signed pushes and no accounts', () => {
  const owner = key('owner')
  const other = key('other')
  const stranger = key('stranger')
  const root = join(scratch, 'served')
  const statics = join(scratch, 'static')
  let primary
  let url

  before(async () => {
    mkdirSync(root)
    primary = createRepository(root, 'aurora.git', {
      owners: { 'refs/heads/main': ['owner@test'], 'refs/heads/other': ['other@test'] },
      signers: `owner@test ${owner.line}\nother@test ${other.line}\n`,
    })
    url = await serve(root)
  })
  after(async () => {
    await url?.stop()
    rmSync(scratch, { recursive: true, force: true })
  })

  it('refuses a push with no signature', async () => {
    const dir = workRepo('unsigned', owner)
    commit(dir, '(scape "Aurora")')
    const push = await tries(dir, 'push', `${url.url}/aurora.git`, 'main')
    assert.notEqual(push.status, 0)
    assert.match(push.stderr, /needs a good signature/)
  })

  it('refuses a push signed by a key that the server does not know, although Git calls its signature good', async () => {
    const dir = workRepo('stranger', stranger)
    commit(dir, '(scape "Aurora")')
    const push = await tries(dir, 'push', '--signed', `${url.url}/aurora.git`, 'main')
    assert.notEqual(push.status, 0)
    assert.match(push.stderr, /does not know/)
  })

  it('refuses a known key that does not own the ref', async () => {
    const dir = workRepo('other', other)
    commit(dir, '(scape "Aurora")')
    const push = await tries(dir, 'push', '--signed', `${url.url}/aurora.git`, 'main')
    assert.notEqual(push.status, 0)
    assert.match(push.stderr, /not an owner of refs\/heads\/main/)
  })

  it('accepts the owner, and a second person clones the same commit', async () => {
    const dir = workRepo('owner', owner)
    const head = commit(dir, '(scape "Aurora")')
    const push = await tries(dir, 'push', '--signed', `${url.url}/aurora.git`, 'main')
    assert.equal(push.status, 0, push.stderr)
    const copy = join(scratch, 'clone')
    await clone(`${url.url}/aurora.git`, copy)
    assert.equal(git(copy, 'rev-parse', 'HEAD'), head)
  })

  it('serves a mirror from plain files, and a reader clones it when the primary is gone', async () => {
    const head = git(primary, 'rev-parse', 'refs/heads/main')
    mirror(primary, join(statics, 'aurora.git'))
    const files = await serveStatic(statics)
    await url.stop()
    url = undefined
    const copy = join(scratch, 'from-mirror')
    await clone(`${files.url}/aurora.git`, copy)
    assert.equal(git(copy, 'rev-parse', 'HEAD'), head)
    await files.stop()
    url = await serve(root)
  })

  it('shows why a release needs a checkpoint: a mirror that was not updated serves an old commit', async () => {
    const dir = join(scratch, 'owner')
    const newer = commit(dir, '(scape "Aurora" :language 2)')
    assert.equal((await tries(dir, 'push', '--signed', `${url.url}/aurora.git`, 'main')).status, 0)
    const files = await serveStatic(statics)
    const copy = join(scratch, 'stale')
    await clone(`${files.url}/aurora.git`, copy)
    assert.notEqual(git(copy, 'rev-parse', 'HEAD'), newer)
    await files.stop()
  })

  it('pushes and clones a real Scape when XPS_DRILL_REPO is set', { skip: !process.env.XPS_DRILL_REPO }, async () => {
    const source = process.env.XPS_DRILL_REPO
    const ref = 'refs/heads/scape/horse-dream'
    createRepository(root, 'horse-dream.git', {
      owners: { [ref]: ['owner@test'] },
      signers: `owner@test ${owner.line}\n`,
    })
    const dir = workRepo('horse-dream', owner)
    git(dir, 'fetch', '--quiet', source, `refs/remotes/origin/scape/horse-dream:${ref}`)
    const tree = git(dir, 'rev-parse', `${ref}^{tree}`)
    const started = Date.now()
    const push = await tries(dir, 'push', '--signed', `${url.url}/horse-dream.git`, `${ref}:${ref}`)
    assert.equal(push.status, 0, push.stderr)
    const copy = join(scratch, 'horse-dream-clone')
    await clone('--branch', 'scape/horse-dream', `${url.url}/horse-dream.git`, copy)
    assert.equal(git(copy, 'rev-parse', 'HEAD^{tree}'), tree)
    process.stdout.write(`# Horse Dream pushed and cloned in ${Date.now() - started} ms\n`)
  })
})
