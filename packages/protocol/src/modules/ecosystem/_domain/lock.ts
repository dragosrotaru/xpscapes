import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  CHANNEL_ALIAS_RE,
  PKG_KINDS,
  PKG_SLUG_RE,
  SPDX_LICENSE_RE,
  classifySemverUpdate,
  isSafeSingleLineText,
  parsePackageRef,
  parseSemver,
  readPackageAttribution,
  satisfiesSemverRange,
  type PackageAttribution,
  type PackageKind,
  type SemverUpdateKind,
} from './pkg.ts'

export const LOCK_FORMAT = 'xpscapes-lock@1'
export const MAX_LOCK_ENTRIES = 256
export const MAX_LOCK_CHANNELS = 64
export const MAX_LOCK_NODE_HINTS = 8
export const MAX_LOCK_BYTES = 512 * 1024

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const TREE_ID_RE = /^tree1:[0-9a-f]{64}$/
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const VENUE_ID_RE = /^venue1:[0-9a-f]{64}$/
const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
const PKG_KIND_SET: ReadonlySet<string> = new Set(PKG_KINDS)
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type LockChannel = {
  readonly venue: string
  readonly label?: string
  readonly nodeHints?: readonly string[]
}

export type LockEntry = {
  readonly ref: string
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly author: string
  readonly release: string
  readonly tree: string
  readonly manifest: string
  readonly license: string
  readonly attribution: PackageAttribution
  readonly venue?: string
  readonly venueIssue?: string
  readonly channel?: string
}

export type Lockfile = {
  readonly format: typeof LOCK_FORMAT
  readonly channels: Readonly<Record<string, LockChannel>>
  readonly packages: readonly LockEntry[]
}

export type AuthorHandoverEvidence = {
  readonly fromAuthor: string
  readonly toAuthor: string
  readonly rotation: string
  readonly verified: boolean
}

export type LockUpdateCandidate = LockEntry & {
  readonly handover?: AuthorHandoverEvidence
}

export type LockUpdateBlockReason =
  | 'author-key-swap'
  | 'downgrade'
  | 'digest-mismatch-same-version'
  | 'kind-mismatch'
  | 'name-mismatch'
  | 'range-mismatch'

export type LockUpdateAction =
  | { readonly status: 'add'; readonly ref: string; readonly candidate: LockEntry }
  | { readonly status: 'unchanged'; readonly ref: string; readonly current: LockEntry }
  | {
      readonly status: 'update'
      readonly ref: string
      readonly change: 'patch' | 'minor' | 'major'
      readonly current: LockEntry
      readonly candidate: LockEntry
      readonly requiresExplicitApproval: boolean
      readonly handoverRotation?: string
    }
  | {
      readonly status: 'blocked'
      readonly ref: string
      readonly reason: LockUpdateBlockReason
      readonly change?: SemverUpdateKind
      readonly current?: LockEntry
      readonly candidate: LockEntry
      readonly message: string
    }

export type LockUpdatePlan = {
  readonly actions: readonly LockUpdateAction[]
  readonly hasBlocked: boolean
  readonly summary: {
    readonly add: number
    readonly unchanged: number
    readonly patch: number
    readonly minor: number
    readonly major: number
    readonly blocked: number
  }
}

export type LockUpdateOptions = {
  readonly ranges?: Readonly<Record<string, string>>
}

function assertObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`${label} must be an object.`)
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) {
    throw Error(`${label} must be a plain object.`)
  }
  return raw as Record<string, unknown>
}

