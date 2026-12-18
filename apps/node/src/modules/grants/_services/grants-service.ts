import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { safeJoin } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import type { ReleasesRepo } from '../../releases/_repo/releases-repo.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'
import {
  classifyGrantStatus,
  decodeHostGrantRecord,
  parseRawSignedHostGrant,
  verifySignedHostGrant,
  type GrantStatus,
} from '../_domain/grant.ts'
import type { GrantsRepo, StoredHostGrant } from '../_repo/grants-repo.ts'

export type GuestUsageSnapshot = {
  readonly usedRepos: number
  readonly repoBytes: number
  readonly vaultBytes: number
  readonly usedBytes: number
}

export type GrantView = {
  readonly id: string
  readonly status: GrantStatus
  readonly record: StoredHostGrant['record']
  readonly statement: StoredHostGrant['statement']
  readonly savedAt: string
  readonly usage: GuestUsageSnapshot & {
    readonly remainingBytes: number
    readonly remainingRepos: number
  }
}

export type WriteQuotaAllowance = {
  readonly enforced: boolean
  readonly remainingBytes: number | null
  readonly maxObjectBytes: number | null
}

function directoryBytes(root: string): number {
  if (!existsSync(root)) return 0
  let total = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) stack.push(full)
        else if (st.isFile()) total += st.size
      } catch {
        // Ignore transient temp files disappearing mid-walk
      }
    }
  }
  return total
}

/**
 * Enforces operator-signed Friend Hosting Grants (`xpscapes-host-grant@1`) and serialized per-guest
 * quota accounting across all four node write surfaces (repo create, Git push, releases/uploads, vault PUT).
 */
