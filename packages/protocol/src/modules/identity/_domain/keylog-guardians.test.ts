import { readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { encodeRecord, recordId } from '../../release/_domain/record.ts'
import { scopeSlot } from '../../release/_domain/scope-records.ts'
import { scopeApproval } from '../../release/_domain/scope-walk.ts'
import {
  commitment,
  GUARDIAN_CONSENT_WARNING,
  GUARDIAN_RECOVERY_NAMESPACE,
  hasGuardianHistory,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  MAX_ENTRY_GUARDIANS,
  mergeLogs,
  verifyLog,
  type LogState,
  type Signed,
} from './keylog.ts'
import { guardianRotation, inception, rotation, testKey, type TestKey } from './testing.ts'
import { SUITE_ED25519 } from './suites.ts'

const FORM_ERROR = 'The entry does not have the fields of a key log entry.'

type WireSigned = { bytesBase64: string; signatures: string[] }
type VectorFile = {
  version: number
  namespace: string
  keylogNamespace: string
  rosterBounds: { minMembers: number; maxMembers: number; minThreshold: number }
  cases: Array<{
    id: string
    number: number
    category: 'valid' | 'invalid' | 'cannot-verify' | 'merge'
    description: string
    allowedWebAuthnRpIds?: string[]
    unsupportedSuites?: string[]
    guardianLogs: Record<string, WireSigned[]>
    log?: WireSigned[]
    trusted?: WireSigned[]
    offered?: Array<{ source: string; log: WireSigned[] }>
    expected:
      | { status: 'valid'; everHadGuardians: boolean }
      | { status: 'invalid' | 'cannot-verify'; at: number; reasonContains: string[] }
      | {
          keptEntries: number
          keptHead: string
          forkedCount: number
          at: number
          person: string
          reasonContains: string[]
        }
  }>
}

const fromWire = (entry: WireSigned): Signed => ({
  bytes: new Uint8Array(Buffer.from(entry.bytesBase64, 'base64')),
  signatures: entry.signatures,
})

const fromWireLog = (log: readonly WireSigned[]): Signed[] => log.map(fromWire)

async function buildGuardianLogs(
  raw: Record<string, WireSigned[]>,
  options: { allowedWebAuthnRpIds?: readonly string[] } = {},
): Promise<Map<string, LogState>> {
  const out = new Map<string, LogState>()
  for (const [person, wire] of Object.entries(raw)) {
    const checked = await verifyLog(fromWireLog(wire), { allowedWebAuthnRpIds: options.allowedWebAuthnRpIds })
    if (checked.status !== 'valid') {
      throw new Error(`Vector guardian log ${person} failed verification: ${JSON.stringify(checked)}`)
    }
    out.set(person, checked.state)
  }
  return out
}

/** The WebCrypto algorithm behind each suite that a case can hide from its reader (`unsupportedSuites`). */
const HIDDEN_ALGORITHMS: Readonly<Record<string, string>> = {
  'xps-mldsa65-ed25519': 'ML-DSA-65',
  'ssh-mldsa44-ed25519': 'ML-DSA-44',
}

/**
 * A reader in a runtime whose WebCrypto lacks some algorithms: a worker hides them before the reader asks for them,
 * so the reader takes the path of a runtime that cannot check the suite. It gives no fallback check.
 */
const LIMITED_READER = `
import { parentPort, workerData } from 'node:worker_threads'
const subtle = globalThis.crypto.subtle
const hidden = new Set(workerData.hidden)
const nameOf = (algorithm) => (typeof algorithm === 'string' ? algorithm : algorithm?.name)
for (const [method, at] of [['generateKey', 0], ['importKey', 2], ['sign', 0], ['verify', 0]]) {
  const real = subtle[method].bind(subtle)
  subtle[method] = (...args) =>
    hidden.has(nameOf(args[at]))
      ? Promise.reject(new DOMException('This runtime has no ' + nameOf(args[at]) + '.', 'NotSupportedError'))
      : real(...args)
}
const { verifyLog } = await import(workerData.reader)
parentPort.postMessage(await verifyLog(workerData.log, workerData.options))
`

/** `verifyLog` in a worker that cannot check the signatures of `suites`. */
async function verifyWithout(
  suites: readonly string[],
  log: readonly Signed[],
  options: Parameters<typeof verifyLog>[1],
): Promise<Awaited<ReturnType<typeof verifyLog>>> {
  const hidden = suites.map((suite) => {
    const algorithm = HIDDEN_ALGORITHMS[suite]
    if (algorithm === undefined) throw new Error(`The test cannot hide the suite ${suite} from a reader.`)
    return algorithm
  })
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(LIMITED_READER)), {
    workerData: { hidden, reader: new URL('./keylog.ts', import.meta.url).href, log, options },
  })
  try {
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })
  } finally {
    await worker.terminate()
  }
}

