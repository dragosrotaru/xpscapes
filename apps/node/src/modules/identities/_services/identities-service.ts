import { compareLogs, type LogResult, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { latestRecovery } from '../_domain/guardian-hold.ts'
import { verifyWithLocalGuardians } from '../_domain/guardian-logs.ts'
import { GuardianPublication } from './guardian-publication.ts'
import { HttpError } from '../../../lib/http.ts'
import {
  hasHardwareSuite,
  parseWireLog,
  personHexOf,
  verifyAndExtractVaultKeyBinding,
  type StoredIdentity,
  type StoredVaultKeyBinding,
  type StoredVaultPublicKey,
  type WireSignedEntry,
} from '../_domain/identity.ts'
import type { IdentitiesRepo, StoredForkedEvidence } from '../_repo/identities-repo.ts'

export class IdentitiesService {
  private readonly repo: IdentitiesRepo
  private readonly publication: GuardianPublication
  private readonly requireHardware: boolean
  private readonly onUpdated?: (person: string) => void | Promise<void>

  constructor(options: {
    repo: IdentitiesRepo
    requireHardware: boolean
    guardianHoldHours?: number
    onUpdated?: (person: string) => void | Promise<void>
  }) {
    this.repo = options.repo
    this.publication = new GuardianPublication(options.repo, options.guardianHoldHours)
    this.requireHardware = options.requireHardware
    this.onUpdated = options.onUpdated
  }

  guardianNotice(person: string) {
    return this.publication.notice(person)
  }

  private verify(signed: readonly Signed[]) {
    return verifyWithLocalGuardians(signed, (person) => this.repo.get(person))
  }

  /** Evidence bundled with another request may rely on an already published recovery.
   * New recoveries must first complete the node's identity registration path.
   */
  async verifyOffered(signed: readonly Signed[]): Promise<LogResult> {
    const checked = await this.verify(signed)
    if (checked.status !== 'valid') return checked
    const at = latestRecovery(checked.state, 0)
    if (at < 0) return checked
    const current = await this.verifyStored(checked.state.person)
    if (current?.state.entries[at]?.id !== checked.state.entries[at]!.id) {
      return { status: 'cannot-verify', at, reason: 'Register the guardian recovery on this node before using it.' }
    }
    return checked
  }

  async verifyStored(person: string): Promise<{ record: StoredIdentity; state: LogState } | null> {
    const record = this.repo.get(person)
    if (!record) return null
    const { signed } = parseWireLog(record.log)
    const checked = await this.verify(signed)
    if (checked.status !== 'valid') {
      throw new HttpError(500, `Stored key log for ${person} failed verification: ${checked.reason}`)
    }
    if (checked.state.person !== person || checked.state.head !== record.head) {
      throw new HttpError(500, 'Stored identity does not match its signed history.')
    }
    return { record, state: checked.state }
  }

  get(person: string): StoredIdentity | null {
    personHexOf(person)
    return this.repo.get(person)
  }

  list(): StoredIdentity[] {
    return this.repo.list()
  }

  async register(body: unknown): Promise<{ status: 200 | 201; identity: StoredIdentity }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected JSON object { log, vaultKeyBinding? }.')
    }
    const bodyObj = body as Record<string, unknown>
    if (!('log' in bodyObj)) {
      throw new HttpError(400, 'Expected JSON object { log, vaultKeyBinding? }.')
    }
    const rawLog = bodyObj.log
    const rawVaultKeyBinding = bodyObj.vaultKeyBinding

    const { wire, signed } = parseWireLog(rawLog)
    const verified = await this.verify(signed)
    if (verified.status === 'cannot-verify' && verified.missingGuardians?.length) {
      throw new HttpError(400, `Cannot verify key log at entry ${verified.at}: ${verified.reason}`, {
        missingGuardians: verified.missingGuardians,
      })
    }
    if (verified.status !== 'valid') {
      throw new HttpError(400, `Invalid key log at entry ${verified.at}: ${verified.reason}`)
    }
    const nextState = verified.state
    if (this.requireHardware && !hasHardwareSuite(nextState)) {
      throw new HttpError(
        400,
        'This node requires at least one FIDO2 hardware key suite (sk-*) in the head key log entry.',
      )
    }

    let verifiedBinding: { vaultPublicKey: StoredVaultPublicKey; vaultKeyBinding: StoredVaultKeyBinding } | null = null
    if (rawVaultKeyBinding !== undefined && rawVaultKeyBinding !== null) {
      verifiedBinding = await verifyAndExtractVaultKeyBinding(rawVaultKeyBinding, nextState)
    }

    const existing = await this.verifyStored(nextState.person)
    if (existing) {
      const relation = compareLogs(nextState, existing.state)
      if (relation === 'same') {
        if (!verifiedBinding) {
          return { status: 200, identity: existing.record }
        }
        const sameBinding =
          existing.record.vaultKeyBinding?.recordBytesBase64 === verifiedBinding.vaultKeyBinding.recordBytesBase64 &&
          existing.record.vaultKeyBinding?.signer.signature === verifiedBinding.vaultKeyBinding.signer.signature
        if (sameBinding) {
          return { status: 200, identity: existing.record }
        }
        const updatedWithCard: StoredIdentity = {
          ...existing.record,
          updatedAt: new Date().toISOString(),
          vaultPublicKey: verifiedBinding.vaultPublicKey,
          vaultKeyBinding: verifiedBinding.vaultKeyBinding,
        }
        this.publication.publish(nextState, updatedWithCard, existing, nextState.entries.length)
        return { status: 200, identity: updatedWithCard }
      }
      if (relation === 'behind') {
        throw new HttpError(409, 'Key log rollback refused: submitted log is behind the current head.')
      }
      if (relation === 'conflict' || relation === 'other-person') {
        if (relation === 'conflict') {
          this.recordForkedEvidence(existing.state, nextState, wire, 'POST /api/v1/identities')
        }
        throw new HttpError(409, 'Key log conflict refused: diverging history at an existing sequence number.')
      }
    }

    const head = nextState.entries.at(-1)!
    const identity: StoredIdentity = {
      person: nextState.person,
      head: nextState.head,
      seq: head.entry.seq,
      updatedAt: new Date().toISOString(),
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: wire,
      ...(verifiedBinding
        ? {
            vaultPublicKey: verifiedBinding.vaultPublicKey,
            vaultKeyBinding: verifiedBinding.vaultKeyBinding,
          }
        : {}),
    }
    this.publication.publish(nextState, identity, existing, existing?.state.entries.length ?? 0)
    await this.onUpdated?.(identity.person)
    return { status: existing ? 200 : 201, identity }
  }

  /** Computes first entry index where two verified key logs diverge. */
  private firstDiffIndex(a: LogState, b: LogState): number {
    const shared = Math.min(a.entries.length, b.entries.length)
    for (let i = 0; i < shared; i += 1) {
      if (a.entries[i]!.id !== b.entries[i]!.id) return i
    }
    return shared
  }

  /** Records a conflicting key log copy strictly as local operator L1 evidence (never overwrites stored log). */
  recordForkedEvidence(
    trusted: LogState,
    conflicting: LogState,
    wire: readonly WireSignedEntry[],
    source: string,
    atOverride?: number,
  ): StoredForkedEvidence {
    const at = atOverride ?? this.firstDiffIndex(trusted, conflicting)
    const evidence: StoredForkedEvidence = {
      person: conflicting.person,
      head: conflicting.head,
      at,
      source,
      recordedAt: new Date().toISOString(),
      log: wire,
    }
    const recovery = latestRecovery(conflicting, at)
    const trustedRecovery = latestRecovery(trusted, at)
    if (at < Math.min(trusted.entries.length, conflicting.entries.length) && (recovery >= 0 || trustedRecovery >= 0)) {
      const current = this.repo.get(trusted.person)
      if (current?.head === trusted.head) {
        this.publication.recordConflict(
          trusted.person,
          current.log.slice(0, Math.max(at, trustedRecovery) + 1),
          wire.slice(0, Math.max(at, recovery) + 1),
          at,
        )
      }
    }
    this.repo.saveEvidence(evidence)
    return evidence
  }

  /**
   * Advances a trusted stored log when an already-verified offered log strictly extends it (`ahead`),
   * or stores a brand-new verified identity when `allowNew` is true (e.g. a new owner joining a valid rotation).
   * Never overwrites on `conflict` or `behind`.
   */
  async advanceIfAhead(
    state: LogState,
    wire: readonly WireSignedEntry[],
    options: { allowNew?: boolean; skipHardwareCheck?: boolean } = {},
  ): Promise<{ changed: boolean; identity: StoredIdentity | null }> {
    if (latestRecovery(state, 0) >= 0) {
      const checked = await this.verify(parseWireLog(wire).signed)
      if (checked.status !== 'valid' || checked.state.head !== state.head || checked.state.person !== state.person) {
        throw new HttpError(400, 'Cannot verify the imported recovery with local guardian histories.')
      }
      state = checked.state
    }
    const existing = await this.verifyStored(state.person)
    if (!existing) {
      if (!options.allowNew) return { changed: false, identity: null }
      if (this.requireHardware && !options.skipHardwareCheck && !hasHardwareSuite(state)) {
        throw new HttpError(
          400,
          'This node requires at least one FIDO2 hardware key suite (sk-*) in the head key log entry.',
        )
      }
      const head = state.entries.at(-1)!
      const identity: StoredIdentity = {
        person: state.person,
        head: state.head,
        seq: head.entry.seq,
        updatedAt: new Date().toISOString(),
        devices: [...head.entry.devices],
        suites: [...head.entry.suites],
        log: wire,
      }
      this.publication.publish(state, identity, null, 0)
      await this.onUpdated?.(identity.person)
      return { changed: true, identity }
    }
    const relation = compareLogs(state, existing.state)
    if (relation !== 'ahead') {
      if (relation === 'conflict') this.recordForkedEvidence(existing.state, state, wire, 'advance-if-ahead')
      return { changed: false, identity: existing.record }
    }
    if (this.requireHardware && !options.skipHardwareCheck && !hasHardwareSuite(state)) {
      throw new HttpError(
        400,
        'This node requires at least one FIDO2 hardware key suite (sk-*) in the head key log entry.',
      )
    }
    const head = state.entries.at(-1)!
    const updated: StoredIdentity = {
      person: state.person,
      head: state.head,
      seq: head.entry.seq,
      updatedAt: new Date().toISOString(),
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: wire,
    }
    this.publication.publish(state, updated, existing, existing.state.entries.length)
    await this.onUpdated?.(updated.person)
    return { changed: true, identity: updated }
  }

  listEvidence(person?: string): StoredForkedEvidence[] {
    return this.repo.listEvidence(person)
  }

  /** Summarizes locally recorded L1 key-log forks for `GET /owners` (`{ person, at }[]`). */
  listForkedSummary(people?: readonly string[]): { readonly person: string; readonly at: number }[] {
    const allowed = people ? new Set(people) : null
    const minAt = new Map<string, number>()
    for (const ev of this.repo.listEvidence()) {
      if (allowed && !allowed.has(ev.person)) continue
      const prev = minAt.get(ev.person)
      if (prev === undefined || ev.at < prev) {
        minAt.set(ev.person, ev.at)
      }
    }
    return [...minAt.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([person, at]) => ({ person, at }))
  }

  /**
   * Local operator-only replacement of a stored key log from a previously recorded L1 evidence copy.
   * NEVER exposed on HTTP! Requires explicit `expectedHead` matching the stored evidence copy.
   */
  async replaceStoredLogFromEvidence(
    person: string,
    expectedHead: string,
  ): Promise<{
    readonly person: string
    readonly previousHead: string | null
    readonly newHead: string
    readonly firstDifferingEntry: number
    readonly identity: StoredIdentity
  }> {
    personHexOf(person)
    personHexOf(expectedHead)
    const evidence = this.repo.getEvidence(person, expectedHead)
    if (!evidence) {
      throw new HttpError(404, `No stored key-log evidence for ${person} with head ${expectedHead}.`)
    }
    const { wire, signed } = parseWireLog(evidence.log)
    const verified = await this.verify(signed)
    if (verified.status !== 'valid') {
      throw new HttpError(400, `Stored evidence log failed verification: ${verified.reason}`)
    }
    if (verified.state.person !== person || verified.state.head !== expectedHead) {
      throw new HttpError(
        409,
        `Evidence head mismatch: expected (${person}, ${expectedHead}), got (${verified.state.person}, ${verified.state.head}).`,
      )
    }
    const existing = await this.verifyStored(person)
    const firstDifferingEntry = existing ? this.firstDiffIndex(existing.state, verified.state) : 0
    if (existing) {
      // Preserve the replaced copy in evidence as well so the audit trail stays reversible.
      this.recordForkedEvidence(verified.state, existing.state, existing.record.log, 'operator-replace-previous')
    }
    const head = verified.state.entries.at(-1)!
    const replacement: StoredIdentity = {
      person: verified.state.person,
      head: verified.state.head,
      seq: head.entry.seq,
      updatedAt: new Date().toISOString(),
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: wire,
    }
    this.publication.publish(verified.state, replacement, existing, firstDifferingEntry, true)
    await this.onUpdated?.(replacement.person)
    return {
      person,
      previousHead: existing?.state.head ?? null,
      newHead: replacement.head,
      firstDifferingEntry,
      identity: replacement,
    }
  }
}
