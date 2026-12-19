import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import { policyId, policyRecord, type PolicyContent } from './policy.ts'
import { recordId } from './record.ts'
import { verifyRelease, type ReleaseCheck, type ReleaseSignature } from './release.ts'
import type { Step } from './rotation.ts'

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/release-signed-v1.json'), 'utf8'),
) as {
  version: number
  logs: Record<string, { person: string; entries: { bytes: string; signatures: string[] }[] }>
  policies: Record<string, PolicyContent & { id: string; record: string }>
  cases: {
    name: string
    about: string
    logs: string[]
    steps: Step[]
    record: string
    id: string
    signatures: ReleaseSignature[]
    options?: { expected: { project?: string; branch?: string; manifest?: string } }
    check: ReleaseCheck
  }[]
}
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
/** The form of a signature text of `ssh-keygen`: base64 lines of at most 70 characters, LF, a final LF. */
const SIGNATURE_TEXT =
  /^-----BEGIN SSH SIGNATURE-----\n(?:[A-Za-z0-9+/=]{70}\n)*[A-Za-z0-9+/=]{1,70}\n-----END SSH SIGNATURE-----\n$/

describe('the vectors of signed releases of several owners', async () => {
  const states = new Map<string, LogState>()
  for (const [label, log] of Object.entries(file.logs)) {
    const result = await verifyLog(log.entries.map((e) => ({ bytes: bytes(e.bytes), signatures: e.signatures })))
    if (result.status !== 'valid') throw new Error(`${label}: ${result.reason}`)
    states.set(label, result.state)
  }

  it('give valid key logs and the ID and record of each policy', async () => {
    expect(file.version).toBe(1)
    for (const [label, log] of Object.entries(file.logs)) {
      expect(states.get(label)!.person, label).toBe(log.person)
      for (const entry of log.entries) for (const text of entry.signatures) expect(text).toMatch(SIGNATURE_TEXT)
    }
    for (const [label, { id, record, ...content }] of Object.entries(file.policies)) {
      expect(await policyId(content), label).toBe(id)
      expect(Buffer.from(policyRecord(content)).toString('hex'), label).toBe(record)
    }
  })

  it('give the whole answer of the reader for each case', async () => {
    for (const vector of file.cases) {
      const record = bytes(vector.record)
      expect(await recordId('stmt1', record), vector.name).toBe(vector.id)
      for (const s of vector.signatures) expect(s.signature, vector.name).toMatch(SIGNATURE_TEXT)
      const logs = new Map<string, LogState>()
      for (const label of vector.logs) {
        const state = states.get(label)
        if (!state) throw new Error(`${vector.name}: the vector file has no key log ${label}.`)
        logs.set(state.person, state)
      }
      const result = await verifyRelease(record, vector.signatures, {
        logs,
        steps: vector.steps,
        ...vector.options,
      })
      expect(result, vector.name).toEqual(vector.check)
    }
  })

  it('give each answer of the reader at least once', () => {
    const statuses = new Set(file.cases.map((c) => c.check.status))
    expect(statuses).toEqual(new Set(['verified', 'invalid', 'cannot-verify']))
    expect(file.cases.some((c) => c.check.warnings?.length && c.check.status === 'verified')).toBe(true)
    expect(file.cases.some((c) => c.check.warnings?.length && c.check.status === 'invalid')).toBe(true)
  })
})
