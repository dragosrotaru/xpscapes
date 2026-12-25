import type { LogState } from '@xpscapes/protocol/keylog'
import { HttpError } from '../../../lib/http.ts'
import {
  guardianDeadline,
  forkIndex,
  isGuardianHoldExpired,
  latestRecovery,
  validateGuardianHoldHours,
  type GuardianNotice,
  type GuardianDeadline,
} from '../_domain/guardian-hold.ts'
import type { StoredIdentity, WireSignedEntry } from '../_domain/identity.ts'
import type { IdentitiesRepo } from '../_repo/identities-repo.ts'

type Current = { state: LogState; record: StoredIdentity } | null

function locked(pending: GuardianDeadline): never {
  const { person, head, seq, submittedAt, finalAt, holdHours } = pending
  throw new HttpError(423, 'Guardian recovery is pending. Submit the signed history again after the wait.', {
    pendingGuardianRotation: { person, head, seq, submittedAt, finalAt, holdHours },
  })
}

/** The node has one writer. Keep the final check and the atomic file writes synchronous. */
export class GuardianPublication {
  private readonly repo: IdentitiesRepo
  private readonly hours: number

  constructor(repo: IdentitiesRepo, hours?: number) {
    this.repo = repo
    this.hours = validateGuardianHoldHours(hours)
  }

  notice(person: string): GuardianNotice | null {
    const notice = this.repo.getNotice(person)
    if (!notice?.pending && !notice?.conflict) return null
    return notice
  }

  /** The ordinary operator evidence store stays private. Publish only signed records that establish this fork. */
  recordConflict(
    person: string,
    left: readonly WireSignedEntry[],
    right: readonly WireSignedEntry[],
    at: number,
  ): void {
    const existing = this.notice(person)
    // Keep a bounded public proof of the most recent split. The evidence store preserves older copies.
    this.repo.saveNotice(person, { pending: existing?.pending ?? null, conflict: { at, left, right } })
  }

  /** All publication paths, including first contact, federation and explicit operator replacement, enter here. */
  publish(next: LogState, identity: StoredIdentity, current: Current, from: number, operator = false): void {
    const { person, log } = identity
    const nowMs = Date.now()
    if (this.repo.get(person)?.head !== current?.record.head) {
      throw new HttpError(409, 'The published history changed during verification. Submit the history again.')
    }

    if (current?.state.head === next.head) {
      // Updating a vault binding for the published head never changes a pending recovery.
      this.repo.save(identity)
      return
    }
    const pending = this.notice(person)?.pending
    const recovery = latestRecovery(next, from)
    const fork = pending ? forkIndex(pending.log, log) : -1
    if (pending && fork >= 0) {
      this.recordConflict(person, pending.log, log.slice(0, Math.max(recovery, fork) + 1), fork)
      this.repo.saveEvidence({
        person,
        head: pending.head,
        log: pending.log,
        at: fork,
        source: 'guardian-hold',
        recordedAt: new Date(nowMs).toISOString(),
      })
      // A valid competing owner rotation takes effect now. Two competing guardian paths need review.
      if (recovery >= fork) {
        const notice = this.notice(person)!
        this.repo.saveNotice(person, {
          ...notice,
          pending: { ...pending, contestedAt: Math.min(fork, pending.contestedAt ?? fork) },
        })
        this.repo.saveEvidence({
          person,
          head: next.head,
          log,
          at: fork,
          source: 'guardian-conflict',
          recordedAt: new Date(nowMs).toISOString(),
        })
        if (!operator || !isGuardianHoldExpired(pending, nowMs)) {
          throw new HttpError(
            409,
            'Conflicting guardian recoveries. Compare both signed histories before choosing a branch.',
          )
        }
      }
    }

    if (recovery >= 0) {
      // Bind each deadline to an exact signed entry. A later recovery cannot borrow time from the
      // first, nor delay an owner who builds on an earlier recovery that already completed its wait.
      const deadlines: GuardianDeadline[] = []
      if (pending) {
        const { log: _log, earlier = [], contestedAt, ...last } = pending
        if (!operator && contestedAt !== undefined && recovery >= contestedAt) {
          throw new HttpError(409, 'Guardian recovery conflicts with another signed history. Check both copies.')
        }
        for (const item of [...earlier, last]) {
          if (item.seq >= from && next.entries[item.seq]?.id === item.head) deadlines.push(item)
        }
      }
      let added = false
      for (let seq = from; seq <= recovery; seq++) {
        const item = next.entries[seq]!
        if (item.entry.kind !== 'guardian-rotation' || deadlines.some((d) => d.head === item.id)) continue
        deadlines.push(guardianDeadline(person, item.id, seq, { nowMs, holdHours: this.hours }))
        added = true
      }
      if (added) {
        const last = deadlines.at(-1)!
        const hold = { ...last, log: log.slice(0, last.seq + 1), earlier: deadlines.slice(0, -1) }
        this.repo.saveNotice(person, { pending: hold, conflict: this.notice(person)?.conflict ?? null })
      }
      const waiting = deadlines.findLast((d) => !isGuardianHoldExpired(d, nowMs))
      if (waiting) locked(waiting)
    }

    // Never publish or signal a new identity on the pending path. A matching ordinary prefix is safe to
    // publish while its later recovery still waits. An owner fork leaves both signed branches visible.
    this.repo.save(identity)
    if (pending && (fork >= 0 || next.entries.length > pending.seq)) {
      this.repo.saveNotice(person, { pending: null, conflict: this.notice(person)?.conflict ?? null })
    }
  }
}
