/**
 * The reference run of the shared cases of the walk and the check (`scope-walk-v1.json`): the steps of the `about`
 * of the file, with the bytes of the file and the public functions of the package alone. A second reader runs the
 * same steps.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeLogs, verifyLog, type LogState, type OfferedLog } from '../../identity/_domain/keylog.ts'
import {
  followScope,
  headPlaces,
  holderOf,
  holdHeads,
  loadBootstrap,
  poolHeads,
  verifyScoped,
  type Expected,
  type HeadFile,
  type ScopeCheckpoint,
  type ScopeWalk,
} from './scope.ts'

type Item = { person: string; key: string; signature: string }
type FileRow = { bytes: string; signatures: Item[] }
type Case = {
  name: string
  about: string
  pin: string | null
  project: string
  branch: string
  logs: string[]
  records: string[]
  heads: FileRow[]
  follow: string[]
  release: { record: string; signatures: Item[] }
  held: string[]
  later: string[]
  /** As the case has it: null, a checkpoint, or another JSON value. */
  checkpoint: unknown
  now: string
  expected?: Expected
  holder?: string
  walk: unknown
  keptHeads: FileRow[]
  check: unknown
}
type Vectors = {
  version: number
  about: string
  people: Record<string, { person: string; entries: { bytes: string; signatures: string[] }[] }>
  cases: Case[]
}

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/scope-walk-v1.json'), 'utf8'),
) as Vectors
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const fileOf = (row: FileRow): HeadFile => ({ bytes: bytes(row.bytes), signatures: row.signatures })

/** One copy of a key log of the file, verified. */
async function copyOf(label: string): Promise<LogState> {
  const copy = vectors.people[label]
  if (copy === undefined) throw new Error(`The file has no copy of a key log with the label ${label}.`)
  const result = await verifyLog(copy.entries.map((e) => ({ bytes: bytes(e.bytes), signatures: e.signatures })))
  if (result.status !== 'valid') throw new Error(`The copy ${label} is not valid: ${result.reason}`)
  return result.state
}

/** Step 2: each copy that the case names, in order, verified, then merged with no trusted copy. Nothing else. */
async function logsOf(labels: readonly string[]): Promise<Map<string, LogState>> {
  const offered: OfferedLog[] = []
  for (const label of labels) offered.push({ state: await copyOf(label), source: label })
  return mergeLogs(new Map(), offered).logs
}

/** Step 4: the walk as the file holds it. */
function walkView(walk: ScopeWalk) {
  if (walk.status === 'valid')
    return {
      status: walk.status,
      chain: walk.chain,
      kept: walk.kept,
      ended: walk.ended,
      dropped: Object.fromEntries(walk.dropped),
      pending: walk.pending,
    }
  return {
    status: walk.status,
    code: walk.code,
    reason: walk.reason,
    ...(walk.status === 'cannot-verify' ? { need: walk.need } : {}),
    ...(walk.status === 'conflict' ? { ids: walk.ids } : {}),
  }
}

describe('the shared cases of the walk and the check', { timeout: 300_000 }, () => {
  it('labels each copy of a key log by its person and its newest entry, and holds each copy that a case names', async () => {
    const named = new Set(vectors.cases.flatMap((c) => c.logs))
    for (const [label, copy] of Object.entries(vectors.people)) {
      const state = await copyOf(label)
      expect(state.person).toBe(copy.person)
      expect(label).toBe(`${state.person} ${state.head}`)
      expect(named.has(label)).toBe(true)
    }
    for (const label of named) expect(vectors.people[label]).toBeDefined()
  })

  it('names each case one time, and its about lists the cases whose cannot-verify answer carries a reset', () => {
    expect(vectors.version).toBe(1)
    const names = vectors.cases.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    const withReset = vectors.cases.filter((c) => {
      const check = c.check as Record<string, unknown>
      return check.status === 'cannot-verify' && 'reset' in check
    })
    if (withReset.length) for (const c of withReset) expect(vectors.about).toContain(JSON.stringify(c.name))
    else expect(vectors.about).toContain('No cannot-verify answer of a case carries a reset.')
  })

  for (const c of vectors.cases)
    it(c.name, async () => {
      expect(c.holder === undefined || c.holder === 'node').toBe(true)
      // 1. The pin, with no log of the root file.
      const pin = c.pin === null ? null : (await loadBootstrap(bytes(c.pin))).pin
      // 2. The logs of the reader.
      const logs = await logsOf(c.logs)
      // 3 and 4. The walk.
      const records = c.records.map(bytes)
      const heads = c.heads.map(fileOf)
      const { project, branch, follow } = c
      const walk = await followScope({ pin, records, heads, logs, project, branch, follow })
      expect(walkView(walk)).toStrictEqual(c.walk)
      // 5. The heads that the holder keeps: a reader follows the scope of the case, a node every listed scope.
      const now = new Date(c.now)
      let kept: HeadFile[] = []
      if (pin !== null) {
        const root = { project: pin.project, branch: pin.branch, chain: pin.first.id }
        const places =
          c.holder === 'node' ? headPlaces((await poolHeads(heads, root)).map((h) => h.head)) : [{ project, branch }]
        kept = await holdHeads(heads, await holderOf({ pin, records, logs, follow }, places), logs, now)
      }
      expect(kept.map((f) => ({ bytes: hex(f.bytes), signatures: f.signatures }))).toStrictEqual(c.keptHeads)
      // 6 and 7. The check, and the whole answer.
      const check = await verifyScoped(bytes(c.release.record), c.release.signatures, walk, {
        checkpoint: c.checkpoint as ScopeCheckpoint | null,
        now,
        held: c.held.map(bytes),
        later: c.later.map(bytes),
        ...(c.expected === undefined ? {} : { expected: c.expected }),
      })
      expect(check).toStrictEqual(c.check)
    })
})
