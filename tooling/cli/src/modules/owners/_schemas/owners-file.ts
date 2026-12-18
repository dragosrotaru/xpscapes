import { MAX_CHANGE_TEXT, MAX_LOG_ENTRIES, type Signed } from '../../../deps.ts'
import { fromBase64, toBase64 } from '../../shared/_domain/bytes.ts'
import { record } from '../../shared/_domain/shape.ts'
import { logToJson, signedFromJson, type SignedJson } from '../../identity/_schemas/keylog.ts'

/**
 * An owners file in `releases/` of a Scape folder (docs/packages/protocol/policy-change.md, 'The owners file'): one
 * change of owners or one resolve record, with the key logs that a reader needs for it: the log of each approving owner
 * up to the anchor, the log of each new owner up to the head that the joins name.
 *
 *   { "record": "<base64 of the record bytes>", "logs": [ [ { "bytes": "<base64>", "signatures": ["..."] } ] ] }
 *
 * Exactly these 2 keys. No name, no path and no private key. The node route takes the same body.
 */
export type OwnersFile = { record: Uint8Array; logs: Signed[][] }
export type OwnersFileJson = { record: string; logs: SignedJson[][] }

/** An owners file is at most 2 MiB. */
export const MAX_OWNERS_FILE = 2 * 1024 * 1024
/** An owners file holds at most this number of key logs, one for each person. */
export const MAX_OWNERS_LOGS = 32

/**
 * A list of key logs: at most `max` logs, each with 1 to 128 entries of at most 16 signatures. The form of the
 * field `logs` of an owners file, and of `logs.json` in the private folder. Each limit error names the list and
 * the limit. A log is not verified here.
 */
export function logsFromJson(input: unknown, max: number): Signed[][] {
  if (!Array.isArray(input)) throw Error('The list logs is not a list.')
  if (input.length > max) throw Error(`The list logs holds more than ${max} key logs.`)
  return input.map((entries: unknown) => {
    if (!Array.isArray(entries) || !entries.length)
      throw Error('A key log of the list logs is not a list with a first entry.')
    if (entries.length > MAX_LOG_ENTRIES)
      throw Error(`A key log of the list logs holds more than ${MAX_LOG_ENTRIES} entries.`)
    // `signedFromJson` refuses an entry with more than 16 signatures (the limit of `proof.ts` of scape-core).
    return entries.map(signedFromJson)
  })
}

export function logsToJson(logs: readonly (readonly Signed[])[]): SignedJson[][] {
  return logs.map((log) => logToJson(log))
}

/** Reads the JSON value of an owners file: the exact form and each limit. It throws the reason. */
export function ownersFileFromJson(input: unknown): OwnersFile {
  const o = record(input, ['record', 'logs'])
  if (typeof o.record !== 'string' || !o.record.length || o.record.length > MAX_CHANGE_TEXT)
    throw Error(`The field record is not a base64 text of at most ${MAX_CHANGE_TEXT} characters.`)
  // `fromBase64` refuses each spelling of the bytes but the usual one: the text round-trips.
  const bytes = fromBase64(o.record)
  return { record: bytes, logs: logsFromJson(o.logs, MAX_OWNERS_LOGS) }
}

/** The JSON value of an owners file. It checks the same form and limits as the reader. */
export function ownersFileToJson(file: OwnersFile): OwnersFileJson {
  const json = { record: toBase64(file.record), logs: logsToJson(file.logs) }
  ownersFileFromJson(json)
  return json
}
