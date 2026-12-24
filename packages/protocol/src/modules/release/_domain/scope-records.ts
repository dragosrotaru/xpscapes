/**
 * The records of a scope and their forms: a grant (`scope-grant`), a revoke (`scope-revoke`), a head
 * (`scope-head`) with its file, and the root file (`RootBootstrap`). The guide: docs/packages/protocol/scope.md.
 *
 * Each decoder checks the FORM only, on the canonical record bytes, before any other check. A record or a head that
 * fails one rule is junk: the walk of a scope ignores it. The decoders verify no signature of a head; the root file
 * is the one exception, because each first key log entry in it must be a key log of one entry.
 *
 * When a record breaks two rules, the decoder throws the text of the first group in the order of this file: for a
 * grant the fields, the role, the previous record and the root version, validThrough, the delegate, the bounds, the
 * end date. The guide lists each rule of each group.
 *
 * All functions here are pure: no clock, no I/O.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  hasGuardianHistory,
  keyLine,
  MAX_ENTRY_SIGNATURES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type LogState,
} from '../../identity/_domain/keylog.ts'
import { signatureForm } from '../../identity/_domain/sshsig.ts'
import { MAX_POLICY_OWNERS, policyId, policyProblem, readOwnerPolicy, type PolicyContent } from './policy.ts'
import { decodeRecord, encodeRecord, hex, type Value } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import { roleOf } from './role.ts'
import type { Need as StepNeed } from './rotation.ts'

/** The root place of a scope and its chain: the ID of the first policy of the root. */
export interface RootRef {
  project: string
  branch: string
  chain: string
}

/** The limits of the scopes. The guide lists each one with the check that uses it. */
export const SCOPE_LIMITS = {
  /** Exact-form grants and revokes of one root and scope in the top root version of a walk. */
  records: 64,
  /** Heads that one walk reads. */
  headsRead: 64,
  /** Heads that one offer gives. */
  headsOffered: 16,
  /** Heads kept for one set of counted signers. */
  headsPerSet: 2,
  /** Heads kept for one root. */
  headsPerRoot: 16,
  /** Signature items of one head file. */
  headSignatures: 16,
  /** Scope chains that one change of owners of a root carries. */
  carry: 64,
  /** Records on one carry path. */
  carryPath: 64,
  /** Scopes that one head lists. */
  headScopes: 64,
  /** Bytes of one grant, revoke or head record. */
  recordBytes: 65_536,
  /** The highest root version of a grant or a revoke. */
  rootVersionMax: 65_536,
  /** Characters of one signature text. */
  signatureChars: MAX_SIGNATURE_TEXT,
  /**
   * The greatest distance in release numbers between a cut and a release or a checkpoint that a walk follows down
   * from the cut.
   */
  later: 1024,
  /**
   * The greatest number of other release records that one check takes: 1,024 for the distance and one more, the
   * release at the height of the checkpoint, for a reset.
   */
  held: 1025,
  /** The longest life of a head at a reader: 30 days. */
  headLifeMs: 2_592_000_000,
  /** The longest life of a head that the tool writes: 29 days. */
  headLifeToolMs: 2_505_600_000,
  /** The longest life of a grant at a reader: 400 days. */
  grantLifeMs: 34_560_000_000,
  /** The longest life of a grant that the tool writes: 399 days. */
  grantLifeToolMs: 34_473_600_000,
  /** The clock skew that a reader allows: 15 minutes. */
  skewMs: 900_000,
  /** Bytes of one evidence file. */
  evidenceBytes: 2_097_152,
  /** First key log entries in one root file. */
  rootLogs: 32,
  /** Records of one post to a node. */
  postRecords: 256,
} as const

/** The SSHSIG namespace of a head. */
export const HEAD_NAMESPACE = 'xpscapes-scope-head@1'

// ------------------------------------------------------------------ the types of the records

/** The last kept release of a segment: a release of the same project and branch as the record. */
export interface Through {
  project: string
  branch: string
  sequence: number
  id: string
}

/** The bounds of the changes of owners of a delegate. */
export interface DelegateBounds {
  minThreshold: number
  allowedOwners: string[]
}

