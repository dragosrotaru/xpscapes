import {
  compareLogs,
  MAX_ENTRY_SIGNATURES,
  MAX_LOG_ENTRIES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type Signed,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'

export const fileLimit = 2 * 1024 * 1024
const invalid = () => new Error('Choose the signed public keylog.json file.')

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
    signatures.length > MAX_ENTRY_SIGNATURES ||
    signatures.some((s) => typeof s !== 'string' || s.length > MAX_SIGNATURE_TEXT)
  )
    throw invalid()
  const raw = atob(bytes)
  if (btoa(raw) !== bytes) throw invalid()
  return { bytes: Uint8Array.from(raw, (c) => c.charCodeAt(0)), signatures }
}

// Only the signed public entries cross the browser boundary. Ignore no extra fields.
async function read(text: string) {
  if (text.length > fileLimit || new TextEncoder().encode(text).length > fileLimit) throw invalid()
  let entries: Signed[]
  try {
    const source: unknown = JSON.parse(text)
    if (!Array.isArray(source) || !source.length || source.length > MAX_LOG_ENTRIES) throw invalid()
    entries = source.map(entry)
  } catch {
    // A syntax error can contain part of the selected file.
    throw invalid()
  }
  const result = await verifyLog(entries)
  if (result.status === 'cannot-verify') {
    const count = result.missingGuardians?.length
    if (count)
      throw Error(
        `This browser needs the public key logs for ${count} ${count === 1 ? 'guardian' : 'guardians'} to check this recovery. ` +
          'Check the account in Vault with those contacts saved.',
      )
    throw Error('This browser cannot verify all the evidence in this key log.')
  }
  if (result.status !== 'valid') throw Error('The signatures or the order of the entries could not be verified.')
  return result.state
}

// Keep the verified first copy in this tab. Replacing its file on disk cannot change the comparison.
export async function checkPublicLog(text: string) {
  const first = await read(text)
  async function compare(other: string) {
    const second = await read(other)
    const status = compareLogs(second, first)
    const summary = { person: second.person, head: second.head, count: second.entries.length }
    if (status === 'conflict') {
      const at = second.entries.findIndex((item, i) => item.id !== first.entries[i]?.id)
      return {
        ...summary,
        status,
        at,
        shared: first.entries[at - 1]!.id,
        original: first.entries[at]!.id,
        alternative: second.entries[at]!.id,
      }
    }
    return { ...summary, status }
  }
  return { person: first.person, head: first.head, count: first.entries.length, compare }
}
export type CheckedLog = Awaited<ReturnType<typeof checkPublicLog>>
export type Comparison = Awaited<ReturnType<CheckedLog['compare']>>
