import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import {
  derivePromptId,
  MAX_PROMPT_RECORD_BYTES,
  PROMPT_NAMESPACE,
  readPromptBody,
  type PromptRecord,
  type SignedPromptStatement,
} from '@xpscapes/protocol/prompt'
import { recordId } from '@xpscapes/protocol/record'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { isHardwareSuite } from '@xpscapes/protocol/suites'
import { decodeBase64Strict, encodeBase64, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice } from '../../identities/_domain/identity.ts'

export {
  MAX_PROMPT_RECORD_BYTES,
  PROMPT_ID_RE,
  PROMPT_NAMESPACE,
  type PromptAttachment,
  type PromptRecord,
  type PromptVisibility,
  type SignedPromptStatement,
} from '@xpscapes/protocol/prompt'

export const PROMPT_LIST_LIMIT = 100
export const MAX_PROMPT_STATEMENT_BYTES = 96 * 1024

export function decodePromptRecord(bytes: Uint8Array, now = new Date()): PromptRecord {
  try {
    return readPromptBody(bytes, now)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid prompt record.')
  }
}

/**
 * Cryptographically verifies an author's hardware-signed `xpscapes-prompt@1` statement
 * using STRICT VERIFY-BEFORE-PARSE and enforces the strict public privacy gate (`visibility === 'venue'` only).
 */
export async function verifySignedPromptStatement(
  raw: unknown,
  options: {
    verifyAuthor: (person: string) => Promise<{ state: LogState } | null>
    requireHardware?: boolean
    now?: Date
  },
): Promise<{ id: string; prompt: string; record: PromptRecord; statement: SignedPromptStatement }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Expected prompt statement object with recordBytesBase64 and signer.')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.signer || typeof obj.signer !== 'object') {
    throw new HttpError(400, 'Malformed prompt statement payload.')
  }
  const signer = obj.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new HttpError(400, 'Malformed signer in prompt statement.')
  }

  if (signer.signature.length > 32768 || signer.key.length > 16384) {
    throw new HttpError(413, 'Prompt signer data is too large.')
  }
  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, MAX_PROMPT_RECORD_BYTES)
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new HttpError(400, 'Invalid signer public key in prompt statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify hardware SSHSIG over raw bytes BEFORE decoding csexp1!
  const sigCheck = await verifySignature(signer.signature, recordBytes, {
    namespace: PROMPT_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `prompt signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const now = options.now ?? new Date()
  const record = decodePromptRecord(recordBytes, now)

  // STRICT PRIVACY GATE: private and circle prompts stay encrypted in the Vault; only venue prompts may be stored publicly.
  if (record.visibility !== 'venue') {
    throw new HttpError(
      400,
      `Public prompt storage only accepts visibility "venue" (received "${record.visibility}"); private and circle prompts must stay encrypted in your Vault.`,
    )
  }

  const verifiedAuthor = await options.verifyAuthor(record.author)
  if (!verifiedAuthor) {
    throw new HttpError(403, 'Author identity key log is not registered on this node.')
  }
  const [promptId, stmtId] = await Promise.all([derivePromptId(recordBytes), recordId('stmt1', recordBytes)])
  const deviceCheck = signerAt(verifiedAuthor.state, signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Author signer device rejected: ${deviceCheck.reason}`)
  }
  if (options.requireHardware && !isHardwareSuite(normalizedKey)) {
    throw new HttpError(403, 'This node requires a FIDO2 hardware key to sign prompt statements.')
  }
  assertHumanHardwareDevice(verifiedAuthor.state, signer.keylog, normalizedKey)

  const statement: SignedPromptStatement = {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
  }
  if (Buffer.byteLength(JSON.stringify(statement)) > MAX_PROMPT_STATEMENT_BYTES) {
    throw new HttpError(413, 'Prompt statement is too large.')
  }

  return { id: stmtId, prompt: promptId, record, statement }
}