/** A grant: the root owners of root version `rootVersion` give one scope to the first policy `delegate`. */
export interface ScopeGrant {
  v: 1
  kind: 'scope-grant'
  root: RootRef
  rootVersion: number
  project: string
  branch: string
  previous: string | null
  validThrough: Through | null
  delegate: PolicyContent
  rotation: DelegateBounds | null
  expires: string
}

/** A revoke: the root owners end the open segment of one scope. A revoke has no time. */
export interface ScopeRevoke {
  v: 1
  kind: 'scope-revoke'
  root: RootRef
  rootVersion: number
  project: string
  branch: string
  previous: string
  validThrough: Through | null
}

/** One scope that a head lists: the newest record of its chain and the top of the raw walk of its delegate. */
export interface HeadScope {
  project: string
  branch: string
  tip: string
  delegateTop: string | null
}

/** A head: the head signers of the root say which chain tips are current, until `expires`. */
export interface ScopeHead {
  v: 1
  kind: 'scope-head'
  root: RootRef
  rootTop: string | null
  scopes: HeadScope[]
  expires: string
  /** Sorted `keylog1:` IDs, each one time. */
  signers: string[]
}

/** A head as a file holds it: the record bytes and 1 to 16 signature items `{ person, key, signature }`. */
export interface HeadFile {
  bytes: Uint8Array
  signatures: readonly ReleaseSignature[]
}

/**
 * The root file: one canonical record that every app builds in. `logs` holds the first entry of the key log of each
 * owner and each head signer of `first`: the base64 of the entry bytes and the signature texts.
 */
export interface RootBootstrap {
  v: 1
  project: string
  branch: string
  first: PolicyContent
  logs: { bytes: string; signatures: string[] }[]
}

/**
 * What a reader must get before it can give an answer: the needs of the walk of owners, plus a head of a root and
 * a grant of a scope. `after` is the chain tip ID, or null for an empty chain.
 */
export type Need =
  | StepNeed
  | { kind: 'head'; root: RootRef }
  | { kind: 'grant'; root: RootRef; project: string; branch: string; after: string | null }

/** The fields of a key, each after one TAB; an absent field or null is the empty text. */
const joined = (...fields: (string | number | null | undefined)[]) => fields.map((f) => f ?? '').join('\t')

/**
 * The key of a need: one case for each kind, each field in it. A list of needs holds each key one time, sorted by
 * the UTF-8 bytes of the key. The key is the kind and then each field in a fixed order, each after one TAB
 * (U+0009); an absent field or null is the empty text. No field can hold a TAB: an ID has none, and the name of a
 * project or a branch has no control character.
 */
export function needKey(need: Need): string {
  switch (need.kind) {
    case 'keylog':
      return joined('keylog', need.person, need.after)
    case 'change':
      return joined('change', need.version)
    case 'record':
      return joined('record', need.id)
    case 'head':
      return joined('head', need.root.project, need.root.branch, need.root.chain)
    case 'grant':
      return joined(
        'grant',
        need.root.project,
        need.root.branch,
        need.root.chain,
        need.project,
        need.branch,
        need.after,
      )
  }
}

// ------------------------------------------------------------------ the texts

/** The fields of a grant: the key set at the top or in `root`, `v`, `kind`, the root names, the branch, the size. */
export const GRANT_FORM = 'The record does not have the fields of a grant.'
/** The fields of a revoke. A revoke has no role text: a project with no role gets this text. */
export const REVOKE_FORM = 'The record does not have the fields of a revoke.'
/** A grant for a project with no valid role, or from a root with a role prefix. Also a root file with a role prefix. */
export const SCOPE_ROLE = 'A grant is for a software: or registry: project, from a root outside those names.'
/** `previous` or `rootVersion` is not valid. */
export const SCOPE_PREVIOUS = 'The previous record or the root version is not valid.'
/** `validThrough` is not null or a release of the same project and branch. */
export const SCOPE_THROUGH = 'validThrough must name a release of the same project and branch.'
/** `delegate` is not the content of a first policy with no head signers. */
export const SCOPE_DELEGATE = 'The delegate is not a first policy, or it names head signers.'
/** `rotation` is not null or valid bounds that hold the delegate. */
export const SCOPE_BOUNDS = 'The bounds of the delegate are not valid.'
/** `expires` of a grant is not a time in the one form. */
export const SCOPE_END_DATE = 'The end date is not a time in the form YYYY-MM-DDTHH:MM:SSZ.'
/** A head or its file is not in its form, except the list `scopes`. */
export const HEAD_FORM = 'The record does not have the fields of a head.'
/** The list `scopes` of a head is not valid. */
export const HEAD_SCOPES = 'The scopes of the head are not valid.'
/** The root file does not have its fields, or `first` is not a first policy. */
export const ROOT_FILE_FORM =
  'The root file does not have the fields v, project, branch, first and logs, or first is not a first policy.'
