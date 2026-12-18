import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyLog } from '../../identity/_domain/keylog.ts'
import { policyId } from './policy.ts'
import { recordId } from './record.ts'
import { chainAfter, firstSteps, verifyRelease, type ReleaseSignature } from './release.ts'

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/kept-chain-v1.json'), 'utf8'),
) as {
  person: string
  device: string
  keylog: { bytes: string; signatures: string[] }[]
  policy: { id: string; owners: string[]; threshold: number }
  project: string
  branch: string
  releases: { name: string; record: string; id: string; signatures: ReleaseSignature[] }[]
  cases: { name: string; release: string; later?: string[]; status: string }[]
  chainAfter: { name: string; release: string; sequence: number; later: string[]; follows: string[] }[]
}
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const release = (name: string) => {
  const found = file.releases.find((r) => r.name === name)
  if (!found) throw new Error(`The vector file has no release ${name}.`)
  return found
}

describe('the vectors of a kept chain', async () => {
  const log = await verifyLog(file.keylog.map((e) => ({ bytes: bytes(e.bytes), signatures: e.signatures })))
  if (log.status !== 'valid') throw new Error(log.reason)
  const logs = new Map([[log.state.person, log.state]])

  it('give a valid key log, a policy and the ID of each release', async () => {
    expect(log.state.person).toBe(file.person)
    expect(log.state.entries).toHaveLength(2)
    expect(log.state.entries[1]!.entry.devices).not.toContain(file.device)
    expect(log.state.entries[1]!.entry.retain).toEqual([release('release 3').id])
    const { id, ...content } = file.policy
    expect(await policyId(content)).toBe(id)
    for (const r of file.releases) expect(await recordId('stmt1', bytes(r.record)), r.name).toBe(r.id)
  })

  it('give the answer of the reader for each release and list of later releases', async () => {
    for (const vector of file.cases) {
      const r = release(vector.release)
      const later = vector.later?.map((name) => bytes(release(name).record))
      const result = await verifyRelease(bytes(r.record), r.signatures, {
        logs,
        steps: firstSteps(file.policy),
        ...(later ? { later } : {}),
      })
      expect(result, vector.name).toMatchObject({ status: vector.status, id: r.id })
    }
    expect(file.cases.some((v) => v.status === 'verified' && v.later)).toBe(true)
  })

  it('give the releases that provably follow each release', async () => {
    for (const vector of file.chainAfter) {
      const after = await chainAfter(
        release(vector.release).id,
        { project: file.project, branch: file.branch, sequence: vector.sequence },
        vector.later.map((name) => bytes(release(name).record)),
      )
      expect(after, vector.name).toEqual(new Set(vector.follows.map((name) => release(name).id)))
    }
  })
})
