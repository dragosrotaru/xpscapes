import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  REQUIRED_NODE_PQC,
  SUITE_MLDSA44_ED25519,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
  encodeEntry,
  policyOrder,
  recordId,
} from '../../deps.ts'
import { start } from '../../main.ts'
import { git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { anchorEntry, inceptionEntry } from '../identity/_domain/entry.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import { identityFiles, saveIdentity, writeFollow } from '../identity/_repo/home.ts'
import type { IdentityConfig } from '../identity/_schemas/config.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { writeProjectFile } from '../scape/_repo/folder.ts'
import { makePolicy, type Project } from '../scape/_schemas/project.ts'
import { exitCode, hostChecks, identityChecks, summarize, type Check, type ComputerProbe } from './_domain/checks.ts'
import { readIdentityFacts } from './_services/identity.ts'
import { doctor } from './doctor.ts'

/** A computer that meets each floor. */
const GOOD: ComputerProbe = {
  node: 'v24.13.0',
  git: 'git version 2.56.1',
  openssh: 'OpenSSH_10.6p1',
  gitLfs: null,
  rustc: 'rustc 1.93.1',
  nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
  sshKeyTypes: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
  sshFidoProvider: true,
  sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_10.6p1' } },
  ssh: '/opt/openssh/bin/ssh',
  mlDsa: true,
}

/** One SSH string: its length in 4 bytes, then its bytes. */
function str(value: Buffer | string): Buffer {
  const bytes = Buffer.from(value)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(bytes.length)
  return Buffer.concat([size, bytes])
}

let t: TestEnv

beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

const run = (argv: string[], probe: ComputerProbe = GOOD, cwd = t.dir) =>
  doctor(argv, { ...t.env, cwd }, async () => probe)

const output = () => t.io.stdout.join('\n')
const result = () => JSON.parse(output()) as { ok: boolean; warnings: number; failures: number; checks: Check[] }
const find = (id: string) => result().checks.filter((check) => check.id === id)

/** Makes an identity whose first key-log entry the given devices sign. */
async function identity(devices: KeyFile[], config: Partial<IdentityConfig> = {}): Promise<string> {
  const recovery = t.software('recovery')
  const entry = await inceptionEntry(
    devices.map((key) => key.line),
    [recovery.line],
  )
  const bytes = encodeEntry(entry)
  const signatures: string[] = []
  for (const key of devices) signatures.push(await signChecked(t.env.signer, key, KEYLOG_NAMESPACE, bytes))
  const person = await recordId('keylog1', bytes)
  saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: devices[0]!.path, nodes: [], ...config }, [
    { bytes, signatures },
  ])
  return person
}

