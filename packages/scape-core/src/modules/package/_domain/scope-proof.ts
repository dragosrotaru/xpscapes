/**
 * Opening a release of a role project (`software:<name>` or `registry:<name>`): the one inner function
 * `openScoped`, its plain-data form `checkScoped`, the evidence file (`readEvidence`, `evidenceToJson`), merging
 * an offer (`mergeOffer`), the trust from the root file alone (`trustFromRoot`), and the guard of the official
 * registry (`officialRegistryTrust`).
 *
 * The guide: docs/packages/protocol/scope.md, "Open a release of a role project".
 *
 * All functions here are pure: no clock, no I/O. A time comes in as an argument.
 */
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import {
  anchorItems,
  MAX_LOG_ENTRIES,
  mergeLogs,
  verifyLog,
  type LogState,
  type OfferedLog,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import {
  decodeRelease,
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import {
  decodeResolve,
  decodeRotation,
  followPolicy,
  MAX_RECORDS,
  type Need as StepNeed,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from '@xpscapes/protocol/rotation'
import {
  countedSigners,
  decodeBootstrapHex,
  decodeGrant,
  decodeRevoke,
  followScope,
  headLive,
  holderOf,
  loadBootstrap,
  loadBootstrapHex,
  noRoleText,
  noRootText,
  offerLimitText,
  poolHeads,
  reachesThreshold,
  readerOf,
  roleNameText,
  roleOf,
  ROOT_BOOTSTRAP,
  SCOPE_LIMITS,
  takeOfferedHeads,
  topHeadSigners,
  verifyScoped,
  type Expected,
  type HeadFile,
  type LoadedBootstrap,
  type RootBootstrap,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeCode,
  type ScopeGrant,
  type ScopeRevoke,
  type ScopeWalk,
} from '@xpscapes/protocol/scope'
import { readIdeas } from './ideas.ts'
import { unpack } from './package.ts'
import {
  bindOpened,
  bytes,
  cleanSource,
  EXACT_UTF8,
  fields,
  fromBase64,
  isObject,
  keptChainsFromBytes,
  keptIds,
  laterLimits,
  list,
  LOG_BASE64,
  MAX_CHANGE_TEXT,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  POLICY,
  PROOF_BASE64,
  read,
  readSignature,
  removedKey,
  signed,
  toBase64,
  TRUST_ROOT_POLICY,
  trustFromJson,
  trustToJson,
  utf8ByteLength,
  type BoundMerged,
  type LaterRelease,
  type OpenedRelease,
  type Trust,
  type TrustFile,
} from './proof-trust.ts'

// ------------------------------------------------------------------ exact texts

/** The evidence file exceeds the 2 MiB UTF-8 byte limit (checked before JSON parsing). */
export const EVIDENCE_TOO_LARGE = 'The evidence file is larger than 2 MiB.'
/** The evidence file is not valid JSON. */
export const EVIDENCE_NOT_JSON = 'The evidence file is not valid JSON.'
/** The evidence file does not match its exact 9-key form. */
export const EVIDENCE_FORM =
  'The evidence file must have the fields v, kind, root, project, branch, records, heads, logs and later.'
/** The evidence file names another root than the pinned root. */
export const evidenceRootText = (root: RootRef) =>
  `The evidence file is for the root ${root.project} ${root.branch} ${root.chain}, not for the root that you pinned.`

/** A scoped check or acceptance requires the current time as a Date argument. */
export const SCOPE_NOW_REQUIRED = 'Checking a release of a role project requires the current time (now).'
/** A role project was given a trust file with no root. */
export const TRUST_NO_ROOT = 'The trust file names no root for this role project.'
/** The trust file names another root than the pinned root. */
export const trustRootText = (actual: RootRef, expected: RootRef) =>
  `The trust file is for the root ${actual.project} ${actual.branch} ${actual.chain}, not for the pinned root ` +
  `${expected.project} ${expected.branch} ${expected.chain}.`
/** The trust file holds another first policy than the first policy of the pinned root. */
export const trustPolicyText = (actual: string, expected: string) =>
  `The trust file holds the first policy ${actual}, not the first policy ${expected} of the pinned root.`

/** The official node registry project and branch. */
export const OFFICIAL_REGISTRY_PROJECT = 'registry:xpscapes'
export const OFFICIAL_REGISTRY_BRANCH = 'main'

/** A saved trust file for the official registry could not be read and was ignored. */
export const officialRegistryIgnoredText = (reason: string) =>
  `The saved trust file for ${OFFICIAL_REGISTRY_PROJECT} ${OFFICIAL_REGISTRY_BRANCH} was ignored: ${reason}`
/** A saved trust file for the official registry named another place and was ignored. */
export const officialRegistryPlaceText = (project: string, branch: string) =>
  `The saved trust file is for ${project} ${branch}, not for ${OFFICIAL_REGISTRY_PROJECT} ${OFFICIAL_REGISTRY_BRANCH}. It was ignored.`
/** A saved trust file for the official registry named no root and was ignored. */
export const officialRegistryNoRootText = () =>
  `The saved trust file for ${OFFICIAL_REGISTRY_PROJECT} ${OFFICIAL_REGISTRY_BRANCH} names no root. It was ignored.`
/** A saved trust file for the official registry named another root and was ignored. */
export const officialRegistryRootText = (actual: RootRef, expected: RootRef) =>
  `The saved trust file for ${OFFICIAL_REGISTRY_PROJECT} ${OFFICIAL_REGISTRY_BRANCH} is for the root ` +
  `${actual.project} ${actual.branch} ${actual.chain}, not for the pinned root ${expected.project} ` +
  `${expected.branch} ${expected.chain}. It was ignored.`
/** A saved trust file for the official registry held another first policy and was ignored. */
export const officialRegistryPolicyText = (actual: string, expected: string) =>
  `The saved trust file for ${OFFICIAL_REGISTRY_PROJECT} ${OFFICIAL_REGISTRY_BRANCH} holds the first policy ` +
  `${actual}, not the first policy ${expected} of the pinned root. It was ignored.`

// ------------------------------------------------------------------ types

/** One release proof in decoded form: the record bytes and its signature items. */
export interface ScopeProof {
  bytes: Uint8Array
  signatures: readonly ReleaseSignature[]
}

/** A decoded portable evidence file (`xpscapes-scope-evidence`). */
export interface ScopeEvidence {
  v: 1
  kind: 'xpscapes-scope-evidence'
  root: RootRef
  project: string
  branch: string
  records: Uint8Array[]
  heads: HeadFile[]
  logs: Signed[][]
  later: ScopeProof[]
}

/** What a reader holds in memory for one scope before or after merging an offer. */
export interface ScopeHeld {
  project: string
  branch: string
  records: readonly Uint8Array[]
  heads: readonly HeadFile[]
  logs: readonly (readonly Signed[])[]
  follow: readonly string[]
  later: readonly Uint8Array[]
  checkpoint: ScopeCheckpoint | null
}

/** Offered material from a node, a fetch, or an evidence file. */
export interface Offer {
  /** Human-readable source name for the offer limit refusal text. Defaults to `'the offer'`. */
  source?: string
  /** Optional raw UTF-8 text or bytes of the offer: size-checked (<= 2 MiB) first, before any work. */
  raw?: string | Uint8Array
  records?: readonly (Uint8Array | string)[]
  heads?: readonly HeadFile[]
  logs?: readonly (readonly Signed[])[]
  later?: readonly (Uint8Array | ScopeProof | string)[]
}

/** Options of `openScoped` and `checkScoped`. */
export interface OpenScopedOptions {
  /** The current time of the reader. Required: domain code never reads a clock. */
  now: Date
  /** Proof JSON texts of other releases of this scope, in any order (at most 1,025). */
  later?: readonly string[]
  /** Optional JSON text of one evidence file to merge as a single offer before the walk. */
  evidence?: string
  /**
   * Hex text of the canonical root bootstrap record bytes, or null for no root. Defaults to `ROOT_BOOTSTRAP`.
   */
  bootstrap?: string | null
  /** Optional expected manifest digest (`sha256:...`). */
  pin?: string
  /** Optional expected fields forwarded to `verifyScoped`. */
  expected?: Expected
}

/** Result of `openScoped`. Never throws for a verification answer. */
export interface OpenScopedResult {
  check: ScopeCheck
  opened?: OpenedRelease
  evidence?: { refused: string | null }
}

/** Result of `officialRegistryTrust`. */
export interface OfficialRegistryTrustResult {
  trust: string
  ignored: string | null
}

// ------------------------------------------------------------------ small helpers

const EVIDENCE_KEYS = ['v', 'kind', 'root', 'project', 'branch', 'records', 'heads', 'logs', 'later']

const sameRoot = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/** The name rule of a release: 1 to 512 UTF-16 code units with no control character. */
function isName(input: unknown): input is string {
  if (typeof input !== 'string' || !input.length || input.length > 512) return false
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

function validNow(now: unknown): asserts now is Date {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error(SCOPE_NOW_REQUIRED)
}

const invalidCheck = (code: ScopeCode, reason: string): ScopeCheck => ({ status: 'invalid', code, reason })

function base64Record(input: unknown): Uint8Array | undefined {
  if (typeof input !== 'string' || !input.length || input.length > MAX_CHANGE_TEXT) return undefined
  try {
    return fromBase64(input, 'bad')
  } catch {
    return undefined
  }
}

function decodeScopeRecord(raw: Uint8Array): ScopeGrant | ScopeRevoke | undefined {
  try {
    return decodeGrant(raw)
  } catch {
    // Not a grant: try a revoke.
  }
  try {
    return decodeRevoke(raw)
  } catch {
    return undefined
  }
}

function decodeOwnerRecord(raw: Uint8Array): PolicyRotation | PolicyResolve | undefined {
  try {
    return decodeRotation(raw)
  } catch {
    // Not a change: try a resolve.
  }
  try {
    return decodeResolve(raw)
  } catch {
    return undefined
  }
}

function validReleaseOf(raw: Uint8Array, project: string, branch: string): boolean {
  if (raw.byteLength > MAX_RELEASE_BYTES) return false
  try {
    const r = decodeRelease(raw)
    return r.project === project && r.branch === branch
  } catch {
    return false
  }
}

/** Measures the raw byte weight of an in-memory Offer object against the 2 MiB cap. */
function offerByteWeight(offer: Offer): number {
  const limit = SCOPE_LIMITS.evidenceBytes
  let total = 0
  const add = (n: number) => {
    total += n
    return total > limit
  }
  if (offer.records) {
    for (const item of offer.records) {
      if (item instanceof Uint8Array) {
        if (add(item.byteLength)) return total
      } else if (typeof item === 'string') {
        if (add(utf8ByteLength(item, limit))) return total
      }
    }
  }
  if (offer.heads) {
    for (const head of offer.heads) {
      if (head?.bytes instanceof Uint8Array && add(head.bytes.byteLength)) return total
      if (Array.isArray(head?.signatures)) {
        for (const s of head.signatures) {
          if (typeof s?.person === 'string' && add(utf8ByteLength(s.person, limit))) return total
          if (typeof s?.key === 'string' && add(utf8ByteLength(s.key, limit))) return total
          if (typeof s?.signature === 'string' && add(utf8ByteLength(s.signature, limit))) return total
        }
      }
    }
  }
  if (offer.logs) {
    for (const log of offer.logs) {
      if (!Array.isArray(log)) continue
      for (const entry of log) {
        if (entry?.bytes instanceof Uint8Array && add(entry.bytes.byteLength)) return total
        if (Array.isArray(entry?.signatures)) {
          for (const sig of entry.signatures)
            if (typeof sig === 'string' && add(utf8ByteLength(sig, limit))) return total
        }
      }
    }
  }
  if (offer.later) {
    for (const item of offer.later) {
      if (item instanceof Uint8Array) {
        if (add(item.byteLength)) return total
      } else if (typeof item === 'string') {
        if (add(utf8ByteLength(item, limit))) return total
      } else if (isObject(item)) {
        if (item.bytes instanceof Uint8Array && add(item.bytes.byteLength)) return total
        if (Array.isArray(item.signatures)) {
          for (const s of item.signatures as readonly unknown[]) {
            if (!isObject(s)) continue
            if (typeof s.person === 'string' && add(utf8ByteLength(s.person, limit))) return total
            if (typeof s.key === 'string' && add(utf8ByteLength(s.key, limit))) return total
            if (typeof s.signature === 'string' && add(utf8ByteLength(s.signature, limit))) return total
          }
        }
      }
    }
  }
  return total
}

// ------------------------------------------------------------------ the evidence file

/**
 * Reads a portable scope evidence file from JSON text.
 *
 * Checks in this order:
 * 1. UTF-8 byte length is at most 2 MiB, BEFORE `JSON.parse` (`EVIDENCE_TOO_LARGE`);
 * 2. valid JSON (`EVIDENCE_NOT_JSON`);
 * 3. exact 9-key form (`v`, `kind`, `root`, `project`, `branch`, `records`, `heads`, `logs`, `later`) and item
 *    forms (`EVIDENCE_FORM`);
 * 4. when `expectedRoot` is given, `root` matches it (`evidenceRootText`).
 *
 * Count limits after dropping junk of another root are enforced by `mergeOffer`.
 */
export function readEvidence(text: string, expectedRoot?: RootRef): ScopeEvidence {
  if (typeof text !== 'string') throw new Error(EVIDENCE_FORM)
  if (utf8ByteLength(text, SCOPE_LIMITS.evidenceBytes) > SCOPE_LIMITS.evidenceBytes) throw new Error(EVIDENCE_TOO_LARGE)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(EVIDENCE_NOT_JSON)
  }
  let top: Record<string, unknown>
  try {
    top = fields(raw, EVIDENCE_KEYS)
  } catch {
    throw new Error(EVIDENCE_FORM)
  }
  if (top.v !== 1 || top.kind !== 'xpscapes-scope-evidence') throw new Error(EVIDENCE_FORM)
  let root: RootRef
  try {
    const r = fields(top.root, ['project', 'branch', 'chain'])
    if (
      !isName(r.project) ||
      readerOf(r.project) !== 'plain' ||
      !isName(r.branch) ||
      typeof r.chain !== 'string' ||
      !POLICY.test(r.chain)
    )
      throw new Error('root')
    root = { project: r.project, branch: r.branch, chain: r.chain }
  } catch {
    throw new Error(EVIDENCE_FORM)
  }
  if (typeof top.project !== 'string' || roleOf(top.project) === null || !isName(top.branch))
    throw new Error(EVIDENCE_FORM)
  if (!Array.isArray(top.records) || !Array.isArray(top.heads) || !Array.isArray(top.logs) || !Array.isArray(top.later))
    throw new Error(EVIDENCE_FORM)

  const records: Uint8Array[] = []
  for (const item of top.records as readonly unknown[]) {
    const decoded = base64Record(item)
    if (decoded === undefined) throw new Error(EVIDENCE_FORM)
    records.push(decoded)
  }

  const heads: HeadFile[] = []
  for (const item of top.heads as readonly unknown[]) {
    try {
      const h = fields(item, ['bytes', 'signatures'])
      const headBytes = base64Record(h.bytes)
      if (headBytes === undefined) throw new Error('bytes')
      const sigs = list(h.signatures, SCOPE_LIMITS.headSignatures).map(readSignature)
      if (!sigs.length) throw new Error('empty')
      heads.push({ bytes: headBytes, signatures: sigs })
    } catch {
      throw new Error(EVIDENCE_FORM)
    }
  }

  const logs: Signed[][] = []
  for (const item of top.logs as readonly unknown[]) {
    if (!Array.isArray(item) || !item.length || item.length > MAX_LOG_ENTRIES) throw new Error(EVIDENCE_FORM)
    try {
      logs.push(item.map((entry) => signed(entry, LOG_BASE64)))
    } catch {
      throw new Error(EVIDENCE_FORM)
    }
  }

  const later: ScopeProof[] = []
  for (const item of top.later as readonly unknown[]) {
    try {
      const p = fields(item, ['bytes', 'signatures'])
      const relBytes = bytes(p.bytes, PROOF_BASE64)
      const sigs = list(p.signatures, MAX_RELEASE_SIGNATURES).map(readSignature)
      later.push({ bytes: relBytes, signatures: sigs })
    } catch {
      throw new Error(EVIDENCE_FORM)
    }
  }

  if (expectedRoot !== undefined && !sameRoot(root, expectedRoot)) throw new Error(evidenceRootText(root))

  return {
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root,
    project: top.project,
    branch: top.branch,
    records,
    heads,
    logs,
    later,
  }
}

/**
 * Serializes a portable scope evidence object into canonical JSON text and checks its form and 2 MiB UTF-8 byte
 * cap with `readEvidence`.
 */
export function evidenceToJson(evidence: ScopeEvidence): string {
  const json = {
    v: evidence.v,
    kind: evidence.kind,
    root: { project: evidence.root.project, branch: evidence.root.branch, chain: evidence.root.chain },
    project: evidence.project,
    branch: evidence.branch,
    records: evidence.records.map(toBase64),
    heads: evidence.heads.map((head) => ({
      bytes: toBase64(head.bytes),
      signatures: head.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
    })),
    logs: evidence.logs.map((log) =>
      log.map((entry) => ({ bytes: toBase64(entry.bytes), signatures: [...entry.signatures] })),
    ),
    later: evidence.later.map((proof) => ({
      bytes: toBase64(proof.bytes),
      signatures: proof.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
    })),
  }
  const text = JSON.stringify(json)
  readEvidence(text)
  return text
}

// ------------------------------------------------------------------ merge an offer

type Classified = {
  raw: Uint8Array
  kind: 'root' | 'scope' | 'delegate'
  record: ScopeGrant | ScopeRevoke | PolicyRotation | PolicyResolve
}

/**
 * Merges ONE offer (a node answer, a fetch, or an evidence file) into the reader's held scope material.
 *
 * Order:
 * 1. Check the 2 MiB UTF-8 byte limit BEFORE any parsing or decoding;
 * 2. Drop offered items that do not belong to this root as junk BEFORE counting:
 *    - a scope record (`scope-grant` / `scope-revoke`) of another root or another scope;
 *    - a change of owners or resolve that is neither of the root place and chain nor of the place of the scope;
 *    - a head that is not a head of this root in exact form;
 * 3. Enforce the offer limits: records <= 256, heads <= 16, logs <= 64, later <= 1,025. Over any limit the WHOLE
 *    offer is refused with `offerLimitText(source)` and `held` is returned unchanged;
 * 4. Merge logs (`mergeLogs`, never dropping a held log or entry), records in the four priority groups (root
 *    records, scope records anchored by a root owner, delegate records anchored by a delegate owner, then the
 *    rest), heads through `takeOfferedHeads` while preserving every held head, and later releases up to 1,025.
 *
 * It never removes any held item and never moves `checkpoint`.
 */
export async function mergeOffer(
  held: ScopeHeld,
  offer: Offer | string | Uint8Array,
  pin: LoadedBootstrap['pin'],
  now: Date,
): Promise<{ merged: ScopeHeld; refused: string | null }> {
  validNow(now)
  const root: RootRef = { project: pin.project, branch: pin.branch, chain: pin.first.id }
  const refuse = (reason: string) => ({ merged: held, refused: reason })

  let resolved: Offer
  if (offer instanceof Uint8Array) {
    if (offer.byteLength > SCOPE_LIMITS.evidenceBytes) return refuse(offerLimitText('the offer'))
    let text: string
    try {
      text = EXACT_UTF8.decode(offer)
    } catch {
      return refuse(EVIDENCE_NOT_JSON)
    }
    try {
      const parsed = readEvidence(text, root)
      resolved = {
        source: 'the offer',
        records: parsed.records,
        heads: parsed.heads,
        logs: parsed.logs,
        later: parsed.later,
      }
    } catch (error) {
      return refuse(error instanceof Error ? error.message : EVIDENCE_FORM)
    }
  } else if (typeof offer === 'string') {
    if (utf8ByteLength(offer, SCOPE_LIMITS.evidenceBytes) > SCOPE_LIMITS.evidenceBytes)
      return refuse(offerLimitText('the offer'))
    try {
      const parsed = readEvidence(offer, root)
      resolved = {
        source: 'the offer',
        records: parsed.records,
        heads: parsed.heads,
        logs: parsed.logs,
        later: parsed.later,
      }
    } catch (error) {
      return refuse(error instanceof Error ? error.message : EVIDENCE_FORM)
    }
  } else {
    if (!isObject(offer)) return refuse(EVIDENCE_FORM)
    const source = cleanSource(typeof offer.source === 'string' && offer.source.length ? offer.source : 'the offer')
    if (offer.raw !== undefined) {
      const rawSize =
        offer.raw instanceof Uint8Array
          ? offer.raw.byteLength
          : typeof offer.raw === 'string'
            ? utf8ByteLength(offer.raw, SCOPE_LIMITS.evidenceBytes)
            : SCOPE_LIMITS.evidenceBytes + 1
      if (rawSize > SCOPE_LIMITS.evidenceBytes) return refuse(offerLimitText(source))
    }
    if (offerByteWeight(offer) > SCOPE_LIMITS.evidenceBytes) return refuse(offerLimitText(source))
    resolved = { ...offer, source }
  }

  const source = cleanSource(
    typeof resolved.source === 'string' && resolved.source.length ? resolved.source : 'the offer',
  )
  const rawRecords = resolved.records ?? []
  const rawHeads = resolved.heads ?? []
  const rawLogs = resolved.logs ?? []
  const rawLater = resolved.later ?? []
  if (!Array.isArray(rawRecords) || !Array.isArray(rawHeads) || !Array.isArray(rawLogs) || !Array.isArray(rawLater))
    return refuse(EVIDENCE_FORM)

  // Drop junk (items not belonging to this root) BEFORE counting limits.
  const validRecords: Classified[] = []
  for (const item of rawRecords) {
    const raw = item instanceof Uint8Array ? item : base64Record(item)
    if (raw === undefined) continue
    const scoped = decodeScopeRecord(raw)
    if (scoped !== undefined) {
      if (sameRoot(scoped.root, root) && scoped.project === held.project && scoped.branch === held.branch)
        validRecords.push({ raw, kind: 'scope', record: scoped })
      continue
    }
    const owned = decodeOwnerRecord(raw)
    if (owned !== undefined) {
      if (owned.project === root.project && owned.branch === root.branch && owned.chain === root.chain)
        validRecords.push({ raw, kind: 'root', record: owned })
      else if (owned.project === held.project && owned.branch === held.branch)
        validRecords.push({ raw, kind: 'delegate', record: owned })
    }
  }
  if (validRecords.length > SCOPE_LIMITS.postRecords) return refuse(offerLimitText(source))

  const validHeads: HeadFile[] = []
  for (const file of rawHeads) {
    if (file && (await poolHeads([file], root)).length > 0) validHeads.push(file)
  }
  if (validHeads.length > SCOPE_LIMITS.headsOffered) return refuse(offerLimitText(source))

  if (rawLogs.length > MAX_TRUST_LOGS) return refuse(offerLimitText(source))
  if (rawLater.length > SCOPE_LIMITS.held) return refuse(offerLimitText(source))

  // All limits passed: merge without removing any held item or moving checkpoint.
  // 1. Key logs.
  const heldKeylogs = new Map<string, LogState>()
  const heldLogEntries = new Map<string, readonly Signed[]>()
  const heldOrder: string[] = []
  for (const entries of held.logs) {
    const checked = await verifyLog(entries)
    if (checked.status !== 'valid') continue
    const prev = heldKeylogs.get(checked.state.person)
    if (prev !== undefined && prev.entries.length >= checked.state.entries.length) continue
    if (prev === undefined) heldOrder.push(checked.state.person)
    heldKeylogs.set(checked.state.person, checked.state)
    heldLogEntries.set(checked.state.person, entries)
  }
  const offeredCopies: { state: LogState; entries: readonly Signed[] }[] = []
  const offeredStates: OfferedLog[] = []
  for (const entries of rawLogs) {
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_LOG_ENTRIES) continue
    try {
      const checked = await verifyLog(entries)
      if (checked.status !== 'valid') continue
      offeredCopies.push({ state: checked.state, entries })
      offeredStates.push({ state: checked.state, source })
    } catch {
      // Invalid log copy is ignored.
    }
  }
  const logMerged = mergeLogs(heldKeylogs, offeredStates)
  const signedOf = (state: LogState): readonly Signed[] => {
    const n = state.entries.length
    const copy = offeredCopies.find((c) => c.state.person === state.person && c.state.entries[n - 1]?.id === state.head)
    return copy ? copy.entries.slice(0, n) : heldLogEntries.get(state.person)!
  }

  // Compute anchors over all verified logs first, then close rootOwners/headOwners/delegateOwners ONLY across
  // anchored records so unanchored fake rotations cannot hijack log or record priority.
  const anchoredBy = new Map<string, Set<string>>()
  for (const state of logMerged.logs.values()) {
    for (const item of anchorItems(state)) {
      const set = anchoredBy.get(item.id) ?? new Set<string>()
      set.add(state.person)
      anchoredBy.set(item.id, set)
    }
  }
  const anchoredByAny = (id: string, group: ReadonlySet<string>) => {
    const by = anchoredBy.get(id)
    if (!by) return false
    for (const person of by) if (group.has(person)) return true
    return false
  }

  const heldRecordIds = new Set<string>()
  const inspectable: { id: string; raw: Uint8Array }[] = []
  for (const raw of held.records) {
    const id = await recordId('stmt1', raw)
    heldRecordIds.add(id)
    inspectable.push({ id, raw })
  }
  const fresh = new Map<string, Classified>()
  for (const item of validRecords) {
    const id = await recordId('stmt1', item.raw)
    if (!heldRecordIds.has(id) && !fresh.has(id)) {
      fresh.set(id, item)
      inspectable.push({ id, raw: item.raw })
    }
  }

  const rootOwners = new Set<string>(pin.first.owners)
  const headOwners = new Set<string>(pin.first.headSigners?.owners ?? [])
  const delegateOwners = new Set<string>()
  const decodedAll = inspectable.map(({ id, raw }) => ({
    id,
    scoped: decodeScopeRecord(raw),
    owned: decodeOwnerRecord(raw),
  }))
  const closed = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const item of decodedAll) {
      if (closed.has(item.id)) continue
      if (
        item.scoped?.kind === 'scope-grant' &&
        sameRoot(item.scoped.root, root) &&
        item.scoped.project === held.project &&
        item.scoped.branch === held.branch &&
        anchoredByAny(item.id, rootOwners)
      ) {
        closed.add(item.id)
        for (const owner of item.scoped.delegate.owners) {
          if (!delegateOwners.has(owner)) {
            delegateOwners.add(owner)
            grew = true
          }
        }
        for (const owner of item.scoped.rotation?.allowedOwners ?? []) {
          if (!delegateOwners.has(owner)) {
            delegateOwners.add(owner)
            grew = true
          }
        }
      } else if (item.owned?.kind === 'policy-rotate') {
        if (
          item.owned.project === root.project &&
          item.owned.branch === root.branch &&
          item.owned.chain === root.chain &&
          anchoredByAny(item.id, rootOwners)
        ) {
          closed.add(item.id)
          for (const owner of item.owned.next.owners) {
            if (!rootOwners.has(owner)) {
              rootOwners.add(owner)
              grew = true
            }
          }
          for (const owner of item.owned.next.headSigners?.owners ?? []) {
            if (!headOwners.has(owner)) {
              headOwners.add(owner)
              grew = true
            }
          }
        } else if (
          item.owned.project === held.project &&
          item.owned.branch === held.branch &&
          anchoredByAny(item.id, delegateOwners)
        ) {
          closed.add(item.id)
          for (const owner of item.owned.next.owners) {
            if (!delegateOwners.has(owner)) {
              delegateOwners.add(owner)
              grew = true
            }
          }
        }
      }
    }
  }

  const mergedKeylogs = new Map<string, LogState>()
  const mergedLogs: (readonly Signed[])[] = []
  for (const person of heldOrder) {
    const state = logMerged.logs.get(person) ?? heldKeylogs.get(person)!
    mergedKeylogs.set(person, state)
    mergedLogs.push(state.head === heldKeylogs.get(person)!.head ? heldLogEntries.get(person)! : signedOf(state))
  }
  const newPersons = [...logMerged.logs.keys()].filter((p) => !heldKeylogs.has(p)).toSorted(compareUtf8)
  const pathPriority = (p: string) => (rootOwners.has(p) || headOwners.has(p) ? 0 : delegateOwners.has(p) ? 1 : 2)
  const orderedNewPersons = newPersons.toSorted((a, b) => pathPriority(a) - pathPriority(b) || compareUtf8(a, b))
  for (const person of orderedNewPersons) {
    if (mergedKeylogs.size >= MAX_TRUST_LOGS) break
    const state = logMerged.logs.get(person)!
    mergedKeylogs.set(person, state)
    mergedLogs.push(signedOf(state))
  }

  // 2. Records in priority order: anchored root records, root-anchored scope records, delegate-anchored delegate
  //    records, unanchored root records, then the rest. Held records are never removed.
  const mergedAnchoredBy = new Map<string, Set<string>>()
  for (const state of mergedKeylogs.values()) {
    for (const item of anchorItems(state)) {
      const set = mergedAnchoredBy.get(item.id) ?? new Set<string>()
      set.add(state.person)
      mergedAnchoredBy.set(item.id, set)
    }
  }
  const mergedAnchoredByAny = (id: string, group: ReadonlySet<string>) => {
    const by = mergedAnchoredBy.get(id)
    if (!by) return false
    for (const person of by) if (group.has(person)) return true
    return false
  }
  const group1: string[] = []
  const group2: string[] = []
  const group3: string[] = []
  const group4Root: string[] = []
  const group4: string[] = []
  for (const id of [...fresh.keys()].toSorted(compareUtf8)) {
    const item = fresh.get(id)!
    if (item.kind === 'root' && mergedAnchoredByAny(id, rootOwners)) group1.push(id)
    else if (item.kind === 'scope' && mergedAnchoredByAny(id, rootOwners)) group2.push(id)
    else if (item.kind === 'delegate' && mergedAnchoredByAny(id, delegateOwners)) group3.push(id)
    else if (item.kind === 'root') group4Root.push(id)
    else group4.push(id)
  }
  const mergedRecords: Uint8Array[] = [...held.records]
  for (const id of [...group1, ...group2, ...group3, ...group4Root, ...group4]) {
    if (mergedRecords.length >= MAX_RECORDS) break
    mergedRecords.push(fresh.get(id)!.raw)
  }

  // 3. Heads through `takeOfferedHeads` (at most 2 per signer set and 16 per root).
  const holder = await holderOf({ pin, records: mergedRecords, logs: mergedKeylogs, follow: held.follow }, [
    { project: held.project, branch: held.branch },
  ])
  let mergedHeads: HeadFile[]
  if (!holder.rootSteps.length || validHeads.length === 0) {
    // A holder whose own root walk is not valid keeps its held heads unchanged and takes no new head.
    // An offer with no valid heads of this root never removes held heads.
    mergedHeads = [...held.heads]
  } else {
    const taken = await takeOfferedHeads({
      held: held.heads,
      offered: validHeads,
      holder,
      logs: mergedKeylogs,
      now,
      source,
    })
    if (taken.refused !== null) return refuse(taken.refused)
    // Keep at most 2 per signer set and 16 per root; when no head counts right now, leave held heads intact so an
    // uncounted offer cannot erase held diagnostic heads (such as an expired head for expiry.expiredAt).
    mergedHeads = taken.heads.length > 0 ? taken.heads : [...held.heads]
  }

  // 4. Later releases: valid releases of this scope, deduplicated, up to 1,025; held releases stay.
  const mergedLater: Uint8Array[] = [...held.later]
  const heldLaterIds = new Set<string>()
  for (const raw of held.later) heldLaterIds.add(await recordId('stmt1', raw))
  for (const item of rawLater) {
    let raw: Uint8Array | undefined
    if (item instanceof Uint8Array) raw = item
    else if (typeof item === 'string') {
      try {
        raw = bytes(fields(read(item, 'proof'), ['bytes', 'signatures']).bytes, PROOF_BASE64)
      } catch {
        raw = undefined
      }
    } else if (isObject(item) && item.bytes instanceof Uint8Array) {
      raw = item.bytes
    }
    if (raw === undefined || !validReleaseOf(raw, held.project, held.branch)) continue
    const id = await recordId('stmt1', raw)
    if (heldLaterIds.has(id) || mergedLater.length >= SCOPE_LIMITS.held) continue
    heldLaterIds.add(id)
    mergedLater.push(raw)
  }

  return {
    merged: {
      project: held.project,
      branch: held.branch,
      records: mergedRecords,
      heads: mergedHeads,
      logs: mergedLogs,
      follow: [...held.follow],
      later: mergedLater,
      checkpoint: held.checkpoint === null ? null : { ...held.checkpoint },
    },
    refused: null,
  }
}

