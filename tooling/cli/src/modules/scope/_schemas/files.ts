import {
  MAX_CHANGE_TEXT,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  SCOPE_LIMITS,
  compareUtf8,
  decodeGrant,
  decodeHead,
  decodeRevoke,
  encodeBootstrap,
  loadBootstrap,
  policyOrder,
  policyProblem,
  type HeadFile,
  type LoadedBootstrap,
  type PolicyContent,
  type ReleaseSignature,
  type RootBootstrap,
  type ScopeGrant,
  type ScopeRevoke,
} from '../../../deps.ts'
import { exactObject, fileFieldsText } from '../../identity/_repo/home.ts'
import { policyId } from '../../scape/_schemas/project.ts'
import { fromBase64, toBase64, utf8Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON } from '../../shared/_domain/shape.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'

/**
 * Exact-key JSON schemas for private scope files (`root.json`, `heads.json`, `records.json`),
 * scope record files (`releases/scope-<id>.json`), and delegate policy files (`--delegate`).
 *
 * Every text parser enforces its exact UTF-8 byte cap BEFORE calling `JSON.parse`.
 */

const MAX_ROOT_FILE = 4 * 1024 * 1024
const POLICY_OPTIONAL = [
  'version',
  'chain',
  'requiredSuites',
  'requireAttested',
  'requireSourceTree',
  'forbidGuardians',
  'headSigners',
] as const

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Parses JSON text after checking its exact UTF-8 byte cap. */
function parseBoundedJson(text: string, limit: number, path: string): unknown {
  if (utf8Bytes(text) > limit) throw new Failure(`The file ${path} is too large.`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Failure(`The file ${path} is not valid JSON.`)
  }
}

/** Validates exact keys of a `PolicyContent` object inside `root.json`. */
function checkRootPolicyKeys(value: unknown, path: string): PolicyContent {
  if (!isPlainObject(value)) throw new Failure(fileFieldsText(path))
  const required = ['owners', 'threshold']
  for (const key of required) if (!Object.hasOwn(value, key)) throw new Failure(fileFieldsText(path))
  const allowed = new Set<string>([...required, ...POLICY_OPTIONAL])
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Failure(fileFieldsText(path))
  if (value.headSigners !== undefined) {
    exactObject(value.headSigners, ['owners', 'threshold'], path)
  }
  return value as unknown as PolicyContent
}

export type ParsedRootFile = {
  bootstrap: RootBootstrap
  bytes: Uint8Array
  hex: string
  loaded: LoadedBootstrap
}

/**
 * Reads and validates a `root.json` (`RootBootstrap`) file from UTF-8 JSON text:
 * 1. UTF-8 byte limit BEFORE `JSON.parse`;
 * 2. Exact keys (`v`, `project`, `branch`, `first`, `logs`, plus exact keys on `first`, `headSigners`, and each log item);
 * 3. Canonical encoding (`encodeBootstrap`) and full signature verification (`loadBootstrap`).
 */
export async function parseRootJson(text: string, path: string): Promise<ParsedRootFile> {
  const raw = parseBoundedJson(text, MAX_ROOT_FILE, path)
  const top = exactObject(raw, ['v', 'project', 'branch', 'first', 'logs'], path)
  const first = checkRootPolicyKeys(top.first, path)
  if (!Array.isArray(top.logs)) throw new Failure(`The root file ${path} has an invalid logs field.`)
  const logs: { bytes: string; signatures: string[] }[] = []
  for (const item of top.logs as unknown[]) {
    const entry = exactObject(item, ['bytes', 'signatures'], path)
    if (typeof entry.bytes !== 'string' || !Array.isArray(entry.signatures)) {
      throw new Failure(`The root file ${path} has an invalid key log entry.`)
    }
    const sigs: string[] = []
    for (const sig of entry.signatures as unknown[]) {
      if (typeof sig !== 'string') throw new Failure(`The root file ${path} has an invalid signature.`)
      sigs.push(sig)
    }
    logs.push({ bytes: entry.bytes, signatures: sigs })
  }
  if (top.v !== 1 || typeof top.project !== 'string' || typeof top.branch !== 'string') {
    throw new Failure(`The root file ${path} is not valid.`)
  }
  const bootstrap: RootBootstrap = {
    v: 1,
    project: top.project,
    branch: top.branch,
    first,
    logs,
  }
  let bytes: Uint8Array
  let loaded: LoadedBootstrap
  try {
    bytes = encodeBootstrap(bootstrap)
    loaded = await loadBootstrap(bytes)
  } catch (error) {
    throw new Failure(`The root file ${path} is not valid: ${plain(reason(error))}`)
  }
  return {
    bootstrap,
    bytes,
    hex: Buffer.from(bytes).toString('hex'),
    loaded,
  }
}

