import { decodeRecord, encodeRecord, hex, recordId, type Value } from '../../release/_domain/record.ts'
import { KEY_TYPES, readPublicKey, verifySignature, XPSCAPES_APPLICATIONS, type Policy } from './sshsig.ts'

/**
 * The key log of a person: a chain of signed entries that says which device keys speak for the person.
 *
 * - The first entry names the first device keys. The ID of the person is the hash of that entry, so it never
 *   depends on a host, a name or a key that can be lost.
 * - Device keys sign content only. They can never change the log.
 * - Each entry commits to the next rotation keys by their SHA-384 hash. To change the log, the person reveals
 *   one of them and signs with it. A thief of a device cannot rotate: the rotation key was never on the device.
 *   A key that any entry had as a device can never rotate the log.
 * - Each statement of the person names the head of the log that it was signed under. A device that a later
 *   entry removes keeps only the statements that the removing entry lists as kept. So a stolen key cannot
 *   sign with an old head and an old date after its removal. A reader can also give a proof that a kept
 *   statement follows the statement under check (for releases: a chain of hashes), see `signerAt`.
 */

export const KEYLOG_NAMESPACE = 'xpscapes-keylog@1'

export type Entry = {
  v: 1
  kind: 'inception' | 'rotation'
  seq: number
  /** The ID of the entry before. None for the first one. */
  previous: string | null
  /** The device keys after this entry, as `.pub` lines with no comment. */
  devices: string[]
  /** `sha384:` and the hash of each next rotation key blob. */
  next: string[]
  /** For a rotation: the rotation key that the entry before committed to. */
  reveal: string | null
  /** For a rotation that removes devices: the statements of those devices that the person keeps. */
  retain: string[]
  /** The key types that a statement needs, one signature for each. */
  suites: string[]
}

export type Signed = { bytes: Uint8Array; signatures: string[] }

export type LogState = {
  person: string
  head: string
  entries: { id: string; entry: Entry }[]
}

export type LogResult =
  | { status: 'valid'; state: LogState }
  | { status: 'invalid'; at: number; reason: string }
  | { status: 'cannot-verify'; at: number; reason: string }

/** The commitment to a rotation key: its blob hashed with SHA-384. */
export async function commitment(publicKey: string): Promise<string> {
  return 'sha384:' + (await hex('SHA-384', readPublicKey(publicKey).blob))
}

/** A `.pub` line with no comment: the form of a key in a log. */
export function keyLine(publicKey: string): string {
  const { type, blob } = readPublicKey(publicKey)
  return type + ' ' + btoa(String.fromCharCode(...blob))
}

export function encodeEntry(entry: Entry): Uint8Array {
  return encodeRecord(entry as unknown as Value)
}

const strings = (list: unknown) => Array.isArray(list) && list.every((x) => typeof x === 'string')

function decodeEntry(bytes: Uint8Array): Entry {
  const entry = decodeRecord(bytes) as unknown as Entry
  if (
    typeof entry !== 'object' ||
    entry === null ||
    entry.v !== 1 ||
    (entry.kind !== 'inception' && entry.kind !== 'rotation') ||
    !Number.isSafeInteger(entry.seq) ||
    !strings(entry.devices) ||
    !strings(entry.next) ||
    !strings(entry.retain) ||
    !strings(entry.suites) ||
    Object.keys(entry).length !== 9
  )
    throw new Error('The entry does not have the fields of a key log entry.')
  return entry
}

/** A signature of a human act: a hardware key must show a touch and a PIN. */
function human(key: string): Policy {
  return {
    namespace: KEYLOG_NAMESPACE,
    key: readPublicKey(key).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  }
}

