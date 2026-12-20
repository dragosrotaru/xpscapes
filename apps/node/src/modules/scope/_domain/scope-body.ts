import type { Signed } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import { decodeResolve, decodeRotation, type PolicyResolve, type PolicyRotation } from '@xpscapes/protocol/rotation'
import {
  decodeGrant,
  decodeHead,
  decodeRevoke,
  readerOf,
  roleOf,
  SCOPE_LIMITS,
  type HeadFile,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from '@xpscapes/protocol/scope'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { decodeBase64Strict, encodeBase64, HttpError } from '../../../lib/http.ts'
import { parseWireLog, type WireSignedEntry } from '../../identities/_domain/identity.ts'
import type { WireHeadFile } from '../_repo/scope-repo.ts'

const POLICY_ID_RE = /^policy1:[0-9a-f]{64}$/

export const MAX_SCOPE_RECORD_BASE64_CHARS = 87_384
export const MAX_SCOPE_POST_LOGS = SCOPE_LIMITS.rootLogs
export const MAX_HEAD_POST_LOGS = MAX_TRUST_LOGS
export const MAX_HEAD_POST_RECORDS = SCOPE_LIMITS.postRecords

const SCOPE_POST_KEYS = ['record', 'logs'] as const
const HEAD_POST_KEYS = ['head', 'records', 'logs'] as const
const HEAD_FILE_KEYS = ['bytes', 'signatures'] as const
const SIG_KEYS = ['person', 'key', 'signature'] as const
const QUERY_KEYS = ['rootProject', 'rootBranch', 'chain', 'project', 'branch'] as const

export type DecodedScopeOrOwnerRecord =
  | { readonly kind: 'scope-grant'; readonly record: ScopeGrant }
  | { readonly kind: 'scope-revoke'; readonly record: ScopeRevoke }
  | { readonly kind: 'policy-rotate'; readonly record: PolicyRotation }
  | { readonly kind: 'policy-resolve'; readonly record: PolicyResolve }

export type ParsedScopeRecordItem = {
  readonly recordBase64: string
  readonly recordBytes: Uint8Array<ArrayBuffer>
  readonly decoded: DecodedScopeOrOwnerRecord
}

export type ParsedOfferedLog = {
  readonly wire: readonly WireSignedEntry[]
  readonly signed: readonly Signed[]
}

export type ParsedScopePostBody = ParsedScopeRecordItem & {
  readonly offeredLogs: readonly ParsedOfferedLog[]
}

export type ParsedHeadPostBody = {
  readonly wireHead: WireHeadFile
  readonly headFile: HeadFile
  readonly head: ScopeHead
  readonly records: readonly ParsedScopeRecordItem[]
  readonly offeredLogs: readonly ParsedOfferedLog[]
}

export type ParsedScopeQuery = {
  readonly root: RootRef
  readonly project: string
  readonly branch: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  const own = Object.keys(value)
  return own.length === names.length && names.every((name) => Object.hasOwn(value, name))
}

function isValidName(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 512) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

export function decodeCanonicalRecordBase64(
  input: unknown,
  label = 'record',
): {
  readonly base64: string
  readonly bytes: Uint8Array<ArrayBuffer>
} {
  if (typeof input !== 'string' || !input.length || input.length > MAX_SCOPE_RECORD_BASE64_CHARS) {
    throw new HttpError(
      400,
      `Field "${label}" must be a non-empty base64 string of at most ${MAX_SCOPE_RECORD_BASE64_CHARS} characters.`,
    )
  }
  if (/\s/.test(input)) {
    throw new HttpError(400, `Field "${label}" must not contain whitespace.`)
  }
  const bytes = decodeBase64Strict(input, SCOPE_LIMITS.recordBytes)
  if (bytes.byteLength === 0 || encodeBase64(bytes) !== input) {
    throw new HttpError(400, `Field "${label}" must use canonical base64 encoding.`)
  }
  return { base64: input, bytes }
}

export function decodeAnyScopeOrOwnerRecord(bytes: Uint8Array): DecodedScopeOrOwnerRecord {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid canonical record bytes.')
  }
  if (!isPlainObject(raw) || typeof raw.kind !== 'string') {
    throw new HttpError(400, 'Record must be a canonical map with a valid kind.')
  }
  try {
    switch (raw.kind) {
      case 'scope-grant':
        return { kind: 'scope-grant', record: decodeGrant(bytes) }
      case 'scope-revoke':
        return { kind: 'scope-revoke', record: decodeRevoke(bytes) }
      case 'policy-rotate':
        return { kind: 'policy-rotate', record: decodeRotation(bytes) }
      case 'policy-resolve':
        return { kind: 'policy-resolve', record: decodeResolve(bytes) }
      default:
        throw new HttpError(
          400,
          'Unsupported record kind. Expected scope-grant, scope-revoke, policy-rotate, or policy-resolve.',
        )
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid scope record form.')
  }
}

export function parseScopeRecordItem(rawBase64: unknown, label = 'record'): ParsedScopeRecordItem {
  const { base64, bytes } = decodeCanonicalRecordBase64(rawBase64, label)
  const decoded = decodeAnyScopeOrOwnerRecord(bytes)
  return { recordBase64: base64, recordBytes: bytes, decoded }
}

/**
 * Validates `POST /api/v1/scope` body with exact fields `{ record, logs }`.
 */
export function parseScopePostBody(body: unknown): ParsedScopePostBody {
  if (!hasExactKeys(body, SCOPE_POST_KEYS)) {
    throw new HttpError(400, 'Request body must contain exact fields "record" and "logs".')
  }
  const item = parseScopeRecordItem(body.record, 'record')
  if (!Array.isArray(body.logs) || body.logs.length > MAX_SCOPE_POST_LOGS) {
    throw new HttpError(400, `Field "logs" must be an array of at most ${MAX_SCOPE_POST_LOGS} key logs.`)
  }
  const offeredLogs = body.logs.map((raw) => parseWireLog(raw))
  return { ...item, offeredLogs }
}

/**
 * Validates `POST /api/v1/scope/heads` body with exact fields `{ head: { bytes, signatures }, records, logs }`.
 */
export function parseScopeHeadPostBody(body: unknown): ParsedHeadPostBody {
  if (!hasExactKeys(body, HEAD_POST_KEYS)) {
    throw new HttpError(400, 'Request body must contain exact fields "head", "records", and "logs".')
  }
  const rawHead = body.head
  if (!hasExactKeys(rawHead, HEAD_FILE_KEYS)) {
    throw new HttpError(400, 'Field "head" must contain exact fields "bytes" and "signatures".')
  }
  const { base64: headBase64, bytes: headBytes } = decodeCanonicalRecordBase64(rawHead.bytes, 'head.bytes')
  if (
    !Array.isArray(rawHead.signatures) ||
    rawHead.signatures.length < 1 ||
    rawHead.signatures.length > SCOPE_LIMITS.headSignatures
  ) {
    throw new HttpError(
      400,
      `Field "head.signatures" must contain 1 to ${SCOPE_LIMITS.headSignatures} signature items.`,
    )
  }
  const signatures: ReleaseSignature[] = []
  for (const sig of rawHead.signatures) {
    if (
      !hasExactKeys(sig, SIG_KEYS) ||
      typeof sig.person !== 'string' ||
      typeof sig.key !== 'string' ||
      typeof sig.signature !== 'string'
    ) {
      throw new HttpError(400, 'Each head signature must have exact string fields "person", "key", and "signature".')
    }
    signatures.push({ person: sig.person, key: sig.key, signature: sig.signature })
  }
  const headFile: HeadFile = { bytes: headBytes, signatures }
  let head: ScopeHead
  try {
    head = decodeHead(headFile)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid scope head form.')
  }

  if (!Array.isArray(body.records) || body.records.length > MAX_HEAD_POST_RECORDS) {
    throw new HttpError(400, `Field "records" must be an array of at most ${MAX_HEAD_POST_RECORDS} records.`)
  }
  const records = body.records.map((entry, idx) => parseScopeRecordItem(entry, `records[${idx}]`))

  if (!Array.isArray(body.logs) || body.logs.length > MAX_HEAD_POST_LOGS) {
    throw new HttpError(400, `Field "logs" must be an array of at most ${MAX_HEAD_POST_LOGS} key logs.`)
  }
  const offeredLogs = body.logs.map((raw) => parseWireLog(raw))

  return {
    wireHead: { bytes: headBase64, signatures },
    headFile,
    head,
    records,
    offeredLogs,
  }
}

/**
 * Validates `GET /api/v1/scope` query parameters via `URLSearchParams`:
 * `rootProject`, `rootBranch`, `chain`, `project`, and `branch`.
 */
export function parseScopeQuery(params: URLSearchParams): ParsedScopeQuery {
  const seen = new Set<string>()
  for (const key of params.keys()) {
    if (!QUERY_KEYS.includes(key as (typeof QUERY_KEYS)[number])) {
      throw new HttpError(400, `Unknown query parameter "${key}".`)
    }
    if (seen.has(key)) {
      throw new HttpError(400, `Duplicate query parameter "${key}".`)
    }
    seen.add(key)
  }
  const rootProject = params.get('rootProject')
  const rootBranch = params.get('rootBranch')
  const chain = params.get('chain')
  const project = params.get('project')
  const branch = params.get('branch')
  if (!rootProject || !rootBranch || !chain || !project || !branch) {
    throw new HttpError(
      400,
      'Query parameters "rootProject", "rootBranch", "chain", "project", and "branch" are all required.',
    )
  }
  if (!isValidName(rootProject) || readerOf(rootProject) !== 'plain') {
    throw new HttpError(400, 'Query parameter "rootProject" must be a valid non-role project name.')
  }
  if (!isValidName(rootBranch)) {
    throw new HttpError(400, 'Query parameter "rootBranch" must be a valid branch name.')
  }
  if (!POLICY_ID_RE.test(chain)) {
    throw new HttpError(400, 'Query parameter "chain" must be a valid policy1 ID.')
  }
  if (roleOf(project) === null) {
    throw new HttpError(400, 'Query parameter "project" must be a valid software: or registry: role project.')
  }
  if (!isValidName(branch)) {
    throw new HttpError(400, 'Query parameter "branch" must be a valid branch name.')
  }
  return {
    root: { project: rootProject, branch: rootBranch, chain },
    project,
    branch,
  }
}
