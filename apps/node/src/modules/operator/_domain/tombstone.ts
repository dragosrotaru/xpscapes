import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import { NODE_KEY_RE } from './node-identity.ts'

export const NODE_TOMBSTONE_NAMESPACE = 'xpscapes-node-tombstone@1'
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const VAULT_ID_RE = /^(?:cipher1|env1):[0-9a-f]{64}$/
const VENUE_ID_RE = /^venue1:[0-9a-f]{64}$/
const PKG_ID_RE = /^pkg1:[0-9a-f]{64}$/
const PROMPT_ID_RE = /^prompt1:[0-9a-f]{64}$/
const MAX_TOMBSTONE_RECORD_BYTES = 16 * 1024
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000

export type TombstoneTargetKind = 'repo' | 'vault' | 'venue' | 'package' | 'prompt'

export type NodeTombstoneRecord = {
  readonly v: 1
  readonly kind: 'node-tombstone'
  readonly sequence: number
  readonly previous: string | null
  readonly nodeKey: string
  readonly operator: string
  readonly targetKind: TombstoneTargetKind
  readonly targetId: string
  readonly reason?: string
  readonly issued: string
}

export type SignedNodeTombstone = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export type StoredTombstone = {
  readonly id: string
  readonly record: NodeTombstoneRecord
  readonly statement: SignedNodeTombstone
  readonly savedAt: string
}

function validateTargetId(kind: TombstoneTargetKind, id: string): void {
  if (kind === 'repo' && !REPO_NAME_RE.test(id)) {
    throw new HttpError(400, 'Tombstone repo targetId must be a valid repository name.')
  }
  if (kind === 'vault' && !VAULT_ID_RE.test(id)) {
    throw new HttpError(400, 'Tombstone vault targetId must be cipher1:<64 hex> or env1:<64 hex>.')
  }
  if (kind === 'venue' && !VENUE_ID_RE.test(id)) {
    throw new HttpError(400, 'Tombstone venue targetId must be venue1:<64 hex>.')
  }
  if (kind === 'package' && !PKG_ID_RE.test(id)) {
    throw new HttpError(400, 'Tombstone package targetId must be pkg1:<64 hex>.')
  }
  if (kind === 'prompt' && !PROMPT_ID_RE.test(id)) {
    throw new HttpError(400, 'Tombstone prompt targetId must be prompt1:<64 hex>.')
  }
}

