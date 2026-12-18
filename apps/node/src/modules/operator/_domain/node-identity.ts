import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'
import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord, recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { normalizeNodeOrigin } from '../../../lib/config.ts'
import { decodeBase64Strict, encodeBase64, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'

export const NODE_KEY_PREFIX = 'nodekey1:'
export const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
export const NODE_OPERATOR_NAMESPACE = 'xpscapes-node-operator@1'
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const ALLOWED_ROLES = new Set(['git', 'releases', 'expressions', 'vault', 'mirror'])

export type NodeKeyMaterial = {
  readonly nodeKey: string
  readonly publicKeySpkiBase64: string
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
}

export type NodeChallengeResponse = {
  readonly nodeKey: string
  readonly publicKeySpkiBase64: string
  readonly recordBytesBase64: string
  readonly signatureBase64: string
}

export type NodeOperatorRecord = {
  readonly v: 1
  readonly kind: 'node-operator'
  readonly nodeKey: string
  readonly originHint: string
  readonly operator: string
  readonly roles: readonly string[]
  readonly region: string
  readonly since: string
  readonly expires: string
}

export type SignedNodeOperatorStatement = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export function deriveNodeKeyId(publicKeySpki: Uint8Array): string {
  const hash = createHash('sha256').update('xpscapes:nodekey1\0', 'utf8').update(publicKeySpki).digest('hex')
  return `${NODE_KEY_PREFIX}${hash}`
}

export function generateNodeKeyPair(): { privateKeyPem: string; material: NodeKeyMaterial } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }))
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return {
    privateKeyPem,
    material: {
      nodeKey: deriveNodeKeyId(spki),
      publicKeySpkiBase64: encodeBase64(spki),
      privateKey,
      publicKey,
    },
  }
}