function assertExactFields(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw Error(`Unexpected field in ${label}: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) throw Error(`Missing field in ${label}: ${key}`)
  }
}

function readLockChannel(raw: unknown, alias: string): LockChannel {
  const obj = assertObject(raw, `lock channel "${alias}"`)
  assertExactFields(obj, ['venue'], ['label', 'nodeHints'], `lock channel "${alias}"`)
  if (typeof obj.venue !== 'string' || !VENUE_ID_RE.test(obj.venue)) {
    throw Error(`lock channel "${alias}".venue must be venue1:<64 hex>.`)
  }
  let label: string | undefined
  if (obj.label !== undefined) {
    if (
      typeof obj.label !== 'string' ||
      !obj.label.trim() ||
      obj.label !== obj.label.trim() ||
      obj.label.length > 120 ||
      !isSafeSingleLineText(obj.label)
    ) {
      throw Error(`lock channel "${alias}".label must be 1..120 safe characters without leading/trailing whitespace.`)
    }
    label = obj.label
  }
  let nodeHints: string[] | undefined
  if (obj.nodeHints !== undefined) {
    if (!Array.isArray(obj.nodeHints) || obj.nodeHints.length > MAX_LOCK_NODE_HINTS) {
      throw Error(`lock channel "${alias}".nodeHints must contain at most ${MAX_LOCK_NODE_HINTS} nodekey1 IDs.`)
    }
    const seen = new Set<string>()
    nodeHints = []
    for (const hint of obj.nodeHints) {
      if (typeof hint !== 'string' || !NODE_KEY_RE.test(hint)) {
        throw Error(`lock channel "${alias}".nodeHints entries must be nodekey1:<64 hex> IDs (URLs are forbidden).`)
      }
      if (seen.has(hint)) throw Error(`Duplicate node hint in channel "${alias}": ${hint}`)
      seen.add(hint)
      nodeHints.push(hint)
    }
  }
  return {
    venue: obj.venue,
    ...(label !== undefined ? { label } : {}),
    ...(nodeHints !== undefined ? { nodeHints } : {}),
  }
}

export function readLockEntry(raw: unknown, channels?: Readonly<Record<string, LockChannel>>): LockEntry {
  const obj = assertObject(raw, 'lock entry')
  assertExactFields(
    obj,
    ['ref', 'name', 'kind', 'version', 'author', 'release', 'tree', 'manifest', 'license', 'attribution'],
    ['venue', 'venueIssue', 'channel'],
    'lock entry',
  )
  if (typeof obj.ref !== 'string') throw Error('lock entry.ref must be a string.')
  const parsedRef = parsePackageRef(obj.ref)
  if (typeof obj.name !== 'string' || !PKG_SLUG_RE.test(obj.name)) {
    throw Error('lock entry.name must be a valid package slug.')
  }
  if (typeof obj.kind !== 'string' || !PKG_KIND_SET.has(obj.kind)) {
    throw Error('lock entry.kind is invalid.')
  }
  if (typeof obj.version !== 'string') throw Error('lock entry.version must be a string.')
  const version = parseSemver(obj.version).raw
  if (typeof obj.author !== 'string' || !PERSON_ID_RE.test(obj.author)) {
    throw Error('lock entry.author must be keylog1:<64 hex>.')
  }
  if (typeof obj.release !== 'string' || !STMT_ID_RE.test(obj.release)) {
    throw Error('lock entry.release must be stmt1:<64 hex>.')
  }
  if (typeof obj.tree !== 'string' || !TREE_ID_RE.test(obj.tree)) {
    throw Error('lock entry.tree must be tree1:<64 hex>.')
  }
  if (typeof obj.manifest !== 'string' || !SHA256_RE.test(obj.manifest)) {
    throw Error('lock entry.manifest must be sha256:<64 hex>.')
  }
  if (typeof obj.license !== 'string' || !SPDX_LICENSE_RE.test(obj.license)) {
    throw Error('lock entry.license must be a valid SPDX identifier.')
  }
  const attribution = readPackageAttribution(obj.attribution)
  if (attribution.person !== undefined && attribution.person !== obj.author) {
    throw Error(
      'lock entry.attribution.person must match lock entry.author when set (use attribution.sources for third-party credits).',
    )
  }

  let venue: string | undefined
  if (obj.venue !== undefined) {
    if (typeof obj.venue !== 'string' || !VENUE_ID_RE.test(obj.venue)) {
      throw Error('lock entry.venue must be venue1:<64 hex>.')
    }
    venue = obj.venue
  }
  let venueIssue: string | undefined
  if (obj.venueIssue !== undefined) {
    if (typeof obj.venueIssue !== 'string' || !STMT_ID_RE.test(obj.venueIssue)) {
      throw Error('lock entry.venueIssue must be stmt1:<64 hex>.')
    }
    if (venue === undefined) {
      throw Error('lock entry.venueIssue requires lock entry.venue.')
    }
    venueIssue = obj.venueIssue
  }
  let channel: string | undefined
  if (obj.channel !== undefined) {
    if (typeof obj.channel !== 'string' || !CHANNEL_ALIAS_RE.test(obj.channel)) {
      throw Error('lock entry.channel must be a valid channel alias.')
    }
    channel = obj.channel
  }

  // Cross-check ref consistency to block contradictory lock entries.
  if (parsedRef.kind === 'alias') {
    if (parsedRef.slug !== obj.name) {
      throw Error(`lock entry.ref slug "${parsedRef.slug}" does not match name "${obj.name}".`)
    }
    if (channel !== undefined && channel !== parsedRef.channel) {
      throw Error(`lock entry.channel "${channel}" does not match ref channel "${parsedRef.channel}".`)
    }
  } else if (parsedRef.kind === 'canonical') {
    if (parsedRef.slug !== obj.name || parsedRef.author !== obj.author) {
      throw Error('Canonical lock entry.ref must match entry.author and entry.name.')
    }
  }

  const effectiveChannel = channel ?? (parsedRef.kind === 'alias' ? parsedRef.channel : undefined)
  if (effectiveChannel !== undefined && channels && Object.hasOwn(channels, effectiveChannel)) {
    const channelDef = channels[effectiveChannel]!
    if (venue !== undefined && venue !== channelDef.venue) {
      throw Error(`lock entry.venue does not match declared channel "${effectiveChannel}" venue.`)
    }
  }

  return {
    ref: obj.ref,
    name: obj.name,
    kind: obj.kind as PackageKind,
    version,
    author: obj.author,
    release: obj.release,
    tree: obj.tree,
    manifest: obj.manifest,
    license: obj.license,
    attribution,
    ...(venue !== undefined ? { venue } : {}),
    ...(venueIssue !== undefined ? { venueIssue } : {}),
    ...(channel !== undefined ? { channel } : {}),
  }
}

export function readLockfile(raw: unknown): Lockfile {
  const obj = assertObject(raw, 'lockfile')
  assertExactFields(obj, ['format', 'channels', 'packages'], [], 'lockfile')
  if (obj.format !== LOCK_FORMAT) {
    throw Error(`lockfile.format must be "${LOCK_FORMAT}".`)
  }
  const rawChannels = assertObject(obj.channels, 'lockfile.channels')
  const channelKeys = Object.keys(rawChannels)
  if (channelKeys.length > MAX_LOCK_CHANNELS) {
    throw Error(`lockfile.channels must contain at most ${MAX_LOCK_CHANNELS} entries.`)
  }
  const channels: Record<string, LockChannel> = Object.create(null) as Record<string, LockChannel>
  for (const key of channelKeys.toSorted(compareUtf8)) {
    if (FORBIDDEN_MAP_KEYS.has(key) || !CHANNEL_ALIAS_RE.test(key)) {
      throw Error(`Invalid channel alias in lockfile.channels: ${key}`)
    }
    channels[key] = readLockChannel(rawChannels[key], key)
  }

  if (!Array.isArray(obj.packages) || obj.packages.length > MAX_LOCK_ENTRIES) {
    throw Error(`lockfile.packages must be an array of at most ${MAX_LOCK_ENTRIES} entries.`)
  }
  const seenRefs = new Set<string>()
  const digestByIdentity = new Map<string, string>()
  const packages: LockEntry[] = []
  for (const rawEntry of obj.packages) {
    const entry = readLockEntry(rawEntry, channels)
    if (seenRefs.has(entry.ref)) {
      throw Error(`Duplicate package ref in lockfile.packages: ${entry.ref}`)
    }
    seenRefs.add(entry.ref)
    const identityKey = `${entry.author}\0${entry.name}\0${entry.version}`
    const digestTuple = `${entry.release}\0${entry.tree}\0${entry.manifest}`
    const prevTuple = digestByIdentity.get(identityKey)
    if (prevTuple !== undefined && prevTuple !== digestTuple) {
      throw Error(`Conflicting digests in lockfile.packages for (${entry.author}, ${entry.name}, ${entry.version}).`)
    }
    digestByIdentity.set(identityKey, digestTuple)
    packages.push(entry)
  }

  return {
    format: LOCK_FORMAT,
    channels,
    packages,
  }
}

export function readLockfileBytes(bytes: Uint8Array): Lockfile {
  if (bytes.byteLength > MAX_LOCK_BYTES) {
    throw Error(`Lockfile exceeds ${MAX_LOCK_BYTES} bytes.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    throw Error('Lockfile is not valid UTF-8 JSON.')
  }
  return readLockfile(parsed)
}

