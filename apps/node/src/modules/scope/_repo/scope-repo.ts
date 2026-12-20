import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import { decodeHead, folderName, readerOf, roleOf, SCOPE_LIMITS } from '@xpscapes/protocol/scope'
import { ensureDir, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { decodeBase64Strict, encodeBase64, EXACT_UTF8, HttpError } from '../../../lib/http.ts'

const POLICY_ID_RE = /^policy1:[0-9a-f]{64}$/
const CORRUPT_STORE_MESSAGE = 'Cannot read the saved scope records for this root.'

const STORE_KEYS = ['v', 'rootChain', 'rootRecords', 'scopeRecords', 'delegateRecords', 'heads'] as const
const HEAD_KEYS = ['bytes', 'signatures'] as const
const SIG_KEYS = ['person', 'key', 'signature'] as const

export type WireHeadFile = {
  readonly bytes: string
  readonly signatures: readonly ReleaseSignature[]
}

export type StoredScopeStore = {
  readonly v: 1
  readonly rootChain: string
  readonly rootRecords: readonly string[]
  readonly scopeRecords: Record<string, readonly string[]>
  readonly delegateRecords: Record<string, readonly string[]>
  readonly heads: readonly WireHeadFile[]
}

export type ScopeBucketKey = {
  readonly rootProject: string
  readonly rootBranch: string
  readonly rootChain: string
  readonly rootVersion: number
  readonly project: string
  readonly branch: string
}

export type DelegateBucketKey = {
  readonly project: string
  readonly branch: string
  readonly delegateChain: string
}

export type ScopeEvidenceListing = {
  readonly rootRecords: readonly string[]
  readonly scopeRecords: readonly string[]
  readonly delegateRecords: readonly string[]
  readonly heads: readonly WireHeadFile[]
}

/** Deterministic bucket key for grants and revokes of one scope at one root version. */
export function scopeBucketKey(
  rootProject: string,
  rootBranch: string,
  rootChain: string,
  rootVersion: number,
  project: string,
  branch: string,
): string {
  return JSON.stringify([rootProject, rootBranch, rootChain, rootVersion, project, branch])
}

/** Deterministic bucket key for policy-rotation and resolve records of one delegate chain. */
export function delegateBucketKey(project: string, branch: string, delegateChain: string): string {
  return JSON.stringify([project, branch, delegateChain])
}

function broken(): never {
  throw new HttpError(500, CORRUPT_STORE_MESSAGE)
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
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

function isPolicyId(value: unknown): value is string {
  return typeof value === 'string' && POLICY_ID_RE.test(value)
}

function isValidRootVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= SCOPE_LIMITS.rootVersionMax
}

function assertRootChain(rootChain: string): string {
  if (!isPolicyId(rootChain)) {
    throw new HttpError(400, 'Invalid root chain ID.')
  }
  return rootChain
}

function assertScopeBucketKey(key: ScopeBucketKey): ScopeBucketKey {
  if (
    !isPlainObject(key) ||
    !isValidName(key.rootProject) ||
    readerOf(key.rootProject) !== 'plain' ||
    !isValidName(key.rootBranch) ||
    !isPolicyId(key.rootChain) ||
    !isValidRootVersion(key.rootVersion) ||
    typeof key.project !== 'string' ||
    roleOf(key.project) === null ||
    !isValidName(key.branch)
  ) {
    throw new HttpError(400, 'Invalid scope bucket key.')
  }
  return key
}

function assertDelegateBucketKey(key: DelegateBucketKey): DelegateBucketKey {
  if (
    !isPlainObject(key) ||
    typeof key.project !== 'string' ||
    roleOf(key.project) === null ||
    !isValidName(key.branch) ||
    !isPolicyId(key.delegateChain)
  ) {
    throw new HttpError(400, 'Invalid delegate bucket key.')
  }
  return key
}

function parseScopeBucketKey(rawKey: string): ScopeBucketKey | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawKey) as unknown
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== 6) return null
  const [rootProject, rootBranch, rootChain, rootVersion, project, branch] = parsed
  if (
    !isValidName(rootProject) ||
    readerOf(rootProject) !== 'plain' ||
    !isValidName(rootBranch) ||
    !isPolicyId(rootChain) ||
    !isValidRootVersion(rootVersion) ||
    typeof project !== 'string' ||
    roleOf(project) === null ||
    !isValidName(branch)
  ) {
    return null
  }
  if (scopeBucketKey(rootProject, rootBranch, rootChain, rootVersion, project, branch) !== rawKey) {
    return null
  }
  return { rootProject, rootBranch, rootChain, rootVersion, project, branch }
}

