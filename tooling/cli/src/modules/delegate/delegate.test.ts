import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, encodeEntry, encodeRecord, pack, verifyLog, type Signed } from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { toBase64, utf8 } from '../shared/_domain/bytes.ts'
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
      JSON.stringify({ keylog: logToJson(log) }),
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

  it('prints its usage and refuses an unknown action', async () => {
    expect(await run(['delegate', '--help'])).toBe(0)
    expect(t.io.stdout.join('\n')).toContain('xpscapes delegate <grant|draft|check>')
    expect(await run(['delegate', 'approve'])).toBe(2)
    expect(await run(['delegate'])).toBe(2)
  })
})