/** Makes a small Scape folder that plays, with no project file and no Git repository. */
function scape(name = 'night'): string {
  const root = join(t.dir, name)
  mkdirSync(join(root, 'content'), { recursive: true })
  writeFileSync(join(root, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(root, 'content', 'tempo.pal'), '96\n')
  return root
}

describe('xpscapes doctor: this computer', () => {
  it('gives READY and exit 0 on a good computer', async () => {
    expect(await run([])).toBe(0)
    const text = output()
    expect(text).toContain('This computer')
    expect(text).toContain('[PASS] Node.js - ')
    expect(text).toContain('[PASS] ssh-keygen - xpscapes signs with /opt/openssh/bin/ssh-keygen.')
    expect(text).toContain('[PASS] Post-quantum signatures - ')
    expect(text).not.toContain('This Scape')
    expect(text).toMatch(/Summary: READY \(\d+ pass, 1 warn, 0 fail\)$/)
  })

  it('fails an old Node and a Node with no ML-DSA', async () => {
    expect(await run(['--json'], { ...GOOD, node: 'v22.12.0', mlDsa: false })).toBe(1)
    expect(result().ok).toBe(false)
    expect(find('node')[0]).toMatchObject({ status: 'fail', found: '22.12.0', minimum: '24.0.0' })
    expect(find('ml-dsa')[0]).toMatchObject({ status: 'fail' })
    expect(find('ml-dsa')[0]!.detail).toContain('Use Node 24.7 or later')
  })

  it('fails a Git older than 2.44, which xpscapes sign refuses, when the computer holds an identity', async () => {
    const old = { ...GOOD, git: 'git version 2.39.5' }
    expect(await run(['--json'], old)).toBe(0)
    expect(find('git')[0]).toMatchObject({ status: 'warn', found: '2.39.5' })
    expect(find('git')[0]!.detail).toBe(
      'This tool needs Git 2.44 or later. This computer has Git 2.39.5. xpscapes sign and xpscapes verify --source ' +
        'read the source tree with Git.',
    )
    await identity([t.hardware('primary')])
    t.io.stdout.length = 0
    expect(await run(['--json'], old)).toBe(1)
    expect(find('git')[0]).toMatchObject({ status: 'fail' })
    t.io.stdout.length = 0
    expect(await run(['--json'], { ...GOOD, git: 'git version 2.44.0' })).toBe(0)
    expect(find('git')[0]!.detail).not.toContain('2.44 or later')
  })

  it('warns when ssh and ssh-keygen come from different folders', async () => {
    await run(['--json'], { ...GOOD, ssh: '/usr/bin/ssh' })
    const row = find('ssh-keygen')[0]!
    expect(row.status).toBe('warn')
    expect(row.detail).toContain('Their versions can differ')
    expect(row.found).toBe('10.6.0')
  })

  it('warns when there is no ssh-keygen or when it is old', async () => {
    expect(await run(['--json'], { ...GOOD, sshKeygen: { fault: 'ssh-keygen is not installed.' } })).toBe(0)
    expect(find('ssh-keygen')[0]).toMatchObject({ status: 'warn' })
    t.io.stdout.length = 0
    await run(['--json'], {
      ...GOOD,
      sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_9.8p1' } },
    })
    expect(find('ssh-keygen')[0]!.detail).toContain('Install OpenSSH 10.6.0 or later')
  })

  it('fails when there is no ssh-keygen and the computer holds an identity', async () => {
    await identity([t.hardware('primary')])
    expect(await run(['--json'], { ...GOOD, sshKeygen: { fault: 'ssh-keygen is not installed.' } })).toBe(1)
    expect(find('ssh-keygen')[0]).toMatchObject({ status: 'fail' })
    expect(find('ssh-keygen')[0]!.detail).toContain('xpscapes cannot sign without it')
  })

  it('gives no row for Git LFS and Rust, which xpscapes never uses', async () => {
    const probe: ComputerProbe = { ...GOOD, rustc: null, gitLfs: 'git-lfs/2.0.0' }
    const rows = hostChecks(probe, true)
    expect(rows.map((row) => row.id)).not.toContain('rustc')
    expect(rows.map((row) => row.id)).not.toContain('git-lfs')
    expect(rows.filter((row) => row.status !== 'ok')).toEqual([])
    expect(exitCode(summarize(rows), true)).toBe(0)
    await run(['--json'], probe)
    expect(find('rustc')).toEqual([])
    expect(find('git-lfs')).toEqual([])
    // Only the row of the missing identity warns.
    expect(result().warnings).toBe(1)
  })

  it('names Node 24.7 in the row of the post-quantum checks', async () => {
    await run(['--json'])
    expect(find('ml-dsa')[0]).toMatchObject({ status: 'ok', minimum: '24.7.0' })
  })

  it('turns a warning into exit 1 with --strict', async () => {
    // With no identity, one row warns.
    expect(await run([])).toBe(0)
    expect(await run(['--strict'])).toBe(1)
  })

  it('gives the fields of each check with --json', async () => {
    expect(await run(['--json'])).toBe(0)
    const value = result()
    expect(Object.keys(value).toSorted()).toEqual(['checks', 'failures', 'ok', 'warnings'])
    expect(value.ok).toBe(true)
    expect(value.failures).toBe(0)
    expect(value.warnings).toBe(1)
    for (const check of value.checks) {
      expect(['host', 'identity', 'scape']).toContain(check.group)
      expect(['ok', 'warn', 'fail']).toContain(check.status)
      expect(typeof check.id).toBe('string')
      expect(typeof check.subject).toBe('string')
      expect(typeof check.detail).toBe('string')
    }
    expect(find('git')[0]).toMatchObject({ group: 'host', found: '2.56.1', minimum: '2.56.1' })
  })

  it('refuses a wrong use and prints the usage with --help', async () => {
    expect(await start(['doctor', 'a', 'b'], t.env)).toBe(2)
    expect(await start(['doctor', '--fast'], t.env)).toBe(2)
    expect(await start(['doctor', '--help'], t.env)).toBe(0)
    expect(output()).toContain('xpscapes doctor [folder] [--strict] [--json]')
  })

  it('reads the real computer through the command line and changes nothing', async () => {
    const code = await start(['doctor', '--json'], t.env)
    expect([0, 1]).toContain(code)
    const value = result()
    expect(value.checks.map((check) => check.id)).toEqual(expect.arrayContaining(['node', 'ssh-keygen', 'ml-dsa']))
  }, 60_000)
})

describe('xpscapes doctor: your identity', () => {
  it('warns when there is no identity', async () => {
    await run([])
    expect(output()).toContain('Your identity\n[WARN] Identity - No identity yet. Run xpscapes init.')
  })

  it('gives PASS rows for a valid identity', async () => {
    const primary = t.hardware('primary')
    const pq = await t.hybrid('pq')
    const person = await identity(pq ? [primary, pq] : [primary], pq ? { pqKeyPath: pq.path } : {})
    await run(['--json'])
    expect(find('person')[0]).toMatchObject({ status: 'ok' })
    expect(find('person')[0]!.detail).toContain(person)
    expect(find('keylog')[0]).toMatchObject({
      status: 'ok',
      detail: '1 entry. Each one is valid. 127 of 128 entries are left.',
    })
    expect(find('recovery')[0]!.detail).toContain('1 recovery key')
    const key = find('key-primary')[0]!
    expect(key.detail).toContain('is a hardware key')
    expect(key.detail).toContain('It is a device at the head of the key log.')
    expect(key).toMatchObject({ status: 'ok' })
    expect(key.detail).toContain('Its application is ssh:xpscapes.')
    expect(find('software-device')[0]).toMatchObject({ status: 'ok' })
    expect(find('signing-key')).toEqual([])
    if (pq) {
      expect(find('key-pq')[0]).toMatchObject({ status: 'ok' })
      expect(find('hybrid-device')[0]).toMatchObject({ status: 'ok' })
    }
  })

  it('warns about a software device and about no hybrid device', async () => {
    await identity([t.software('laptop')])
    await run(['--json'])
    const software = find('software-device')[0]!
    expect(software.status).toBe('warn')
    expect(software.detail).toContain('can sign with no person present')
    expect(find('hybrid-device')[0]).toMatchObject({ status: 'warn' })
    expect(find('hybrid-device')[0]!.detail).toContain('no post-quantum signature')
  })

  it('fails a key file that is gone and a key that is no device', async () => {
    const primary = t.hardware('primary')
    const other = t.hardware('other')
    await identity([primary], { backupKeyPath: other.path, pqKeyPath: join(t.dir, 'keys', 'gone') })
    expect(await run(['--json'])).toBe(1)
    expect(find('key-backup')[0]).toMatchObject({ status: 'warn' })
    expect(find('key-backup')[0]!.detail).toContain('not a device at the head')
    expect(find('key-pq')[0]).toMatchObject({ status: 'fail' })
    expect(find('key-pq')[0]!.detail).toContain('There is no public key at')
  })

  it('fails a hardware key whose application is not ssh:xpscapes, and names the command for a right one', async () => {
    const type = 'sk-ssh-ed25519@openssh.com'
    const line = type + ' ' + Buffer.concat([str(type), str(Buffer.alloc(32, 7)), str('ssh:')]).toString('base64')
    const backup = join(t.dir, 'keys', 'default-application')
    mkdirSync(dirname(backup), { recursive: true })
    writeFileSync(backup + '.pub', line + '\n')
    await identity([t.hardware('primary')], { backupKeyPath: backup })
    expect(await run(['--json'])).toBe(1)
    expect(find('key-backup')[0]).toMatchObject({ status: 'fail' })
    expect(find('key-backup')[0]!.detail).toContain('Make one with ssh-keygen -O application=ssh:xpscapes.')
  })

  it('turns a key log that does not read into a FAIL row', async () => {
    await identity([t.hardware('primary')])
    writeFileSync(identityFiles(t.env.home).keylog, '[]')
    expect(await run(['--json'])).toBe(1)
    expect(find('identity')[0]).toMatchObject({ group: 'identity', status: 'fail' })
    expect(find('identity')[0]!.detail).toContain('cannot be read')
  })
})

/** A Scape with a project file and one commit, in its own Git repository. */
function committed(files: Record<string, string> = {}): { root: string; project: Project } {
  return makeScape(t, 'night-walk', { 'content/tempo.pal': '96\n', ...files })
}

describe('xpscapes doctor: this Scape', () => {
  it('passes a good Scape: its own repository, a commit and a project file', async () => {
    const { root } = committed()
    await identity([t.hardware('primary')])
    expect(await run(['--json'], GOOD, root)).toBe(0)
    const rows = result().checks.filter((check) => check.group === 'scape')
    expect(rows.filter((check) => check.status !== 'ok')).toEqual([])
    expect(find('header')[0]!.detail).toContain('Night Walk')
    expect(find('repository')[0]!.detail).toContain('The folder holds the last commit as it is.')
    expect(find('repository')[0]!.detail).toMatch(/Its source tree is tree1:[0-9a-f]{64}\.$/)
    t.io.stdout.length = 0
    await run([], GOOD, root)
    expect(output()).toContain('This Scape\n[PASS] scape.pal - ')
    expect(output()).toMatch(/Summary: READY/)
  })

  it('counts each file of the folder that the package leaves out', async () => {
    const { root } = committed({
      'diary.txt': 'secret\n',
      'notes/plan.md': 'plan\n',
      'statements/Private.txt': 'private\n',
      'content/todo.md': 'todo\n',
    })
    for (const path of ['releases/night-walk-0.scape', 'node_modules/tool/index.js', '.git/extra']) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), 'x')
    }
    await run(['--json'], GOOD, root)
    const detail = find('left-out')[0]!.detail
    expect(detail).toBe(
      'The package leaves out 5 files: content/todo.md, diary.txt, notes/plan.md, statements/Private.txt, xpscapes.json.',
    )
  })

  it('makes a control character in a file name safe for the terminal', async () => {
    const { root } = committed()
    writeFileSync(join(root, 'evil\u001b[2Jname.txt'), 'x')
    await run([], GOOD, root)
    expect(output()).not.toContain('\u001b')
    expect(output()).toContain('evil?[2Jname.txt')
  })

  it('fails an entry with a fault and an entry that reads a missing name', async () => {
    const { root } = committed({
      'content/broken.pal': '(rings\n',
      'content/picture.pal': '(rings :count nothing-here)\n',
    })
    await identity([t.hardware('primary')])
    expect(await run(['--json'], GOOD, root)).toBe(1)
    const rows = find('entry')
    expect(rows.find((row) => row.subject === 'broken')).toMatchObject({ status: 'fail' })
    expect(rows.find((row) => row.subject === 'picture')).toMatchObject({ status: 'fail' })
    expect(rows.find((row) => row.subject === 'picture')!.detail).toContain('nothing-here')
    expect(rows.find((row) => row.subject === 'picture')!.detail).toContain('--allow-faults')
  })

  it('fails an operation that the player does not have, and a bad header', async () => {
    const root = scape()
    writeFileSync(join(root, 'scape.pal'), '(scape "Night Walk" :requires (layer/nothing@1))\n')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('operation')[0]).toMatchObject({ subject: 'layer/nothing@1', status: 'fail' })
    t.io.stdout.length = 0
    writeFileSync(join(root, 'scape.pal'), '(scape)\n')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('header')[0]!.detail).toContain('Check scape.pal')
  })

  it('warns about plugins/', async () => {
    const { root } = committed()
    mkdirSync(join(root, 'plugins'))
    await identity([t.hardware('primary')])
    expect(await run(['--json'], GOOD, root)).toBe(0)
    expect(find('plugins')[0]).toMatchObject({ status: 'warn' })
    expect(find('plugins')[0]!.detail).toContain('cannot travel in a package')
  })

  it('fails with no identity, no project file and no Git repository, which xpscapes sign needs', async () => {
    const root = scape()
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('identity')[0]).toMatchObject({ status: 'fail' })
    expect(find('identity')[0]!.detail).toContain('xpscapes sign needs one')
    expect(find('project')[0]).toMatchObject({ status: 'fail' })
    expect(find('project')[0]!.detail).toContain('Run xpscapes new --here')
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('Run git init')
  })

  it('fails a repository with no commit, and an empty .git folder', async () => {
    const root = scape()
    await identity([t.hardware('primary')])
    mkdirSync(join(root, '.git'))
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('in no Git repository')
    rmSync(join(root, '.git'), { recursive: true })
    git(t, root, 'init', '-q', '-b', 'main')
    t.io.stdout.length = 0
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('no commit yet')
  })

  it('fails a Scape inside a larger Git repository', async () => {
    git(t, t.dir, 'init', '-q', '-b', 'main')
    const root = scape()
    git(t, t.dir, 'add', '-A')
    git(t, t.dir, 'commit', '-q', '-m', 'Start')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('holds more than the Scape')
  })

  it('fails packed files that differ from the last commit', async () => {
    const { root } = committed()
    await identity([t.hardware('primary')])
    writeFileSync(join(root, 'content', 'tempo.pal'), '120\n')
    writeFileSync(join(root, 'content', 'new.pal'), '3\n')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    const row = find('repository')[0]!
    expect(row.status).toBe('fail')
    expect(row.detail).toContain(
      'The folder does not hold the last commit as it is (2 paths): ' +
        'new content/new.pal, changed content/tempo.pal. Commit these files, or sign with --allow-dirty.',
    )
    expect(row.detail).toContain('--allow-dirty')
  })

  it('fails a packed file that Git ignores, and a packed file that Git assumes unchanged', async () => {
    const { root } = committed({ '.gitignore': 'content/secret.pal\n' })
    await identity([t.hardware('primary')])
    writeFileSync(join(root, 'content', 'secret.pal'), '7\n')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('new content/secret.pal')

    rmSync(join(root, 'content', 'secret.pal'))
    git(t, root, 'update-index', '--assume-unchanged', 'content/tempo.pal')
    writeFileSync(join(root, 'content', 'tempo.pal'), '120\n')
    t.io.stdout.length = 0
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain('changed content/tempo.pal')
  })

  it('fails a tree that a release cannot hold, with the text of xpscapes sign', async () => {
    const { root } = committed()
    await identity([t.hardware('primary')])
    const blob = git(t, root, 'hash-object', '-w', join(root, 'scape.pal'))
    git(t, root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/con.txt`)
    git(t, root, 'commit', '-q', '-m', 'A device name')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toBe(
      `Commit ${git(t, root, 'rev-parse', 'HEAD')} has a path that a release cannot hold. The path notes/con.txt ` +
        'has a part that Windows cannot hold: one of < > : " | ? *, a dot or space at its end, or a device name such ' +
        'as CON or COM1. Change it in Git, commit, and sign again.',
    )
  })

  it('warns about a partial clone that holds the commit, and fails one that misses an object', async () => {
    const { root } = committed()
    await identity([t.hardware('primary')])
    git(t, root, 'config', 'uploadpack.allowFilter', 'true')
    const clone = join(t.dir, 'clone')
    git(t, t.dir, 'clone', '-q', '--filter=blob:none', 'file://' + root, clone)
    expect(await run(['--json'], GOOD, clone)).toBe(0)
    expect(find('repository')[0]).toMatchObject({ status: 'ok' })
    expect(find('partial-clone')[0]).toMatchObject({ status: 'warn' })
    expect(find('partial-clone')[0]!.detail).toContain('xpscapes sign never fetches an object')

    const bare = join(t.dir, 'bare')
    git(t, t.dir, 'clone', '-q', '--filter=blob:none', '--no-checkout', 'file://' + root, bare)
    // Only the files of the folder come from the commit; Git fetches no blob here.
    mkdirSync(join(bare, 'content'))
    for (const path of ['scape.pal', 'xpscapes.json', 'content/tempo.pal'])
      writeFileSync(join(bare, path), readFileSync(join(root, path)))
    t.io.stdout.length = 0
    expect(await run(['--json'], GOOD, bare)).toBe(1)
    expect(find('repository')[0]).toMatchObject({ status: 'fail' })
    expect(find('repository')[0]!.detail).toContain(
      `The clone does not hold all objects of commit ${git(t, root, 'rev-parse', 'HEAD')}, or one is damaged. ` +
        'The tool does not fetch them.',
    )
    expect(find('partial-clone')).toEqual([])
  })

  it('passes a file in content/ that the package leaves out and that the last commit does not hold', async () => {
    const { root } = committed()
    await identity([t.hardware('primary')])
    writeFileSync(join(root, 'content', 'todo.md'), 'note\n')
    expect(await run(['--json'], GOOD, root)).toBe(0)
    expect(find('repository')[0]).toMatchObject({ status: 'ok' })
  })

  it('fails a project file that does not read', async () => {
    const root = scape()
    writeFileSync(join(root, 'xpscapes.json'), '{"v":2}')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('project')[0]).toMatchObject({ status: 'fail' })
  })

  it('fails a policy that was changed by hand, and a policy whose owners do not include you', async () => {
    const { root, project } = committed()
    const person = await identity([t.hardware('primary')])
    const stranger = 'keylog1:' + 'a'.repeat(64)
    const policy = makePolicy({ owners: [person], threshold: 1 })
    writeProjectFile(root, { ...project, policy })
    git(t, root, 'commit', '-qam', 'Owners')
    expect(await run(['--json'], GOOD, root)).toBe(0)
    expect(find('project')[0]).toMatchObject({ status: 'ok' })

    // The ID stays, and the content changes.
    writeFileSync(
      join(root, 'xpscapes.json'),
      JSON.stringify({ ...project, policy: { ...policy, owners: policyOrder([person, stranger]) } }),
    )
    t.io.stdout.length = 0
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('project')[0]).toMatchObject({ status: 'fail' })
    expect(find('project')[0]!.detail).toContain('changed by hand')

    writeProjectFile(root, { ...project, policy: makePolicy({ owners: [stranger], threshold: 1 }) })
    t.io.stdout.length = 0
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('project')[0]).toMatchObject({ status: 'fail' })
    expect(find('project')[0]!.detail).toContain('do not include you')
  })

  it('checks the Scape of a folder argument from another folder', async () => {
    committed()
    await identity([t.hardware('primary')])
    expect(await run(['--json', 'night-walk/content'], GOOD, t.dir)).toBe(0)
    expect(find('header')[0]).toMatchObject({ group: 'scape', status: 'ok' })
  })

  it('fails a folder argument that is no Scape or no folder', async () => {
    mkdirSync(join(t.dir, 'empty'))
    expect(await run(['empty'])).toBe(1)
    expect(output()).toContain('[FAIL] Scape - No Scape here.')
    expect(output()).toContain('Summary: BLOCKED')
    t.io.stdout.length = 0
    expect(await run(['--json', 'absent'])).toBe(1)
    expect(find('scape')[0]!.detail).toContain('There is no folder at')
  })
})

describe('xpscapes doctor: the changes of owners', () => {
  it('lists a choice in follow.json that is not used and an owners file that does not belong', async () => {
    const me = await makeIdentity(t)
    const policy = makePolicy({ owners: [me.config.person], threshold: 1 })
    const { root, project } = makeScape(t, 'aurora', undefined, { policy })
    const unused = 'stmt1:' + 'ab'.repeat(32)
    writeFollow(t.env.home, project.project, project.branch, [unused])
    mkdirSync(join(root, 'releases'), { recursive: true })
    writeFileSync(
      join(root, 'releases', 'owners-v2-0123456789ab.json'),
      JSON.stringify({ record: Buffer.from('junk').toString('base64'), logs: [] }),
    )
    await run(['--json'], GOOD, root)
    const checks = (JSON.parse(t.takeOut()) as { checks: Check[] }).checks
    const row = (id: string) => checks.filter((check) => check.id === id)
    expect(row('follow')).toEqual([
      expect.objectContaining({
        status: 'warn',
        detail: `You follow ${unused}, but it is not used: no conflict of the walk has it as a rival. Remove it with xpscapes owners follow --none <version>.`,
      }),
    ])
    expect(row('owners-file')).toEqual([
      expect.objectContaining({
        status: 'warn',
        detail:
          'releases/owners-v2-0123456789ab.json does not belong to this branch: Its record is not a change of ' +
          'owners and not a resolve record. Remove it.',
      }),
    ])
    expect(row('owners')).toEqual([expect.objectContaining({ status: 'ok', detail: 'The owners never changed.' })])
    expect(row('project')[0]).toMatchObject({ status: 'ok' })
  })

  it('warns when the key log is almost full and when an approval used a recovery key file', () => {
    const facts = {
      state: 'loaded' as const,
      person: 'keylog1:' + 'a'.repeat(64),
      label: 'A',
      entries: 126,
      recovery: 1,
      devices: [],
      keys: [],
      fileApprovals: 1,
    }
    const rows = identityChecks(facts)
    expect(rows.find((check) => check.id === 'keylog')).toMatchObject({
      status: 'warn',
      detail:
        '126 entries. Each one is valid. 2 of 128 entries are left. Your key log is almost full (126 of 128 ' +
        'entries). Keep the last entries to replace a lost device.',
    })
    expect(rows.find((check) => check.id === 'recovery-file')?.detail).toContain(
      'This approval used a key file: no touch proved it.',
    )
  })

  it('classifies FIDO2 hardware, WebAuthn passkeys, unknown sk-* prefixes, and PQ suites strictly via the suite registry', () => {
    const base = {
      state: 'loaded' as const,
      person: 'keylog1:' + 'a'.repeat(64),
      label: 'A',
      entries: 1,
      recovery: 1,
      keys: [],
      fileApprovals: 0,
    }

    // Valid FIDO2 hardware keys (Ed25519 + P-256) pass as hardware devices.
    const fido = identityChecks({
      ...base,
      devices: [`${SUITE_SK_ED25519} AAAA`, `${SUITE_SK_P256} AAAA`],
    })
    expect(fido.find((c) => c.id === 'software-device')).toMatchObject({ status: 'ok' })
    expect(fido.find((c) => c.id === 'hybrid-device')).toMatchObject({ status: 'warn' })

    // WebAuthn passkey and unknown sk-* prefix are NEVER treated as FIDO2 hardware devices.
    for (const nonHardware of [SUITE_WEBAUTHN_SK_P256, 'sk-unknown@example.com']) {
      const rows = identityChecks({ ...base, devices: [`${nonHardware} AAAA`] })
      expect(
        rows.find((c) => c.id === 'software-device'),
        nonHardware,
      ).toMatchObject({ status: 'warn' })
      expect(rows.find((c) => c.id === 'software-device')!.detail, nonHardware).toContain(nonHardware)
    }

    // Active and reserved PQ suites are recognized as post-quantum devices; legacy 10.5 name is rejected.
    for (const pqSuite of [SUITE_MLDSA44_ED25519, SUITE_XPS_MLDSA65_ED25519, SUITE_XPS_SLHDSA_SHAKE_192S]) {
      const line = `${pqSuite} AAAA`
      const rows = identityChecks({
        ...base,
        devices: [`${SUITE_SK_ED25519} AAAA`, line],
        keys: [{ role: 'pq', path: '/keys/pq', key: { value: { line, type: pqSuite, hardware: false } } }],
      })
      expect(
        rows.find((c) => c.id === 'software-device'),
        pqSuite,
      ).toMatchObject({ status: 'ok' })
      expect(
        rows.find((c) => c.id === 'hybrid-device'),
        pqSuite,
      ).toMatchObject({ status: 'ok' })
      expect(rows.find((c) => c.id === 'key-pq')!.detail, pqSuite).toContain('is a hybrid post-quantum key')
    }

    const legacyPq = 'ssh-mldsa44-ed25519@openssh.com'
    const legacyRows = identityChecks({ ...base, devices: [`${legacyPq} AAAA`] })
    expect(legacyRows.find((c) => c.id === 'hybrid-device')).toMatchObject({ status: 'warn' })
    expect(legacyRows.find((c) => c.id === 'software-device')).toMatchObject({ status: 'warn' })
  })

  it('counts anchored rotations revealed by a software recovery key as fileApprovals, but not a FIDO2 hardware recovery key', async () => {
    const anchor = [{ id: 'stmt1:' + '1'.repeat(64), slot: 'slot1:' + '2'.repeat(64) }]
    const buildAnchoredLog = async (home: string, device: KeyFile, recovery: KeyFile) => {
      const entry0 = await inceptionEntry([device.line], [recovery.line])
      const bytes0 = encodeEntry(entry0)
      const sig0 = await signChecked(t.env.signer, device, KEYLOG_NAMESPACE, bytes0)
      const id0 = await recordId('keylog1', bytes0)
      const entry1 = await anchorEntry({ id: id0, entry: entry0 }, recovery.line, anchor)
      const bytes1 = encodeEntry(entry1)
      const sig1 = await signChecked(t.env.signer, recovery, KEYLOG_NAMESPACE, bytes1)
      saveIdentity(home, { person: id0, label: 'Test', primaryKeyPath: device.path, nodes: [] }, [
        { bytes: bytes0, signatures: [sig0] },
        { bytes: bytes1, signatures: [sig1] },
      ])
    }

    const hwHome = join(t.dir, 'home-hw-recovery')
    await buildAnchoredLog(hwHome, t.hardware('dev-hw'), t.hardware('rec-hw'))
    const hwFacts = await readIdentityFacts(hwHome)
    expect(hwFacts).toMatchObject({ state: 'loaded', fileApprovals: 0 })
    expect(identityChecks(hwFacts).find((c) => c.id === 'recovery-file')).toBeUndefined()

    const fileHome = join(t.dir, 'home-file-recovery')
    await buildAnchoredLog(fileHome, t.hardware('dev-file'), t.software('rec-file'))
    const fileFacts = await readIdentityFacts(fileHome)
    expect(fileFacts).toMatchObject({ state: 'loaded', fileApprovals: 1 })
    expect(identityChecks(fileFacts).find((c) => c.id === 'recovery-file')).toMatchObject({ status: 'warn' })
  })
})
