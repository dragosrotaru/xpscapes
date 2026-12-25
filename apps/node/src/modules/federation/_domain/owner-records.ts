import { anchorItems, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { slotOf, type PolicyResolve, type PolicyRotation } from '@xpscapes/protocol/rotation'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { HttpError } from '../../../lib/http.ts'
import { parseWireLog, type WireSignedEntry } from '../../identities/_domain/identity.ts'
import {
  MAX_OFFERED_LOGS_PER_FILE,
  MAX_STORED_BRANCH_CHANGES,
  parseOwnersFileBody,
  orderedOwnersRecords,
} from '../../owners/_domain/owners.ts'
import type { RepoBranchTarget } from '../../repos/_domain/policy.ts'

function invalid(): never {
  throw new HttpError(502, 'Peer ownership records are malformed or do not match the requested project and branch.')
}

/** Prepare the entire reply before registering anything. Only signed evidence travels between nodes. */
export async function ownerFiles(
  repo: string,
  target: RepoBranchTarget,
  body: unknown,
  verify: typeof verifyLog = verifyLog,
) {
  if (!target.policy) invalid()
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid()
  const answer = body as Record<string, unknown>
  const { changes, logs } = answer
  if (
    answer.repo !== repo ||
    answer.branch !== target.releaseBranch ||
    !Array.isArray(changes) ||
    changes.length > MAX_STORED_BRANCH_CHANGES ||
    !Array.isArray(logs) ||
    logs.length > MAX_TRUST_LOGS
  )
    invalid()

  const rotations = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  const encoded = new Map<string, string>()
  const policies = new Map([[target.policy.id, target.policy.owners]])
  const records = new Map<string, { parsed: PolicyRotation | PolicyResolve; id: string; slot: string }>()
  for (const record of changes) {
    const { recordBase64, recordBytes, parsed } = parseOwnersFileBody({ record, logs: [] })
    if (
      parsed.project !== target.project ||
      parsed.branch !== target.releaseBranch ||
      parsed.chain !== target.policy.id
    )
      invalid()
    const id = await recordId('stmt1', recordBytes)
    if (parsed.kind === 'policy-resolve') resolves.set(id, parsed)
    else {
      rotations.set(id, parsed)
      policies.set(await policyId(parsed.next), parsed.next.owners)
    }
    encoded.set(id, recordBase64)
    records.set(recordBase64, { parsed, id, slot: await slotOf(parsed) })
  }
  const verified = new Map<WireSignedEntry[], LogState>()
  const offered = new Map<string, { wire: WireSignedEntry[]; anchors: Map<string, string> }>()
  for (const raw of logs) {
    const { wire, signed } = parseWireLog(raw)
    const checked = await verify(signed)
    if (checked.status !== 'valid' || offered.has(checked.state.person)) invalid()
    const anchors = new Map(anchorItems(checked.state).map(({ id, slot }) => [id, slot]))
    verified.set(wire, checked.state)
    offered.set(checked.state.person, { wire, anchors })
  }

  // A resolve authorizes storing its dropped records. Those records can in turn justify a later approval.
  const files = orderedOwnersRecords(rotations, resolves, encoded).map((record) => {
    const { parsed, id, slot } = records.get(record)!
    // At most 16 signers of the prior policy and 16 members of the next. A dropped policy's
    // owners travel with that change, including any approval of the resolve in their logs.
    const people = new Set(
      (policies.get(parsed.previousPolicy) ?? []).filter((person) => offered.get(person)?.anchors.get(id) === slot),
    )
    if (parsed.kind === 'policy-rotate') {
      for (const person of parsed.next.owners) people.add(person)
    }
    if (people.size > MAX_OFFERED_LOGS_PER_FILE) invalid()
    return {
      record,
      logs: [...people].flatMap((person) => {
        const log = offered.get(person)
        return log ? [log.wire] : []
      }),
    }
  })
  return { files, verified }
}