const vectorPath = fileURLToPath(new URL('../../../../test-vectors/guardian-rotation-v1.json', import.meta.url))
const vectors = JSON.parse(readFileSync(vectorPath, 'utf8')) as VectorFile

async function makeGuardian(label: string): Promise<{ id: string; head: string; key: TestKey; state: LogState }> {
  const key = testKey('ed25519', `guardian-${label}`)
  const recovery = testKey('sk-ed25519', `guardian-rec-${label}`)
  const entry = await inception([key], [recovery])
  const checked = await verifyLog([entry])
  if (checked.status !== 'valid') throw new Error(`guardian ${label} setup failed`)
  return { id: checked.state.person, head: checked.state.head, key, state: checked.state }
}

describe('social guardian recovery shared vectors (v: 2)', () => {
  it('declares separate namespace and roster bounds', () => {
    expect(GUARDIAN_RECOVERY_NAMESPACE).toBe('xpscapes-guardian-recover@1')
    expect(GUARDIAN_RECOVERY_NAMESPACE).not.toBe(KEYLOG_NAMESPACE)
    expect(vectors.version).toBe(1)
    expect(vectors.namespace).toBe(GUARDIAN_RECOVERY_NAMESPACE)
    expect(vectors.keylogNamespace).toBe(KEYLOG_NAMESPACE)
    expect(vectors.rosterBounds).toEqual({ minMembers: 2, maxMembers: 16, minThreshold: 2 })
    const uniqueNumbers = new Set(vectors.cases.map((c) => c.number))
    expect(uniqueNumbers.size).toBe(25)
  })

  for (const testCase of vectors.cases) {
    it(`vector ${testCase.id}`, async () => {
      const guardianLogs = await buildGuardianLogs(testCase.guardianLogs, {
        allowedWebAuthnRpIds: testCase.allowedWebAuthnRpIds,
      })
      if (testCase.category === 'merge') {
        const expected = testCase.expected as {
          keptEntries: number
          keptHead: string
          forkedCount: number
          at: number
          person: string
          reasonContains: string[]
        }
        const trustedChecked = await verifyLog(fromWireLog(testCase.trusted!), { guardianLogs })
        expect(trustedChecked.status).toBe('valid')
        if (trustedChecked.status !== 'valid') return
        const offeredStates: Array<{ state: LogState; source: string }> = []
        for (const item of testCase.offered!) {
          const checked = await verifyLog(fromWireLog(item.log), { guardianLogs })
          expect(checked.status).toBe('valid')
          if (checked.status !== 'valid') return
          offeredStates.push({ state: checked.state, source: item.source })
        }
        const merged = mergeLogs(new Map([[trustedChecked.state.person, trustedChecked.state]]), offeredStates)
        const kept = merged.logs.get(expected.person)!
        expect(kept.entries).toHaveLength(expected.keptEntries)
        expect(kept.head).toBe(expected.keptHead)
        expect(merged.forked).toHaveLength(expected.forkedCount)
        expect(merged.forked[0]!.person).toBe(expected.person)
        expect(merged.forked[0]!.at).toBe(expected.at)
        for (const needle of expected.reasonContains) {
          expect(merged.forked[0]!.reason).toContain(needle)
        }
        return
      }

      const readerOptions = { guardianLogs, allowedWebAuthnRpIds: testCase.allowedWebAuthnRpIds }
      const result = testCase.unsupportedSuites?.length
        ? await verifyWithout(testCase.unsupportedSuites, fromWireLog(testCase.log!), readerOptions)
        : await verifyLog(fromWireLog(testCase.log!), readerOptions)
      if (testCase.category === 'valid') {
        const expected = testCase.expected as { status: 'valid'; everHadGuardians: boolean }
        expect(result.status).toBe('valid')
        if (result.status !== 'valid') return
        expect(hasGuardianHistory(result.state)).toBe(expected.everHadGuardians)
      } else {
        const expected = testCase.expected as {
          status: 'invalid' | 'cannot-verify'
          at: number
          reasonContains: string[]
        }
        expect(result.status).toBe(expected.status)
        if (result.status === 'valid') return
        expect(result.at).toBe(expected.at)
        for (const needle of expected.reasonContains) {
          expect(result.reason).toContain(needle)
        }
      }
    })
  }
})