/** Canonical JSON object for writing `root.json` (with signatures sorted ascending by UTF-8 bytes). */
export function rootToJsonObject(bootstrap: RootBootstrap): RootBootstrap {
  return {
    v: 1,
    project: bootstrap.project,
    branch: bootstrap.branch,
    first: {
      owners: [...bootstrap.first.owners],
      threshold: bootstrap.first.threshold,
      ...(bootstrap.first.requiredSuites === undefined ? {} : { requiredSuites: [...bootstrap.first.requiredSuites] }),
      ...(bootstrap.first.requireAttested === undefined ? {} : { requireAttested: bootstrap.first.requireAttested }),
      ...(bootstrap.first.requireSourceTree === undefined
        ? {}
        : { requireSourceTree: bootstrap.first.requireSourceTree }),
      ...(bootstrap.first.forbidGuardians === undefined ? {} : { forbidGuardians: bootstrap.first.forbidGuardians }),
      ...(bootstrap.first.headSigners === undefined
        ? {}
        : {
            headSigners: {
              owners: [...bootstrap.first.headSigners.owners],
              threshold: bootstrap.first.headSigners.threshold,
            },
          }),
    },
    logs: bootstrap.logs.map((item) => ({
      bytes: item.bytes,
      signatures: item.signatures.toSorted(compareUtf8),
    })),
  }
}

export type HeadFileJson = { bytes: string; signatures: ReleaseSignature[] }

/**
 * Reads `heads.json` (`{ heads: [<= 16 { bytes, signatures }] }`) with exact UTF-8 byte cap before `JSON.parse`
 * and exact key strictness on every object level.
 */
export function parseHeadsJson(text: string, path: string): HeadFile[] {
  const raw = parseBoundedJson(text, MAX_PROOF, path)
  const top = exactObject(raw, ['heads'], path)
  if (!Array.isArray(top.heads)) throw new Failure(`The file ${path} does not hold a list of heads.`)
  if (top.heads.length > SCOPE_LIMITS.headsPerRoot) {
    throw new Failure(`The file ${path} holds more than ${SCOPE_LIMITS.headsPerRoot} heads.`)
  }
  const out: HeadFile[] = []
  for (const item of top.heads as unknown[]) {
    const h = exactObject(item, ['bytes', 'signatures'], path)
    if (typeof h.bytes !== 'string' || !h.bytes.length || h.bytes.length > MAX_CHANGE_TEXT) {
      throw new Failure(`A head in ${path} has invalid bytes.`)
    }
    let bytes: Uint8Array
    try {
      bytes = fromBase64(h.bytes)
    } catch (error) {
      throw new Failure(`A head in ${path} cannot be read: ${reason(error)}`)
    }
    if (!Array.isArray(h.signatures) || h.signatures.length < 1 || h.signatures.length > SCOPE_LIMITS.headSignatures) {
      throw new Failure(`A head in ${path} has an invalid list of signatures.`)
    }
    const signatures: ReleaseSignature[] = []
    for (const sigItem of h.signatures as unknown[]) {
      const s = exactObject(sigItem, ['person', 'key', 'signature'], path)
      if (
        typeof s.person !== 'string' ||
        !PERSON.test(s.person) ||
        typeof s.key !== 'string' ||
        typeof s.signature !== 'string' ||
        s.signature.length > SCOPE_LIMITS.signatureChars
      ) {
        throw new Failure(`A head signature in ${path} is not valid.`)
      }
      signatures.push({ person: s.person, key: s.key, signature: s.signature })
    }
    const file: HeadFile = { bytes, signatures }
    try {
      decodeHead(file)
    } catch (error) {
      throw new Failure(`A head in ${path} is not valid: ${reason(error)}`)
    }
    out.push(file)
  }
  return out
}

/** Serializes `heads.json` object (`{ heads: [...] }`) and checks count and exact UTF-8 byte cap. */
export function headsToJsonObject(heads: readonly HeadFile[]): { heads: HeadFileJson[] } {
  if (heads.length > SCOPE_LIMITS.headsPerRoot) {
    throw new Failure(`Cannot store more than ${SCOPE_LIMITS.headsPerRoot} heads in heads.json.`)
  }
  return {
    heads: heads.map((h) => {
      decodeHead(h)
      return {
        bytes: toBase64(h.bytes),
        signatures: h.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
      }
    }),
  }
}

/**
 * Reads `records.json` (`{ records: [<= 192 base64] }`) with exact UTF-8 byte cap before `JSON.parse`
 * and exact key strictness.
 */
