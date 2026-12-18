import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import { NODE_KEY_RE } from '../../operator/_domain/node-identity.ts'

export const HOST_GRANT_NAMESPACE = 'xpscapes-host-grant@1'
export const MAX_HOST_GRANT_BYTES = 64 * 1024
export const MAX_GRANT_TTL_MS = 365 * 86_400_000
export const MAX_GRANT_QUOTA_BYTES = 1024 * 1024 * 1024 * 1024 // 1 TiB
export const MAX_GRANT_QUOTA_REPOS = 256

/**
 * Simulation-backed default quotas for Friend Hosting Grants (150-seed adversarial simulation):
 * 99.89%–99.94% 3-replica survival under churn/regional failure + 9.2× disk-bomber containment.
 */
export const HOST_GRANT_DEFAULTS = {
  maxBytes: 512 * 1024 * 1024, // 512 MiB (close-friend: 1024 MiB)
  closeFriendMaxBytes: 1024 * 1024 * 1024,
  maxRepos: 16, // close-friend: 24
  closeFriendMaxRepos: 24,
  ttlDays: 90,
  renewLeadDays: 30,
  readOnlyGraceDays: 14,
  friendMirrorIntervalSec: 6 * 3600,
} as const

const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/

export type HostGrantRecord = {
  readonly v: 1
  readonly kind: 'host-grant'
  readonly sequence: number
  readonly previous: string | null
  readonly hostOperator: string
  readonly hostNodeKey: string
  readonly guestPerson: string
  readonly maxBytes: number
  readonly maxRepos: number
  readonly allowPublic: boolean
  readonly allowVault: boolean
  readonly maxObjectBytes?: number
  readonly issued: string
  readonly expires: string
}

export type SignedHostGrant = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export type GrantStatus = 'active' | 'expired-grace' | 'expired' | 'revoked'

export function classifyGrantStatus(record: HostGrantRecord, now = new Date()): GrantStatus {
  if ((record.maxBytes === 0 && record.maxRepos === 0) || (!record.allowPublic && !record.allowVault)) {
    return 'revoked'
  }
  const nowMs = now.getTime()
  const expiresMs = Date.parse(record.expires)
  if (nowMs >= expiresMs) {
    const graceEndMs = expiresMs + HOST_GRANT_DEFAULTS.readOnlyGraceDays * 86_400_000
    return nowMs < graceEndMs ? 'expired-grace' : 'expired'
  }
  return 'active'
}

