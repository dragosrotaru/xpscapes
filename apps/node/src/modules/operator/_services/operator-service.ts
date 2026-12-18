import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { ensureDir, readJsonOrNull, writeBytesAtomic, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import {
  generateNodeKeyPair,
  loadNodeKeyFromPem,
  signNodeChallenge,
  verifyNodeOperatorStatement,
  type NodeChallengeResponse,
  type NodeKeyMaterial,
  type NodeOperatorRecord,
  type SignedNodeOperatorStatement,
} from '../_domain/node-identity.ts'

export type StoredOperatorStatement = {
  readonly id: string
  readonly record: NodeOperatorRecord
  readonly statement: SignedNodeOperatorStatement
  readonly savedAt: string
}

export type GrantHighWaterMark = {
  readonly sequence: number
  readonly id: string
}

type ExternalNodePins = {
  readonly version: 1
  readonly operator: string | null
  readonly operatorHighWater: GrantHighWaterMark | null
  readonly grantHighWater: Record<string, GrantHighWaterMark>
}

/**
 * Manages the node's cryptographic Ed25519 identity (`nodeKey`) and anti-rollback pins (`pins.json`),
 * BOTH stored strictly OUTSIDE `dataDir` so `/data` backups never leak the node private key and a `/data`
 * restore can never roll back the pinned operator or revoked Friend Hosting Grant sequences (HG-1, HG-2, DR-11).
 */
export class OperatorService {
  readonly keyPath: string
  readonly pinsPath: string
  readonly material: NodeKeyMaterial
  readonly configuredOperator: string | null
  private readonly statementFile: string
  private readonly identities: IdentitiesService

  constructor(options: { dataDir: string; keyPath?: string; pinnedOperator?: string; identities: IdentitiesService }) {
    const absData = resolve(options.dataDir)
    const chosenKeyPath = resolve(options.keyPath ?? join(dirname(absData), `.${basename(absData)}-node-key.pem`))
    if (chosenKeyPath === absData || chosenKeyPath.startsWith(absData + sep)) {
      throw new Error(
        `XPS_NODE_KEY_PATH (${chosenKeyPath}) must reside OUTSIDE dataDir (${absData}) so data backups never contain the node private key.`,
      )
    }
    if (options.pinnedOperator !== undefined && !PERSON_ID_RE.test(options.pinnedOperator)) {
      throw new Error('XPS_NODE_OPERATOR must be a valid keylog1:<64 hex> person ID.')
    }
    this.keyPath = chosenKeyPath
    this.pinsPath = join(dirname(chosenKeyPath), `.${basename(chosenKeyPath)}.pins.json`)
    this.configuredOperator = options.pinnedOperator ?? null
    this.identities = options.identities

    const opDir = join(absData, 'operator')
    ensureDir(opDir)
    this.statementFile = join(opDir, 'statement.json')

    const existingStmt = readJsonOrNull<StoredOperatorStatement>(this.statementFile)

    if (existsSync(this.keyPath)) {
      const pem = readFileSync(this.keyPath, 'utf8')
      this.material = loadNodeKeyFromPem(pem)
    } else {
      // DR-11: Refuse silent key regeneration when this dataDir already has a bound operator statement!
      if (existingStmt) {
        throw new Error(
          `Node private key file ${this.keyPath} is missing, but ${this.statementFile} already binds this node to ${existingStmt.record.nodeKey}. Restore /keys before restarting, or explicitly rotate via a signed replacement operator statement.`,
        )
      }
      ensureDir(dirname(this.keyPath))
      const generated = generateNodeKeyPair()
      writeBytesAtomic(this.keyPath, Buffer.from(generated.privateKeyPem, 'utf8'), 0o600)
      this.material = generated.material
    }

    if (this.configuredOperator) {
      const pins = this.readPins()
      if (pins.operator && pins.operator !== this.configuredOperator) {
        throw new Error(
          `XPS_NODE_OPERATOR (${this.configuredOperator}) conflicts with externally pinned operator (${pins.operator}).`,
        )
      }
      if (!pins.operator) {
        this.savePins({ ...pins, operator: this.configuredOperator })
      }
    }
  }

  private readPins(): ExternalNodePins {
    return (
      readJsonOrNull<ExternalNodePins>(this.pinsPath) ?? {
        version: 1,
        operator: this.configuredOperator,
        operatorHighWater: null,
        grantHighWater: {},
      }
    )
  }

  private savePins(pins: ExternalNodePins): void {
    writeJsonAtomic(this.pinsPath, pins, 0o600)
  }

  get nodeKey(): string {
    return this.material.nodeKey
  }

  get publicKeySpkiBase64(): string {
    return this.material.publicKeySpkiBase64
  }

  getPinnedOperator(): string | null {
    return this.configuredOperator ?? this.readPins().operator ?? this.getOperatorStatement()?.record.operator ?? null
  }

  getGrantHighWater(guestPerson: string): GrantHighWaterMark | null {
    return this.readPins().grantHighWater[guestPerson] ?? null
  }

  recordGrantHighWater(guestPerson: string, mark: GrantHighWaterMark): void {
    const pins = this.readPins()
    const current = pins.grantHighWater[guestPerson]
    if (current && current.sequence >= mark.sequence) return
    this.savePins({
      ...pins,
      grantHighWater: { ...pins.grantHighWater, [guestPerson]: mark },
    })
  }

  challenge(nonce: string, origin: string): NodeChallengeResponse {
    return signNodeChallenge(this.material, { nonce, origin })
  }

  getOperatorStatement(): StoredOperatorStatement | null {
    const stored = readJsonOrNull<StoredOperatorStatement>(this.statementFile)
    if (!stored) return null
    if (stored.record.nodeKey !== this.nodeKey) {
      return null
    }
    return stored
  }

  async setOperatorStatement(raw: unknown): Promise<StoredOperatorStatement> {
    const pins = this.readPins()
    const existing = readJsonOrNull<StoredOperatorStatement>(this.statementFile)
    const pinnedOp = this.configuredOperator ?? pins.operator ?? existing?.record.operator ?? null
    const highWater =
      pins.operatorHighWater && (!existing || pins.operatorHighWater.sequence >= existing.record.sequence)
        ? pins.operatorHighWater
        : existing
          ? { id: existing.id, sequence: existing.record.sequence }
          : null

    const verified = await verifyNodeOperatorStatement(raw, {
      expectedNodeKey: this.nodeKey,
      previousStatement:
        pinnedOp && highWater ? { id: highWater.id, sequence: highWater.sequence, operator: pinnedOp } : null,
      verifyOperator: (person) => this.identities.verifyStored(person),
    })

    // HG-1: If an operator is pinned via XPS_NODE_OPERATOR or external pins, refuse any other operator even on seq 0!
    if (pinnedOp && verified.record.operator !== pinnedOp) {
      throw new HttpError(
        403,
        `This node is pinned to operator ${pinnedOp}; refusing statement from ${verified.record.operator}.`,
      )
    }

    const stored: StoredOperatorStatement = {
      id: verified.id,
      record: verified.record,
      statement: verified.statement,
      savedAt: new Date().toISOString(),
    }
    writeJsonAtomic(this.statementFile, stored)
    this.savePins({
      ...pins,
      operator: verified.record.operator,
      operatorHighWater: { id: verified.id, sequence: verified.record.sequence },
    })
    return stored
  }
}
