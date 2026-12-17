import { verifyLog, type Signed } from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'
import { SK_ED25519, SK_P256 } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'

export const fileLimit = 2 * 1024 * 1024
const invalid = () => new Error('Choose the signed public keylog.json file from your companion.')

function entry(row: unknown): Signed {
  if (!row || typeof row !== 'object' || Object.keys(row).length !== 2 || !('bytes' in row) || !('signatures' in row))
    throw invalid()
  const { bytes, signatures } = row
  if (
    typeof bytes !== 'string' ||
    !bytes ||
    bytes.length > 262144 ||
    !Array.isArray(signatures) ||
    !signatures.length ||
    signatures.length > 16 ||
    signatures.some((s) => typeof s !== 'string' || s.length > 32768)
  )
    throw invalid()
  const raw = atob(bytes)
  if (btoa(raw) !== bytes) throw invalid()
  return { bytes: Uint8Array.from(raw, (c) => c.charCodeAt(0)), signatures }
}

// Only the signed public entries cross the browser boundary. Ignore no extra fields.
export async function checkPublicLog(text: string) {
  const source: unknown = text.length <= fileLimit ? JSON.parse(text) : null
  if (!Array.isArray(source) || !source.length || source.length > 128) throw invalid()
  const result = await verifyLog(source.map(entry))
  if (result.status === 'cannot-verify') throw Error('This browser cannot check one of the signature types.')
  if (result.status !== 'valid') throw Error('The signatures or the order of the entries could not be verified.')
  const { person, head, entries } = result.state
  if (!entries[0]!.entry.devices.some((key) => key.startsWith(SK_ED25519 + ' ') || key.startsWith(SK_P256 + ' ')))
    throw Error('The first entry needs a FIDO2 key signature.')
  return { person, head }
}