export function decodeHostGrantRecord(bytes: Uint8Array): HostGrantRecord {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid host-grant canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'host-grant record must be a canonical map.')
  }
  const r = raw as Record<string, unknown>
  const required = [
    'v',
    'kind',
    'sequence',
    'previous',
    'hostOperator',
    'hostNodeKey',
    'guestPerson',
    'maxBytes',
    'maxRepos',
    'allowPublic',
    'allowVault',
    'issued',
    'expires',
  ]
  const allowed = new Set([...required, 'maxObjectBytes'])
  for (const key of Object.keys(r)) {
    if (!allowed.has(key)) throw new HttpError(400, `Unexpected field in host-grant record: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(r, key)) throw new HttpError(400, `Missing required field in host-grant record: ${key}`)
  }
  if (r.v !== 1 || r.kind !== 'host-grant') {
    throw new HttpError(400, 'Expected v:1 and kind:"host-grant".')
  }
  if (typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence) || r.sequence < 0) {
    throw new HttpError(400, 'host-grant sequence must be a non-negative integer.')
  }
  if (r.sequence === 0) {
    if (r.previous !== null) {
      throw new HttpError(400, 'host-grant sequence 0 must have previous: null.')
    }
  } else if (typeof r.previous !== 'string' || !STMT_ID_RE.test(r.previous)) {
    throw new HttpError(400, 'host-grant sequence > 0 must reference previous stmt1:<64 hex>.')
  }
  if (typeof r.hostOperator !== 'string' || !PERSON_ID_RE.test(r.hostOperator)) {
    throw new HttpError(400, 'Invalid hostOperator person ID in host-grant record.')
  }
  if (typeof r.hostNodeKey !== 'string' || !NODE_KEY_RE.test(r.hostNodeKey)) {
    throw new HttpError(400, 'Invalid hostNodeKey in host-grant record.')
  }
  if (typeof r.guestPerson !== 'string' || !PERSON_ID_RE.test(r.guestPerson)) {
    throw new HttpError(400, 'Invalid guestPerson ID in host-grant record.')
  }
  if (
    typeof r.maxBytes !== 'number' ||
    !Number.isSafeInteger(r.maxBytes) ||
    r.maxBytes < 0 ||
    r.maxBytes > MAX_GRANT_QUOTA_BYTES
  ) {
    throw new HttpError(400, 'host-grant maxBytes must be an integer between 0 and 1 TiB.')
  }
  if (
    typeof r.maxRepos !== 'number' ||
    !Number.isSafeInteger(r.maxRepos) ||
    r.maxRepos < 0 ||
    r.maxRepos > MAX_GRANT_QUOTA_REPOS
  ) {
    throw new HttpError(400, 'host-grant maxRepos must be an integer between 0 and 256.')
  }
  if (typeof r.allowPublic !== 'boolean' || typeof r.allowVault !== 'boolean') {
    throw new HttpError(400, 'host-grant allowPublic and allowVault must be booleans.')
  }
  let maxObjectBytes: number | undefined
  if (r.maxObjectBytes !== undefined) {
    if (
      typeof r.maxObjectBytes !== 'number' ||
      !Number.isSafeInteger(r.maxObjectBytes) ||
      r.maxObjectBytes < 1 ||
      r.maxObjectBytes > MAX_GRANT_QUOTA_BYTES
    ) {
      throw new HttpError(400, 'host-grant maxObjectBytes must be a positive integer up to 1 TiB.')
    }
    maxObjectBytes = r.maxObjectBytes
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new HttpError(400, 'Invalid ISO-8601 issued timestamp in host-grant record.')
  }
  if (typeof r.expires !== 'string' || !ISO_TIME_RE.test(r.expires) || !Number.isFinite(Date.parse(r.expires))) {
    throw new HttpError(400, 'Invalid ISO-8601 expires timestamp in host-grant record.')
  }
  const issuedMs = Date.parse(r.issued)
  const expiresMs = Date.parse(r.expires)
  if (expiresMs <= issuedMs || expiresMs - issuedMs > MAX_GRANT_TTL_MS) {
    throw new HttpError(400, 'host-grant validity span must be positive and at most 365 days.')
  }

  return {
    v: 1,
    kind: 'host-grant',
    sequence: r.sequence,
    previous: r.previous,
    hostOperator: r.hostOperator,
    hostNodeKey: r.hostNodeKey,
    guestPerson: r.guestPerson,
    maxBytes: r.maxBytes,
    maxRepos: r.maxRepos,
    allowPublic: r.allowPublic,
    allowVault: r.allowVault,
    ...(maxObjectBytes !== undefined ? { maxObjectBytes } : {}),
    issued: r.issued,
    expires: r.expires,
  }
}

export function parseRawSignedHostGrant(raw: unknown): {
  recordBytes: Uint8Array
  recordBytesBase64: string
  signer: { key: string; keylog: string; signature: string }
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected JSON object with recordBytesBase64 and signer.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.recordBytesBase64.length) {
    throw new HttpError(400, 'Missing recordBytesBase64 in host-grant statement.')
  }
  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, MAX_HOST_GRANT_BYTES)
  const signer = obj.signer as Record<string, unknown> | undefined
  if (
    !signer ||
    typeof signer !== 'object' ||
    typeof signer.key !== 'string' ||
    typeof signer.keylog !== 'string' ||
    typeof signer.signature !== 'string'
  ) {
    throw new HttpError(400, 'Missing signer { key, keylog, signature } in host-grant statement.')
  }
  return {
    recordBytes,
    recordBytesBase64: obj.recordBytesBase64,
    signer: { key: signer.key, keylog: signer.keylog, signature: signer.signature },
  }
}

/**
 * Cryptographically verifies an operator-hardware-signed `xpscapes-host-grant@1` statement
 * and checks strict monotonic sequence chaining per `(hostNodeKey, guestPerson)`.
 */
export async function verifySignedHostGrant(
  raw: unknown,
  options: {
    expectedOperator: string
    expectedNodeKey: string
    previousGrant?: { readonly id: string; readonly sequence: number } | null
    verifyOperator: (person: string) => Promise<{ state: LogState } | null>
  },
): Promise<{ id: string; record: HostGrantRecord; statement: SignedHostGrant }> {
  const parsed = parseRawSignedHostGrant(raw)
  const record = decodeHostGrantRecord(parsed.recordBytes)
  if (record.hostNodeKey !== options.expectedNodeKey) {
    throw new HttpError(403, `host-grant is bound to another nodeKey (expected ${options.expectedNodeKey}).`)
  }
  if (record.hostOperator !== options.expectedOperator) {
    throw new HttpError(
      403,
      `host-grant must be signed by this node's registered operator (${options.expectedOperator}).`,
    )
  }

  const verifiedOp = await options.verifyOperator(record.hostOperator)
  if (!verifiedOp) {
    throw new HttpError(403, 'Node operator identity is not registered on this node.')
  }
  let normalizedKey: string
  try {
    normalizedKey = keyLine(parsed.signer.key)
  } catch {
    throw new HttpError(400, 'Invalid signer public key format in host-grant.')
  }
  const stmtId = await recordId('stmt1', parsed.recordBytes)
  const deviceCheck = signerAt(verifiedOp.state, parsed.signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Host grant signer rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(verifiedOp.state, parsed.signer.keylog, normalizedKey)
  const sigCheck = await verifySignature(parsed.signer.signature, parsed.recordBytes, {
    namespace: HOST_GRANT_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `host-grant signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  // Strict monotonic sequence chaining (blocks replaying an older generous grant after revocation or reduction).
  if (options.previousGrant) {
    if (record.sequence !== options.previousGrant.sequence + 1 || record.previous !== options.previousGrant.id) {
      throw new HttpError(
        409,
        `host-grant sequence conflict: expected sequence ${options.previousGrant.sequence + 1} with previous ${options.previousGrant.id}.`,
      )
    }
  } else if (record.sequence !== 0 || record.previous !== null) {
    throw new HttpError(409, 'First host-grant for a guest must have sequence 0 and previous: null.')
  }

  return {
    id: stmtId,
    record,
    statement: {
      recordBytesBase64: parsed.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: parsed.signer.keylog,
        signature: parsed.signer.signature,
      },
    },
  }
}