/** The first policy of a root file names no head signers. */
export const ROOT_HEAD_SIGNERS = 'The first policy of the root must name head signers.'
/** The list `logs` of a root file is not valid. */
export const ROOT_FILE_LOGS =
  'The root file must hold the first entry of the key log of each owner and each head signer, once each, sorted.'
/** The root file hex text is not non-empty lower-case hexadecimal of even length. */
export const ROOT_BOOTSTRAP_HEX = 'The root file must be lower-case hexadecimal text of even length.'

/**
 * The one built-in root file for the apps, as the lower-case hex text of its canonical record bytes, or null until
 * the owner makes the real root. An immutable text so no caller can change shared bytes: decode it fresh with
 * `loadBootstrapHex` at each use.
 */
export const ROOT_BOOTSTRAP: string | null = null

// ------------------------------------------------------------------ the reader of a project

/**
 * Which reader a project gets: `scope` for a role project (`software:<name>` or `registry:<name>` with a valid
 * name), `bad` for the prefix `software:` or `registry:` with a name that is not valid (never the plain reader),
 * and `plain` for each other project.
 */
export function readerOf(project: string): 'scope' | 'plain' | 'bad' {
  if (typeof project !== 'string') return 'bad'
  if (roleOf(project) !== null) return 'scope'
  return project.startsWith('software:') || project.startsWith('registry:') ? 'bad' : 'plain'
}

// ------------------------------------------------------------------ small forms

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
const PERSON = /^keylog1:[0-9a-f]{64}$/
/** The base64 text of an entry of 65,536 bytes. */
const MAX_ENTRY_TEXT = 87_384

const statement = (value: unknown): value is string => typeof value === 'string' && STATEMENT.test(value)
const person = (value: unknown): value is string => typeof value === 'string' && PERSON.test(value)
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

/** Exactly these keys, in any order. */
function keys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!object(value)) return false
  const own = Object.keys(value)
  return own.length === names.length && names.every((key) => Object.hasOwn(value, key))
}

/** The name rule of a release: 1 to 512 characters and no control character. */
function name(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 512) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

/** Strictly ascending by UTF-8 bytes, so also distinct. */
const ascending = (list: readonly string[]) => list.every((x, i) => i === 0 || compareUtf8(list[i - 1]!, x) < 0)

/** A list of 1 to `max` key log IDs, strictly ascending. */
function persons(value: unknown, max: number): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return false
  for (let i = 0; i < value.length; i++) if (!person(value[i])) return false
  return ascending(value as string[])
}

/**
 * True when the value is a time in the one form `YYYY-MM-DDTHH:MM:SSZ` of a real date and time (no 24:00, no
 * second 60, no 30 February). `parseScopeTime` uses the same rule.
 */
export function isScopeTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.slice(0, -1) + '.000Z'
}

/** The root of a record: exactly `{ project, branch, chain }`, two names and the ID of a policy. */
function rootForm(value: unknown): value is RootRef {
  return (
    keys(value, ['project', 'branch', 'chain']) &&
    name(value.project) &&
    name(value.branch) &&
    typeof value.chain === 'string' &&
    POLICY.test(value.chain)
  )
}

/** The decoded value of record bytes of at most 65,536 bytes, or undefined. */
function canonical(bytes: unknown, max: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > max) return undefined
  try {
    return decodeRecord(bytes)
  } catch {
    return undefined
  }
}