// ------------------------------------------------------------------ trust from root file and official registry guard

/**
 * Builds the minimal trust file JSON text for a role project from a root file alone: the place, the root ref, the
 * root's first policy, the verified first key log entries of the root file, empty changes/follow/heads, and no
 * checkpoint.
 */
export async function trustFromRoot(bootstrapHex: string, project: string, branch: string): Promise<string> {
  const reader = readerOf(project)
  if (reader === 'plain') throw new Error(noRoleText(project))
  if (reader === 'bad') throw new Error(roleNameText(project))
  if (!isName(branch)) throw new Error('Invalid branch name.')
  const rawBytes = decodeBootstrapHex(bootstrapHex)
  const loaded = await loadBootstrap(rawBytes)
  const record = decodeRecord(rawBytes) as unknown as RootBootstrap
  const logs: Signed[][] = record.logs.map((item) => [
    { bytes: fromBase64(item.bytes, LOG_BASE64), signatures: [...item.signatures] },
  ])
  const trust: TrustFile = {
    project,
    branch,
    policy: loaded.pin.first,
    logs,
    changes: [],
    follow: [],
    root: { project: loaded.pin.project, branch: loaded.pin.branch, chain: loaded.pin.first.id },
    heads: [],
  }
  return trustToJson(trust)
}