export function parseRecordsJson(text: string, path: string): Uint8Array[] {
  const raw = parseBoundedJson(text, MAX_PROOF, path)
  const top = exactObject(raw, ['records'], path)
  if (!Array.isArray(top.records)) throw new Failure(`The file ${path} does not hold a list of records.`)
  if (top.records.length > MAX_TRUST_CHANGES) {
    throw new Failure(`The file ${path} holds more than ${MAX_TRUST_CHANGES} records.`)
  }
  const out: Uint8Array[] = []
  for (const item of top.records as unknown[]) {
    if (typeof item !== 'string' || !item.length || item.length > MAX_CHANGE_TEXT) {
      throw new Failure(`A record in ${path} is not a valid base64 text.`)
    }
    try {
      out.push(fromBase64(item))
    } catch (error) {
      throw new Failure(`A record in ${path} cannot be read: ${reason(error)}`)
    }
  }
  return out
}

/** Serializes `records.json` object (`{ records: [...] }`) after checking record count and base64 length. */
export function recordsToJsonObject(records: readonly Uint8Array[]): { records: string[] } {
  if (records.length > MAX_TRUST_CHANGES) {
    throw new Failure(`Cannot store more than ${MAX_TRUST_CHANGES} records in records.json.`)
  }
  const encoded = records.map((raw) => {
    const b64 = toBase64(raw)
    if (!b64.length || b64.length > MAX_CHANGE_TEXT) {
      throw new Failure('A scope record exceeds the maximum record size.')
    }
    return b64
  })
  return { records: encoded }
}

/** Decodes a scope record (`scope-grant` or `scope-revoke`) from canonical bytes, or undefined for other records. */
export type DecodedScopeRecord =
  | { kind: 'grant'; record: ScopeGrant }
  | { kind: 'revoke'; record: ScopeRevoke }
  | { kind?: undefined }

export function decodeScopeBytes(bytes: Uint8Array): DecodedScopeRecord {
  try {
    return { kind: 'grant', record: decodeGrant(bytes) }
  } catch {
    // Not a grant: try a revoke.
  }
  try {
    return { kind: 'revoke', record: decodeRevoke(bytes) }
  } catch {
    return {}
  }
}

/**
 * Reads a delegate policy JSON file passed to `--delegate <policy.json>`.
 * Accepts a first-policy JSON object (with or without `id`).
 * Refuses `version`/`chain` (must be a first policy) and `headSigners`.
 */
export function parseDelegatePolicyJson(text: string, path: string): PolicyContent {
  const raw = parseBoundedJson(text, 256 * 1024, path)
  if (!isPlainObject(raw)) throw new Failure(`The delegate policy file ${path} is not a JSON object.`)
  if (Object.hasOwn(raw, 'version') || Object.hasOwn(raw, 'chain')) {
    throw new Failure(SCOPE_REFUSE.grantCurrentPolicy())
  }
  if (Object.hasOwn(raw, 'headSigners')) {
    throw new Failure('A delegate policy cannot name head signers.')
  }
  const allowed = new Set([
    'id',
    'owners',
    'threshold',
    'requiredSuites',
    'requireAttested',
    'requireSourceTree',
    'forbidGuardians',
  ])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Failure(fileFieldsText(path))
  }
  if (!Array.isArray(raw.owners) || !raw.owners.length) {
    throw new Failure(`The delegate policy file ${path} must list at least one owner.`)
  }
  const owners = policyOrder(
    (raw.owners as unknown[]).map((item) => {
      if (typeof item !== 'string' || !PERSON.test(item)) {
        throw new Failure(`An owner in ${path} is not a valid keylog1: ID.`)
      }
      return item
    }),
  )
  const content: PolicyContent = {
    owners,
    threshold: raw.threshold as number,
    ...(raw.requiredSuites === undefined
      ? {}
      : {
          requiredSuites: Array.isArray(raw.requiredSuites)
            ? policyOrder(raw.requiredSuites as string[])
            : (raw.requiredSuites as string[]),
        }),
    ...(raw.requireAttested === undefined ? {} : { requireAttested: raw.requireAttested as boolean }),
    ...(raw.requireSourceTree === undefined ? {} : { requireSourceTree: raw.requireSourceTree as boolean }),
    ...(raw.forbidGuardians === undefined ? {} : { forbidGuardians: raw.forbidGuardians as boolean }),
  }
  const problem = policyProblem(content)
  if (problem !== undefined) {
    throw new Failure(`The delegate policy in ${path} is not valid: ${problem}`)
  }
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id !== policyId(content)) {
      throw new Failure(`The delegate policy in ${path} has an ID that does not match its content.`)
    }
  }
  return content
}
