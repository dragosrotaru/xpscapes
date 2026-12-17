import { compareLogs, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { HttpError } from '../../../lib/http.ts'
import { hasHardwareSuite, parseWireLog, personHexOf, type StoredIdentity } from '../_domain/identity.ts'
import type { IdentitiesRepo } from '../_repo/identities-repo.ts'

export class IdentitiesService {
  private readonly repo: IdentitiesRepo
  private readonly requireHardware: boolean
  private readonly onUpdated?: (person: string) => void

  constructor(options: { repo: IdentitiesRepo; requireHardware: boolean; onUpdated?: (person: string) => void }) {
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
    const rawLog =
      body && typeof body === 'object' && !Array.isArray(body) && 'log' in body
        ? (body as Record<string, unknown>).log
        : body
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

    const existing = await this.verifyStored(nextState.person)
    if (existing) {
      const relation = compareLogs(nextState, existing.state)
      if (relation === 'same') {
        return { status: 200, identity: existing.record }
      }
      if (relation === 'behind') {
        throw new HttpError(409, 'Key log rollback refused: submitted log is behind the current head.')
      }
      if (relation === 'conflict' || relation === 'other-person') {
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
    }
    this.repo.save(identity)
    this.onUpdated?.(identity.person)
    return { status: existing ? 200 : 201, identity }
  }
}