export class GrantsService {
  private readonly repo: GrantsRepo
  private readonly operator: OperatorService
  private readonly identities: IdentitiesService
  private readonly reposRepo: ReposRepo
  private readonly releasesRepo: ReleasesRepo
  readonly requireGrants: boolean
  private readonly guestLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: GrantsRepo
    operator: OperatorService
    identities: IdentitiesService
    reposRepo: ReposRepo
    releasesRepo: ReleasesRepo
    requireGrants: boolean
  }) {
    this.repo = options.repo
    this.operator = options.operator
    this.identities = options.identities
    this.reposRepo = options.reposRepo
    this.releasesRepo = options.releasesRepo
    this.requireGrants = options.requireGrants
  }

  /** Serializes concurrent quota checks + storage writes for one guest so parallel requests cannot race past maxBytes/maxRepos. */
  withGuestLock<T>(person: string, task: () => Promise<T>): Promise<T> {
    const prev = this.guestLocks.get(person) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.guestLocks.get(person) === cleanup) {
        this.guestLocks.delete(person)
      }
    })
    this.guestLocks.set(person, cleanup)
    return next
  }

  measureRepoGitBytes(repoFile: string): number {
    return directoryBytes(safeJoin(this.reposRepo.gitDir, repoFile))
  }

  measureGuestUsage(person: string): GuestUsageSnapshot {
    const ownedRepos = this.reposRepo.list().filter((m) => m.owner === person)
    let repoBytes = 0
    for (const meta of ownedRepos) {
      repoBytes += directoryBytes(safeJoin(this.reposRepo.gitDir, meta.repoFile))
      repoBytes += directoryBytes(safeJoin(this.reposRepo.mirrorsDir, meta.repoFile))
      repoBytes += directoryBytes(safeJoin(this.releasesRepo.packagesDir, meta.name))
      repoBytes += directoryBytes(safeJoin(this.releasesRepo.releasesDir, meta.name))
    }
    const vaultBytes = this.repo.getVaultBytes(person)
    return {
      usedRepos: ownedRepos.length,
      repoBytes,
      vaultBytes,
      usedBytes: repoBytes + vaultBytes,
    }
  }

  private buildView(stored: StoredHostGrant, now: Date): GrantView {
    const status = classifyGrantStatus(stored.record, now)
    const usage = this.measureGuestUsage(stored.record.guestPerson)
    return {
      id: stored.id,
      status,
      record: stored.record,
      statement: stored.statement,
      savedAt: stored.savedAt,
      usage: {
        ...usage,
        remainingBytes: Math.max(0, stored.record.maxBytes - usage.usedBytes),
        remainingRepos: Math.max(0, stored.record.maxRepos - usage.usedRepos),
      },
    }
  }

  list(now = new Date()): GrantView[] {
    return this.repo.list().map((g) => this.buildView(g, now))
  }

  get(person: string, now = new Date()): GrantView | null {
    const stored = this.repo.get(person)
    return stored ? this.buildView(stored, now) : null
  }

  async register(raw: unknown, now = new Date()): Promise<GrantView> {
    const expectedOperator = this.operator.getPinnedOperator()
    if (!expectedOperator) {
      throw new HttpError(
        409,
        'Register a signed operator statement (POST /api/v1/operator) or set XPS_NODE_OPERATOR before issuing hosting grants.',
      )
    }
    const expectedNodeKey = this.operator.nodeKey
    const preDecoded = decodeHostGrantRecord(parseRawSignedHostGrant(raw).recordBytes)

    return this.withGuestLock(preDecoded.guestPerson, async () => {
      const existing = this.repo.get(preDecoded.guestPerson)
      const extHighWater = this.operator.getGrantHighWater(preDecoded.guestPerson)
      // HG-2: Always enforce the HIGHER of local `/data/grants` and external `/keys` high-water mark so backup restore cannot roll back a revocation!
      const effectivePrev =
        extHighWater && (!existing || extHighWater.sequence >= existing.record.sequence)
          ? extHighWater
          : existing
            ? { id: existing.id, sequence: existing.record.sequence }
            : null
      const verified = await verifySignedHostGrant(raw, {
        expectedOperator,
        expectedNodeKey,
        previousGrant: effectivePrev,
        verifyOperator: (person) => this.identities.verifyStored(person),
      })
      const stored: StoredHostGrant = {
        id: verified.id,
        record: verified.record,
        statement: verified.statement,
        savedAt: now.toISOString(),
      }
      this.repo.save(stored)
      this.operator.recordGrantHighWater(preDecoded.guestPerson, {
        sequence: verified.record.sequence,
        id: verified.id,
      })
      return this.buildView(stored, now)
    })
  }

  /**
   * Checks whether `person` may perform a write on `surface` ('public' or 'vault').
   * - The node's registered operator is always exempt from `requireGrants`.
   * - When `requireGrants` is true, any non-operator without an active grant receives 403.
   * - Whenever a grant (or revocation) exists for `person`, its status, surface flags, repo cap,
   *   per-object cap, and total byte quota are strictly enforced even on open nodes.
   * - Expired grants NEVER block reads (14-day read-only grace is preserved on all GET endpoints).
   */
  assertWriteAllowed(options: {
    person: string
    surface: 'public' | 'vault'
    addRepos?: number
    addBytes?: number
    objectBytes?: number
    now?: Date
  }): WriteQuotaAllowance {
    const opPerson = this.operator.getPinnedOperator()
    const stored = this.repo.get(options.person)
    const extHighWater = this.operator.getGrantHighWater(options.person)
    // HG-2: Even if `/data/grants/` is rolled back via an older backup or wiped, block writes whenever
    // the local grant record is missing or behind the externally pinned `/keys` high-water mark!
    if (
      extHighWater &&
      (!stored ||
        stored.record.sequence < extHighWater.sequence ||
        (stored.record.sequence === extHighWater.sequence && stored.id !== extHighWater.id))
    ) {
      throw new HttpError(
        403,
        `Hosting grant for ${options.person} is behind externally pinned high-water mark (seq ${extHighWater.sequence}); writes blocked until current grant or revocation is present.`,
      )
    }
    if (!stored) {
      if (this.requireGrants && options.person !== opPerson) {
        throw new HttpError(
          403,
          'This node requires an active operator-signed Friend Hosting Grant (xpscapes-host-grant@1) to write.',
        )
      }
      return { enforced: false, remainingBytes: null, maxObjectBytes: null }
    }

    const status = classifyGrantStatus(stored.record, options.now ?? new Date())
    if (status === 'revoked') {
      throw new HttpError(403, 'Hosting grant has been revoked by the node operator.')
    }
    if (status === 'expired-grace' || status === 'expired') {
      throw new HttpError(
        403,
        'Hosting grant has expired (writes disabled; existing files remain readable during grace).',
      )
    }
    if (options.surface === 'public' && !stored.record.allowPublic) {
      throw new HttpError(403, 'Hosting grant does not allow public repository or release writes.')
    }
    if (options.surface === 'vault' && !stored.record.allowVault) {
      throw new HttpError(403, 'Hosting grant does not allow private vault writes.')
    }

    const objBytes = options.objectBytes ?? options.addBytes ?? 0
    if (stored.record.maxObjectBytes !== undefined && objBytes > stored.record.maxObjectBytes) {
      throw new HttpError(
        413,
        `Object size (${objBytes} bytes) exceeds hosting grant maxObjectBytes (${stored.record.maxObjectBytes} bytes).`,
      )
    }

    const usage = this.measureGuestUsage(options.person)
    const addRepos = options.addRepos ?? 0
    if (addRepos > 0 && usage.usedRepos + addRepos > stored.record.maxRepos) {
      throw new HttpError(
        403,
        `Hosting grant repository limit reached (${usage.usedRepos}/${stored.record.maxRepos} repositories).`,
      )
    }

    const addBytes = options.addBytes ?? 0
    if (usage.usedBytes + addBytes > stored.record.maxBytes) {
      throw new HttpError(
        413,
        `Hosting grant storage quota exceeded (${usage.usedBytes + addBytes} > ${stored.record.maxBytes} bytes).`,
      )
    }

    return {
      enforced: true,
      remainingBytes: Math.max(0, stored.record.maxBytes - usage.usedBytes),
      maxObjectBytes: stored.record.maxObjectBytes ?? null,
    }
  }

  hasVaultObject(person: string, id: string): boolean {
    return this.repo.hasVaultObject(person, id)
  }

  getVaultObjectOwners(id: string): readonly string[] {
    return this.repo.getVaultObjectOwners(id)
  }

  recordVaultObject(person: string, id: string, bytes: number): void {
    this.repo.recordVaultObject(person, id, bytes)
  }

  removeVaultObjectEverywhere(id: string): void {
    this.repo.removeVaultObjectEverywhere(id)
  }
}