export function serializeLockfile(lock: Lockfile): string {
  const valid = readLockfile(lock)
  const sortedChannels: Record<string, LockChannel> = {}
  for (const key of Object.keys(valid.channels).toSorted(compareUtf8)) {
    const ch = valid.channels[key]!
    sortedChannels[key] = {
      venue: ch.venue,
      ...(ch.label !== undefined ? { label: ch.label } : {}),
      ...(ch.nodeHints !== undefined ? { nodeHints: [...ch.nodeHints].toSorted(compareUtf8) } : {}),
    }
  }
  const sortedPackages = [...valid.packages].toSorted((a, b) => compareUtf8(a.ref, b.ref))
  return (
    JSON.stringify(
      {
        format: valid.format,
        channels: sortedChannels,
        packages: sortedPackages,
      },
      null,
      2,
    ) + '\n'
  )
}

function stripCandidateToEntry(
  candidate: LockUpdateCandidate,
  channels: Readonly<Record<string, LockChannel>>,
): LockEntry {
  const { handover: _handover, ...rest } = candidate
  return readLockEntry(rest, channels)
}

function hasValidHandover(
  handover: AuthorHandoverEvidence | undefined,
  fromAuthor: string,
  toAuthor: string,
): handover is AuthorHandoverEvidence {
  return (
    handover !== undefined &&
    handover.verified === true &&
    handover.fromAuthor === fromAuthor &&
    handover.toAuthor === toAuthor &&
    STMT_ID_RE.test(handover.rotation)
  )
}