/** Checks a key log from its first entry to its head. */
export async function verifyLog(log: readonly Signed[]): Promise<LogResult> {
  const entries: { id: string; entry: Entry }[] = []
  for (let at = 0; at < log.length; at++) {
    const { bytes, signatures } = log[at]!
    let entry: Entry
    try {
      entry = decodeEntry(bytes)
    } catch (error) {
      return { status: 'invalid', at, reason: error instanceof Error ? error.message : String(error) }
    }
    const invalid = (reason: string): LogResult => ({ status: 'invalid', at, reason })
    if (entry.seq !== at) return invalid('The entry has the wrong number.')
    if (!entry.devices.length || !entry.next.length || !entry.suites.length)
      return invalid('An entry needs device keys, next rotation keys and suites.')
    for (const suite of entry.suites) {
      if (!(KEY_TYPES as readonly string[]).includes(suite)) return invalid(`The suite ${suite} is not known.`)
      if (!entry.devices.some((d) => d.startsWith(suite + ' ')))
        return invalid(`No device can sign the suite ${suite}.`)
    }
    // A rotation key is never a device key: the two must stay apart.
    for (const device of entry.devices) {
      if (keyLine(device) !== device) return invalid('A device key must be a .pub line with no comment.')
      if (entry.next.includes(await commitment(device))) return invalid('A device key is also a next rotation key.')
    }
    const id = await recordId('keylog1', bytes)
    let signers: string[]
    if (at === 0) {
      if (entry.kind !== 'inception' || entry.previous !== null || entry.reveal !== null || entry.retain.length)
        return invalid('The first entry must be an inception with nothing before it.')
      // Each first device proves that the person holds it.
      signers = entry.devices
    } else {
      const before = entries[at - 1]!
      if (entry.kind !== 'rotation' || entry.previous !== before.id || entry.reveal === null)
        return invalid('A later entry must be a rotation that names the entry before it.')
      if (!before.entry.next.includes(await commitment(entry.reveal)))
        return invalid('The rotation key was not committed in the entry before. A device key cannot change the log.')
      // Also a key that an older entry had as a device, and that a later entry removed. A thief of that device
      // must never change the log, even when an entry names the key as a next rotation key by mistake.
      const reveal = keyLine(entry.reveal)
      if (entries.some((earlier) => earlier.entry.devices.includes(reveal)))
        return invalid('A key that is or was a device key cannot rotate the log.')
      signers = [entry.reveal]
    }
    if (signatures.length !== signers.length) return invalid('The entry has the wrong number of signatures.')
    for (const signer of signers) {
      let found = false
      for (const signature of signatures) {
        const result = await verifySignature(signature, bytes, human(signer))
        if (result.status === 'valid') found = true
        if (result.status === 'unsupported') return { status: 'cannot-verify', at, reason: result.reason }
      }
      if (!found) return invalid('A signature of the entry is missing or bad.')
    }
    entries.push({ id, entry })
  }
  if (!entries.length) return { status: 'invalid', at: 0, reason: 'The log is empty.' }
  return { status: 'valid', state: { person: entries[0]!.id, head: entries.at(-1)!.id, entries } }
}

/** How two copies of the log of one person relate. Two different entries at one number are a conflict. */
export function compareLogs(a: LogState, b: LogState): 'same' | 'ahead' | 'behind' | 'conflict' | 'other-person' {
  if (a.person !== b.person) return 'other-person'
  const shared = Math.min(a.entries.length, b.entries.length)
  for (let i = 0; i < shared; i++) if (a.entries[i]!.id !== b.entries[i]!.id) return 'conflict'
  return a.entries.length === b.entries.length ? 'same' : a.entries.length > b.entries.length ? 'ahead' : 'behind'
}

export type SignerCheck = { status: 'valid'; at: number } | { status: 'invalid' | 'cannot-verify'; reason: string }

/**
 * May this device key sign for the person a statement that names `head`? The head must be in the log, the key
 * must be a device there, and a later removal of the key must keep the statement. Only the first entry without
 * the key counts. It keeps the statement when its `retain` lists the ID of the statement, or when `covers` is
 * true for an ID of its `retain`. With no `covers` only the ID of the statement itself counts.
 */
export function signerAt(
  state: LogState,
  head: string,
  device: string,
  statement: string,
  /** True when a kept statement with this ID also keeps the statement under check. */
  covers?: (retained: string) => boolean,
): SignerCheck {
  const at = state.entries.findIndex((e) => e.id === head)
  if (at < 0)
    return { status: 'cannot-verify', reason: 'The statement names a head that this copy of the log does not have.' }
  const key = keyLine(device)
  if (!state.entries[at]!.entry.devices.includes(key))
    return { status: 'invalid', reason: 'The key was not a device at that head.' }
  for (let later = at + 1; later < state.entries.length; later++) {
    const entry = state.entries[later]!.entry
    if (!entry.devices.includes(key))
      return entry.retain.includes(statement) ||
        (typeof covers === 'function' && entry.retain.some((retained) => covers(retained)))
        ? { status: 'valid', at }
        : { status: 'invalid', reason: 'A later entry removed the key and did not keep this statement.' }
  }
  return { status: 'valid', at }
}
