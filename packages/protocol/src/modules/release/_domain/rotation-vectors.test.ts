import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeLogs, verifyLog, type LogState, type OfferedLog, type Signed } from '../../identity/_domain/keylog.ts'
import { KEY_TYPES } from '../../identity/_domain/sshsig.ts'
import { recordId } from './record.ts'
import type { OwnerPolicy } from './release.ts'
import {
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  followPolicy,
  slotOf,
  type Checkpoint,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from './rotation.ts'

type Vectors = {
  project: string
  branch: string
  logs: Record<string, { person: string; entries: { bytes: string; signatures: string[] }[] }>
  records: Record<string, { id: string; slot: string; bytes: string }>
  policies: Record<string, OwnerPolicy>
  cases: {
    name: string
    input: {
      policy: string
      trusted: string[]
      offered: { log: string; source: string }[]
      records: string[]
      follow: string[]
      /** As the case has it: null, a checkpoint, or no field. */
      checkpoint?: Checkpoint | null
    }
    mergeLogs: { logs: Record<string, string>; forked: unknown[] }
    followPolicy: unknown
    check?: { kind: 'rotation' | 'resolve'; record: string; before: Step; held: string[]; answer: unknown }
  }[]
  refusedLogs: { name: string; about: string; log: { bytes: string; signatures: string[] }[]; reason: string }[]
}

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/policy-rotation-v1.json'), 'utf8'),
) as Vectors
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const logOf = (name: string): Signed[] =>
  vectors.logs[name]!.entries.map((entry) => ({ bytes: bytes(entry.bytes), signatures: entry.signatures }))
const recordOf = (name: string) => bytes(vectors.records[name]!.bytes)

async function stateOf(name: string): Promise<LogState> {
  const result = await verifyLog(logOf(name))
  if (result.status !== 'valid') throw new Error(`The log ${name} is not valid: ${result.reason}`)
  return result.state
}

describe('the vectors of a change of owners', { timeout: 120_000 }, () => {
  it('has key logs that verify, and records with the IDs and slots of their bytes', async () => {
    for (const name of Object.keys(vectors.logs)) expect((await stateOf(name)).person).toBe(vectors.logs[name]!.person)
    for (const [name, r] of Object.entries(vectors.records)) {
      expect(await recordId('stmt1', recordOf(name))).toBe(r.id)
      let record: PolicyRotation | PolicyResolve
      try {
        record = decodeRotation(recordOf(name))
      } catch {
        record = decodeResolve(recordOf(name))
      }
      expect(await slotOf(record)).toBe(r.slot)
    }
  })

  it('has key logs that verifyLog refuses, each with its reason', async () => {
    const names = vectors.refusedLogs.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    // One case of each rule of an entry: the proof of possession, the rotation keys and the device keys never meet,
    // one device key one time, the limits of an entry, the limit of a log, the one spelling of a key.
    for (const prefix of [
      'an added device with no signature',
      'the reveal as a device of its entry',
      'a device twice in a first entry',
      'an entry with 113 signatures',
      'a log of 129 entries',
      'a reveal with a comment',
    ])
      expect(
        names.some((name) => name.startsWith(prefix)),
        prefix,
      ).toBe(true)
    for (const c of vectors.refusedLogs) {
      const log = c.log.map((entry) => ({ bytes: bytes(entry.bytes), signatures: entry.signatures }))
      const result = await verifyLog(log)
      expect([c.name, result.status === 'invalid' ? result.reason : result.status]).toEqual([c.name, c.reason])
    }
  })

  it('tells a second reader in its about text the order of the checks, each reason and each known key type', () => {
    const about = (vectors as unknown as { about: string }).about
    // Each step (1) to (16) in order, and each reason of a refused log, word for word.
    let at = -1
    for (let step = 1; step <= 16; step++) {
      const next = about.indexOf(`(${step}) `)
      expect([step, next > at]).toEqual([step, true])
      at = next
    }
    for (const c of vectors.refusedLogs) expect([c.name, about.includes(`"${c.reason}"`)]).toEqual([c.name, true])
    for (const type of KEY_TYPES) expect(about).toContain(`"${type}"`)
  })

  it('has the cases that the specification names', () => {
    const names = vectors.cases.map((c) => c.name)
    expect(names.length).toBeGreaterThanOrEqual(30)
    expect(new Set(names).size).toBe(names.length)
  })

  for (const c of vectors.cases)
    it(c.name, async () => {
      const trusted = new Map<string, LogState>()
      for (const name of c.input.trusted) {
        const state = await stateOf(name)
        trusted.set(state.person, state)
      }
      const offered: OfferedLog[] = []
      for (const { log, source } of c.input.offered) offered.push({ state: await stateOf(log), source })
      // The answer of mergeLogs does not depend on the order of the offered copies.
      for (const list of [offered, offered.toReversed()]) {
        const merged = mergeLogs(trusted, list)
        expect(Object.fromEntries([...merged.logs].map(([person, state]) => [person, state.head]))).toEqual(
          c.mergeLogs.logs,
        )
        expect(merged.forked).toEqual(c.mergeLogs.forked)
      }
      const { logs } = mergeLogs(trusted, offered)
      // Nor does the walk depend on the order of the records.
      for (const order of [c.input.records, c.input.records.toReversed()]) {
        const walk = await followPolicy({
          first: vectors.policies[c.input.policy]!,
          records: order.map(recordOf),
          logs,
          project: vectors.project,
          branch: vectors.branch,
          follow: c.input.follow,
          ...('checkpoint' in c.input ? { checkpoint: c.input.checkpoint } : {}),
        })
        expect(walk).toEqual(c.followPolicy)
      }
      if (c.check) {
        const changes = new Map<string, PolicyRotation>()
        const resolves = new Map<string, PolicyResolve>()
        for (const name of c.check.held) {
          const id = vectors.records[name]!.id
          try {
            changes.set(id, decodeRotation(recordOf(name)))
          } catch {
            resolves.set(id, decodeResolve(recordOf(name)))
          }
        }
        const context = {
          project: vectors.project,
          branch: vectors.branch,
          before: c.check.before,
          logs,
          changes,
          resolves,
        }
        const answer =
          c.check.kind === 'rotation'
            ? await checkRotation(recordOf(c.check.record), context)
            : await checkResolve(recordOf(c.check.record), context)
        expect(answer).toEqual(c.check.answer)
      }
    })
})
