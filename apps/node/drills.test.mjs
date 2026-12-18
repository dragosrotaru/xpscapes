// Drills for the Git service: who may push, clone, a mirror when the primary is gone, and a stale mirror.
// Run: node --test apps/node/drills.test.mjs (exercises apps/node/service.mjs)
// They need git and ssh-keygen, so they are not part of the default checks, which run without git.
// Set XPS_DRILL_REPO to a clone with origin/scape/horse-dream to push and clone a real Scape too.

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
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

function key(name, type = 'ed25519') {
  mkdirSync(join(scratch, 'keys'), { recursive: true })
  const path = join(scratch, 'keys', name)
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', name, '-f', path])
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

  it('requires the nonce status OK after Git checks the configured time window', () => {
    const hook = join(primary, 'hooks', 'pre-receive')
    for (const status of ['MISSING', 'BAD', 'UNSOLICITED', 'SLOP']) {
      const run = spawnSync(hook, [], {
        env: {
          PATH: env.PATH,
          GIT_DIR: primary,
          GIT_PUSH_CERT_STATUS: 'G',
          GIT_PUSH_CERT_NONCE_STATUS: status,
          GIT_PUSH_CERT_SIGNER: 'owner@test',
        },
        input: 'a b refs/heads/main\n',
        encoding: 'utf8',
      })
      assert.equal(run.status, 1, status)
      assert.match(run.stderr, /old or for another server/)
    }
  })

  it('accepts an authorised hybrid key when the installed SSH supports it', async (t) => {
    const types = spawnSync('ssh', ['-Q', 'key'], { encoding: 'utf8' })
    const available = new Set(types.stdout?.split('\n') ?? [])
    if (!available.has('ssh-mldsa44-ed25519@openssh.com') && !available.has('ssh-mldsa44-ed25519'))
      return t.skip('Need the OpenSSH hybrid key type')

    const backup = key('hybrid', 'mldsa44-ed25519')
    const repo = createRepository(root, 'dual.git', {
      owners: { 'refs/heads/main': ['dual@test'] },
      signers: `dual@test ${backup.line}\n`,
    })
    const dir = workRepo('dual', backup)
    const id = commit(dir, '(scape "Two keys")')
    const push = await tries(dir, 'push', '--signed', url.url + '/dual.git', 'main')
    assert.equal(push.status, 0, push.stderr)
    assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), id)
  })

  it('moves to a new server from a second static mirror with only the replacement device approved', async () => {
    const head = git(primary, 'rev-parse', 'refs/heads/main')
    const first = join(scratch, 'first-copy'),
      second = join(scratch, 'second-copy')
    mirror(primary, join(first, 'aurora.git'))
    mirror(primary, join(second, 'aurora.git'))
    const retired = await serveStatic(first)
    await retired.stop()
    await url.stop()
    url = undefined
    const fresh = join(scratch, 'new-computer')
    const files = await serveStatic(second)
    try {
      await clone('--branch', 'main', files.url + '/aurora.git', fresh)
      assert.equal(git(fresh, 'rev-parse', 'HEAD'), head)
      assert.equal((await fetch(files.url + '/aurora.git/config')).status, 404)
    } finally {
      await files.stop()
      url = await serve(root)
    }
    const spare = key('spare')
    const replacement = join(scratch, 'replacement')
    mkdirSync(replacement)
    const repo = createRepository(replacement, 'restored.git', {
      owners: { 'refs/heads/main': ['spare@test'] },
      signers: `spare@test ${spare.line}\n`,
    })
    const next = await serve(replacement)
    try {
      const address = next.url + '/restored.git'
      const lost = await tries(join(scratch, 'owner'), 'push', '--signed', address, 'main')
      assert.notEqual(lost.status, 0)
      assert.match(lost.stderr, /does not know/)
      git(fresh, 'config', 'gpg.format', 'ssh')
      git(fresh, 'config', 'user.signingkey', spare.path)
      const restore = await tries(fresh, 'push', '--signed', address, 'main')
      assert.equal(restore.status, 0, restore.stderr)
      assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), head)
      const reader = join(scratch, 'after-move')
      await clone('--branch', 'main', address, reader)
      assert.equal(git(reader, 'rev-parse', 'HEAD'), head)
    } finally {
      await next.stop()
    }
  })

  it('refreshes both mirrors on an accepted push and keeps both heads after a refusal', async () => {
    const mirrors = [join(scratch, 'east'), join(scratch, 'west')]
    const repo = 'local.git'
    createRepository(root, repo, {
      owners: { 'refs/heads/main': ['owner@test'] },
      signers: `owner@test ${owner.line}\n`,
      mirrors,
    })
    const dir = workRepo('replication', owner)
    const push = (...args) => tries(dir, 'push', ...args, url.url + '/' + repo, 'main')
    function same(id) {
      for (const copy of mirrors) {
        const folder = join(copy, repo)
        assert.equal(git(folder, 'rev-parse', 'refs/heads/main'), id)
        assert.ok(readFileSync(join(folder, 'info', 'refs'), 'utf8').includes(id + '\trefs/heads/main'))
      }
    }
    for (const title of ['First', 'Second']) {
      const id = commit(dir, '(scape "' + title + '")')
      const r = await push('--signed')
      assert.equal(r.status, 0, r.stderr)
      same(id)
    }
    const kept = git(dir, 'rev-parse', 'HEAD')
    commit(dir, '(scape "Unapproved")')
    assert.notEqual((await push()).status, 0)
    same(kept)
  })
  it('reports an unavailable mirror after accepting a push and still updates the other one', async () => {
    const blocked = join(scratch, 'offline-disk')
    writeFileSync(blocked, 'unavailable')
    const healthy = join(scratch, 'healthy')
    const dir = workRepo('retry', owner)
    const repo = 'retry.git'
    createRepository(root, repo, {
      owners: { 'refs/heads/main': ['owner@test'] },
      signers: `owner@test ${owner.line}\n`,
      mirrors: [blocked, healthy],
    })
    const id = commit(dir, '(scape "Two copies")')
    const r = await tries(dir, 'push', '--signed', url.url + '/' + repo, 'main')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /mirror needs a retry/)
    assert.equal(git(join(healthy, repo), 'rev-parse', 'refs/heads/main'), id)
  })
  it('pushes and clones a real Scape when XPS_DRILL_REPO is set', { skip: !process.env.XPS_DRILL_REPO }, async () => {
    const source = process.env.XPS_DRILL_REPO
    const ref = 'refs/heads/scape/horse-dream'
    const copies = [join(scratch, 'horse-a'), join(scratch, 'horse-b')]
    createRepository(root, 'horse-dream.git', {
      mirrors: copies,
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
    for (const folder of copies) assert.equal(git(join(folder, 'horse-dream.git'), 'rev-parse', ref + '^{tree}'), tree)
    process.stdout.write(`# Horse Dream pushed and cloned in ${Date.now() - started} ms\n`)
  })
})