/**
 * Guard for the official node registry (`registry:xpscapes`, branch `main`).
 *
 * Uses a saved trust text ONLY when it parses cleanly and its place (`registry:xpscapes`, `main`), its root
 * (`project`, `branch`, `chain`), and its first policy match the root file. Otherwise returns the trust built from
 * the root file alone together with the exact text explaining why the saved trust was ignored. Never falls back to
 * a plain trust or another root.
 */
export async function officialRegistryTrust(
  savedTrustJSON: string | null | undefined,
  bootstrapHex: string | null = ROOT_BOOTSTRAP,
): Promise<OfficialRegistryTrustResult> {
  if (bootstrapHex === null) throw new Error(noRootText(OFFICIAL_REGISTRY_PROJECT))
  const loaded = await loadBootstrapHex(bootstrapHex)
  const expectedRoot: RootRef = {
    project: loaded.pin.project,
    branch: loaded.pin.branch,
    chain: loaded.pin.first.id,
  }
  const fresh = await trustFromRoot(bootstrapHex, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)
  if (savedTrustJSON === null || savedTrustJSON === undefined) return { trust: fresh, ignored: null }
  if (typeof savedTrustJSON !== 'string')
    return { trust: fresh, ignored: officialRegistryIgnoredText('The trust file is not text.') }
  if (utf8ByteLength(savedTrustJSON, MAX_PROOF) > MAX_PROOF)
    return { trust: fresh, ignored: officialRegistryIgnoredText('The verification file is too large.') }

  let saved: Trust
  try {
    saved = await trustFromJson(savedTrustJSON)
  } catch (error) {
    return {
      trust: fresh,
      ignored: officialRegistryIgnoredText(error instanceof Error ? error.message : String(error)),
    }
  }
  if (saved.project !== OFFICIAL_REGISTRY_PROJECT || saved.branch !== OFFICIAL_REGISTRY_BRANCH)
    return { trust: fresh, ignored: officialRegistryPlaceText(saved.project, saved.branch) }
  if (saved.root === null) return { trust: fresh, ignored: officialRegistryNoRootText() }
  if (!sameRoot(saved.root, expectedRoot))
    return { trust: fresh, ignored: officialRegistryRootText(saved.root, expectedRoot) }
  if (saved.policy.id !== loaded.pin.first.id)
    return { trust: fresh, ignored: officialRegistryPolicyText(saved.policy.id, loaded.pin.first.id) }
  return { trust: savedTrustJSON, ignored: null }
}