/** A copy of a policy content with only the fields that it has: a field with the value undefined is absent. */
function content(policy: PolicyContent): Record<string, Value> {
  const out: Record<string, Value> = {}
  for (const [key, value] of Object.entries(policy)) {
    if (value === undefined) continue
    if (key === 'headSigners') {
      const signers = value as PolicyContent['headSigners'] & object
      out[key] = { owners: [...signers.owners], threshold: signers.threshold }
    } else out[key] = Array.isArray(value) ? [...(value as string[])] : (value as Value)
  }
  return out
}

const rootValue = (root: RootRef): Value => ({ project: root.project, branch: root.branch, chain: root.chain })
const throughValue = (through: Through | null): Value =>
  through === null
    ? null
    : { project: through.project, branch: through.branch, sequence: through.sequence, id: through.id }

// ------------------------------------------------------------------ grant and revoke

const GRANT_KEYS = [
  'v',
  'kind',
  'root',
  'rootVersion',
  'project',
  'branch',
  'previous',
  'validThrough',
  'delegate',
  'rotation',
  'expires',
] as const
const REVOKE_KEYS = ['v', 'kind', 'root', 'rootVersion', 'project', 'branch', 'previous', 'validThrough'] as const

/** The fields that a grant and a revoke share: the key set, `v`, `kind`, the root and the branch. */
function sharedFields(r: unknown, names: readonly string[], kind: string): r is Record<string, unknown> {
  return keys(r, names) && r.v === 1 && r.kind === kind && rootForm(r.root) && name(r.branch)
}

/** The role: a role project, from a root place with no role prefix. */
const roleForm = (r: Record<string, unknown>) =>
  readerOf((r.root as RootRef).project) === 'plain' && typeof r.project === 'string' && roleOf(r.project) !== null

const versionForm = (value: unknown) => integer(value, 1, SCOPE_LIMITS.rootVersionMax)

/** `validThrough`: null, or exactly `{ project, branch, sequence, id }` of a release of the record's place. */
function throughForm(value: unknown, r: Record<string, unknown>): boolean {
  if (value === null) return true
  return (
    keys(value, ['project', 'branch', 'sequence', 'id']) &&
    value.project === r.project &&
    value.branch === r.branch &&
    integer(value.sequence, 0, Number.MAX_SAFE_INTEGER) &&
    statement(value.id)
  )
}

/** The delegate: the content of a first policy, with no `version`, no `chain` and no `headSigners`. */
function delegateForm(value: unknown): value is PolicyContent {
  if (!object(value)) return false
  if (Object.hasOwn(value, 'version') || Object.hasOwn(value, 'chain') || Object.hasOwn(value, 'headSigners'))
    return false
  return policyProblem(value) === undefined
}

/**
 * The bounds: null, or exactly `{ minThreshold, allowedOwners }` with 1 to 16 sorted key log IDs and a threshold of
 * 1 to their number. The delegate lies inside: each owner is an allowed owner, and its threshold is at least
 * `minThreshold`.
 */
function boundsForm(value: unknown, delegate: PolicyContent): boolean {
  if (value === null) return true
  if (!keys(value, ['minThreshold', 'allowedOwners'])) return false
  const allowed = value.allowedOwners
  if (!persons(allowed, MAX_POLICY_OWNERS) || !integer(value.minThreshold, 1, allowed.length)) return false
  return delegate.owners.every((owner) => allowed.includes(owner)) && delegate.threshold >= value.minThreshold
}

/**
 * Reads a grant. It throws the text of the first group of rules that fails, in this order: the fields
 * (`GRANT_FORM`), the role (`SCOPE_ROLE`), the root version and the previous record (`SCOPE_PREVIOUS`),
 * `validThrough` (`SCOPE_THROUGH`), the delegate (`SCOPE_DELEGATE`), the bounds (`SCOPE_BOUNDS`) and the end date
 * (`SCOPE_END_DATE`).
 */
export function decodeGrant(bytes: Uint8Array): ScopeGrant {
  const r = canonical(bytes, SCOPE_LIMITS.recordBytes)
  if (!sharedFields(r, GRANT_KEYS, 'scope-grant')) throw new Error(GRANT_FORM)
  if (!roleForm(r)) throw new Error(SCOPE_ROLE)
  if (!versionForm(r.rootVersion) || (r.previous !== null && !statement(r.previous))) throw new Error(SCOPE_PREVIOUS)
  if (!throughForm(r.validThrough, r)) throw new Error(SCOPE_THROUGH)
  if (!delegateForm(r.delegate)) throw new Error(SCOPE_DELEGATE)
  if (!boundsForm(r.rotation, r.delegate)) throw new Error(SCOPE_BOUNDS)
  if (!isScopeTime(r.expires)) throw new Error(SCOPE_END_DATE)
  return r as unknown as ScopeGrant
}

