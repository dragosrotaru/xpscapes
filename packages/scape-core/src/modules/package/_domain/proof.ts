import { verifyLog, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord, hex, type Value } from '@xpscapes/protocol/record'
import { verifyRelease, type Release, type ReleaseSignature, type OwnerPolicy } from '@xpscapes/protocol/release'
import { KEY_TYPES } from '@xpscapes/protocol/sshsig'
import { readIdeas } from './ideas.ts'
import { unpack } from './package.ts'

export const MAX_PROOF = 2 * 1024 * 1024

function read(input: string) {
  if (input.length > MAX_PROOF) throw Error('The verification file is too large.')
  return JSON.parse(input) as unknown
}
function fields(input: unknown, required: string[], optional: string[] = []) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !required.every((k) => Object.hasOwn(input, k)) ||
    Object.keys(input).some((k) => !required.includes(k) && !optional.includes(k))
  )
    throw Error('Invalid verification fields.')
  return input as Record<string, unknown>
}
function value(input: unknown, max = 32768) {
  if (typeof input !== 'string' || !input.length || input.length > max) throw Error('Invalid verification text.')
  return input
}
function bytes(input: unknown) {
  const s = value(input, 262144)
  const binary = atob(s)
  if (btoa(binary) !== s) throw Error('Invalid base64 record.')
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
}
function list(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw Error('Invalid verification list.')
  return input
}
function readSignature(input: unknown): ReleaseSignature {
  const s = fields(input, ['person', 'key', 'signature'])
  return { person: value(s.person, 160), key: value(s.key), signature: value(s.signature) }
}
function signed(input: unknown): Signed {
  const s = fields(input, ['bytes', 'signatures'])
  return { bytes: bytes(s.bytes), signatures: list(s.signatures, 16).map((x) => value(x)) }
}
/** V2: Canonical policy ID — `policy1:` + SHA-256 hex of `{v:1, kind:'policy', owners, threshold, version?, requiredSuites?}`. */
export async function computePolicyId(policy: Omit<OwnerPolicy, 'id'>): Promise<string> {
  const recordFields: Record<string, Value> = {
    v: 1,
    kind: 'policy',
    owners: [...policy.owners],
    threshold: policy.threshold,
  }
  if (policy.version !== undefined) recordFields.version = policy.version
  if (policy.requiredSuites !== undefined) recordFields.requiredSuites = [...policy.requiredSuites]
  return 'policy1:' + (await hex('SHA-256', encodeRecord(recordFields)))
}

async function readPolicy(input: unknown): Promise<OwnerPolicy> {
  const p = fields(input, ['id', 'owners', 'threshold'], ['version', 'requiredSuites'])
  const version = p.version
  if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1))
    throw Error('Invalid policy version.')
  const owners = list(p.owners, 16).map((x) => value(x, 160))
  const threshold = p.threshold
  if (
    new Set(owners).size !== owners.length ||
    typeof threshold !== 'number' ||
    !Number.isSafeInteger(threshold) ||
    threshold < 1 ||
    threshold > owners.length
  )
    throw Error('Invalid approval threshold or duplicate owner.')
  const requiredSuites = p.requiredSuites === undefined ? undefined : list(p.requiredSuites, 4).map((x) => value(x, 64))
  if (requiredSuites?.some((suite) => !(KEY_TYPES as readonly string[]).includes(suite)))
    throw Error('Invalid required suite.')
  const id = value(p.id, 512)
  const body: Omit<OwnerPolicy, 'id'> = {
    owners,
    threshold,
    ...(version !== undefined ? { version } : {}),
    ...(requiredSuites ? { requiredSuites } : {}),
  }
  const expectedId = await computePolicyId(body)
  if (id !== expectedId) {
    throw Error('Policy ID does not match the hash of its owners, threshold, and requirements.')
  }
  return { id, ...body }
}
function checkpointOf(input: unknown) {
  if (input === undefined) return undefined
  const { id, sequence } = fields(input, ['id', 'sequence'])
  if (
    typeof id !== 'string' ||
    !/^stmt1:[a-f0-9]{64}$/.test(id) ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0
  )
    throw Error('Invalid checkpoint.')
  return { id, sequence }
}

/** The reader supplies the policy and the latest known logs separately. The package cannot choose them. */
export async function openRelease(data: Uint8Array<ArrayBuffer>, proofJSON: string, trustJSON: string, pin?: string) {
  const proof = fields(read(proofJSON), ['bytes', 'signatures'])
  const trust = fields(read(trustJSON), ['project', 'branch', 'policy', 'logs'], ['checkpoint'])
  const project = value(trust.project, 512),
    branch = value(trust.branch, 512)
  const policy = await readPolicy(trust.policy)
  const checkpoint = checkpointOf(trust.checkpoint)
  const record = bytes(proof.bytes)
  const signatures = list(proof.signatures, 64).map(readSignature)
  const logs = new Map<string, LogState>()
  for (const entries of list(trust.logs, policy.owners.length)) {
    const result = await verifyLog(list(entries, 128).map(signed))
    if (result.status !== 'valid') throw Error(result.status + ' — ' + result.reason)
    const log = result.state
    if (logs.has(log.person) || !policy.owners.includes(log.person)) throw Error('Unexpected or duplicate key log.')
    logs.set(log.person, log)
  }
  const release = await verifyRelease(record, signatures, { policy, logs, checkpoint })
  if (release.status !== 'verified' || !release.manifest || !release.id)
    throw Error(release.status + ' — ' + (release.reason ?? 'Incomplete proof.'))
  const claim = decodeRecord(record) as unknown as Release
  if (claim.policyVersion !== policy.version)
    throw Error('Check the ownership policy version before opening this release.')
  if (claim.project !== project || claim.branch !== branch)
    throw Error('This release belongs to another project or branch.')
  if (release.freshness === 'rollback' || release.freshness === 'conflict')
    throw Error('Release ' + release.freshness + '. Keep the last accepted release.')
  if (checkpoint && release.freshness !== 'same' && release.freshness !== 'next')
    throw Error('Missing chain from the last accepted release.')
  if (pin !== undefined && pin !== release.manifest) throw Error('Expected digest differs from the signed selection.')
  const item = await unpack(data, release.manifest)
  return {
    item,
    ideas: await readIdeas(item.files),
    release: { ...release, id: release.id, previous: claim.previous, sequence: claim.sequence },
    project,
    branch,
  }
}
