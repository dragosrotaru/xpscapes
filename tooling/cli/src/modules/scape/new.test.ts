import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, commitment, encodeEntry, header, verifyLog, type Entry } from '../../deps.ts'
import { hybridKey, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { saveIdentity } from '../identity/_repo/home.ts'
import { STARTER } from './_domain/starter.ts'
import { readProjectFile } from './_repo/folder.ts'
import { policyId } from './_schemas/project.ts'

let t: TestEnv

beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

/** Programs and features of this computer. A test that needs one that is absent says "skipped". */
const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const hasMlDsa = (await hybridKey()) !== undefined

const run = (...argv: string[]) => start(['new', ...argv], t.env)
const json = () => JSON.parse(t.io.stdout.join('\n'))
const errors = () => t.io.stderr.join('\n')

/** A folder with a program `git` that always fails, as the only program in PATH. */
function brokenGit(): string {
  const bin = join(t.dir, 'broken-bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "fatal: this git is broken" >&2\nexit 1\n')
  chmodSync(join(bin, 'git'), 0o755)
  return bin
}

/** Saves an identity with one Ed25519 device and, when asked, a hybrid post-quantum device. */
async function saveTestIdentity(withHybrid: boolean): Promise<{ person: string; hybridType?: string }> {
  const ed = testKey()
  const devices: { publicKey: string; sign: (bytes: Uint8Array, namespace: string) => string | Promise<string> }[] = [
    ed,
  ]
  if (withHybrid) {
    const hybrid = await hybridKey()
    if (!hybrid) throw Error('This Node has no ML-DSA.')
    devices.push(hybrid)
  }
  const lines = devices.map((device) => device.publicKey)
  const entry: Entry = {
    v: 2,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [...lines].toSorted(),
    next: [await commitment(testKey().publicKey)],
    retain: [],
    suites: [...new Set(lines.map((line) => line.slice(0, line.indexOf(' '))))].toSorted(),
  }
  const bytes = encodeEntry(entry)
  const log = [{ bytes, signatures: await Promise.all(devices.map((device) => device.sign(bytes, KEYLOG_NAMESPACE))) }]
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw Error('The test key log is not valid: ' + result.reason)
  const person = result.state.person
  saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: join(t.dir, 'keys', 'primary'), nodes: [] }, log)
  const hybridLine = lines.find((line) => line.startsWith('ssh-mldsa44-ed25519'))
  return { person, ...(hybridLine ? { hybridType: hybridLine.slice(0, hybridLine.indexOf(' ')) } : {}) }
}