/**
 * Reads a revoke. It throws the text of the first group of rules that fails, in this order: the fields and the role
 * (`REVOKE_FORM`), the root version and the previous record, which is never null (`SCOPE_PREVIOUS`), and
 * `validThrough` (`SCOPE_THROUGH`).
 */
export function decodeRevoke(bytes: Uint8Array): ScopeRevoke {
  const r = canonical(bytes, SCOPE_LIMITS.recordBytes)
  if (!sharedFields(r, REVOKE_KEYS, 'scope-revoke') || !roleForm(r)) throw new Error(REVOKE_FORM)
  if (!versionForm(r.rootVersion) || !statement(r.previous)) throw new Error(SCOPE_PREVIOUS)
  if (!throughForm(r.validThrough, r)) throw new Error(SCOPE_THROUGH)
  return r as unknown as ScopeRevoke
}

/** The canonical bytes of a grant. It checks nothing: a writer decodes the bytes again to check the form. */
export function encodeGrant(grant: ScopeGrant): Uint8Array {
  return encodeRecord({
    v: grant.v,
    kind: grant.kind,
    root: rootValue(grant.root),
    rootVersion: grant.rootVersion,
    project: grant.project,
    branch: grant.branch,
    previous: grant.previous,
    validThrough: throughValue(grant.validThrough),
    delegate: content(grant.delegate),
    rotation:
      grant.rotation === null
        ? null
        : { minThreshold: grant.rotation.minThreshold, allowedOwners: [...grant.rotation.allowedOwners] },
    expires: grant.expires,
  })
}

/** The canonical bytes of a revoke. It checks nothing. */
export function encodeRevoke(revoke: ScopeRevoke): Uint8Array {
  return encodeRecord({
    v: revoke.v,
    kind: revoke.kind,
    root: rootValue(revoke.root),
    rootVersion: revoke.rootVersion,
    project: revoke.project,
    branch: revoke.branch,
    previous: revoke.previous,
    validThrough: throughValue(revoke.validThrough),
  })
}

/**
 * The slot of a grant or a revoke: `slot1:` and the hex SHA-256 of the canonical bytes of
 * `{ kind: 'scope', root, rootVersion, project, branch, after: previous }`. A grant and a revoke share the kind
 * `scope`, so they are rivals at one position of the chain.
 */
export async function scopeSlot(record: ScopeGrant | ScopeRevoke): Promise<string> {
  const bytes = encodeRecord({
    kind: 'scope',
    root: rootValue(record.root),
    rootVersion: record.rootVersion,
    project: record.project,
    branch: record.branch,
    after: record.previous,
  })
  return 'slot1:' + (await hex('SHA-256', bytes))
}

// ------------------------------------------------------------------ head

const HEAD_KEYS = ['v', 'kind', 'root', 'rootTop', 'scopes', 'expires', 'signers'] as const

/** The list `scopes`: 1 to 64 items of exactly 4 keys, strictly ascending by project, then branch. */
function scopesForm(value: unknown): value is HeadScope[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > SCOPE_LIMITS.headScopes) return false
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i]
    if (!keys(item, ['project', 'branch', 'tip', 'delegateTop'])) return false
    if (typeof item.project !== 'string' || roleOf(item.project) === null || !name(item.branch)) return false
    if (!statement(item.tip) || (item.delegateTop !== null && !statement(item.delegateTop))) return false
    if (i > 0) {
      const before = value[i - 1] as HeadScope
      const order = compareUtf8(before.project, item.project) || compareUtf8(before.branch, item.branch as string)
      if (order >= 0) return false
    }
  }
  return true
}

/** A key in its one form: the `.pub` line with no comment that `keyLine` gives. */
function keyForm(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_SIGNATURE_TEXT) return false
  try {
    return keyLine(value) === value
  } catch {
    return false
  }
}

