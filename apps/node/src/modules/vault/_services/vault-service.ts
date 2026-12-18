import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { keyLine, signerAt } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, HttpError, readBodyBytes } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { assertHumanHardwareDevice } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { decodeVaultPutRecord, parseVaultId, VAULT_PUT_NAMESPACE } from '../_domain/vault-auth.ts'
import type { VaultRepo } from '../_repo/vault-repo.ts'

export class VaultService {
  private readonly repo: VaultRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly maxVaultBytes: number
  private readonly maxClockSkewMs: number

  constructor(options: {
    repo: VaultRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
    maxVaultBytes: number
    maxClockSkewMs: number
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
    this.maxVaultBytes = options.maxVaultBytes
    this.maxClockSkewMs = options.maxClockSkewMs
  }

  get(id: string): Uint8Array | null {
    parseVaultId(id)
    this.operator?.assertNotTombstoned('vault', id)
    return this.repo.get(id)
  }

  /**
   * Stores an opaque ciphertext blob (`cipher1:`) or PQ key envelope (`env1:`) after verifying:
   * 1. `X-XP-Auth` signed `xpscapes-vault-put@1` record bound to this node origin and listing `id`
   * 2. Exact SHA-256 of the raw body bytes equals the hex digest in `id`
   * The node never parses or sees plaintext.
   */
  async put(
    id: string,
    req: IncomingMessage,
    expectedOrigin: string,
    now = new Date(),
  ): Promise<{ status: 200 | 201; id: string; bytes: number }> {
    const { hex } = parseVaultId(id)
    this.operator?.assertNotTombstoned('vault', id)
    const rawHeader = req.headers['x-xp-auth']
    if (typeof rawHeader !== 'string' || !rawHeader.length) {
      throw new HttpError(401, 'Missing X-XP-Auth header (base64 JSON { recordBytesBase64, signer }).')
    }
    let parsedHeader: unknown
    try {
      const decoded = decodeBase64Strict(rawHeader, 128 * 1024)
      parsedHeader = JSON.parse(new TextDecoder().decode(decoded)) as unknown
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, 'Malformed X-XP-Auth header.')
    }
    if (!parsedHeader || typeof parsedHeader !== 'object' || Array.isArray(parsedHeader)) {
      throw new HttpError(400, 'X-XP-Auth must decode to a JSON object.')
    }
    const auth = parsedHeader as Record<string, unknown>
    const recordBytes = decodeBase64Strict(String(auth.recordBytesBase64 ?? ''), 64 * 1024)
    const signer = auth.signer as Record<string, unknown> | undefined
    if (
      !signer ||
      typeof signer !== 'object' ||
      typeof signer.key !== 'string' ||
      typeof signer.keylog !== 'string' ||
      typeof signer.signature !== 'string'
    ) {
      throw new HttpError(400, 'Missing signer { key, keylog, signature } in X-XP-Auth.')
    }

    const record = decodeVaultPutRecord(recordBytes, expectedOrigin, now, this.maxClockSkewMs)
    if (!record.ids.includes(id)) {
      throw new HttpError(403, `Signed vault-put record does not authorize object ${id}.`)
    }

    const owner = await this.identities.verifyStored(record.owner)
    if (!owner) {
      throw new HttpError(403, 'Vault owner identity is not registered on this node.')
    }
    let normalizedKey: string
    try {
      normalizedKey = keyLine(signer.key)
    } catch {
      throw new HttpError(400, 'Invalid signer public key format.')
    }
    const stmtId = await recordId('stmt1', recordBytes)
    const deviceCheck = signerAt(owner.state, signer.keylog, normalizedKey, stmtId)
    if (deviceCheck.status !== 'valid') {
      throw new HttpError(403, `Vault signer device rejected: ${deviceCheck.reason}`)
    }
    assertHumanHardwareDevice(owner.state, signer.keylog, normalizedKey)
    const sigCheck = await verifySignature(signer.signature, recordBytes, {
      namespace: VAULT_PUT_NAMESPACE,
      key: readPublicKey(normalizedKey).blob,
      application: XPSCAPES_APPLICATIONS,
      present: true,
      verified: true,
    })
    if (sigCheck.status !== 'valid') {
      throw new HttpError(403, `vault-put signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
    }

    const runPut = async (): Promise<{ status: 200 | 201; id: string; bytes: number }> => {
      const allowance = this.grants?.assertWriteAllowed({ person: record.owner, surface: 'vault', now })
      const effectiveMax = Math.min(
        this.maxVaultBytes,
        allowance?.remainingBytes ?? this.maxVaultBytes,
        allowance?.maxObjectBytes ?? this.maxVaultBytes,
      )
      const body = await readBodyBytes(req, effectiveMax)
      const actualHex = createHash('sha256').update(body).digest('hex')
      if (actualHex !== hex) {
        throw new HttpError(400, `Vault object digest mismatch: expected ${hex}, got ${actualHex}.`)
      }

      const existed = this.repo.exists(id)
      const alreadyOwned = this.grants?.hasVaultObject(record.owner, id) ?? false
      if (!existed || !alreadyOwned) {
        // HG-8: Always charge each distinct guest who claims a vault blob and record multi-owner refcounts.
        this.grants?.assertWriteAllowed({
          person: record.owner,
          surface: 'vault',
          addBytes: body.byteLength,
          objectBytes: body.byteLength,
          now,
        })
        if (!existed) {
          this.repo.put(id, body)
        }
        this.grants?.recordVaultObject(record.owner, id, body.byteLength)
      }
      return { status: existed ? 200 : 201, id, bytes: body.byteLength }
    }
    return this.grants ? this.grants.withGuestLock(record.owner, runPut) : runPut()
  }
}
