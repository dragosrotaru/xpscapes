import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import {
  derivePackageId,
  MAX_PKG_RECORD_BYTES,
  PKG_KINDS,
  PKG_NAMESPACE,
  readPackageRecord,
  type PackageKind,
  type PackageRecord,
  type SignedPackageStatement,
} from '@xpscapes/protocol/pkg'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { decodeBase64Strict, encodeBase64, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice } from '../../identities/_domain/identity.ts'

export {
  MAX_PKG_RECORD_BYTES,
  PKG_ID_RE,
  PKG_KINDS,
  PKG_NAMESPACE,
  PKG_TAG_RE,
  type PackageBody,
  type PackageKind,
  type PackageManifest,
  type PackageRecord,
  type SignedPackageStatement,
} from '@xpscapes/protocol/pkg'

export const MAX_PACKAGE_HISTORY = 256
export const PACKAGE_LIST_LIMIT = 100
export const PACKAGE_HISTORY_LIMIT = 32
export const MAX_PACKAGE_STATEMENT_BYTES = 220 * 1024

const PKG_KIND_SET: ReadonlySet<string> = new Set(PKG_KINDS)

export function isPackageKind(value: string): value is PackageKind {
  return PKG_KIND_SET.has(value)
}

export async function decodePackageRecord(bytes: Uint8Array, now = new Date()): Promise<PackageRecord> {
  try {
    const body = readPackageRecord(bytes, now)
    const pkgId = body.package ?? (await derivePackageId(bytes))
    return { ...body, package: pkgId }
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid package record.')
  }
}

export function isPackageExpired(record: Pick<PackageRecord, 'expires'>, now = new Date()): boolean {
  if (record.expires === undefined) return false
  const expMs = Date.parse(record.expires)
  return !Number.isFinite(expMs) || now.getTime() >= expMs
}

/**
 * Cryptographically verifies an author's hardware-signed `xpscapes-pkg@1` statement
 * using STRICT VERIFY-BEFORE-PARSE (verifies SSHSIG over raw bytes BEFORE decoding `csexp1`).
 */
export async function verifySignedPackageStatement(
  raw: unknown,
  options: {
    previousPackage?: {
      readonly id: string
      readonly package: string
      readonly sequence: number
      readonly author: string
    } | null
    verifyAuthor: (person: string) => Promise<{ state: LogState } | null>
    now?: Date
  },
): Promise<{ id: string; record: PackageRecord; statement: SignedPackageStatement }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected package statement object with recordBytesBase64 and signer.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new HttpError(400, 'Malformed package statement payload.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new HttpError(400, 'Malformed signer in package statement.')
  }

  if (signer.signature.length > 32768 || signer.key.length > 16384) {
    throw new HttpError(413, 'Package signer data is too large.')
  }
  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, MAX_PKG_RECORD_BYTES)
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new HttpError(400, 'Invalid signer public key in package statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify hardware SSHSIG over raw bytes BEFORE decoding csexp1!
  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: PKG_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `package signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const now = options.now ?? new Date()
  const record = await decodePackageRecord(recordBytes, now)
  if (record.sequence >= MAX_PACKAGE_HISTORY) {
    throw new HttpError(400, `Package history exceeds ${MAX_PACKAGE_HISTORY} issues.`)
  }
  if (isPackageExpired(record, now)) {
    throw new HttpError(400, 'package statement is already expired.')
  }

  const verifiedAuthor = await options.verifyAuthor(record.author)
  if (!verifiedAuthor) {
    throw new HttpError(403, 'Author identity key log is not registered on this node.')
  }
  const stmtId = await recordId('stmt1', recordBytes)
  const deviceCheck = signerAt(verifiedAuthor.state, signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Author signer device rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(verifiedAuthor.state, signer.keylog, normalizedKey)

  if (options.previousPackage) {
    if (record.author !== options.previousPackage.author) {
      throw new HttpError(403, 'Package author mismatch: another person cannot overwrite this pkg1 ID.')
    }
    if (
      record.package !== options.previousPackage.package ||
      record.sequence !== options.previousPackage.sequence + 1 ||
      record.previous !== options.previousPackage.id
    ) {
      throw new HttpError(
        409,
        `Package sequence conflict: expected sequence ${options.previousPackage.sequence + 1} with previous ${options.previousPackage.id}.`,
      )
    }
  } else if (record.sequence !== 0 || record.previous !== null) {
    throw new HttpError(409, 'First statement for a package must have sequence 0 and previous: null.')
  }

  const statement: SignedPackageStatement = {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
  }
  if (Buffer.byteLength(JSON.stringify(statement)) > MAX_PACKAGE_STATEMENT_BYTES) {
    throw new HttpError(413, 'Package statement is too large.')
  }
  return { id: stmtId, record, statement }
}