function parseDelegateBucketKey(rawKey: string): DelegateBucketKey | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawKey) as unknown
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null
  const [project, branch, delegateChain] = parsed
  if (typeof project !== 'string' || roleOf(project) === null || !isValidName(branch) || !isPolicyId(delegateChain)) {
    return null
  }
  if (delegateBucketKey(project, branch, delegateChain) !== rawKey) {
    return null
  }
  return { project, branch, delegateChain }
}

function decodeCanonicalBase64(input: unknown, maxDecodedBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string' || !input.length) {
    throw new HttpError(400, 'Expected a non-empty canonical base64 string.')
  }
  if (/\s/.test(input)) {
    throw new HttpError(400, 'Base64 payload must not contain whitespace.')
  }
  const bytes = decodeBase64Strict(input, maxDecodedBytes)
  if (bytes.byteLength === 0 || encodeBase64(bytes) !== input) {
    throw new HttpError(400, 'Base64 payload must be in canonical RFC 4648 form.')
  }
  return bytes
}

function assertCanonicalRecordBase64(recordBase64: unknown): string {
  decodeCanonicalBase64(recordBase64, SCOPE_LIMITS.recordBytes)
  return recordBase64 as string
}

function validateWireHead(raw: unknown, expectedRootChain: string): WireHeadFile {
  if (!hasExactKeys(raw, HEAD_KEYS)) {
    throw new HttpError(400, 'Head entry must have exact fields "bytes" and "signatures".')
  }
  const bytes = decodeCanonicalBase64(raw.bytes, SCOPE_LIMITS.recordBytes)
  if (!Array.isArray(raw.signatures)) {
    throw new HttpError(400, 'Head signatures must be an array.')
  }
  const signatures: ReleaseSignature[] = []
  for (const item of raw.signatures) {
    if (
      !hasExactKeys(item, SIG_KEYS) ||
      typeof item.person !== 'string' ||
      typeof item.key !== 'string' ||
      typeof item.signature !== 'string'
    ) {
      throw new HttpError(400, 'Each head signature must have exact string fields "person", "key", and "signature".')
    }
    signatures.push({ person: item.person, key: item.key, signature: item.signature })
  }
  let decoded
  try {
    decoded = decodeHead({ bytes, signatures })
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid scope head.')
  }
  if (decoded.root.chain !== expectedRootChain) {
    throw new HttpError(400, 'Head root chain does not match the target root store.')
  }
  return { bytes: raw.bytes as string, signatures }
}

function validateRecordList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > SCOPE_LIMITS.records) broken()
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    let record: string
    try {
      record = assertCanonicalRecordBase64(entry)
    } catch {
      broken()
    }
    if (seen.has(record)) broken()
    seen.add(record)
    out.push(record)
  }
  return out
}

function validateStoredStore(raw: unknown, rootChain: string): StoredScopeStore {
  if (!hasExactKeys(raw, STORE_KEYS)) broken()
  if (raw.v !== 1 || raw.rootChain !== rootChain) broken()

  const rootRecords = validateRecordList(raw.rootRecords)

  if (!isPlainObject(raw.scopeRecords)) broken()
  const scopeRecords: Record<string, readonly string[]> = {}
  for (const [key, list] of Object.entries(raw.scopeRecords)) {
    const parsedKey = parseScopeBucketKey(key)
    if (!parsedKey || parsedKey.rootChain !== rootChain) broken()
    scopeRecords[key] = validateRecordList(list)
  }

  if (!isPlainObject(raw.delegateRecords)) broken()
  const delegateRecords: Record<string, readonly string[]> = {}
  for (const [key, list] of Object.entries(raw.delegateRecords)) {
    if (!parseDelegateBucketKey(key)) broken()
    delegateRecords[key] = validateRecordList(list)
  }

  if (!Array.isArray(raw.heads) || raw.heads.length > SCOPE_LIMITS.headsPerRoot) broken()
  const heads: WireHeadFile[] = []
  for (const item of raw.heads) {
    try {
      heads.push(validateWireHead(item, rootChain))
    } catch {
      broken()
    }
  }

  return {
    v: 1,
    rootChain,
    rootRecords,
    scopeRecords,
    delegateRecords,
    heads,
  }
}

