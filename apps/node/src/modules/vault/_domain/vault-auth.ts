import { decodeRecord } from '@xpscapes/protocol/record'
import { HttpError } from '../../../lib/http.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'

export const VAULT_PUT_NAMESPACE = 'xpscapes-vault-put@1'
export const VAULT_ID_RE = /^(cipher1|env1):([0-9a-f]{64})$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const MAX_BATCH_IDS = 128
const MAX_LEASE_MS = 60 * 60 * 1000

export type VaultPutRecord = {
  readonly v: 1
  readonly kind: 'vault-put'
  readonly node: string
  readonly owner: string
  readonly ids: readonly string[]
  readonly issued: string
  readonly expires: string
}

export function parseVaultId(id: string): { prefix: 'cipher1' | 'env1'; hex: string } {
  const match = VAULT_ID_RE.exec(id)
  if (!match) {
    throw new HttpError(400, 'Vault object ID must be formatted as cipher1:<64 hex> or env1:<64 hex>.')
  }
  return { prefix: match[1] as 'cipher1' | 'env1', hex: match[2]! }
}

export function decodeVaultPutRecord(
  bytes: Uint8Array,
  expectedOrigin: string,
  now: Date,
  maxClockSkewMs: number,
): VaultPutRecord {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid vault-put canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'vault-put record must be a canonical map.')
  }
  const r = raw as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'node', 'owner', 'ids', 'issued', 'expires']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new HttpError(400, 'vault-put record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'vault-put') {
    throw new HttpError(400, 'Expected v:1 and kind:"vault-put".')
  }
  if (typeof r.node !== 'string' || r.node !== expectedOrigin) {
    throw new HttpError(403, `vault-put record is bound to another node (expected ${expectedOrigin}).`)
  }
  if (typeof r.owner !== 'string' || !PERSON_ID_RE.test(r.owner)) {
    throw new HttpError(400, 'Invalid owner person ID in vault-put record.')
  }
  if (!Array.isArray(r.ids) || r.ids.length === 0 || r.ids.length > MAX_BATCH_IDS) {
    throw new HttpError(400, `vault-put ids must contain 1..${MAX_BATCH_IDS} cipher1:/env1: IDs.`)
  }
  const ids: string[] = []
  for (const item of r.ids) {
    if (typeof item !== 'string' || !VAULT_ID_RE.test(item)) {
      throw new HttpError(400, 'Every ID in vault-put.ids must match cipher1:<64 hex> or env1:<64 hex>.')
    }
    ids.push(item)
  }
  if (
    typeof r.issued !== 'string' ||
    !ISO_TIME_RE.test(r.issued) ||
    !Number.isFinite(Date.parse(r.issued)) ||
    typeof r.expires !== 'string' ||
    !ISO_TIME_RE.test(r.expires) ||
    !Number.isFinite(Date.parse(r.expires))
  ) {
    throw new HttpError(400, 'Invalid ISO-8601 issued/expires timestamps in vault-put record.')
  }
  const issuedMs = Date.parse(r.issued)
  const expiresMs = Date.parse(r.expires)
  const nowMs = now.getTime()
  if (expiresMs <= issuedMs || expiresMs - issuedMs > MAX_LEASE_MS) {
    throw new HttpError(400, 'vault-put expires must be after issued and at most 1 hour later.')
  }
  if (issuedMs > nowMs + maxClockSkewMs) {
    throw new HttpError(400, 'vault-put issued timestamp is in the future.')
  }
  if (nowMs >= expiresMs) {
    throw new HttpError(403, 'vault-put authorization record has expired.')
  }
  return {
    v: 1,
    kind: 'vault-put',
    node: r.node,
    owner: r.owner,
    ids,
    issued: r.issued,
    expires: r.expires,
  }
}
