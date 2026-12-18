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
  readonly record: NodeOperatorRecord
  readonly statement: SignedNodeOperatorStatement
  readonly savedAt: string
}

/**
 * Manages the node's cryptographic Ed25519 identity (`nodeKey`, stored strictly OUTSIDE `dataDir` so backups
 * never export the private key), signs fresh liveness challenges, and stores/serves the operator's signed
 * `xpscapes-node-operator@1` attestation.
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

    if (existsSync(this.keyPath)) {
      const pem = readFileSync(this.keyPath, 'utf8')
      this.material = loadNodeKeyFromPem(pem)
    } else {
      ensureDir(dirname(this.keyPath))
      const generated = generateNodeKeyPair()
      writeBytesAtomic(this.keyPath, Buffer.from(generated.privateKeyPem, 'utf8'), 0o600)
      this.material = generated.material
    }

    const opDir = join(absData, 'operator')
    ensureDir(opDir)
    this.statementFile = join(opDir, 'statement.json')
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
    return readJsonOrNull<StoredOperatorStatement>(this.statementFile)
  }

  async setOperatorStatement(raw: unknown): Promise<StoredOperatorStatement> {
    const verified = await verifyNodeOperatorStatement(raw, {
      expectedNodeKey: this.nodeKey,
      verifyOperator: (person) => this.identities.verifyStored(person),
    })
    const stored: StoredOperatorStatement = {
      record: verified.record,
      statement: verified.statement,
      savedAt: new Date().toISOString(),
    }
    writeJsonAtomic(this.statementFile, stored)
    return stored
  }
}
