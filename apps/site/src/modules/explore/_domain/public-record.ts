import {
  MAX_ENTRY_BYTES,
  MAX_ENTRY_SIGNATURES,
  MAX_LOG_ENTRIES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type LogState,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'

export function invalid(): never {
  throw Error('The node returned an invalid signed record.')
}

export function fields(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

export function base64(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(limit / 3) * 4) invalid()
  const raw = atob(value)
  if (raw.length > limit || btoa(raw) !== value) invalid()
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

export async function verifyPerson(raw: unknown, person: string): Promise<LogState> {
  const { log, head, person: claimed } = fields(raw)
  if (!Array.isArray(log) || log.length < 1 || log.length > MAX_LOG_ENTRIES || claimed !== person) invalid()
  const checked = await verifyLog(
    log.map((item) => {
      const { bytes, signatures } = fields(item)
      if (
        !Array.isArray(signatures) ||
        signatures.length < 1 ||
        signatures.length > MAX_ENTRY_SIGNATURES ||
        signatures.some((s) => typeof s !== 'string' || s.length > MAX_SIGNATURE_TEXT)
      )
        invalid()
      return { bytes: base64(bytes, MAX_ENTRY_BYTES), signatures }
    }),
  )
  if (checked.status === 'cannot-verify') {
    const count = checked.missingGuardians?.length
    if (count)
      throw Error(
        `Explorer needs the public key logs for ${count} ${count === 1 ? 'guardian' : 'guardians'} to check this recovery.`,
      )
    throw Error('Explorer cannot verify all the evidence in this public key log.')
  }
  if (checked.status !== 'valid' || checked.state.person !== person || checked.state.head !== head)
    throw Error('The public key log does not match this identity.')
  return checked.state
}