describe('xpscapes new <folder>', () => {
  it('makes a Scape that plays, with a title from the folder name', async () => {
    expect(await run('my-first-scape', '--no-git', '--json')).toBe(0)
    const folder = join(t.dir, 'my-first-scape')
    const result = json()
    expect(result).toMatchObject({
      folder,
      title: 'My First Scape',
      branch: 'branch1:main',
      repo: 'my-first-scape.git',
      policy: null,
      git: false,
    })
    expect(result.project).toMatch(/^project1:[0-9a-f]{32}$/)
    expect(result.files).toEqual(
      ['.gitignore', 'scape.pal', 'xpscapes.json', ...Object.keys(STARTER).map((path) => 'content/' + path)].toSorted(),
    )
    expect(header(readFileSync(join(folder, 'scape.pal'), 'utf8'))).toMatchObject({
      title: 'My First Scape',
      language: 2,
    })
    expect(readFileSync(join(folder, 'scape.pal'), 'utf8')).toBe('(scape "My First Scape" :language 2)\n')
    for (const [path, text] of Object.entries(STARTER))
      expect(readFileSync(join(folder, 'content', path), 'utf8')).toBe(text)
    expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe('releases/*.scape\n.DS_Store\n.scape-live/\n')
    expect(readProjectFile(folder)).toEqual({
      v: 1,
      project: result.project,
      branch: 'branch1:main',
      repo: 'my-first-scape.git',
    })
    expect(existsSync(join(folder, '.git'))).toBe(false)
    // With no identity, the person learns that xpscapes sign adds the policy.
    t.io.stdout.length = 0
    expect(await run('second', '--no-git')).toBe(0)
    expect(t.io.stdout.join('\n')).toContain('xpscapes sign adds the policy')

    t.io.stdout.length = 0
    t.io.stderr.length = 0
    expect(await start(['pack'], { ...t.env, cwd: folder })).toBe(0)
    expect(t.io.stderr).toEqual([])
    expect(existsSync(join(folder, 'releases'))).toBe(true)
  })

  it('prints the next steps for a person', async () => {
    expect(await run('night walk', '--title', 'Night Walk', '--no-git')).toBe(0)
    const out = t.io.stdout.join('\n')
    expect(out).toContain("cd 'night walk'")
    expect(out).toContain('xpscapes dev')
    expect(out).toContain('git add -A')
    expect(out).toContain('git commit')
    expect(out).toContain('xpscapes sign')
  })

  it('prints a folder name that starts with a hyphen as a path, so that cd takes no option', async () => {
    expect(await run('--no-git', '--', '-dash')).toBe(0)
    expect(existsSync(join(t.dir, '-dash', 'scape.pal'))).toBe(true)
    const out = t.io.stdout.join('\n')
    expect(out).toContain('  cd ./-dash\n')
    expect(out).not.toContain('cd -dash')
    t.io.stdout.length = 0
    expect(await run('--no-git', '--', '-two words')).toBe(0)
    expect(t.io.stdout.join('\n')).toContain("  cd './-two words'\n")
  })

  it('prints a folder name that starts with a plus as a path, so that zsh does not read a folder stack entry', async () => {
    // zsh reads `cd +1` and `cd '+1'` as the first entry of the folder stack. Quotes do not change that.
    expect(await run('--no-git', '--', '+1')).toBe(0)
    expect(existsSync(join(t.dir, '+1', 'scape.pal'))).toBe(true)
    const out = t.io.stdout.join('\n')
    expect(out).toContain("  cd './+1'\n")
    expect(out).not.toMatch(/cd '?\+1/)
  })

  it('makes the missing parent folders and takes an empty folder', async () => {
    expect(await run('a/b/deep', '--no-git')).toBe(0)
    expect(existsSync(join(t.dir, 'a', 'b', 'deep', 'scape.pal'))).toBe(true)
    mkdirSync(join(t.dir, 'empty'))
    expect(await run('empty', '--no-git')).toBe(0)
    expect(existsSync(join(t.dir, 'empty', 'scape.pal'))).toBe(true)
  })

  it('refuses a folder that holds something and leaves it as it was', async () => {
    const folder = join(t.dir, 'taken')
    mkdirSync(folder)
    writeFileSync(join(folder, 'keep.txt'), 'mine')
    expect(await run('taken', '--no-git')).toBe(1)
    expect(errors()).toContain('is not an empty folder')
    expect(readdirSync(folder)).toEqual(['keep.txt'])
    expect(readFileSync(join(folder, 'keep.txt'), 'utf8')).toBe('mine')
    writeFileSync(join(t.dir, 'plain-file'), 'mine')
    expect(await run('plain-file', '--no-git')).toBe(1)
    expect(readFileSync(join(t.dir, 'plain-file'), 'utf8')).toBe('mine')
    expect(await run('plain-file/inside', '--no-git')).toBe(1)
    expect(errors()).not.toContain('stopped on a fault')
    expect(readFileSync(join(t.dir, 'plain-file'), 'utf8')).toBe('mine')
  })

  it('refuses each title that scape.pal cannot hold, and makes nothing', async () => {
    const bad = ['Say "hi"', 'back\\slash', 'two\nlines', 'bell\u0007', '', '   ', 'x'.repeat(101)]
    for (const title of bad) {
      t.io.stderr.length = 0
      expect(await run('bad', '--title', title, '--no-git'), JSON.stringify(title)).toBe(1)
      expect(errors()).toContain('cannot go into scape.pal')
      expect(existsSync(join(t.dir, 'bad'))).toBe(false)
    }
    // A folder name that gives a bad title asks for --title.
    t.io.stderr.length = 0
    expect(await run('quote"name', '--no-git')).toBe(1)
    expect(errors()).toContain('--title')
    expect(existsSync(join(t.dir, 'quote"name'))).toBe(false)
    expect(await run('ok', '--title', 'x'.repeat(100), '--no-git')).toBe(0)
  })

  it('makes a Scape that packs, and takes no --language', async () => {
    expect(await run('two', '--no-git', '--json')).toBe(0)
    expect(json()).not.toHaveProperty('language')
    expect(await start(['pack'], { ...t.env, cwd: join(t.dir, 'two') })).toBe(0)
    expect(errors()).toBe('')
    expect(await run('three', '--language', '2')).toBe(2)
    expect(existsSync(join(t.dir, 'three'))).toBe(false)
  })

  it.runIf(hasGit)('runs git init and makes no commit', async () => {
    expect(await run('with-git', '--json')).toBe(0)
    const folder = join(t.dir, 'with-git')
    expect(json().git).toBe(true)
    expect(json().objectFormat).toBe('sha1')
    expect(existsSync(join(folder, '.git'))).toBe(true)
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: folder, env: { ...t.env.vars }, encoding: 'utf8', stdio: 'pipe' })
    expect(git('symbolic-ref', 'HEAD').trim()).toBe('refs/heads/main')
    expect(git('rev-parse', '--show-object-format').trim()).toBe('sha1')
    expect(() => git('rev-parse', '--verify', '--quiet', 'HEAD')).toThrow()
  })

  it.runIf(hasGit)('supports --object-format sha256 with the plain GitHub notice, and defaults to sha1', async () => {
    const notice =
      'Git object format: sha256. Note: GitHub does not accept sha256 repositories yet; push to an XP Scapes node or a Git host that supports sha256.'

    // Human output for sha256 prints the exact notice and creates a sha256 Git repository.
    expect(await run('sha256-human', '--object-format', 'sha256')).toBe(0)
    const humanFolder = join(t.dir, 'sha256-human')
    expect(t.io.stdout.join('\n')).toContain(notice)
    expect(
      execFileSync('git', ['rev-parse', '--show-object-format'], {
        cwd: humanFolder,
        env: { ...t.env.vars },
        encoding: 'utf8',
      }).trim(),
    ).toBe('sha256')

    // JSON output reports objectFormat: 'sha256'.
    t.io.stdout.length = 0
    expect(await run('sha256-json', '--object-format', 'sha256', '--json')).toBe(0)
    expect(json()).toMatchObject({ git: true, objectFormat: 'sha256' })
    expect(
      execFileSync('git', ['rev-parse', '--show-object-format'], {
        cwd: join(t.dir, 'sha256-json'),
        env: { ...t.env.vars },
        encoding: 'utf8',
      }).trim(),
    ).toBe('sha256')

    // Explicit --object-format sha1 creates a sha1 repository and omits the sha256 notice.
    t.io.stdout.length = 0
    expect(await run('sha1-explicit', '--object-format', 'sha1')).toBe(0)
    expect(t.io.stdout.join('\n')).not.toContain(notice)
    expect(
      execFileSync('git', ['rev-parse', '--show-object-format'], {
        cwd: join(t.dir, 'sha1-explicit'),
        env: { ...t.env.vars },
        encoding: 'utf8',
      }).trim(),
    ).toBe('sha1')
  })

  it('goes on without Git when Git is not installed', async () => {
    const empty = join(t.dir, 'no-programs')
    mkdirSync(empty)
    t.env = { ...t.env, vars: { ...t.env.vars, PATH: empty } }
    expect(await run('no-git-here', '--json')).toBe(0)
    expect(json().git).toBe(false)
    expect(errors()).toContain('Git is not installed')
    expect(t.io.stderr).toHaveLength(1)
    expect(existsSync(join(t.dir, 'no-git-here', 'scape.pal'))).toBe(true)
  })

  it('removes what it made when a step fails in the middle', async () => {
    t.env = { ...t.env, vars: { ...t.env.vars, PATH: brokenGit() } }
    expect(await run('x/y/broken')).toBe(1)
    expect(errors()).toContain('git init did not work')
    expect(existsSync(join(t.dir, 'x'))).toBe(false)
    // An empty folder that was there before stays, and it is empty again.
    mkdirSync(join(t.dir, 'mine'))
    expect(await run('mine')).toBe(1)
    expect(readdirSync(join(t.dir, 'mine'))).toEqual([])
  })

  it('names the person as the owner when there is an identity', async () => {
    const { person } = await saveTestIdentity(false)
    expect(await run('owned', '--no-git', '--json')).toBe(0)
    const policy = readProjectFile(join(t.dir, 'owned'))!.policy!
    expect(policy).toEqual({ id: policy.id, owners: [person], threshold: 1 })
    expect(policy.id).toBe(policyId({ owners: policy.owners, threshold: policy.threshold }))
    expect(json().policy).toEqual(policy)
  })

  it.runIf(hasMlDsa)('needs the hybrid suite when the head of the key log has a hybrid device', async () => {
    const { person, hybridType } = await saveTestIdentity(true)
    expect(await run('hybrid', '--no-git')).toBe(0)
    const policy = readProjectFile(join(t.dir, 'hybrid'))!.policy!
    expect(policy.owners).toEqual([person])
    expect(policy.requiredSuites).toEqual([hybridType])
    const { id, ...content } = policy
    expect(id).toBe(policyId(content))
  })

  it('refuses a wrong use', async () => {
    expect(await run()).toBe(2)
    expect(await run('a', 'b')).toBe(2)
    expect(await run('--here', 'a')).toBe(2)
    expect(await run('--here', '--title', 'X')).toBe(2)
    expect(await run('--here', '--no-git')).toBe(2)
    expect(await run('--here', '--object-format', 'sha256')).toBe(2)
    expect(await run('bad-combo', '--no-git', '--object-format', 'sha256')).toBe(2)
    expect(await run('bad-combo-1', '--no-git', '--object-format', 'sha1')).toBe(2)
    expect(await run('bad-fmt-md5', '--object-format', 'md5')).toBe(2)
    expect(await run('bad-fmt-case', '--object-format', 'SHA256')).toBe(2)
    expect(await run('bad-fmt-empty', '--object-format', '')).toBe(2)
    expect(existsSync(join(t.dir, 'bad-combo'))).toBe(false)
    expect(existsSync(join(t.dir, 'bad-fmt-md5'))).toBe(false)
    expect(await run('--help')).toBe(0)
    const help = t.io.stdout.join('\n')
    expect(help).toContain('xpscapes new <folder>')
    expect(help).toContain('--object-format sha1|sha256')
    expect(help).toContain(
      'Git object format: sha256. Note: GitHub does not accept sha256 repositories yet; push to an XP Scapes node or a Git host that supports sha256.',
    )
  })
})