// ------------------------------------------------------------------ openScoped and checkScoped

/**
 * Trims merged scope material (`held.logs`, `held.records`, `held.heads`) to the trust file limits
 * (`MAX_TRUST_LOGS` = 64, `MAX_TRUST_CHANGES` = 192, `MAX_TRUST_HEADS` = 16, and `MAX_PROOF` = 2 MiB) so
 * `acceptedTrust` persists a self-contained trust file that re-verifies the accepted release without the evidence
 * file. Keeps ONLY `held.heads` (never uncounted diagnostic heads) and prioritizes records essential to this
 * verified walk (root steps, scope chain, delegate steps, resolves, and follow picks) first.
 */
async function fitMergedForTrust(o: {
  trust: Trust
  held: ScopeHeld
  walk: ScopeWalk
  steps: readonly Step[]
  pin: LoadedBootstrap['pin']
  keylogs: ReadonlyMap<string, LogState>
  checkpoint: ScopeCheckpoint
  releaseSigners: readonly string[]
}): Promise<BoundMerged> {
  const { trust, held, walk, steps, pin, keylogs, checkpoint, releaseSigners } = o
  const root: RootRef = { project: pin.project, branch: pin.branch, chain: pin.first.id }
  const heads = held.heads.slice(0, MAX_TRUST_HEADS).map((h) => ({
    bytes: h.bytes.slice(),
    signatures: h.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
  }))
  const logs = held.logs
    .slice(0, MAX_TRUST_LOGS)
    .map((log) => log.map((e) => ({ bytes: e.bytes.slice(), signatures: [...e.signatures] })))

  if (held.records.length <= MAX_TRUST_CHANGES) {
    const candidate = held.records.map((b) => b.slice())
    try {
      trustToJson({ ...trust, logs, changes: candidate, heads, checkpoint })
      return { logs, changes: candidate, heads }
    } catch {
      // Exceeded the 2 MiB UTF-8 byte budget: fall through to priority packing below.
    }
  }

  const essential = new Set<string>(held.follow)
  if (walk.status === 'valid') {
    for (const step of walk.rootSteps) if (step.rotation !== null) essential.add(step.rotation)
    for (const id of walk.chain) essential.add(id)
  }
  for (const step of steps) if (step.rotation !== null) essential.add(step.rotation)
  if (checkpoint.segment !== null) essential.add(checkpoint.segment)
  if (checkpoint.rotation !== null) essential.add(checkpoint.rotation)

  const rootOwners = new Set<string>(pin.first.owners)
  const headOwners = new Set<string>(pin.first.headSigners?.owners ?? [])
  const delegateOwners = new Set<string>()
  if (walk.status === 'valid') {
    for (const step of walk.rootSteps) {
      for (const owner of step.policy.owners) rootOwners.add(owner)
      for (const owner of step.policy.headSigners?.owners ?? []) headOwners.add(owner)
    }
    for (const seg of walk.segments) {
      for (const owner of seg.delegate.owners) delegateOwners.add(owner)
      for (const owner of seg.rotation?.allowedOwners ?? []) delegateOwners.add(owner)
    }
  }
  for (const step of steps) for (const owner of step.policy.owners) delegateOwners.add(owner)

  const essentialPersons = new Set<string>([...rootOwners, ...headOwners, ...delegateOwners, ...releaseSigners])
  const workingLogs = [...logs]
  let baseJson: string
  while (true) {
    try {
      baseJson = trustToJson({ ...trust, logs: workingLogs, changes: [], heads, checkpoint })
      break
    } catch {
      let dropAt = -1
      for (let i = workingLogs.length - 1; i >= 0; i--) {
        const entry0 = workingLogs[i]?.[0]
        const person = entry0 ? await recordId('keylog1', entry0.bytes) : ''
        if (!essentialPersons.has(person)) {
          dropAt = i
          break
        }
      }
      if (dropAt < 0) {
        baseJson = trustToJson({ ...trust, logs: workingLogs, changes: [], heads, checkpoint })
        break
      }
      workingLogs.splice(dropAt, 1)
    }
  }

  const anchoredBy = new Map<string, Set<string>>()
  for (const state of keylogs.values()) {
    for (const item of anchorItems(state)) {
      const set = anchoredBy.get(item.id) ?? new Set<string>()
      set.add(state.person)
      anchoredBy.set(item.id, set)
    }
  }
  const anchoredByAny = (id: string, group: ReadonlySet<string>) => {
    const by = anchoredBy.get(id)
    if (!by) return false
    for (const person of by) if (group.has(person)) return true
    return false
  }

  const originalHeldIds = new Set<string>()
  for (const raw of trust.changes) originalHeldIds.add(await recordId('stmt1', raw))

  type Entry = { id: string; raw: Uint8Array; tier: number; origOrder: number }
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (let i = 0; i < held.records.length; i++) {
    const raw = held.records[i]!
    const id = await recordId('stmt1', raw)
    if (seen.has(id)) continue
    seen.add(id)
    let tier = originalHeldIds.has(id) ? 5 : 6
    if (essential.has(id)) {
      tier = 0
    } else {
      const owned = decodeOwnerRecord(raw)
      if (owned !== undefined) {
        if (owned.project === root.project && owned.branch === root.branch && owned.chain === root.chain) {
          if (owned.kind === 'policy-resolve' && anchoredByAny(id, rootOwners)) tier = 0
          else tier = anchoredByAny(id, rootOwners) ? 1 : 4
        } else if (owned.project === held.project && owned.branch === held.branch) {
          if (owned.kind === 'policy-resolve' && anchoredByAny(id, delegateOwners)) tier = 0
          else if (anchoredByAny(id, delegateOwners)) tier = 3
        }
      } else {
        const scoped = decodeScopeRecord(raw)
        if (
          scoped !== undefined &&
          sameRoot(scoped.root, root) &&
          scoped.project === held.project &&
          scoped.branch === held.branch &&
          anchoredByAny(id, rootOwners)
        ) {
          tier = 2
        }
      }
    }
    entries.push({ id, raw, tier, origOrder: i })
  }
  entries.sort((a, b) => a.tier - b.tier || (a.tier === 5 ? a.origOrder - b.origOrder : compareUtf8(a.id, b.id)))

  let room = MAX_PROOF - utf8ByteLength(baseJson, MAX_PROOF)
  const chosen: Uint8Array[] = []
  for (const entry of entries) {
    if (chosen.length >= MAX_TRUST_CHANGES) break
    const cost = toBase64(entry.raw).length + 2 + (chosen.length > 0 ? 1 : 0)
    if (cost > room) continue
    room -= cost
    chosen.push(entry.raw.slice())
  }
  return { logs: workingLogs, changes: chosen, heads }
}

