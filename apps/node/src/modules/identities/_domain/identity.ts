import type { LogState, Signed } from '@xpscapes/protocol/keylog'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'

export const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
export const MAX_KEYLOG_ENTRIES = 128
export const MAX_KEYLOG_ENTRY_BYTES = 64 * 1024

export type WireSignedEntry = {
  readonly bytes: string
  readonly signatures: readonly string[]
}

export type StoredIdentity = {
  readonly person: string
  readonly head: string
  readonly seq: number
  readonly updatedAt: string
  readonly devices: readonly string[]
  readonly suites: readonly string[]
  readonly log: readonly WireSignedEntry[]
}

export function personHexOf(person: string): string {
  if (!PERSON_ID_RE.test(person)) {
    throw new HttpError(400, 'Expected person ID formatted as keylog1:<64 lowercase hex>.')
  }
  return person.slice('keylog1:'.length)
}

export function parseWireLog(input: unknown): { wire: WireSignedEntry[]; signed: Signed[] } {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_KEYLOG_ENTRIES) {
    throw new HttpError(400, `Key log must be a non-empty array of at most ${MAX_KEYLOG_ENTRIES} entries.`)
  }
  const wire: WireSignedEntry[] = []
  const signed: Signed[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'Each key log entry must be an object with bytes and signatures.')
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.bytes !== 'string' || !Array.isArray(obj.signatures) || obj.signatures.length > 16) {
      throw new HttpError(400, 'Invalid key log entry fields.')
    }
    const signatures: string[] = []
    for (const sig of obj.signatures) {
      if (typeof sig !== 'string' || !sig.length || sig.length > 32768) {
        throw new HttpError(400, 'Invalid signature string inside key log entry.')
      }
      signatures.push(sig)
    }
    const bytes = decodeBase64Strict(obj.bytes, MAX_KEYLOG_ENTRY_BYTES)
    wire.push({ bytes: obj.bytes, signatures })
    signed.push({ bytes, signatures })
  }
  return { wire, signed }
}

export function hasHardwareSuite(state: LogState): boolean {
  const head = state.entries.at(-1)
  if (!head) return false
  return head.entry.suites.some((suite) => suite.startsWith('sk-'))
}

/** P1: When the named key-log head contains an `sk-*` hardware device, only an `sk-*` device may sign a human act. */
export function assertHumanHardwareDevice(state: LogState, keylogHeadId: string, normalizedKey: string): void {
  const entry = state.entries.find((e) => e.id === keylogHeadId)?.entry
  if (!entry) return
  const headHasSk = entry.devices.some((device) => device.startsWith('sk-'))
  if (headHasSk && !normalizedKey.startsWith('sk-')) {
    throw new HttpError(
      403,
      'This key-log head includes a FIDO2 hardware key (sk-*); a plain or file key cannot authorize a human act.',
    )
  }
}

export function formatAllowedSigners(identities: readonly StoredIdentity[]): string {
  const lines: string[] = []
  for (const identity of identities) {
    for (const device of identity.devices) {
      lines.push(`${identity.person} ${device}`)
    }
  }
  return lines.join('\n') + (lines.length ? '\n' : '')
}