/**
 * Reads a head file. It checks the form only and verifies no signature. It throws `HEAD_FORM` or `HEAD_SCOPES`,
 * in this order: (1) the file: exactly `bytes` and `signatures`, 1 to 16 items of exactly `person`, `key` and
 * `signature` (three texts), each signature at most 32,768 characters; (2) the record: at most 65,536 canonical
 * bytes, exactly 7 keys, `v`, `kind`, the root (a place with no role prefix), `rootTop`, `expires` and `signers`
 * (1 to 16 sorted key log IDs, each one time); (3) each item: its person is a signer and its key is in its one
 * form; (4) the list `scopes` (`HEAD_SCOPES`).
 */
export function decodeHead(file: HeadFile): ScopeHead {
  if (!keys(file, ['bytes', 'signatures'])) throw new Error(HEAD_FORM)
  const items: unknown = file.signatures
  if (!Array.isArray(items) || items.length < 1 || items.length > SCOPE_LIMITS.headSignatures)
    throw new Error(HEAD_FORM)
  for (let i = 0; i < items.length; i++) {
    const item: unknown = items[i]
    if (
      !keys(item, ['person', 'key', 'signature']) ||
      typeof item.person !== 'string' ||
      typeof item.key !== 'string' ||
      typeof item.signature !== 'string' ||
      item.signature.length > SCOPE_LIMITS.signatureChars
    )
      throw new Error(HEAD_FORM)
  }
  const r = canonical(file.bytes, SCOPE_LIMITS.recordBytes)
  if (
    !keys(r, HEAD_KEYS) ||
    r.v !== 1 ||
    r.kind !== 'scope-head' ||
    !rootForm(r.root) ||
    readerOf(r.root.project) !== 'plain' ||
    (r.rootTop !== null && !statement(r.rootTop)) ||
    !isScopeTime(r.expires) ||
    !persons(r.signers, SCOPE_LIMITS.headSignatures)
  )
    throw new Error(HEAD_FORM)
  const signers = r.signers
  for (const item of items as ReleaseSignature[])
    if (!signers.includes(item.person) || !keyForm(item.key)) throw new Error(HEAD_FORM)
  if (!scopesForm(r.scopes)) throw new Error(HEAD_SCOPES)
  return r as unknown as ScopeHead
}

/** The canonical bytes of a head record. It checks nothing. */
export function encodeHead(head: ScopeHead): Uint8Array {
  return encodeRecord({
    v: head.v,
    kind: head.kind,
    root: rootValue(head.root),
    rootTop: head.rootTop,
    scopes: head.scopes.map((s) => ({ project: s.project, branch: s.branch, tip: s.tip, delegateTop: s.delegateTop })),
    expires: head.expires,
    signers: [...head.signers],
  })
}

// ------------------------------------------------------------------ the root file

const BOOTSTRAP_KEYS = ['v', 'project', 'branch', 'first', 'logs'] as const

/** The bytes of a base64 text in its one form (standard alphabet, with padding), or undefined. */
function fromBase64(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !text.length || text.length > MAX_ENTRY_TEXT) return undefined
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined
  let binary: string
  try {
    binary = atob(text)
  } catch {
    return undefined
  }
  return btoa(binary) === text ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : undefined
}

/** A signature text in its one form, of at most 32,768 characters. */
const oneForm = (s: unknown) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT && signatureForm(s)

/** What `loadBootstrap` gives: the pin of the root and the verified first entry of each key log, in file order. */
export interface LoadedBootstrap {
  pin: { project: string; branch: string; first: OwnerPolicy }
  logs: LogState[]
}

/**
 * Reads a root file. It throws the text of the first group of rules that fails, in this order:
 * (1) `ROOT_FILE_FORM`: canonical bytes, exactly the keys `v`, `project`, `branch`, `first` and `logs`, `v` 1,
 * two names, and `first` the content of a valid first policy (no `id`, `version` or `chain`);
 * (2) `SCOPE_ROLE`: the project has a role prefix (`readerOf` is not `plain`);
 * (3) `ROOT_HEAD_SIGNERS`: `first` names no head signers;
 * (4) `ROOT_FILE_LOGS`: `logs` is a list of at most 32 items of exactly `bytes` (base64 in its one form) and
 * `signatures` (texts in the one form of a signature, strictly ascending by their UTF-8 bytes, so each text one
 * time); each item is a valid key log of one entry
 * (`verifyLog`); the persons are strictly ascending and are exactly the owners and the head signers of `first`.
 * The chain of the root is `policyId(first)`: no field names it.
 */
