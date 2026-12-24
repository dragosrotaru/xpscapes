import { MAX_ENTRY_SIGNATURES, MAX_LOG_ENTRIES, MAX_SIGNATURE_TEXT, type Signed } from '../../../deps.ts'
import { fromBase64, toBase64 } from '../../shared/_domain/bytes.ts'
import { list, record, string } from '../../shared/_domain/shape.ts'

/**
 * A signed record in a JSON file: its exact bytes in base64 and the armored signatures. The limits of the file are
 * those of the protocol (an entry of a guardian recovery has up to 112 signatures); `verifyLog` checks the rest.
 */
export type SignedJson = { bytes: string; signatures: string[] }

export function signedToJson(item: Signed): SignedJson {
  return { bytes: toBase64(item.bytes), signatures: [...item.signatures] }
}

export function signedFromJson(input: unknown): Signed {
  const item = record(input, ['bytes', 'signatures'])
  return {
    bytes: fromBase64(string(item.bytes, 'bytes', 262144)),
    signatures: list(item.signatures, 'signatures', MAX_ENTRY_SIGNATURES).map((s) =>
      string(s, 'A signature', MAX_SIGNATURE_TEXT),
    ),
  }
}

/** `identity/keylog.json`: the entries of a key log in order. The proof reader takes the same form. */
export function logToJson(log: readonly Signed[]): SignedJson[] {
  return log.map(signedToJson)
}

export function logFromJson(input: unknown): Signed[] {
  const entries = list(input, 'A key log', MAX_LOG_ENTRIES)
  if (!entries.length) throw Error('A key log needs a first entry.')
  return entries.map(signedFromJson)
}
