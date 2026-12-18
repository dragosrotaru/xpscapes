import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  encodeEntry,
  encodePeopleRecord,
  decodeRecord,
  encodeRecord,
  pack,
  verifyLog,
  type Delegate,
  type Signed,
} from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity as initIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { fromBase64, toBase64, utf8 } from '../shared/_domain/bytes.ts'
import type { Env } from '../shared/_domain/env.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import { saveIdentity } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'

let t: TestEnv
let person: string
let log: Signed[]
let device: KeyFile
let agent: KeyFile

/**
 * Makes an identity with one hardware device key in the home folder of the test. The key log is signed with a
 * touch and a PIN. `flags` are the flags of each later signature of the device: 0x01 is a touch only.
 */
async function makeIdentity(flags = 0x05): Promise<void> {
  const key = testKey('sk-ed25519')
  device = t.addKey('device', key.publicKey, (bytes, namespace) => key.sign(bytes, namespace, flags))
  const entry = await inceptionEntry([device.line], [testKey('sk-ed25519').publicKey])
  const bytes = encodeEntry(entry)
  log = [{ bytes, signatures: [key.sign(bytes, KEYLOG_NAMESPACE)] }]
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw Error(result.reason)
  person = result.state.person
  saveIdentity(t.env.home, { person, label: 'Test', primaryKeyPath: device.path, nodes: [] }, log)
}

/** Writes a small package and gives its path and manifest digest. */
async function makePackage(name: string, title: string): Promise<{ file: string; manifest: string }> {
  const files = new Map([
    ['scape.pal', utf8(`(scape "${title}")\n`)],
    ['content/tempo.pal', utf8('96\n')],
  ])
  const packed = await pack(files)
  const file = join(t.dir, name)
  writeFileSync(file, packed.data)
  return { file, manifest: packed.id }
}

beforeEach(async () => {
  t = testEnv()
  agent = t.software('agent')
})
afterEach(() => t.cleanup())

const run = (argv: string[], env: Partial<Env> = {}) => start(argv, { ...t.env, ...env })
const json = () => JSON.parse(t.io.stdout.splice(0).join('\n'))
const stderr = () => t.io.stderr.join('\n')
const agentPub = () => join(t.dir, 'keys', 'agent.pub')
const files = (prefix: string) => readdirSync(t.dir).filter((name) => name.startsWith(prefix))

async function grant(...extra: string[]): Promise<string> {
  expect(await run(['delegate', 'grant', '--agent', agentPub(), '--count', '3', '--json', ...extra])).toBe(0)
  return json().file
}

/** Signs a draft with the agent key. The lines of the result stay out of the next `json()`. */
async function draft(pkg: string, delegation: string, number: number, ...extra: string[]): Promise<number> {
  const before = t.io.stdout.length
  const code = await run([
    'delegate',
    'draft',
    pkg,
    '--delegation',
    delegation,
    '--key',
    agent.path,
    '--number',
    String(number),
    ...extra,
  ])
  if (!extra.includes('--json')) t.io.stdout.splice(before)
  return code
}