export async function loadBootstrap(bytes: Uint8Array): Promise<LoadedBootstrap> {
  const r = canonical(bytes, Number.MAX_SAFE_INTEGER)
  if (
    !keys(r, BOOTSTRAP_KEYS) ||
    r.v !== 1 ||
    !name(r.project) ||
    !name(r.branch) ||
    !object(r.first) ||
    Object.hasOwn(r.first, 'version') ||
    Object.hasOwn(r.first, 'chain') ||
    policyProblem(r.first) !== undefined
  )
    throw new Error(ROOT_FILE_FORM)
  if (readerOf(r.project) !== 'plain') throw new Error(SCOPE_ROLE)
  const first = r.first as PolicyContent
  if (first.headSigners === undefined) throw new Error(ROOT_HEAD_SIGNERS)
  const list: unknown = r.logs
  if (!Array.isArray(list) || list.length > SCOPE_LIMITS.rootLogs) throw new Error(ROOT_FILE_LOGS)
  // Every form first, then the work of the signatures.
  const entries: { bytes: Uint8Array; signatures: string[] }[] = []
  for (const item of list as unknown[]) {
    if (
      !keys(item, ['bytes', 'signatures']) ||
      !Array.isArray(item.signatures) ||
      item.signatures.length > MAX_ENTRY_SIGNATURES
    )
      throw new Error(ROOT_FILE_LOGS)
    const entry = fromBase64(item.bytes)
    const signatures = item.signatures as unknown[]
    // One root, one byte string: the signatures of an item are strictly ascending by their UTF-8 bytes.
    if (entry === undefined || !signatures.every(oneForm) || !ascending(signatures as string[]))
      throw new Error(ROOT_FILE_LOGS)
    entries.push({ bytes: entry, signatures: signatures as string[] })
  }
  const wanted = [...first.owners, ...first.headSigners.owners].toSorted(compareUtf8)
  if (entries.length !== wanted.length) throw new Error(ROOT_FILE_LOGS)
  const logs: LogState[] = []
  for (let i = 0; i < entries.length; i++) {
    const result = await verifyLog([entries[i]!])
    if (result.status !== 'valid' || result.state.person !== wanted[i]) throw new Error(ROOT_FILE_LOGS)
    if (first.forbidGuardians !== false && hasGuardianHistory(result.state)) throw new Error(ROOT_FILE_LOGS)
    logs.push(result.state)
  }
  const policy = await readOwnerPolicy({ ...content(first), id: await policyId(first) })
  return { pin: { project: r.project, branch: r.branch, first: policy }, logs }
}

/**
 * The canonical bytes of a root file. It writes the signatures of each log item in ascending order of their UTF-8
 * bytes, the one order that `loadBootstrap` takes. It checks nothing else: a text two times stays two times.
 */
export function encodeBootstrap(bootstrap: RootBootstrap): Uint8Array {
  return encodeRecord({
    v: bootstrap.v,
    project: bootstrap.project,
    branch: bootstrap.branch,
    first: content(bootstrap.first),
    logs: bootstrap.logs.map((log) => ({ bytes: log.bytes, signatures: log.signatures.toSorted(compareUtf8) })),
  })
}

const LOWER_HEX = /^(?:[0-9a-f]{2})+$/

/**
 * Decodes a lower-case hex text of even length into a fresh byte array. Never returns a shared array, so a caller
 * cannot change bytes that another call reads. Refuses any other value with `ROOT_BOOTSTRAP_HEX`.
 */
export function decodeBootstrapHex(text: string): Uint8Array {
  if (typeof text !== 'string' || !LOWER_HEX.test(text)) throw new Error(ROOT_BOOTSTRAP_HEX)
  const bytes = new Uint8Array(text.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** Decodes a root file hex text fresh and loads it with `loadBootstrap`. */
export async function loadBootstrapHex(text: string): Promise<LoadedBootstrap> {
  return loadBootstrap(decodeBootstrapHex(text))
}
