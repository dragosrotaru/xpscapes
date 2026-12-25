import type { LogState } from '@xpscapes/protocol/keylog'
import { HttpError } from '../../../lib/http.ts'
import type { StoredIdentity, WireSignedEntry } from './identity.ts'

export const DEFAULT_GUARDIAN_HOLD_HOURS = 48
export const MIN_GUARDIAN_HOLD_HOURS = 48
export const MAX_GUARDIAN_HOLD_HOURS = 72

/**
 * Local publication policy only. The signed prefix ends at the recovery that started this wait.
 * An offline reader can verify it immediately, independently of the operator's clock.
 */
export type GuardianDeadline = {
  readonly person: string
  readonly head: string
  readonly seq: number
  readonly submittedAt: string
  readonly finalAt: string
  readonly holdHours: number
}
export type PendingGuardianRotation = GuardianDeadline & {
  readonly log: readonly WireSignedEntry[]
  readonly earlier?: readonly GuardianDeadline[]
  readonly contestedAt?: number
}

/** Keep both signed branches so readers can detect a fork even before either is published. */
export type GuardianConflict = {
  readonly at: number
  readonly left: readonly WireSignedEntry[]
  readonly right: readonly WireSignedEntry[]
}

export type GuardianNotice = {
  readonly pending: PendingGuardianRotation | null
  readonly conflict: GuardianConflict | null
}

export function validateGuardianHoldHours(hours: number | undefined): number {
  const value = hours ?? DEFAULT_GUARDIAN_HOLD_HOURS
  if (!Number.isFinite(value) || value < MIN_GUARDIAN_HOLD_HOURS || value > MAX_GUARDIAN_HOLD_HOURS) {
    throw new HttpError(
      400,
      `Guardian advisory hold must be between ${MIN_GUARDIAN_HOLD_HOURS} and ${MAX_GUARDIAN_HOLD_HOURS} hours.`,
    )
  }
  return value
}

export function isGuardianRotationHead(state: LogState): boolean {
  return state.entries.at(-1)?.entry.kind === 'guardian-rotation'
}

export function buildPendingGuardianRotation(
  state: LogState,
  wire: readonly WireSignedEntry[],
  options: { readonly nowMs: number; readonly holdHours?: number },
): PendingGuardianRotation {
  const head = state.entries.at(-1)
  if (!head) {
    throw new HttpError(400, 'Key log state is empty.')
  }
  return { ...guardianDeadline(state.person, state.head, head.entry.seq, options), log: wire }
}

export function guardianDeadline(
  person: string,
  head: string,
  seq: number,
  options: { readonly nowMs: number; readonly holdHours?: number },
): GuardianDeadline {
  const holdHours = validateGuardianHoldHours(options.holdHours)
  return {
    person,
    head,
    seq,
    submittedAt: new Date(options.nowMs).toISOString(),
    finalAt: new Date(options.nowMs + holdHours * 3_600_000).toISOString(),
    holdHours,
  }
}

/** A later ordinary rotation must never hide a new guardian rotation in the middle. */
export function latestRecovery(state: LogState, from: number): number {
  return state.entries.findLastIndex(({ entry }, index) => index >= from && entry.kind === 'guardian-rotation')
}

/** Entry IDs depend on the raw record, not its base64 spelling or the order of detached signatures. */
export function forkIndex(left: readonly WireSignedEntry[], right: readonly WireSignedEntry[]): number {
  const shared = Math.min(left.length, right.length)
  for (let i = 0; i < shared; i++) {
    if (!Buffer.from(left[i]!.bytes, 'base64').equals(Buffer.from(right[i]!.bytes, 'base64'))) return i
  }
  return -1
}

export function isGuardianHoldExpired(pending: GuardianDeadline, nowMs: number): boolean {
  return nowMs >= Date.parse(pending.finalAt)
}

export function withPendingGuardianRotation(
  identity: StoredIdentity,
  pending: PendingGuardianRotation | null,
): StoredIdentity & { readonly pendingGuardianRotation?: PendingGuardianRotation } {
  if (!pending) return identity
  return { ...identity, pendingGuardianRotation: pending }
}
