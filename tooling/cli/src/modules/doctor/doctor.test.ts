import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, REQUIRED_NODE_PQC, encodeEntry, recordId } from '../../deps.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import { identityFiles, saveIdentity } from '../identity/_repo/home.ts'
import type { IdentityConfig } from '../identity/_schemas/config.ts'
import { signChecked } from '../identity/_services/signer.ts'
import type { Check, ComputerProbe } from './_domain/checks.ts'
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

/** Makes a small Scape folder that plays. */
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

  it('warns when ssh and ssh-keygen come from different folders', async () => {
    await run(['--json'], { ...GOOD, ssh: '/usr/bin/ssh' })
    const row = find('ssh-keygen')[0]!
    expect(row.status).toBe('warn')
    expect(row.detail).toContain('Their versions can differ')
    expect(row.found).toBe('10.6.0')
  })

  it('warns when there is no ssh-keygen or when it is old', async () => {
    await run(['--json'], { ...GOOD, sshKeygen: { fault: 'ssh-keygen is not installed.' } })
    expect(find('ssh-keygen')[0]).toMatchObject({ status: 'warn' })
    t.io.stdout.length = 0
    await run(['--json'], {
      ...GOOD,
      sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_9.8p1' } },
    })
    expect(find('ssh-keygen')[0]!.detail).toContain('Install OpenSSH 10.5.0 or later')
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
    expect(find('keylog')[0]).toMatchObject({ status: 'ok', detail: '1 entry. Each one is valid.' })
    expect(find('recovery')[0]!.detail).toContain('1 recovery key')
    const key = find('key-primary')[0]!
    expect(key.detail).toContain('is a hardware key')
    expect(key.detail).toContain('It is a device at the head of the key log.')
    // The test hardware key has the plain application ssh:.
    expect(key).toMatchObject({ status: 'warn' })
    expect(key.detail).toContain('-O application=ssh:xpscapes')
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

  it('turns a key log that does not read into a FAIL row', async () => {
    await identity([t.hardware('primary')])
    writeFileSync(identityFiles(t.env.home).keylog, '[]')
    expect(await run(['--json'])).toBe(1)
    expect(find('identity')[0]).toMatchObject({ group: 'identity', status: 'fail' })
    expect(find('identity')[0]!.detail).toContain('cannot be read')
  })
})

describe('xpscapes doctor: this Scape', () => {
  it('passes a good Scape and names the files that the package leaves out', async () => {
    const root = scape()
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, 'content', 'notes.md'), 'private')
    await identity([t.hardware('primary')])
    writeFileSync(
      join(root, 'xpscapes.json'),
      JSON.stringify({ v: 1, project: 'project1:abc', branch: 'main', repo: 'night.git' }),
    )
    await run(['--json'], GOOD, root)
    const rows = result().checks.filter((check) => check.group === 'scape')
    expect(rows.filter((check) => check.status !== 'ok')).toEqual([])
    expect(find('header')[0]!.detail).toContain('Night Walk')
    expect(find('left-out')[0]!.detail).toContain('content/notes.md')
    t.io.stdout.length = 0
    await run([], GOOD, root)
    expect(output()).toContain('This Scape\n[PASS] scape.pal - ')
  })

  it('fails an entry with a fault and warns about a missing name', async () => {
    const root = scape()
    writeFileSync(join(root, 'content', 'broken.pal'), '(rings\n')
    writeFileSync(join(root, 'content', 'picture.pal'), '(rings :count nothing-here)\n')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    const rows = find('entry')
    expect(rows.find((row) => row.subject === 'broken')).toMatchObject({ status: 'fail' })
    expect(rows.find((row) => row.subject === 'picture')).toMatchObject({ status: 'warn' })
    expect(rows.find((row) => row.subject === 'picture')!.detail).toContain('nothing-here')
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

  it('warns about plugins/, a missing project file and a missing Git repository', async () => {
    const root = scape()
    mkdirSync(join(root, 'plugins'))
    expect(await run(['--json'], GOOD, root)).toBe(0)
    expect(find('plugins')[0]).toMatchObject({ status: 'warn' })
    expect(find('plugins')[0]!.detail).toContain('cannot travel in a package')
    expect(find('project')[0]!.detail).toContain('Run xpscapes new --here')
    expect(find('repository')[0]!.detail).toContain('xpscapes sign needs a commit')
  })

  it('fails a project file that does not read, and warns when the owners do not include you', async () => {
    const root = scape()
    writeFileSync(join(root, 'xpscapes.json'), '{"v":2}')
    expect(await run(['--json'], GOOD, root)).toBe(1)
    expect(find('project')[0]).toMatchObject({ status: 'fail' })
    await identity([t.hardware('primary')])
    const stranger = 'keylog1:' + 'a'.repeat(64)
    writeFileSync(
      join(root, 'xpscapes.json'),
      JSON.stringify({
        v: 1,
        project: 'project1:abc',
        branch: 'main',
        repo: 'night.git',
        policy: { id: 'policy1:x', owners: [stranger], threshold: 1 },
      }),
    )
    t.io.stdout.length = 0
    await run(['--json'], GOOD, root)
    expect(find('project')[0]).toMatchObject({ status: 'warn' })
    expect(find('project')[0]!.detail).toContain('do not include you')
  })

  it('checks the Scape of a folder argument from another folder', async () => {
    scape()
    expect(await run(['--json', 'night/content'], GOOD, t.dir)).toBe(0)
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