export function planLockUpdate(
  lock: Lockfile,
  candidates: readonly LockUpdateCandidate[],
  options?: LockUpdateOptions,
): LockUpdatePlan {
  const validLock = readLockfile(lock)
  const currentByRef = new Map<string, LockEntry>()
  for (const entry of validLock.packages) currentByRef.set(entry.ref, entry)

  const validatedCandidates = candidates.map((rawCandidate) => ({
    candidate: stripCandidateToEntry(rawCandidate, validLock.channels),
    handover: rawCandidate.handover,
  }))
  const seenCandidates = new Set<string>()
  const sortedCandidates = validatedCandidates.toSorted((a, b) => compareUtf8(a.candidate.ref, b.candidate.ref))
  const actions: LockUpdateAction[] = []

  let add = 0
  let unchanged = 0
  let patch = 0
  let minor = 0
  let major = 0
  let blocked = 0

  for (const { candidate, handover } of sortedCandidates) {
    if (seenCandidates.has(candidate.ref)) {
      throw Error(`Duplicate update candidate for ref: ${candidate.ref}`)
    }
    seenCandidates.add(candidate.ref)

    const declaredRange =
      options?.ranges !== undefined && Object.hasOwn(options.ranges, candidate.ref)
        ? options.ranges[candidate.ref]
        : undefined

    const current = currentByRef.get(candidate.ref)
    if (!current) {
      if (declaredRange !== undefined && !satisfiesSemverRange(candidate.version, declaredRange)) {
        blocked++
        actions.push({
          status: 'blocked',
          ref: candidate.ref,
          reason: 'range-mismatch',
          candidate,
          message: `Version ${candidate.version} does not satisfy declared range "${declaredRange}".`,
        })
        continue
      }
      add++
      actions.push({ status: 'add', ref: candidate.ref, candidate })
      continue
    }

    // 1. KeyLog / author continuity check (refuse silent author key swap!).
    let handoverRotation: string | undefined
    if (candidate.author !== current.author) {
      if (!hasValidHandover(handover, current.author, candidate.author)) {
        blocked++
        actions.push({
          status: 'blocked',
          ref: candidate.ref,
          reason: 'author-key-swap',
          current,
          candidate,
          message: `Author key changed from ${current.author} to ${candidate.author} without verified owner handover evidence.`,
        })
        continue
      }
      handoverRotation = handover.rotation
    }

    // 2. Name & kind continuity.
    if (candidate.name !== current.name) {
      blocked++
      actions.push({
        status: 'blocked',
        ref: candidate.ref,
        reason: 'name-mismatch',
        current,
        candidate,
        message: `Package slug changed from "${current.name}" to "${candidate.name}".`,
      })
      continue
    }
    if (candidate.kind !== current.kind) {
      blocked++
      actions.push({
        status: 'blocked',
        ref: candidate.ref,
        reason: 'kind-mismatch',
        current,
        candidate,
        message: `Package kind changed from "${current.kind}" to "${candidate.kind}".`,
      })
      continue
    }

    // 3. SemVer classification + equivocation / downgrade refusal.
    const change = classifySemverUpdate(current.version, candidate.version)
    if (change === 'same') {
      if (
        candidate.release === current.release &&
        candidate.tree === current.tree &&
        candidate.manifest === current.manifest
      ) {
        unchanged++
        actions.push({ status: 'unchanged', ref: candidate.ref, current })
      } else {
        blocked++
        actions.push({
          status: 'blocked',
          ref: candidate.ref,
          reason: 'digest-mismatch-same-version',
          change,
          current,
          candidate,
          message: `Version ${candidate.version} already locked to a different release, tree, or manifest digest.`,
        })
      }
      continue
    }

    if (change === 'downgrade') {
      blocked++
      actions.push({
        status: 'blocked',
        ref: candidate.ref,
        reason: 'downgrade',
        change,
        current,
        candidate,
        message: `Refusing version downgrade from ${current.version} to ${candidate.version}.`,
      })
      continue
    }

    if (declaredRange !== undefined && !satisfiesSemverRange(candidate.version, declaredRange)) {
      blocked++
      actions.push({
        status: 'blocked',
        ref: candidate.ref,
        reason: 'range-mismatch',
        change,
        current,
        candidate,
        message: `Version ${candidate.version} does not satisfy declared range "${declaredRange}".`,
      })
      continue
    }

    if (change === 'patch') patch++
    else if (change === 'minor') minor++
    else major++

    actions.push({
      status: 'update',
      ref: candidate.ref,
      change,
      current,
      candidate,
      requiresExplicitApproval: change === 'major' || handoverRotation !== undefined,
      ...(handoverRotation !== undefined ? { handoverRotation } : {}),
    })
  }

  return {
    actions,
    hasBlocked: blocked > 0,
    summary: { add, unchanged, patch, minor, major, blocked },
  }
}

