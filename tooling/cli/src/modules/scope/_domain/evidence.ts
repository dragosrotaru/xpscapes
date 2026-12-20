import {
  MAX_TRUST_LOGS,
  SCOPE_LIMITS,
  compareUtf8,
  decodeGrant,
  decodeResolve,
  decodeRevoke,
  decodeRotation,
  evidenceToJson,
  recordId,
  type HeadFile,
  type RootRef,
  type ScopeEvidence,
  type ScopeProof,
  type ScopeWalkValid,
  type Signed,
} from '../../../deps.ts'
import { utf8Bytes } from '../../shared/_domain/bytes.ts'

/**
 * Packs a portable scope evidence file (`xpscapes-scope-evidence`) in priority order,
 * stopping before the 2 MiB UTF-8 byte limit:
 * 1. root records and logs of root owners;
 * 2. scope records on the chain (the end record first);
 * 3. delegate changes;
 * 4. heads (in `keepHeads` order);
 * 5. other logs;
 * 6. later releases (from each cut down).
 *
 * Pure module: no I/O, no clock.
 */

export interface PackEvidenceInput {
  root: RootRef
  project: string
  branch: string
  records: readonly Uint8Array[]
  heads: readonly HeadFile[]
  logs: readonly (readonly Signed[])[]
  later: readonly ScopeProof[]
  walk?: ScopeWalkValid
  rootOwners?: readonly string[]
}

async function personOfLog(log: readonly Signed[]): Promise<string | undefined> {
  const first = log[0]
  if (!first) return undefined
  return recordId('keylog1', first.bytes)
}

function classifyRecord(
  bytes: Uint8Array,
  root: RootRef,
  project: string,
  branch: string,
): 'root' | 'scope' | 'delegate' | 'other' {
  try {
    const rot = decodeRotation(bytes)
    if (rot.project === root.project && rot.branch === root.branch && rot.chain === root.chain) return 'root'
    if (rot.project === project && rot.branch === branch) return 'delegate'
    return 'other'
  } catch {
    // Try resolve or scope record.
  }
  try {
    const res = decodeResolve(bytes)
    if (res.project === root.project && res.branch === root.branch && res.chain === root.chain) return 'root'
    if (res.project === project && res.branch === branch) return 'delegate'
    return 'other'
  } catch {
    // Try scope grant or revoke.
  }
  try {
    const grant = decodeGrant(bytes)
    if (
      grant.root.project === root.project &&
      grant.root.branch === root.branch &&
      grant.root.chain === root.chain &&
      grant.project === project &&
      grant.branch === branch
    )
      return 'scope'
    return 'other'
  } catch {
    // Try revoke.
  }
  try {
    const revoke = decodeRevoke(bytes)
    if (
      revoke.root.project === root.project &&
      revoke.root.branch === root.branch &&
      revoke.root.chain === root.chain &&
      revoke.project === project &&
      revoke.branch === branch
    )
      return 'scope'
    return 'other'
  } catch {
    return 'other'
  }
}

export async function packScopeEvidence(input: PackEvidenceInput): Promise<{ json: string; evidence: ScopeEvidence }> {
  const { root, project, branch } = input

  // Deduplicate records by statement ID.
  const byId = new Map<string, Uint8Array>()
  for (const raw of input.records) {
    const id = await recordId('stmt1', raw)
    if (!byId.has(id)) byId.set(id, raw)
  }

  const rootRecords: Uint8Array[] = []
  const scopeRecordsMap = new Map<string, Uint8Array>()
  const delegateRecords: Uint8Array[] = []
  for (const id of [...byId.keys()].toSorted(compareUtf8)) {
    const raw = byId.get(id)!
    const kind = classifyRecord(raw, root, project, branch)
    if (kind === 'root') rootRecords.push(raw)
    else if (kind === 'scope') scopeRecordsMap.set(id, raw)
    else if (kind === 'delegate') delegateRecords.push(raw)
  }

  // Scope records on the chain (newest / end record first), then any remaining scope records.
  const chainOrder: Uint8Array[] = []
  const seenScope = new Set<string>()
  if (input.walk) {
    for (const id of input.walk.chain.toReversed()) {
      const raw = scopeRecordsMap.get(id)
      if (raw && !seenScope.has(id)) {
        seenScope.add(id)
        chainOrder.push(raw)
      }
    }
  }
  for (const id of [...scopeRecordsMap.keys()].toSorted(compareUtf8)) {
    if (!seenScope.has(id)) chainOrder.push(scopeRecordsMap.get(id)!)
  }

  // Separate root-owner logs from other logs (deduplicated by person).
  const rootOwnerSet = new Set<string>(input.rootOwners ?? [])
  if (input.walk) {
    for (const step of input.walk.rootSteps) for (const owner of step.policy.owners) rootOwnerSet.add(owner)
  }
  const rootLogs: Signed[][] = []
  const otherLogs: Signed[][] = []
  const seenPersons = new Set<string>()
  for (const log of input.logs) {
    const person = await personOfLog(log)
    if (!person || seenPersons.has(person)) continue
    seenPersons.add(person)
    const copy = log.map((e) => ({ bytes: e.bytes.slice(), signatures: [...e.signatures] }))
    if (rootOwnerSet.has(person)) rootLogs.push(copy)
    else otherLogs.push(copy)
  }

  const evidence: ScopeEvidence = {
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root: { project: root.project, branch: root.branch, chain: root.chain },
    project,
    branch,
    records: [],
    heads: [],
    logs: [],
    later: [],
  }

  const fits = (): string | undefined => {
    try {
      const text = evidenceToJson(evidence)
      return utf8Bytes(text) <= SCOPE_LIMITS.evidenceBytes ? text : undefined
    } catch {
      return undefined
    }
  }

  const tryAddRecord = (raw: Uint8Array) => {
    if (evidence.records.length >= SCOPE_LIMITS.postRecords) return
    evidence.records.push(raw)
    if (fits() === undefined) evidence.records.pop()
  }
  const tryAddLog = (log: Signed[]) => {
    if (evidence.logs.length >= MAX_TRUST_LOGS) return
    evidence.logs.push(log)
    if (fits() === undefined) evidence.logs.pop()
  }
  const tryAddHead = (head: HeadFile) => {
    if (evidence.heads.length >= SCOPE_LIMITS.headsOffered) return
    evidence.heads.push({
      bytes: head.bytes.slice(),
      signatures: head.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
    })
    if (fits() === undefined) evidence.heads.pop()
  }
  const tryAddLater = (proof: ScopeProof) => {
    if (evidence.later.length >= SCOPE_LIMITS.held) return
    evidence.later.push({
      bytes: proof.bytes.slice(),
      signatures: proof.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
    })
    if (fits() === undefined) evidence.later.pop()
  }

  // Fill in exact priority order, stopping before 2 MiB.
  for (const raw of rootRecords) tryAddRecord(raw)
  for (const log of rootLogs) tryAddLog(log)
  for (const raw of chainOrder) tryAddRecord(raw)
  for (const raw of delegateRecords) tryAddRecord(raw)
  for (const head of input.heads) tryAddHead(head)
  for (const log of otherLogs) tryAddLog(log)
  for (const proof of input.later) tryAddLater(proof)

  return { json: evidenceToJson(evidence), evidence }
}
