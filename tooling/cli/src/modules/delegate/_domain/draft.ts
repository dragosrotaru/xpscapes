import { NEVER_FOR_AGENTS, decodeRecord, encodeRecord, keyLine, type Delegate } from '../../../deps.ts'
import { MANIFEST, PERSON, list, matching, whole } from '../../shared/_domain/shape.ts'

/**
 * The rules of a delegation and of a draft.
 *
 * - A person signs a grant: an agent key may sign a limited number of statements of some kinds until a date.
 * - A draft says "this package is my proposal". It is never a release. Only owners approve a release.
 */

export const DRAFT = 'draft'
export const DRAFT_NAMESPACE = 'xpscapes-draft@1'
export const AGENT_TYPE = 'ssh-ed25519'
export const KIND = /^[a-z][a-z0-9-]*$/
export const LIMITS = { count: { min: 1, max: 100, default: 10 }, days: { min: 1, max: 30, default: 7 } } as const
export const MAX_KINDS = 8
export const MAX_NOTE = 500

const DAY = 86_400_000
/** The one form of the date of a grant: UTC, whole seconds, as YYYY-MM-DDTHH:MM:SSZ. */
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/

/** True for a kind that an agent may never sign, whatever a grant says. */
export function neverForAgents(kind: string): boolean {
  return (NEVER_FOR_AGENTS as readonly string[]).includes(kind)
}

/** The end of a grant: `now` plus whole days, as an ISO text in UTC with no fraction of a second. */
export function expiry(now: Date, days: number): string {
  return new Date(now.getTime() + days * DAY).toISOString().replace(/\.[0-9]+Z$/, 'Z')
}

/** True for a date in the one form of a grant that names a real day and time. */
function grantTime(value: unknown): value is string {
  if (typeof value !== 'string' || !TIME.test(value)) return false
  const time = Date.parse(value)
  // Date.parse moves a day that does not exist, as February 30, to another day. The text must stay the same.
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace(/Z$/, '.000Z')
}

/** True when the date of a grant is not later than `now`. */
export function ended(expires: string, now: Date): boolean {
  return now.getTime() >= Date.parse(expires)
}

/**
 * True when a grant ends later than the longest life of a grant, counted from `now`. A grant holds no date of
 * its start, so a reader can only count from its own clock. One hour is allowed for clocks that differ.
 */
export function tooLong(expires: string, now: Date): boolean {
  return Date.parse(expires) - now.getTime() > LIMITS.days.max * DAY + 3_600_000
}

/**
 * Reads the bytes of a grant and checks each of its fields. Throws a plain `Error` with a short reason. The
 * limits of `xpscapes delegate grant` hold for each reader too: another program cannot make a larger grant.
 */
export function readGrant(bytes: Uint8Array): Delegate {
  const value = decodeRecord(bytes)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('The grant is not a record.')
  const g = value as Record<string, unknown>
  if (Object.keys(g).length !== 7 || g.v !== 1 || g.kind !== 'delegate') throw Error('The record is not a grant.')
  if (typeof g.agent !== 'string') throw Error('The grant has no agent key.')
  let agent: string
  try {
    agent = keyLine(g.agent)
  } catch {
    throw Error('The agent key of the grant is not a public key.')
  }
  if (agent !== g.agent) throw Error('The agent key of the grant is not a plain key line.')
  const kinds = list(g.kinds, 'kinds', MAX_KINDS).map((kind) => matching(kind, 'A kind', KIND, 64))
  if (!kinds.length) throw Error('The grant names no kind.')
  if (!grantTime(g.expires)) throw Error('The date of the grant is not a date.')
  const count = whole(g.count, 'count', LIMITS.count.min)
  if (count > LIMITS.count.max) throw Error(`A grant allows at most ${LIMITS.count.max} statements.`)
  return {
    v: 1,
    kind: 'delegate',
    person: matching(g.person, 'person', PERSON),
    agent,
    kinds,
    count,
    expires: g.expires,
  }
}

/** The work of a draft: the manifest digest of a package and an optional note. */
export type Draft = { v: 1; kind: 'draft'; manifest: string; note: string | null }

/** Makes the note of a draft: the Unicode form NFC, at most 500 characters. An empty note is no note. */
export function draftNote(note: string | undefined): string | null {
  if (note === undefined) return null
  const clean = note.normalize('NFC')
  if ([...clean].length > MAX_NOTE) throw Error(`A note has at most ${MAX_NOTE} characters.`)
  return clean.length ? clean : null
}

/** The bytes of the work of a draft. */
export function encodeDraft(manifest: string, note: string | null): Uint8Array {
  const draft: Draft = { v: 1, kind: DRAFT, manifest: matching(manifest, 'manifest', MANIFEST), note }
  return encodeRecord(draft)
}

/** Reads the bytes of the work of a draft and checks each field. Throws a plain `Error` with a short reason. */
export function readDraft(bytes: Uint8Array): Draft {
  const value = decodeRecord(bytes)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('The work is not a record.')
  const d = value as Record<string, unknown>
  if (Object.keys(d).length !== 4 || d.v !== 1 || d.kind !== DRAFT) throw Error('The work is not a draft.')
  const note = d.note === null ? null : draftNote(typeof d.note === 'string' ? d.note : undefined)
  if (note === null && d.note !== null) throw Error('The note of the draft is not a text.')
  return { v: 1, kind: DRAFT, manifest: matching(d.manifest, 'manifest', MANIFEST), note }
}