export function applyLockUpdatePlan(
  lock: Lockfile,
  plan: LockUpdatePlan,
  options?: { readonly allowMajor?: boolean; readonly allowHandover?: boolean },
): Lockfile {
  const validLock = readLockfile(lock)
  if (plan.hasBlocked) {
    throw Error('Cannot apply a lock update plan that contains blocked updates.')
  }
  const byRef = new Map<string, LockEntry>()
  for (const entry of validLock.packages) byRef.set(entry.ref, entry)

  for (const action of plan.actions) {
    if (action.status === 'blocked') {
      throw Error(`Cannot apply blocked lock update action for ${action.ref}: ${action.reason}.`)
    }
    if (action.status === 'add') {
      if (byRef.has(action.ref)) {
        throw Error(`Stale lock update plan: ref ${action.ref} already exists in lockfile.`)
      }
      const validCandidate = readLockEntry(action.candidate, validLock.channels)
      byRef.set(action.ref, validCandidate)
    } else if (action.status === 'update') {
      const existing = byRef.get(action.ref)
      if (
        !existing ||
        existing.author !== action.current.author ||
        existing.version !== action.current.version ||
        existing.release !== action.current.release ||
        existing.tree !== action.current.tree ||
        existing.manifest !== action.current.manifest
      ) {
        throw Error(`Stale lock update plan: current lock entry for ${action.ref} no longer matches plan baseline.`)
      }
      if (action.change === 'major' && !options?.allowMajor) {
        throw Error(`Major update for ${action.ref} requires explicit allowMajor approval.`)
      }
      if (action.handoverRotation !== undefined && !options?.allowHandover) {
        throw Error(`Author handover for ${action.ref} requires explicit allowHandover approval.`)
      }
      const validCandidate = readLockEntry(action.candidate, validLock.channels)
      byRef.set(action.ref, validCandidate)
    }
  }

  const packages = [...byRef.values()].toSorted((a, b) => compareUtf8(a.ref, b.ref))
  return readLockfile({
    format: LOCK_FORMAT,
    channels: validLock.channels,
    packages,
  })
}