export function loadNodeKeyFromPem(privateKeyPem: string): NodeKeyMaterial {
  const privateKey = createPrivateKey({ key: privateKeyPem, format: 'pem' })
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Node key must be Ed25519 (found ${privateKey.asymmetricKeyType ?? 'unknown'}).`)
  }
  const publicKey = createPublicKey(privateKey)
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }))
  return {
    nodeKey: deriveNodeKeyId(spki),
    publicKeySpkiBase64: encodeBase64(spki),
    privateKey,
    publicKey,
  }
}

/** Signs a fresh client challenge nonce proving live possession of `material.privateKey` for `nodeKey`. */
export function signNodeChallenge(
  material: NodeKeyMaterial,
  options: { nonce: string; origin: string; now?: Date },
): NodeChallengeResponse {
  if (typeof options.nonce !== 'string' || !NONCE_RE.test(options.nonce)) {
    throw new HttpError(400, 'Challenge nonce must be 16 to 128 URL-safe characters ([A-Za-z0-9_-]).')
  }
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'node-challenge',
    nodeKey: material.nodeKey,
    origin: options.origin,
    nonce: options.nonce,
    issued: (options.now ?? new Date()).toISOString(),
  })
  const sig = sign(null, Buffer.from(recordBytes), material.privateKey)
  return {
    nodeKey: material.nodeKey,
    publicKeySpkiBase64: material.publicKeySpkiBase64,
    recordBytesBase64: encodeBase64(recordBytes),
    signatureBase64: encodeBase64(new Uint8Array(sig)),
  }
}

/** Verifies a node's fresh challenge signature against an expected `nodeKey` (e.g. from the Node Registry). */
export function verifyNodeChallengeResponse(
  response: NodeChallengeResponse,
  options: {
    expectedNodeKey: string
    expectedNonce: string
    expectedOrigin?: string
    now?: Date
    maxSkewMs?: number
  },
): { nodeKey: string; origin: string; issued: string } {
  const spki = decodeBase64Strict(response.publicKeySpkiBase64, 256)
  const derived = deriveNodeKeyId(spki)
  if (derived !== response.nodeKey || derived !== options.expectedNodeKey) {
    throw new Error('Node challenge public key does not match expected nodeKey.')
  }
  const recordBytes = decodeBase64Strict(response.recordBytesBase64, 16 * 1024)
  const sigBytes = decodeBase64Strict(response.signatureBase64, 256)
  const pubKey = createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' })
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Node challenge key must be Ed25519.')
  }
  if (!verify(null, Buffer.from(recordBytes), pubKey, Buffer.from(sigBytes))) {
    throw new Error('Node challenge Ed25519 signature verification failed.')
  }
  const parsed = decodeRecord(recordBytes)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed node challenge record.')
  }
  const r = parsed as Record<string, unknown>
  const keys = ['v', 'kind', 'nodeKey', 'origin', 'nonce', 'issued']
  if (Object.keys(r).length !== keys.length || !keys.every((k) => Object.hasOwn(r, k))) {
    throw new Error('Node challenge record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'node-challenge') {
    throw new Error('Unexpected node challenge version or kind.')
  }
  if (r.nodeKey !== options.expectedNodeKey) {
    throw new Error('Node challenge nodeKey mismatch.')
  }
  if (r.nonce !== options.expectedNonce) {
    throw new Error('Node challenge nonce mismatch (possible replay).')
  }
  if (typeof r.origin !== 'string' || !r.origin.length) {
    throw new Error('Missing origin in node challenge record.')
  }
  if (options.expectedOrigin && r.origin !== options.expectedOrigin) {
    throw new Error(`Node challenge origin mismatch: expected ${options.expectedOrigin}, got ${r.origin}.`)
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new Error('Invalid issued timestamp in node challenge record.')
  }
  const skew = options.maxSkewMs ?? 5 * 60 * 1000
  const now = options.now ?? new Date()
  if (Math.abs(now.getTime() - Date.parse(r.issued)) > skew) {
    throw new Error('Node challenge timestamp is outside accepted clock skew.')
  }
  return { nodeKey: r.nodeKey as string, origin: r.origin, issued: r.issued }
}

/**
 * Cryptographically verifies an operator's hardware-signed `xpscapes-node-operator@1` statement
 * binding `nodeKey` to `originHint` under `operatorState`.
 */
export async function verifyNodeOperatorStatement(
  raw: unknown,
  options: {
    expectedNodeKey?: string
    verifyOperator: (person: string) => Promise<{ state: LogState } | null>
    now?: Date
  },
): Promise<{ record: NodeOperatorRecord; statement: SignedNodeOperatorStatement }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected operator statement object with recordBytesBase64 and signer.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new HttpError(400, 'Malformed node-operator statement payload.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new HttpError(400, 'Malformed signer in node-operator statement.')
  }

  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, 32 * 1024)
  let parsed: unknown
  try {
    parsed = decodeRecord(recordBytes)
  } catch {
    throw new HttpError(400, 'Malformed node-operator canonical record.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'node-operator record must be a canonical map.')
  }
  const r = parsed as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'nodeKey', 'originHint', 'operator', 'roles', 'region', 'since', 'expires']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new HttpError(400, 'node-operator record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'node-operator') {
    throw new HttpError(400, 'Expected v:1 and kind:"node-operator".')
  }
  if (typeof r.nodeKey !== 'string' || !NODE_KEY_RE.test(r.nodeKey)) {
    throw new HttpError(400, 'Invalid nodeKey in node-operator record.')
  }
  if (options.expectedNodeKey && r.nodeKey !== options.expectedNodeKey) {
    throw new HttpError(400, `node-operator statement nodeKey does not match this node (${options.expectedNodeKey}).`)
  }
  if (typeof r.originHint !== 'string') {
    throw new HttpError(400, 'Missing originHint in node-operator record.')
  }
  let normalizedHint: string
  try {
    normalizedHint = normalizeNodeOrigin(r.originHint)
  } catch {
    throw new HttpError(400, 'Invalid originHint in node-operator record.')
  }
  if (typeof r.operator !== 'string' || !PERSON_ID_RE.test(r.operator)) {
    throw new HttpError(400, 'Invalid operator person ID in node-operator record.')
  }
  if (!Array.isArray(r.roles) || r.roles.length === 0 || r.roles.length > 8) {
    throw new HttpError(400, 'roles must be a non-empty array of valid node roles.')
  }
  const roles: string[] = []
  for (const role of r.roles) {
    if (typeof role !== 'string' || !ALLOWED_ROLES.has(role)) {
      throw new HttpError(400, `Unknown node role: ${String(role)}`)
    }
    roles.push(role)
  }
  if (new Set(roles).size !== roles.length) {
    throw new HttpError(400, 'Duplicate role in node-operator record.')
  }
  if (typeof r.region !== 'string' || !r.region.trim() || r.region.length > 64) {
    throw new HttpError(400, 'region must be a short non-empty string.')
  }
  if (
    typeof r.since !== 'string' ||
    !ISO_TIME_RE.test(r.since) ||
    !Number.isFinite(Date.parse(r.since)) ||
    typeof r.expires !== 'string' ||
    !ISO_TIME_RE.test(r.expires) ||
    !Number.isFinite(Date.parse(r.expires))
  ) {
    throw new HttpError(400, 'Invalid ISO-8601 since or expires timestamp in node-operator record.')
  }
  const now = options.now ?? new Date()
  if (Date.parse(r.expires) <= Date.parse(r.since)) {
    throw new HttpError(400, 'node-operator expires must be strictly after since.')
  }
  if (Date.parse(r.expires) <= now.getTime()) {
    throw new HttpError(400, 'node-operator statement is expired.')
  }

  const operatorVerified = await options.verifyOperator(r.operator)
  if (!operatorVerified) {
    throw new HttpError(403, 'Operator identity key log is not registered on this node.')
  }
  let normalizedKey: string
  try {
    normalizedKey = keyLine(signer.key)
  } catch {
    throw new HttpError(400, 'Invalid signer public key in node-operator statement.')
  }
  const stmtId = await recordId('stmt1', recordBytes)
  const deviceCheck = signerAt(operatorVerified.state, signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Operator signer device rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(operatorVerified.state, signer.keylog, normalizedKey)

  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: NODE_OPERATOR_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `node-operator signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  return {
    record: {
      v: 1,
      kind: 'node-operator',
      nodeKey: r.nodeKey,
      originHint: normalizedHint,
      operator: r.operator,
      roles,
      region: r.region,
      since: r.since,
      expires: r.expires,
    },
    statement: {
      recordBytesBase64: obj.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: signer.keylog,
        signature: signer.signature,
      },
    },
  }
}