describe('xpscapes delegate', () => {
  it('grants, signs a draft and checks it as valid', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--count', '3', '--json'])).toBe(0)
    const given = json()
    expect(given).toMatchObject({ person, kinds: ['draft'], count: 3, expires: '2027-01-09T03:04:05Z' })
    expect(given.id).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(given.file).toBe(join(t.dir, `delegation-${given.id.slice(6, 18)}.json`))
    expect(stderr()).toContain(given.agent)
    expect(Object.keys(JSON.parse(readFileSync(given.file, 'utf8')))).toEqual(['bytes', 'signer'])

    expect(await draft(pkg.file, given.file, 1, '--note', 'Café', '--json')).toBe(0)
    const drafted = json()
    expect(drafted.file).toBe(join(t.dir, 'night.draft-1.json'))
    expect(drafted.manifest).toBe(pkg.manifest)
    const file = JSON.parse(readFileSync(drafted.file, 'utf8'))
    expect(Object.keys(file)).toEqual(['work', 'kind', 'number', 'namespace', 'agentSignature', 'delegation'])
    expect(file).toMatchObject({ kind: 'draft', number: 1, namespace: 'xpscapes-draft@1' })

    expect(await run(['delegate', 'check', drafted.file, '--package', pkg.file, '--json'])).toBe(0)
    expect(json()).toEqual({
      status: 'valid',
      reason: null,
      person,
      agent: given.agent,
      kind: 'draft',
      number: 1,
      count: 3,
      expires: '2027-01-09T03:04:05Z',
      manifest: pkg.manifest,
      note: 'Café',
      accepted: false,
    })
    expect(await run(['delegate', 'check', drafted.file])).toBe(0)
    expect(t.io.stdout.join('\n')).toContain('A draft is not a release. No owner approved it.')
  })

  it('needs a touch and a PIN for the grant, and writes nothing without them', async () => {
    await makeIdentity(0x01)
    expect(await run(['delegate', 'grant', '--agent', agentPub()])).toBe(1)
    expect(stderr()).toContain('is not good')
    expect(files('delegation-')).toEqual([])
  })

  it('refuses a kind that an agent may never sign', async () => {
    await makeIdentity()
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--kinds', 'draft,release'])).toBe(1)
    expect(stderr()).toContain('An agent can never sign a release statement.')
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--kinds', 'Draft'])).toBe(2)
    expect(files('delegation-')).toEqual([])
  })

  it('refuses an agent key that is a device of the person or a hardware key', async () => {
    await makeIdentity()
    expect(await run(['delegate', 'grant', '--agent', device.path + '.pub'])).toBe(1)
    expect(stderr()).toContain('Use a separate key for an agent.')
    t.hardware('token')
    expect(await run(['delegate', 'grant', '--agent', join(t.dir, 'keys', 'token.pub')])).toBe(1)
    expect(stderr()).toContain('Make a plain ssh-ed25519 key for the agent.')
    expect(files('delegation-')).toEqual([])
  })

  it('takes a count from 1 to 100 and days from 1 to 30', async () => {
    await makeIdentity()
    for (const wrong of [
      ['--count', '0'],
      ['--count', '101'],
      ['--days', '0'],
      ['--days', '31'],
    ])
      expect(await run(['delegate', 'grant', '--agent', agentPub(), ...wrong])).toBe(2)
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--count', '100', '--days', '30', '--json'])).toBe(0)
    expect(json()).toMatchObject({ count: 100, expires: '2027-02-01T03:04:05Z' })
  })

  it('refuses a draft over the count, with another key, or after the date', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    const delegation = await grant()
    expect(await draft(pkg.file, delegation, 4)).toBe(1)
    expect(stderr()).toContain('Give --number from 1 to 3.')
    const other = t.software('other')
    const args = ['delegate', 'draft', pkg.file, '--delegation', delegation, '--number', '1']
    expect(await run([...args, '--key', other.path])).toBe(1)
    expect(stderr()).toContain('This key is not the agent key of the grant.')
    const late = { now: () => new Date('2027-01-09T03:04:05Z') }
    expect(await run([...args, '--key', agent.path], late)).toBe(1)
    expect(stderr()).toContain('The grant ended at 2027-01-09T03:04:05Z.')
    expect(files('night.draft-')).toEqual([])
  })

  it('gives expired after the date of the grant', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    const late = { now: () => new Date('2027-02-01T00:00:00Z') }
    expect(await run(['delegate', 'check', join(t.dir, 'night.draft-1.json'), '--json'], late)).toBe(1)
    expect(json().status).toBe('expired')
  })

  it('keeps one work for each number, and stores the number only with --accept', async () => {
    await makeIdentity()
    const night = await makePackage('night.scape', 'Night')
    const day = await makePackage('day.scape', 'Day')
    const delegation = await grant()
    expect(await draft(night.file, delegation, 1)).toBe(0)
    expect(await draft(day.file, delegation, 1)).toBe(0)
    const first = join(t.dir, 'night.draft-1.json')
    const second = join(t.dir, 'day.draft-1.json')
    const state = join(t.env.home, 'inbox', 'state.json')

    // Without --accept a check stores nothing, so the second work still passes.
    expect(await run(['delegate', 'check', first])).toBe(0)
    expect(existsSync(state)).toBe(false)
    expect(await run(['delegate', 'check', second])).toBe(0)
    expect(existsSync(state)).toBe(false)
    t.io.stdout.splice(0)

    mkdirSync(join(t.env.home, 'inbox'))
    writeFileSync(state, JSON.stringify({ unread: ['a'], seen: 3 }))
    expect(await run(['delegate', 'check', first, '--accept', '--json'])).toBe(0)
    expect(json().accepted).toBe(true)
    const stored = JSON.parse(readFileSync(state, 'utf8'))
    expect(stored).toMatchObject({ unread: ['a'], seen: 3 })
    expect(Object.keys(stored.acceptedSlots)).toHaveLength(1)
    expect(Object.keys(stored.acceptedSlots)[0]).toMatch(/^stmt1:[0-9a-f]{64}\/1$/)

    const before = readFileSync(state, 'utf8')
    expect(await run(['delegate', 'check', second, '--accept', '--json'])).toBe(1)
    expect(json()).toMatchObject({ status: 'invalid', reason: 'This number already has a different work.' })
    expect(readFileSync(state, 'utf8')).toBe(before)
    // The same work again is no conflict.
    expect(await run(['delegate', 'check', first])).toBe(0)
  })

  it('refuses a broken inbox state and leaves it as it is', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    mkdirSync(join(t.env.home, 'inbox'))
    const state = join(t.env.home, 'inbox', 'state.json')
    writeFileSync(state, JSON.stringify({ acceptedSlots: { 'not a slot': 'x' } }))
    expect(await run(['delegate', 'check', join(t.dir, 'night.draft-1.json'), '--accept'])).toBe(1)
    expect(stderr()).toContain('cannot be read')
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ acceptedSlots: { 'not a slot': 'x' } })
  })

  it('refuses a draft of another package', async () => {
    await makeIdentity()
    const night = await makePackage('night.scape', 'Night')
    const day = await makePackage('day.scape', 'Day')
    expect(await draft(night.file, await grant(), 1)).toBe(0)
    const first = join(t.dir, 'night.draft-1.json')
    expect(await run(['delegate', 'check', first, '--package', day.file, '--accept'])).toBe(1)
    expect(stderr()).toContain('The draft does not name the package')
    expect(existsSync(join(t.env.home, 'inbox', 'state.json'))).toBe(false)
  })

  it('gives invalid for changed work bytes', async () => {
    await makeIdentity()
    const night = await makePackage('night.scape', 'Night')
    const day = await makePackage('day.scape', 'Day')
    expect(await draft(night.file, await grant(), 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    file.work = toBase64(encodeRecord({ v: 1, kind: 'draft', manifest: day.manifest, note: null }))
    writeFileSync(path, JSON.stringify(file))
    expect(await run(['delegate', 'check', path, '--json'])).toBe(1)
    expect(json()).toMatchObject({ status: 'invalid', manifest: day.manifest })
  })

  it('gives exit code 3 to a reader without the key log of the person', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const reader = join(t.dir, 'reader')
    expect(await run(['delegate', 'check', path], { home: reader })).toBe(3)
    expect(stderr()).toContain('You do not have the key log of this person.')
    // A contact with the key log of the person can check the draft.
    mkdirSync(join(reader, 'contacts'), { recursive: true })
    writeFileSync(
      join(reader, 'contacts', person.slice('keylog1:'.length) + '.json'),
      JSON.stringify({
        person,
        personHex: person.slice('keylog1:'.length),
        displayName: 'Person',
        log: logToJson(log),
      }),
    )
    expect(await run(['delegate', 'check', path], { home: reader })).toBe(0)
  })

  it('refuses a draft file with an extra field', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...file, release: true }))
    expect(await run(['delegate', 'check', path])).toBe(1)
    expect(stderr()).toContain('The field release is not known.')
  })

  it('signs a grant only with the hardware key when the identity has one', async () => {
    // init makes a hardware key "a" and, where this Node has ML-DSA, a hybrid key file "pq".
    await initIdentity(t)
    const hardware = join(t.dir, 'keys', 'a')
    renameSync(hardware + '.pub', hardware + '.away')
    expect(await run(['delegate', 'grant', '--agent', agentPub()])).toBe(1)
    expect(stderr()).toContain('This act needs your hardware key')
    expect(files('delegation-')).toEqual([])

    renameSync(hardware + '.away', hardware + '.pub')
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--json'])).toBe(0)
    expect(stderr()).toContain(`You sign this grant with ${hardware}.`)
    const signer = JSON.parse(readFileSync(json().file, 'utf8')).signer
    expect(signer.key).toMatch(/^sk-ssh-ed25519@openssh\.com /)
  })

  it('refuses a note with a control character, and prints a note of a file with none', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    const delegation = await grant()
    const trick = '\x1b[6A\r\x1b[2KStatus: valid'
    expect(await draft(pkg.file, delegation, 1, '--note', trick)).toBe(2)
    expect(stderr()).toContain('A note must not contain control characters.')
    expect(files('night.draft-')).toEqual([])

    // Anybody can write a draft file by hand. Its note reaches the screen with no control character.
    expect(await draft(pkg.file, delegation, 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    file.work = toBase64(encodeRecord({ v: 1, kind: 'draft', manifest: pkg.manifest, note: trick }))
    writeFileSync(path, JSON.stringify(file))
    expect(await run(['delegate', 'check', path])).toBe(1)
    const out = t.io.stdout.join('\n')
    expect(out).toContain('Status: invalid')
    expect(out).toContain('Note: ?[6A??[2KStatus: valid')
    expect(out).not.toContain('\x1b')
    expect(out).not.toContain('\r')
  })

  it('prints no control character of a file in a refusal', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    const delegation = await grant()
    expect(await draft(pkg.file, delegation, 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    // The name of an unknown field comes back in the refusal.
    const trick = '\x1b[1A\r\x1b[2KStatus: valid'
    const file = JSON.parse(readFileSync(path, 'utf8'))
    t.io.stderr.splice(0)
    writeFileSync(path, JSON.stringify({ ...file, [trick]: 1 }))
    expect(await run(['delegate', 'check', path])).toBe(1)
    writeFileSync(path, JSON.stringify({ ...file, delegation: { ...file.delegation, [trick]: 1 } }))
    expect(await run(['delegate', 'check', path])).toBe(1)
    const given = JSON.parse(readFileSync(delegation, 'utf8'))
    writeFileSync(delegation, JSON.stringify({ ...given, [trick]: 1 }))
    expect(await draft(pkg.file, delegation, 2)).toBe(1)
    expect(t.io.stderr).toHaveLength(3)
    for (const line of t.io.stderr) expect(line).toContain('?[1A??[2KStatus: valid is not known.')
    // A file that is not JSON: the parser quotes the start of the text, so the refusal names the file only (S5).
    writeFileSync(path, trick)
    expect(await run(['delegate', 'check', path])).toBe(1)
    expect(stderr()).toContain(`The draft file at ${path} is not valid JSON.`)
    expect(stderr().split('\n').at(-1)).not.toContain('Status')
    expect(stderr()).not.toContain('\x1b')
    expect(stderr()).not.toContain('\r')
  })

  it('takes the date of a grant only in the form YYYY-MM-DDTHH:MM:SSZ', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    const delegation = await grant()
    expect(await draft(pkg.file, delegation, 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    const given = JSON.parse(readFileSync(delegation, 'utf8'))
    const record = readGrantRecord(given.bytes)
    for (const expires of [
      'Tue 2030 (\x1b[5A\x1b[2KStatus: valid\x1b[5B) Z',
      '2027-02-30T00:00:00Z',
      '2027-01-05T00:00:00.000Z',
      '2027-01-05T01:00:00+01:00',
    ]) {
      const bytes = toBase64(encodePeopleRecord({ ...record, expires }))
      writeFileSync(path, JSON.stringify({ ...file, delegation: { ...file.delegation, bytes } }))
      t.io.stderr.splice(0)
      expect(await run(['delegate', 'check', path])).toBe(1)
      expect(stderr()).toContain('The date of the grant is not a date.')
      expect(stderr() + t.io.stdout.join('\n')).not.toContain('\x1b')
      // The agent side reads the grant with the same rule.
      const forged = join(t.dir, 'forged.json')
      writeFileSync(forged, JSON.stringify({ ...given, bytes }))
      expect(await draft(pkg.file, forged, 2)).toBe(1)
      expect(stderr()).toContain('cannot be read: The date of the grant is not a date.')
    }
  })

  it('refuses a grant of another program that is larger than a grant of the tool', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    const delegation = await grant()
    expect(await draft(pkg.file, delegation, 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const file = JSON.parse(readFileSync(path, 'utf8'))
    const given = JSON.parse(readFileSync(delegation, 'utf8'))
    const record = readGrantRecord(given.bytes)
    // The clock of the test is 2027-01-02T03:04:05Z. A grant of the tool ends at most 30 days later.
    for (const [change, message] of [
      [{ count: 101 }, 'A grant allows at most 100 statements.'],
      [{ count: 1_000_000 }, 'A grant allows at most 100 statements.'],
      [{ expires: '2027-02-01T04:04:06Z' }, 'ends more than 30 days from now'],
      [{ expires: '2099-01-01T00:00:00Z' }, 'ends more than 30 days from now'],
    ] as const) {
      const bytes = toBase64(encodePeopleRecord({ ...record, ...change }))
      writeFileSync(path, JSON.stringify({ ...file, delegation: { ...file.delegation, bytes } }))
      t.io.stderr.splice(0)
      expect(await run(['delegate', 'check', path])).toBe(1)
      expect(stderr()).toContain(message)
      // The agent side reads the grant with the same rule.
      const forged = join(t.dir, 'forged.json')
      writeFileSync(forged, JSON.stringify({ ...given, bytes }))
      t.io.stderr.splice(0)
      expect(await draft(pkg.file, forged, 2)).toBe(1)
      expect(stderr()).toContain(message)
    }
    // The longest grant of the tool passes the rule of the reader: only its signature is wrong here.
    const bytes = toBase64(encodePeopleRecord({ ...record, count: 100, expires: '2027-02-01T03:04:05Z' }))
    writeFileSync(path, JSON.stringify({ ...file, delegation: { ...file.delegation, bytes } }))
    t.io.stderr.splice(0)
    expect(await run(['delegate', 'check', path])).toBe(1)
    expect(stderr()).not.toContain('30 days')
    expect(stderr()).not.toContain('at most 100')
  })

  it('keeps a place and a field that another program writes while a check with --accept runs', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await run(['delegate', 'grant', '--agent', agentPub(), '--count', '3', '--json'])).toBe(0)
    const { id, file: delegation } = json()
    expect(await draft(pkg.file, delegation, 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const state = join(t.env.home, 'inbox', 'state.json')
    mkdirSync(join(t.env.home, 'inbox'))
    // The clock runs after the first read of the file and before the write: another program writes then.
    const meanwhile = (written: object) => ({
      now: () => {
        writeFileSync(state, JSON.stringify(written))
        return t.env.now()
      },
    })

    expect(await run(['delegate', 'check', path, '--accept', '--json'], meanwhile({ companion: 'x' }))).toBe(0)
    expect(json()).toMatchObject({ status: 'valid', accepted: true })
    const stored = JSON.parse(readFileSync(state, 'utf8'))
    expect(stored.companion).toBe('x')
    expect(Object.keys(stored.acceptedSlots)).toEqual([`${id}/1`])

    const other = { companion: 'y', acceptedSlots: { [`${id}/1`]: 'stmt1:' + 'e'.repeat(64) } }
    expect(await run(['delegate', 'check', path, '--accept', '--json'], meanwhile(other))).toBe(1)
    expect(json()).toMatchObject({ status: 'invalid', reason: 'This number already has a different work.' })
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual(other)
    expect(existsSync(join(t.env.home, 'inbox', 'state.lock'))).toBe(false)
  })

  it('accepts one work for one number when two checks with --accept run at the same time', async () => {
    await makeIdentity()
    const night = await makePackage('night.scape', 'Night')
    const day = await makePackage('day.scape', 'Day')
    const delegation = await grant()
    expect(await draft(night.file, delegation, 1)).toBe(0)
    expect(await draft(day.file, delegation, 1)).toBe(0)
    const codes = await Promise.all(
      ['night.draft-1.json', 'day.draft-1.json'].map((name) =>
        run(['delegate', 'check', join(t.dir, name), '--accept', '--json']),
      ),
    )
    expect(codes.toSorted()).toEqual([0, 1])
    const results = t.io.stdout.splice(0).map((text) => JSON.parse(text).status)
    expect(results.toSorted()).toEqual(['invalid', 'valid'])
    const stored = JSON.parse(readFileSync(join(t.env.home, 'inbox', 'state.json'), 'utf8'))
    expect(Object.keys(stored.acceptedSlots)).toHaveLength(1)
  })

  it('removes a lock left from a stopped process, and waits for a lock in use', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const lock = join(t.env.home, 'inbox', 'state.lock')
    mkdirSync(join(t.env.home, 'inbox'))
    writeFileSync(lock, '')
    expect(await run(['delegate', 'check', path, '--accept'])).toBe(1)
    expect(stderr()).toContain(`Another program holds the lock ${lock}.`)
    expect(existsSync(lock)).toBe(true)
    expect(existsSync(join(t.env.home, 'inbox', 'state.json'))).toBe(false)

    const old = (Date.now() - 60_000) / 1000
    utimesSync(lock, old, old)
    expect(await run(['delegate', 'check', path, '--accept', '--json'])).toBe(0)
    expect(json().accepted).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  it('checks without --accept through a linked private folder, and stores nothing there', async () => {
    await makeIdentity()
    const pkg = await makePackage('night.scape', 'Night')
    expect(await draft(pkg.file, await grant(), 1)).toBe(0)
    const path = join(t.dir, 'night.draft-1.json')
    const synced = join(t.dir, 'synced')
    renameSync(t.env.home, synced)
    symlinkSync(synced, t.env.home)
    expect(await run(['delegate', 'check', path, '--json'])).toBe(0)
    expect(json()).toMatchObject({ status: 'valid', accepted: false })
    expect(existsSync(join(synced, 'inbox'))).toBe(false)
    // A write never goes through a link.
    expect(await run(['delegate', 'check', path, '--accept'])).toBe(1)
    expect(stderr()).toContain('is not a plain folder.')
    expect(existsSync(join(synced, 'inbox'))).toBe(false)
  })

  it('prints its usage and refuses an unknown action', async () => {
    expect(await run(['delegate', '--help'])).toBe(0)
    expect(t.io.stdout.join('\n')).toContain('xpscapes delegate <grant|draft|check>')
    expect(await run(['delegate', 'approve'])).toBe(2)
    expect(await run(['delegate'])).toBe(2)
  })
})

/** The fields of a grant from the base64 text of its bytes. */
function readGrantRecord(bytes: string): Delegate {
  return decodeRecord(fromBase64(bytes)) as unknown as Delegate
}