/** Computes the delegate steps from the opener's delegate policy up to `rotation` (for `OpenedRelease.steps`). */
async function delegateStepsTo(
  delegate: OwnerPolicy,
  rotation: string | null,
  held: ScopeHeld,
  keylogs: ReadonlyMap<string, LogState>,
  checkpoint: ScopeCheckpoint | null,
): Promise<Step[]> {
  if (rotation === null) return [{ version: 1, policy: delegate, rotation: null, cut: null, warnings: [] }]
  const walk = await followPolicy({
    first: delegate,
    records: held.records,
    logs: keylogs,
    project: held.project,
    branch: held.branch,
    follow: held.follow,
    checkpoint: checkpoint === null ? null : { ...checkpoint, segment: null },
  })
  if (walk.status !== 'valid') return [{ version: 1, policy: delegate, rotation: null, cut: null, warnings: [] }]
  const at = walk.steps.findIndex((step) => step.rotation === rotation)
  return at >= 0 ? walk.steps.slice(0, at + 1) : walk.steps
}

/**
 * Opens a release of a role project (`software:<name>` or `registry:<name>`). Never throws for a verification
 * answer (only throws `SCOPE_NOW_REQUIRED` when `options.now` is missing or invalid).
 *
 * Order:
 * 1. Load `bootstrap` (defaults to `ROOT_BOOTSTRAP`; null yields `cannot-verify` `D-NO-ROOT`);
 * 2. Read optional `evidence` text (2 MiB UTF-8 byte cap before `JSON.parse`, exact form, exact root); a refused
 *    evidence file records `evidence.refused` and does NOT stop the check;
 * 3. Read `trustJSON` (2 MiB UTF-8 byte cap before `JSON.parse`, exact form, role project, matching root and first
 *    policy);
 * 4. Read `proofJSON` and optional `later` proofs (up to 1,025);
 * 5. Merge valid `evidence` ONCE through `mergeOffer`;
 * 6. Run `followScope` and `verifyScoped` with `held` and `later` selected by the same kept-chain rule as the plain
 *    reader;
 * 7. Only when `check.status === 'verified'` and `data !== null`: check `pin`, unpack `data`, read ideas, and bind
 *    `opened` privately to this exact `trustJSON`, checkpoint, and `usableUntil` for `acceptedTrust`.
 */