describe('xpscapes new --here', () => {
  let scape: string
  beforeEach(() => {
    scape = join(t.dir, 'old')
    mkdirSync(join(scape, 'content', 'band'), { recursive: true })
    writeFileSync(join(scape, 'scape.pal'), '(scape "Old Song" :language 2)\n')
    writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  })
  const here = (...argv: string[]) =>
    start(['new', '--here', ...argv], { ...t.env, cwd: join(scape, 'content', 'band') })
  const listing = () => readdirSync(scape, { recursive: true }).map(String).toSorted()

  it('writes the project file of a Scape with none, and changes nothing else', async () => {
    const before = listing()
    expect(await here('--json')).toBe(0)
    const result = json()
    expect(result).toMatchObject({
      folder: scape,
      title: 'Old Song',
      repo: 'old-song.git',
      state: 'written',
    })
    expect(readProjectFile(scape)).toEqual({
      v: 1,
      project: result.project,
      branch: 'branch1:main',
      repo: 'old-song.git',
    })
    expect(listing()).toEqual([...before, 'xpscapes.json'].toSorted())
    expect(existsSync(join(scape, '.git'))).toBe(false)
  })

  it('prints a project file that is there and changes nothing', async () => {
    await here()
    const bytes = readFileSync(join(scape, 'xpscapes.json'), 'utf8')
    const before = listing()
    t.io.stdout.length = 0
    expect(await here()).toBe(0)
    expect(t.io.stdout.join('\n') + '\n').toBe(bytes)
    expect(errors()).toContain('Nothing changed')
    t.io.stdout.length = 0
    expect(await here('--json')).toBe(0)
    expect(json().state).toBe('unchanged')
    expect(readFileSync(join(scape, 'xpscapes.json'), 'utf8')).toBe(bytes)
    expect(listing()).toEqual(before)
  })

  it('names the person as the owner when there is an identity', async () => {
    const { person } = await saveTestIdentity(false)
    expect(await here()).toBe(0)
    expect(readProjectFile(scape)!.policy!.owners).toEqual([person])
  })

  it('refuses a folder outside a Scape', async () => {
    const outside = join(t.dir, 'nothing')
    mkdirSync(outside)
    expect(await start(['new', '--here'], { ...t.env, cwd: outside })).toBe(1)
    expect(errors()).toContain('No Scape here')
    expect(readdirSync(outside)).toEqual([])
  })
})