export function decodeNodeTombstoneRecord(recordBytes: Uint8Array, now = new Date()): NodeTombstoneRecord {
  if (recordBytes.byteLength > MAX_TOMBSTONE_RECORD_BYTES) {
    throw new HttpError(413, 'node-tombstone record exceeds maximum size.')
  }
  let raw: unknown
  try {
    raw = decodeRecord(recordBytes)
  } catch (error) {
    throw new HttpError(400, `Malformed node-tombstone record: ${error instanceof Error ? error.message : 'invalid'}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'node-tombstone must decode to an object.')
  }
  const obj = raw as Record<string, unknown>
  const allowed = new Set([
    'v',
    'kind',
    'sequence',
    'previous',
    'nodeKey',
    'operator',
    'targetKind',
    'targetId',
    'reason',
    'issued',
  ])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new HttpError(400, `Unexpected node-tombstone field: ${key}.`)
  }
  if (obj.v !== 1 || obj.kind !== 'node-tombstone') {
    throw new HttpError(400, 'node-tombstone requires v: 1 and kind: "node-tombstone".')
  }
  const sequence = obj.sequence
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
    throw new HttpError(400, 'node-tombstone requires non-negative integer sequence.')
  }
  const previous = obj.previous
  if (sequence === 0) {
    if (previous !== null) throw new HttpError(400, 'node-tombstone sequence 0 requires previous: null.')
  } else if (typeof previous !== 'string' || !STMT_ID_RE.test(previous)) {
    throw new HttpError(400, 'node-tombstone sequence > 0 requires previous: stmt1:<64 hex>.')
  }
  if (typeof obj.nodeKey !== 'string' || !NODE_KEY_RE.test(obj.nodeKey)) {
    throw new HttpError(400, 'node-tombstone requires nodeKey: nodekey1:<64 hex>.')
  }
  if (typeof obj.operator !== 'string' || !PERSON_ID_RE.test(obj.operator)) {
    throw new HttpError(400, 'node-tombstone requires operator: keylog1:<64 hex>.')
  }
  if (
    obj.targetKind !== 'repo' &&
    obj.targetKind !== 'vault' &&
    obj.targetKind !== 'venue' &&
    obj.targetKind !== 'package' &&
    obj.targetKind !== 'prompt'
  ) {
    throw new HttpError(400, 'node-tombstone targetKind must be "repo", "vault", "venue", "package", or "prompt".')
  }
  if (typeof obj.targetId !== 'string') {
    throw new HttpError(400, 'node-tombstone requires string targetId.')
  }
  validateTargetId(obj.targetKind, obj.targetId)
  if (obj.reason !== undefined && (typeof obj.reason !== 'string' || obj.reason.length > 240)) {
    throw new HttpError(400, 'node-tombstone reason must be a string <= 240 chars.')
  }
  if (typeof obj.issued !== 'string') {
    throw new HttpError(400, 'node-tombstone requires ISO-8601 issued timestamp.')
  }
  const issuedMs = Date.parse(obj.issued)
  if (!Number.isFinite(issuedMs) || issuedMs > now.getTime() + MAX_CLOCK_SKEW_MS) {
    throw new HttpError(400, 'node-tombstone issued timestamp is invalid or too far in the future.')
  }
  return {
    v: 1,
    kind: 'node-tombstone',
    sequence,
    previous: previous as string | null,
    nodeKey: obj.nodeKey,
    operator: obj.operator,
    targetKind: obj.targetKind,
    targetId: obj.targetId,
    ...(obj.reason !== undefined ? { reason: obj.reason } : {}),
    issued: obj.issued,
  }
}

/**
 * Verifies a hardware-signed operator tombstone (`xpscapes-node-tombstone@1`) with strict verify-before-parse
 * and monotonic sequence enforcement against the external `/keys` pin state (HG-10).
 */
export async function verifySignedNodeTombstone(
  raw: unknown,
  options: {
    expectedOperator: string
    expectedNodeKey: string
    previousTombstone: { readonly id: string; readonly sequence: number } | null
    verifyOperator: (person: string) => Promise<{ state: LogState } | null>
    now?: Date
  },
): Promise<{ id: string; record: NodeTombstoneRecord; statement: SignedNodeTombstone }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected signed tombstone { recordBytesBase64, signer }.')
  }
  const body = raw as Record<string, unknown>
  const recordBytesBase64 = typeof body.recordBytesBase64 === 'string' ? body.recordBytesBase64 : ''
  const recordBytes = decodeBase64Strict(recordBytesBase64, MAX_TOMBSTONE_RECORD_BYTES)
  const signerRaw = body.signer as Record<string, unknown> | undefined
  if (
    !signerRaw ||
    typeof signerRaw !== 'object' ||
    typeof signerRaw.key !== 'string' ||
    typeof signerRaw.keylog !== 'string' ||
    typeof signerRaw.signature !== 'string'
  ) {
    throw new HttpError(400, 'Signed tombstone requires signer { key, keylog, signature }.')
  }

  // Strict verify-before-parse against the pinned operator's hardware key log FIRST.
  let normalizedKey: string
  try {
    normalizedKey = keyLine(signerRaw.key)
  } catch {
    throw new HttpError(400, 'Invalid tombstone signer public key.')
  }
  const op = await options.verifyOperator(options.expectedOperator)
  if (!op) {
    throw new HttpError(403, `Pinned operator identity ${options.expectedOperator} is not registered on this node.`)
  }
  const id = await recordId('stmt1', recordBytes)
  const devCheck = signerAt(op.state, signerRaw.keylog, normalizedKey, id)
  if (devCheck.status !== 'valid') {
    throw new HttpError(403, `Tombstone signer rejected: ${devCheck.reason}`)
  }
  assertHumanHardwareDevice(op.state, signerRaw.keylog, normalizedKey)
  const sigCheck = await verifySignature(signerRaw.signature, recordBytes, {
    namespace: NODE_TOMBSTONE_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `node-tombstone signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const record = decodeNodeTombstoneRecord(recordBytes, options.now)
  if (record.operator !== options.expectedOperator) {
    throw new HttpError(403, `Tombstone operator ${record.operator} does not match pinned operator.`)
  }
  if (record.nodeKey !== options.expectedNodeKey) {
    throw new HttpError(
      403,
      `Tombstone nodeKey ${record.nodeKey} does not match this node (${options.expectedNodeKey}).`,
    )
  }
  if (options.previousTombstone) {
    if (
      record.sequence !== options.previousTombstone.sequence + 1 ||
      record.previous !== options.previousTombstone.id
    ) {
      throw new HttpError(
        409,
        `Tombstone sequence must advance monotonically to ${options.previousTombstone.sequence + 1} with previous ${options.previousTombstone.id}.`,
      )
    }
  } else if (record.sequence !== 0 || record.previous !== null) {
    throw new HttpError(409, 'First tombstone must have sequence 0 and previous: null.')
  }

  return {
    id,
    record,
    statement: {
      recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: signerRaw.keylog,
        signature: signerRaw.signature,
      },
    },
  }
}