export async function openScoped(
  data: Uint8Array<ArrayBuffer> | null,
  proofJSON: string,
  trustJSON: string,
  options: OpenScopedOptions,
): Promise<OpenScopedResult> {
  validNow(options?.now)
  const hasEvidence = options.evidence !== undefined
  let evidenceRefused: string | null = null
  const reply = (check: ScopeCheck, opened?: OpenedRelease): OpenScopedResult => ({
    check,
    ...(opened === undefined ? {} : { opened }),
    ...(hasEvidence ? { evidence: { refused: evidenceRefused } } : {}),
  })

  // 1. Load bootstrap pin (if any).
  const bootstrapHex = options.bootstrap === undefined ? ROOT_BOOTSTRAP : options.bootstrap
  let loaded: LoadedBootstrap | null = null
  let expectedRoot: RootRef | undefined
  let bootstrapError: string | null = null
  if (bootstrapHex !== null) {
    try {
      loaded = await loadBootstrapHex(bootstrapHex)
      expectedRoot = { project: loaded.pin.project, branch: loaded.pin.branch, chain: loaded.pin.first.id }
    } catch (error) {
      bootstrapError = error instanceof Error ? error.message : String(error)
    }
  }

  // 2. Optional evidence text: size checked in UTF-8 bytes BEFORE JSON.parse; refusal never stops the check.
  let parsedEvidence: ScopeEvidence | null = null
  if (hasEvidence) {
    try {
      parsedEvidence = readEvidence(options.evidence!, expectedRoot)
    } catch (error) {
      evidenceRefused = error instanceof Error ? error.message : EVIDENCE_FORM
    }
  }

  if (bootstrapError !== null) return reply(invalidCheck('D-ROOT', bootstrapError))

  // 3. Trust file: form, role, root pin, root match, and first policy match.
  let trust: Trust
  try {
    trust = await trustFromJson(trustJSON)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return reply(invalidCheck(reason === TRUST_ROOT_POLICY ? 'D-ROOT' : 'D-RELEASE', reason))
  }
  const reader = readerOf(trust.project)
  if (reader === 'plain') return reply(invalidCheck('D-ROLE', noRoleText(trust.project)))
  if (reader === 'bad') return reply(invalidCheck('D-ROLE', roleNameText(trust.project)))
  if (loaded === null || expectedRoot === undefined)
    return reply({ status: 'cannot-verify', code: 'D-NO-ROOT', reason: noRootText(trust.project), need: [] })
  if (trust.root === null) return reply(invalidCheck('D-ROOT', TRUST_NO_ROOT))
  if (!sameRoot(trust.root, expectedRoot)) return reply(invalidCheck('D-ROOT', trustRootText(trust.root, expectedRoot)))
  if (trust.policy.id !== loaded.pin.first.id)
    return reply(invalidCheck('D-ROOT', trustPolicyText(trust.policy.id, loaded.pin.first.id)))

  // 4. Proof file and optional caller-supplied later proofs.
  let record: Uint8Array
  let signatures: ReleaseSignature[]
  try {
    const proof = fields(read(proofJSON, 'proof'), ['bytes', 'signatures'])
    record = bytes(proof.bytes, PROOF_BASE64)
    signatures = list(proof.signatures, MAX_RELEASE_SIGNATURES).map(readSignature)
  } catch (error) {
    return reply(invalidCheck('D-RELEASE', error instanceof Error ? error.message : String(error)))
  }

  const callerLaterBytes: Uint8Array[] = []
  if (options.later !== undefined) {
    try {
      laterLimits(options.later, SCOPE_LIMITS.held)
    } catch (error) {
      return reply(invalidCheck('D-RELEASE', error instanceof Error ? error.message : String(error)))
    }
    for (const text of options.later) {
      try {
        callerLaterBytes.push(bytes(fields(read(text, 'proof'), ['bytes', 'signatures']).bytes, PROOF_BASE64))
      } catch {
        // Non-proof text in later list is ignored, matching `keptChains`.
      }
    }
  }

  // 5. Merge valid evidence ONCE as a single offer.
  let held: ScopeHeld = {
    project: trust.project,
    branch: trust.branch,
    records: trust.changes,
    heads: trust.heads,
    logs: trust.logs,
    follow: trust.follow,
    later: callerLaterBytes,
    checkpoint: trust.checkpoint ?? null,
  }
  let mergedWithOffer = false
  if (parsedEvidence !== null) {
    const offerResult = await mergeOffer(
      held,
      {
        source: 'the evidence file',
        records: parsedEvidence.records,
        heads: parsedEvidence.heads,
        logs: parsedEvidence.logs,
        later: parsedEvidence.later,
      },
      loaded.pin,
      options.now,
    )
    if (offerResult.refused !== null) {
      evidenceRefused = offerResult.refused
    } else {
      held = offerResult.merged
      mergedWithOffer = true
    }
  }

  let keylogs: Map<string, LogState>
  if (!mergedWithOffer) {
    keylogs = trust.keylogs
  } else {
    keylogs = new Map<string, LogState>()
    for (const entries of held.logs) {
      const checked = await verifyLog(entries)
      if (checked.status === 'valid') keylogs.set(checked.state.person, checked.state)
    }
  }

  // 6. Walk the scope and check the release with `held` and `later` selected by the kept-chain rule.
  // When an evidence offer was merged, keep any UNCOUNTED valid-root heads (expired, future clock, or missing
  // head-signer log) in the walk input so `verifyScoped` gives exact D-NO-HEAD diagnostics and keylog needs;
  // evicted live counted heads stay excluded so `keepHeads` stays enforced.
  let walkHeads: readonly HeadFile[] = held.heads
  if (mergedWithOffer && parsedEvidence !== null && parsedEvidence.heads.length > 0) {
    const rootWalk = await followPolicy({
      first: loaded.pin.first,
      records: held.records,
      logs: keylogs,
      project: loaded.pin.project,
      branch: loaded.pin.branch,
      follow: held.follow,
    })
    if (rootWalk.status === 'valid') {
      const signers = topHeadSigners(rootWalk.steps)
      const keptIdsSet = new Set(await Promise.all(held.heads.map((h) => recordId('stmt1', h.bytes))))
      const extra: HeadFile[] = []
      for (const pooled of await poolHeads([...trust.heads, ...parsedEvidence.heads], expectedRoot)) {
        if (keptIdsSet.has(pooled.id)) continue
        const counts =
          headLive(pooled.head, options.now) &&
          reachesThreshold(await countedSigners(pooled.head, pooled.signatures, keylogs, signers), signers)
        if (!counts && held.heads.length + extra.length < SCOPE_LIMITS.headsRead)
          extra.push({ bytes: pooled.bytes, signatures: pooled.signatures })
      }
      if (extra.length > 0) walkHeads = [...held.heads, ...extra]
    }
  }

  const walk = await followScope({
    pin: loaded.pin,
    records: held.records,
    heads: walkHeads,
    logs: keylogs,
    project: held.project,
    branch: held.branch,
    follow: held.follow,
  })

  const runCheck = (chain?: readonly LaterRelease[]) =>
    verifyScoped(record, signatures, walk, {
      checkpoint: held.checkpoint,
      now: options.now,
      held: held.later,
      later: chain === undefined ? [] : chain.map((item) => item.bytes),
      ...(options.expected === undefined ? {} : { expected: options.expected }),
    })

  let check: ScopeCheck
  if (held.later.length > 0 && removedKey(signatures, keylogs)) {
    let chains: LaterRelease[][]
    try {
      chains = await keptChainsFromBytes(record, held.later, keptIds(keylogs))
    } catch (error) {
      return reply(invalidCheck('D-RELEASE', error instanceof Error ? error.message : String(error)))
    }
    let first: ScopeCheck | undefined
    let chosen: ScopeCheck | undefined
    for (const chain of chains) {
      const answer = await runCheck(chain)
      if (answer.status === 'verified') {
        chosen = answer
        break
      }
      first ??= answer
    }
    check = chosen ?? first ?? (await runCheck())
  } else {
    check = await runCheck()
  }

  if (check.status !== 'verified') return reply(check)
  if (data === null) return reply(check)

  // 7. Verified release with package bytes: verify manifest pin, unpack, read ideas, and bind for `acceptedTrust`.
  const claim = decodeRecord(record) as unknown as Release
  if (options.pin !== undefined && options.pin !== claim.manifest)
    return reply(invalidCheck('D-RELEASE', 'Expected digest differs from the signed selection.'))
  let item: Awaited<ReturnType<typeof unpack>>
  let ideas: Awaited<ReturnType<typeof readIdeas>>
  try {
    item = await unpack(data, claim.manifest)
    ideas = await readIdeas(item.files)
  } catch (error) {
    return reply(invalidCheck('D-RELEASE', error instanceof Error ? error.message : String(error)))
  }

  const segment = walk.status === 'valid' ? walk.segments.find((s) => s.opener === check.checkpoint.segment) : undefined
  const ownCheckpoint =
    held.checkpoint !== null && held.checkpoint.segment === check.checkpoint.segment ? held.checkpoint : null
  const steps = segment
    ? await delegateStepsTo(segment.delegate, check.checkpoint.rotation, held, keylogs, ownCheckpoint)
    : [{ version: 1, policy: check.policy, rotation: check.checkpoint.rotation, cut: null, warnings: [] }]

  const answer: OpenedRelease = {
    item,
    ideas,
    release: {
      status: 'verified',
      freshness: check.freshness,
      id: check.checkpoint.id,
      manifest: claim.manifest,
      policy: check.policy,
      rotation: check.checkpoint.rotation,
      warnings: [...check.warnings],
      previous: claim.previous,
      sequence: claim.sequence,
      commit: claim.commit,
      ...(claim.policyVersion === undefined ? {} : { policyVersion: claim.policyVersion }),
      ...(claim.policyRotation === undefined ? {} : { policyRotation: claim.policyRotation }),
      ...(claim.sourceTree === undefined ? {} : { sourceTree: claim.sourceTree }),
      ...(claim.resolves === undefined ? {} : { resolves: [claim.resolves[0], claim.resolves[1]] as const }),
    },
    project: held.project,
    branch: held.branch,
    first: loaded.pin.first.id,
    policy: check.policy,
    rotation: check.checkpoint.rotation,
    warnings: [...check.warnings],
    steps,
    need: [] as StepNeed[],
  }

  const merged = mergedWithOffer
    ? await fitMergedForTrust({
        trust,
        held,
        walk,
        steps,
        pin: loaded.pin,
        keylogs,
        checkpoint: check.checkpoint,
        releaseSigners: claim.signers.map((s) => s.person),
      })
    : undefined

  bindOpened(answer, {
    trust: trustJSON,
    project: held.project,
    branch: held.branch,
    checkpoint: { ...check.checkpoint },
    usableUntil: check.usableUntil,
    scoped: true,
    ...(merged === undefined ? {} : { merged }),
  })

  return reply(check, answer)
}

/**
 * Checks a release of a role project and returns only the plain postMessage-safe `ScopeCheck` (no `opened`, no
 * classes, no `Date`, no `Map`).
 */
export async function checkScoped(
  data: Uint8Array<ArrayBuffer> | null,
  proofJSON: string,
  trustJSON: string,
  options: OpenScopedOptions,
): Promise<ScopeCheck> {
  return (await openScoped(data, proofJSON, trustJSON, options)).check
}
