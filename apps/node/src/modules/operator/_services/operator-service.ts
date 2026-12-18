import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { ensureDir, readJsonOrNull, writeBytesAtomic, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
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

/**
 * Manages the node's cryptographic Ed25519 identity (`nodeKey`, stored strictly OUTSIDE `dataDir` so backups
 * never export the private key), signs fresh domain-separated liveness challenges, and stores/serves the
 * operator's monotonically chained hardware-signed `xpscapes-node-operator@1` statement.
 */
export class OperatorService {
  readonly keyPath: string
  readonly material: NodeKeyMaterial
  private readonly statementFile: string
  private readonly identities: IdentitiesService

  constructor(options: { dataDir: string; keyPath?: string; identities: IdentitiesService }) {
    const absData = resolve(options.dataDir)
    const chosenKeyPath = resolve(options.keyPath ?? join(dirname(absData), `.${basename(absData)}-node-key.pem`))
    if (chosenKeyPath === absData || chosenKeyPath.startsWith(absData + sep)) {
      throw new Error(
        `XPS_NODE_KEY_PATH (${chosenKeyPath}) must reside OUTSIDE dataDir (${absData}) so data backups never contain the node private key.`,
      )
    }
    this.keyPath = chosenKeyPath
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
  }

  get nodeKey(): string {
    return this.material.nodeKey
  }

  get publicKeySpkiBase64(): string {
    return this.material.publicKeySpkiBase64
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
    const existing = readJsonOrNull<StoredOperatorStatement>(this.statementFile)
    const verified = await verifyNodeOperatorStatement(raw, {
      expectedNodeKey: this.nodeKey,
      previousStatement: existing
        ? { id: existing.id, sequence: existing.record.sequence, operator: existing.record.operator }
        : null,
      verifyOperator: (person) => this.identities.verifyStored(person),
    })
    const stored: StoredOperatorStatement = {
      id: verified.id,
      record: verified.record,
      statement: verified.statement,
      savedAt: new Date().toISOString(),
    }
    writeJsonAtomic(this.statementFile, stored)
    return stored
  }
}