function emptyStore(rootChain: string): StoredScopeStore {
  return {
    v: 1,
    rootChain,
    rootRecords: [],
    scopeRecords: {},
    delegateRecords: {},
    heads: [],
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function cloneHead(head: WireHeadFile): WireHeadFile {
  return {
    bytes: head.bytes,
    signatures: head.signatures.map((sig) => ({ person: sig.person, key: sig.key, signature: sig.signature })),
  }
}

/**
 * Atomic per-root-chain persistence for Step 5 scope records and heads under `dataDir/meta/scope/<folderName(rootChain)>.json`.
 * Because this lives inside `meta/`, `createNodeBackup()` automatically snapshots and SHA-256 verifies it.
 */
export class ScopeRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'meta', 'scope')
    ensureDir(this.dir)
  }

  private pathFor(rootChain: string): string {
    const clean = assertRootChain(rootChain)
    return safeJoin(this.dir, `${folderName(clean)}.json`)
  }

  readRootStore(rootChain: string): StoredScopeStore {
    const clean = assertRootChain(rootChain)
    const filePath = this.pathFor(clean)
    let info
    try {
      info = lstatSync(filePath)
    } catch (error) {
      if (isEnoent(error)) return emptyStore(clean)
      broken()
    }
    if (!info.isFile()) broken()
    let raw: unknown
    try {
      raw = JSON.parse(EXACT_UTF8.decode(readFileSync(filePath))) as unknown
    } catch {
      broken()
    }
    return validateStoredStore(raw, clean)
  }

  addRootRecord(
    rootChain: string,
    recordBase64: string,
  ): { readonly added: boolean; readonly records: readonly string[] } {
    const clean = assertRootChain(rootChain)
    const record = assertCanonicalRecordBase64(recordBase64)
    const current = this.readRootStore(clean)
    if (current.rootRecords.includes(record)) {
      return { added: false, records: [...current.rootRecords] }
    }
    if (current.rootRecords.length >= SCOPE_LIMITS.records) {
      throw new HttpError(
        422,
        `Root chain already stores the maximum of ${SCOPE_LIMITS.records} root ownership records.`,
      )
    }
    const nextRecords = [...current.rootRecords, record]
    const updated: StoredScopeStore = {
      ...current,
      rootRecords: nextRecords,
    }
    writeJsonAtomic(this.pathFor(clean), updated)
    return { added: true, records: nextRecords }
  }

  addScopeRecord(
    key: ScopeBucketKey,
    recordBase64: string,
  ): { readonly added: boolean; readonly records: readonly string[] } {
    const cleanKey = assertScopeBucketKey(key)
    const record = assertCanonicalRecordBase64(recordBase64)
    const current = this.readRootStore(cleanKey.rootChain)
    const bucket = scopeBucketKey(
      cleanKey.rootProject,
      cleanKey.rootBranch,
      cleanKey.rootChain,
      cleanKey.rootVersion,
      cleanKey.project,
      cleanKey.branch,
    )
    const existing = current.scopeRecords[bucket] ?? []
    if (existing.includes(record)) {
      return { added: false, records: [...existing] }
    }
    if (existing.length >= SCOPE_LIMITS.records) {
      throw new HttpError(
        422,
        `Scope ${cleanKey.project} ${cleanKey.branch} at root version ${cleanKey.rootVersion} already stores the maximum of ${SCOPE_LIMITS.records} scope records.`,
      )
    }
    const nextRecords = [...existing, record]
    const updated: StoredScopeStore = {
      ...current,
      scopeRecords: {
        ...current.scopeRecords,
        [bucket]: nextRecords,
      },
    }
    writeJsonAtomic(this.pathFor(cleanKey.rootChain), updated)
    return { added: true, records: nextRecords }
  }

  addDelegateRecord(
    rootChain: string,
    key: DelegateBucketKey,
    recordBase64: string,
  ): { readonly added: boolean; readonly records: readonly string[] } {
    const cleanRoot = assertRootChain(rootChain)
    const cleanKey = assertDelegateBucketKey(key)
    const record = assertCanonicalRecordBase64(recordBase64)
    const current = this.readRootStore(cleanRoot)
    const bucket = delegateBucketKey(cleanKey.project, cleanKey.branch, cleanKey.delegateChain)
    const existing = current.delegateRecords[bucket] ?? []
    if (existing.includes(record)) {
      return { added: false, records: [...existing] }
    }
    if (existing.length >= SCOPE_LIMITS.records) {
      throw new HttpError(
        422,
        `Delegate chain ${cleanKey.delegateChain} for ${cleanKey.project} ${cleanKey.branch} already stores the maximum of ${SCOPE_LIMITS.records} delegate records.`,
      )
    }
    const nextRecords = [...existing, record]
    const updated: StoredScopeStore = {
      ...current,
      delegateRecords: {
        ...current.delegateRecords,
        [bucket]: nextRecords,
      },
    }
    writeJsonAtomic(this.pathFor(cleanRoot), updated)
    return { added: true, records: nextRecords }
  }

  replaceHeads(rootChain: string, heads: readonly WireHeadFile[]): readonly WireHeadFile[] {
    const clean = assertRootChain(rootChain)
    if (!Array.isArray(heads)) {
      throw new HttpError(400, 'Heads must be an array.')
    }
    if (heads.length > SCOPE_LIMITS.headsPerRoot) {
      throw new HttpError(422, `Root chain can store at most ${SCOPE_LIMITS.headsPerRoot} heads.`)
    }
    const validated: WireHeadFile[] = heads.map((head) => validateWireHead(head, clean))
    const current = this.readRootStore(clean)
    const updated: StoredScopeStore = {
      ...current,
      heads: validated,
    }
    writeJsonAtomic(this.pathFor(clean), updated)
    return validated.map(cloneHead)
  }

  listAllRecordsForScope(rootChain: string, project: string, branch: string): ScopeEvidenceListing {
    const clean = assertRootChain(rootChain)
    if (typeof project !== 'string' || roleOf(project) === null || !isValidName(branch)) {
      throw new HttpError(400, 'Invalid scope project or branch.')
    }
    const store = this.readRootStore(clean)

    const matchingScopeBuckets: { key: ScopeBucketKey; records: readonly string[] }[] = []
    for (const [rawKey, records] of Object.entries(store.scopeRecords)) {
      const parsed = parseScopeBucketKey(rawKey)
      if (!parsed) broken()
      if (parsed.project === project && parsed.branch === branch) {
        matchingScopeBuckets.push({ key: parsed, records })
      }
    }
    matchingScopeBuckets.sort(
      (a, b) =>
        a.key.rootVersion - b.key.rootVersion ||
        compareUtf8(a.key.rootProject, b.key.rootProject) ||
        compareUtf8(a.key.rootBranch, b.key.rootBranch),
    )
    const scopeRecords: string[] = []
    const seenScope = new Set<string>()
    for (const bucket of matchingScopeBuckets) {
      for (const record of bucket.records) {
        if (!seenScope.has(record)) {
          seenScope.add(record)
          scopeRecords.push(record)
        }
      }
    }

    const matchingDelegateBuckets: { key: DelegateBucketKey; records: readonly string[] }[] = []
    for (const [rawKey, records] of Object.entries(store.delegateRecords)) {
      const parsed = parseDelegateBucketKey(rawKey)
      if (!parsed) broken()
      if (parsed.project === project && parsed.branch === branch) {
        matchingDelegateBuckets.push({ key: parsed, records })
      }
    }
    matchingDelegateBuckets.sort((a, b) => compareUtf8(a.key.delegateChain, b.key.delegateChain))
    const delegateRecords: string[] = []
    const seenDelegate = new Set<string>()
    for (const bucket of matchingDelegateBuckets) {
      for (const record of bucket.records) {
        if (!seenDelegate.has(record)) {
          seenDelegate.add(record)
          delegateRecords.push(record)
        }
      }
    }

    return {
      rootRecords: [...store.rootRecords],
      scopeRecords,
      delegateRecords,
      heads: store.heads.map(cloneHead),
    }
  }

  /** Lists all distinct `(project, branch)` scope places stored under `rootChain`, sorted by project then branch. */
  listScopePlaces(rootChain: string): { readonly project: string; readonly branch: string }[] {
    const clean = assertRootChain(rootChain)
    const store = this.readRootStore(clean)
    const seen = new Map<string, { readonly project: string; readonly branch: string }>()
    for (const rawKey of Object.keys(store.scopeRecords)) {
      const parsed = parseScopeBucketKey(rawKey)
      if (!parsed) broken()
      const k = JSON.stringify([parsed.project, parsed.branch])
      if (!seen.has(k)) {
        seen.set(k, { project: parsed.project, branch: parsed.branch })
      }
    }
    for (const rawKey of Object.keys(store.delegateRecords)) {
      const parsed = parseDelegateBucketKey(rawKey)
      if (!parsed) broken()
      const k = JSON.stringify([parsed.project, parsed.branch])
      if (!seen.has(k)) {
        seen.set(k, { project: parsed.project, branch: parsed.branch })
      }
    }
    return [...seen.values()].toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch))
  }
}
