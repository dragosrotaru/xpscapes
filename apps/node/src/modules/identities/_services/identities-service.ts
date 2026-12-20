import { compareLogs, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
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
  private readonly requireHardware: boolean
  private readonly onUpdated?: (person: string) => void | Promise<void>

  constructor(options: {
    repo: IdentitiesRepo
    requireHardware: boolean
    onUpdated?: (person: string) => void | Promise<void>
  }) {
    this.repo = options.repo
    this.requireHardware = options.requireHardware
    this.onUpdated = options.onUpdated
  }

  async verifyStored(person: string): Promise<{ record: StoredIdentity; state: LogState } | null> {
    const record = this.repo.get(person)
    if (!record) return null
    const { signed } = parseWireLog(record.log)
    const checked = await verifyLog(signed)
    if (checked.status !== 'valid') {
      throw new HttpError(500, `Stored key log for ${person} failed verification: ${checked.reason}`)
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
    const verified = await verifyLog(signed)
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
        this.repo.save(updatedWithCard)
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
    this.repo.save(identity)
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
      this.repo.save(identity)
      await this.onUpdated?.(identity.person)
      return { changed: true, identity }
    }
    const relation = compareLogs(state, existing.state)
    if (relation !== 'ahead') {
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
      ...existing.record,
      head: state.head,
      seq: head.entry.seq,
      updatedAt: new Date().toISOString(),
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: wire,
    }
    this.repo.save(updated)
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
    const verified = await verifyLog(signed)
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
    this.repo.save(replacement)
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