describe('social guardian recovery additional rules (v: 2)', () => {
  it('rejects malformed guardianSigners forms and forbidden fields on inception/rotation', async () => {
    const g1 = await makeGuardian('f1')
    const g2 = await makeGuardian('f2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const dev = testKey('ed25519', 'form-dev')
    const r1 = testKey('sk-ed25519', 'form-r1')
    const r2 = testKey('sk-ed25519', 'form-r2')

    const e0 = await inception([dev], [r1], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    const prevId = await recordId('keylog1', e0.bytes)
    const base = {
      v: KEYLOG_VERSION,
      kind: 'guardian-rotation',
      seq: 1,
      previous: prevId,
      devices: [dev.publicKey],
      next: [await commitment(r2.publicKey)],
      retain: [],
      suites: [SUITE_ED25519],
    }

    const badForms: unknown[] = [
      [g1.id, g2.id], // bare strings
      [
        { person: g1.id, keylog: g1.head, extra: 'nope' },
        { person: g2.id, keylog: g2.head },
      ], // third field
      [
        { person: g1.id, keylog: g1.head },
        { person: g1.id, keylog: g1.head },
      ], // duplicate person
      [
        { person: members[1]!, keylog: members[1]! },
        { person: members[0]!, keylog: members[0]! },
      ], // unsorted by person
    ]
    for (const guardianSigners of badForms) {
      const bytes = encodeRecord({ ...base, guardianSigners } as never)
      expect(await verifyLog([e0, { bytes, signatures: [] }])).toEqual({
        status: 'invalid',
        at: 1,
        reason: FORM_ERROR,
      })
    }

    // guardianSigners forbidden on inception and rotation.
    const incBytes = encodeRecord({
      ...base,
      kind: 'inception',
      seq: 0,
      previous: null,
      guardianSigners: members.map((person) => ({ person, keylog: person })),
    } as never)
    expect(await verifyLog([{ bytes: incBytes, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'The first entry must be an inception with nothing before it.',
    })
    const rotBytes = encodeRecord({
      ...base,
      kind: 'rotation',
      reveals: [r1.publicKey],
      guardianSigners: members.map((person) => ({ person, keylog: person })),
    } as never)
    expect(await verifyLog([e0, { bytes: rotBytes, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A later entry must be a rotation that names the entry before it.',
    })
  })

  it('names every missing guardian in one answer, throws on a map filed under another person, reads history from entries', async () => {
    const g1 = await makeGuardian('miss1')
    const g2 = await makeGuardian('miss2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const dev = testKey('ed25519', 'miss-dev')
    const e0 = await inception([dev], [testKey('sk-ed25519', 'miss-r1')], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    const signers = [g1, g2].map((g) => ({ person: g.id, keylog: g.head, keys: [g.key] }))
    const e1 = await guardianRotation(
      e0,
      1,
      signers,
      [testKey('ed25519', 'miss-new')],
      [testKey('sk-ed25519', 'miss-r2')],
    )
    // No guardian log: one cannot-verify that names both guardians.
    const none = await verifyLog([e0, e1])
    expect(none).toMatchObject({ status: 'cannot-verify', at: 1, missingGuardians: members })
    expect(none.status === 'cannot-verify' ? none.reason : '').toContain(members.join(', '))
    // A map that files a key log under another person is a fault of the caller: it throws.
    const misfiled = new Map([
      [g1.id, g1.state],
      [g2.id, g1.state],
    ])
    await expect(verifyLog([e0, e1], { guardianLogs: misfiled })).rejects.toThrow('under')
    // With both logs the recovery is valid, and a state without the flag still shows the guardians.
    const both = await verifyLog([e0, e1], {
      guardianLogs: new Map([
        [g1.id, g1.state],
        [g2.id, g2.state],
      ]),
    })
    expect(both.status).toBe('valid')
    if (both.status !== 'valid') return
    const { everHadGuardians: _flag, ...withoutFlag } = both.state
    expect(hasGuardianHistory(withoutFlag)).toBe(true)
  })

  it('lets a guardian whose head holds a device key of the recovering log sign with its other key', async () => {
    // A shared household key: a device of the person and of guardian 1. It is not eligible for guardian 1, so its
    // signature fills no slot, but holding it does not make the recovery invalid.
    const household = testKey('ed25519', 'hold-household')
    const own = testKey('ed25519', 'hold-own')
    const gEntry = await inception([household, own], [testKey('sk-ed25519', 'hold-g1-rec')])
    const g1Log = await verifyLog([gEntry])
    if (g1Log.status !== 'valid') throw new Error('guardian 1 setup failed')
    const g2 = await makeGuardian('hold2')
    const members = [g1Log.state.person, g2.id].toSorted(compareUtf8)
    const e0 = await inception([household], [testKey('sk-ed25519', 'hold-r1')], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    const logs = new Map([
      [g1Log.state.person, g1Log.state],
      [g2.id, g2.state],
    ])
    const signersWith = (key: TestKey) => [
      { person: g1Log.state.person, keylog: g1Log.state.head, keys: [key] },
      { person: g2.id, keylog: g2.head, keys: [g2.key] },
    ]
    const next = [testKey('sk-ed25519', 'hold-r2')]
    const fresh = [testKey('ed25519', 'hold-new')]
    const good = await guardianRotation(e0, 1, signersWith(own), fresh, next)
    expect((await verifyLog([e0, good], { guardianLogs: logs })).status).toBe('valid')
    // The household key itself never counts for guardian 1.
    const bad = await guardianRotation(e0, 1, signersWith(household), fresh, next)
    expect(await verifyLog([e0, bad], { guardianLogs: logs })).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A signature of the entry is missing or bad.',
    })
  })

  it('rejects self-guardianship on rotation and bounds guardian set to 2..16', async () => {
    const g1 = await makeGuardian('self1')
    const dev = testKey('ed25519', 'self-dev')
    const r1 = testKey('sk-ed25519', 'self-r1')
    const r2 = testKey('sk-ed25519', 'self-r2')

    const e0 = await inception([dev], [r1])
    const selfId = await recordId('keylog1', e0.bytes)
    const e1 = await rotation(e0, 1, r1, [dev], [r2], {
      guardians: { threshold: 2, members: [selfId, g1.id].toSorted(compareUtf8) },
    })
    expect(await verifyLog([e0, e1])).toEqual({
      status: 'invalid',
      at: 1,
      reason: 'A person cannot name themselves as a guardian.',
    })

    expect(MAX_ENTRY_GUARDIANS).toBe(16)
    const tooMany = Array.from({ length: 17 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0'))
    const tooManyBytes = encodeRecord({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [dev.publicKey],
      next: [],
      retain: [],
      suites: [SUITE_ED25519],
      guardians: { threshold: 2, members: tooMany },
    } as never)
    expect(await verifyLog([{ bytes: tooManyBytes, signatures: [] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM_ERROR,
    })
  })

  it('allows next: [] only when guardians are configured', async () => {
    const g1 = await makeGuardian('n1')
    const g2 = await makeGuardian('n2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const guardianLogs = new Map<string, LogState>([
      [g1.id, g1.state],
      [g2.id, g2.state],
    ])
    const dev = testKey('ed25519', 'next-empty-dev')
    const dev2 = testKey('ed25519', 'next-empty-dev2')

    const e0 = await inception([dev], [], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    expect((await verifyLog([e0])).status).toBe('valid')

    const e1 = await guardianRotation(
      e0,
      1,
      [
        { person: g1.id, keylog: g1.head, keys: [g1.key] },
        { person: g2.id, keylog: g2.head, keys: [g2.key] },
      ],
      [dev2],
      [],
      { guardians: { threshold: 2, members } },
    )
    expect((await verifyLog([e0, e1], { guardianLogs })).status).toBe('valid')

    const bad = await inception([dev], [], [SUITE_ED25519])
    expect(await verifyLog([bad])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'An entry needs device keys, next rotation keys and suites.',
    })
  })

  it('enforces revoked-device permanence across guardian-rotation', async () => {
    const g1 = await makeGuardian('rev1')
    const g2 = await makeGuardian('rev2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const guardianLogs = new Map<string, LogState>([
      [g1.id, g1.state],
      [g2.id, g2.state],
    ])
    const d1 = testKey('ed25519', 'rev-d1')
    const d2 = testKey('ed25519', 'rev-d2')
    const r1 = testKey('sk-ed25519', 'rev-r1')
    const r2 = testKey('sk-ed25519', 'rev-r2')
    const r3 = testKey('sk-ed25519', 'rev-r3')

    const e0 = await inception([d1, d2], [r1], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    const e1 = await guardianRotation(
      e0,
      1,
      [
        { person: g1.id, keylog: g1.head, keys: [g1.key] },
        { person: g2.id, keylog: g2.head, keys: [g2.key] },
      ],
      [d1],
      [r2],
      { guardians: { threshold: 2, members } },
    )
    const e2 = await rotation(e1, 2, r2, [d1, d2], [r3])
    expect((await verifyLog([e0, e1], { guardianLogs })).status).toBe('valid')
    expect(await verifyLog([e0, e1, e2], { guardianLogs })).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'A device key that an earlier entry removed cannot be added again.',
    })
  })

  it('rejects anchors from guardian-enabled logs when forbidGuardians is true', async () => {
    const g1 = await makeGuardian('fg1')
    const g2 = await makeGuardian('fg2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const dev = testKey('ed25519', 'fg-dev')
    const r1 = testKey('sk-ed25519', 'fg-r1')
    const r2 = testKey('sk-ed25519', 'fg-r2')
    const e0 = await inception([dev], [r1], [SUITE_ED25519], {
      guardians: { threshold: 2, members },
    })
    const anchorId = 'stmt1:' + 'a'.repeat(64)
    const grant = {
      v: 1 as const,
      kind: 'scope-revoke' as const,
      root: { project: 'root', branch: 'main', chain: 'policy1:' + 'c'.repeat(64) },
      rootVersion: 1,
      project: 'role/dev',
      branch: 'main',
      previous: 'stmt1:' + 'b'.repeat(64),
      validThrough: null,
    }
    const slot = await scopeSlot(grant)
    const e1 = await rotation(e0, 1, r1, [dev], [r2], { anchors: [{ id: anchorId, slot }] })
    const checked = await verifyLog([e0, e1])
    if (checked.status !== 'valid') throw new Error('setup')
    expect(hasGuardianHistory(checked.state)).toBe(true)
    const logs = new Map<string, LogState>([[checked.state.person, checked.state]])
    expect(await scopeApproval(anchorId, grant, [checked.state.person], logs, true)).toEqual({ count: 0, missing: [] })
    expect(await scopeApproval(anchorId, grant, [checked.state.person], logs, false)).toEqual({ count: 1, missing: [] })
  })

  it('emits sorted conflicting entry IDs on first-contact guardian disagreement', async () => {
    const g1 = await makeGuardian('fc1')
    const g2 = await makeGuardian('fc2')
    const members = [g1.id, g2.id].toSorted(compareUtf8)
    const guardianLogs = new Map<string, LogState>([
      [g1.id, g1.state],
      [g2.id, g2.state],
    ])
    const dev = testKey('ed25519', 'fc-dev')
    const devA = testKey('ed25519', 'fc-dev-a')
    const devB = testKey('ed25519', 'fc-dev-b')
    const r1 = testKey('sk-ed25519', 'fc-r1')
    const r2 = testKey('sk-ed25519', 'fc-r2')
    const e0 = await inception([dev], [r1], [SUITE_ED25519], { guardians: { threshold: 2, members } })
    const ownerRot = await rotation(e0, 1, r1, [devA], [r2])
    const guardRot = await guardianRotation(
      e0,
      1,
      [
        { person: g1.id, keylog: g1.head, keys: [g1.key] },
        { person: g2.id, keylog: g2.head, keys: [g2.key] },
      ],
      [devB],
      [r2],
    )
    const ownerV = await verifyLog([e0, ownerRot])
    const guardV = await verifyLog([e0, guardRot], { guardianLogs })
    if (ownerV.status !== 'valid' || guardV.status !== 'valid') throw new Error('setup')

    const merged = mergeLogs(new Map(), [
      { state: ownerV.state, source: 'node-a' },
      { state: guardV.state, source: 'node-b' },
    ])
    expect(merged.forked).toHaveLength(1)
    const reason = merged.forked[0]!.reason
    const sortedIds = [ownerV.state.entries[1]!.id, guardV.state.entries[1]!.id].toSorted().join(', ')
    expect(reason).toContain(ownerV.state.person)
    expect(reason).toContain(sortedIds)
    expect(reason).toContain("To recover from a freeze, create a new key log and move the owners' policy to it.")
  })

  it('exports plain-English GUARDIAN_CONSENT_WARNING', () => {
    expect(GUARDIAN_CONSENT_WARNING).toContain('replace every key')
    expect(GUARDIAN_CONSENT_WARNING).toContain('recovery key')
    expect(GUARDIAN_CONSENT_WARNING).toContain('fork')
  })
})
