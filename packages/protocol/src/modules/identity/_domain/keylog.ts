import { decodeRecord, encodeRecord, hex, recordId, type Value } from '../../release/_domain/record.ts'
import { KEY_TYPES, readPublicKey, verifySignature, XPSCAPES_APPLICATION, type Policy } from './sshsig.ts'

/**
 * The key log of a person: a chain of signed entries that says which device keys speak for the person.
 *
 * - The first entry names the first device keys. The ID of the person is the hash of that entry, so it never
 *   depends on a host, a name or a key that can be lost.
 * - Device keys sign content only. They can never change the log.
 * - Each entry commits to the next rotation keys by their SHA-384 hash. To change the log, the person reveals
 *   one of them and signs with it. A thief of a device cannot rotate: the rotation key was never on the device.
 *   A key that any entry had as a device can never rotate the log, and a key that rotated the log can never be
 *   a device.
 * - Each device key of the first entry signs it. A rotation is signed by the rotation key that it reveals and by
 *   each device key that it adds, so a log can name only a device that the person holds. An entry names a device
 *   key once. Each key has one form (`readPublicKey` refuses each other form), so two keys are the same key when
 *   their key lines (`keyLine`) are equal.
 * - A log has at most `MAX_LOG_ENTRIES` entries. An entry has at most `MAX_ENTRY_BYTES` bytes,
 *   `MAX_ENTRY_SIGNATURES` signatures of at most `MAX_SIGNATURE_TEXT` characters each, `MAX_ENTRY_DEVICES` device
 *   keys and `MAX_ENTRY_NEXT` next rotation keys. `verifyLog` checks these limits before any hash or signature.
 * - Each statement of the person names the head of the log that it was signed under. A device that a later
 *   entry removes keeps only the statements that the removing entry lists as kept. So a stolen key cannot
 *   sign with an old head and an old date after its removal. A reader can also give a proof that a kept
 *   statement follows the statement under check (for releases: a chain of hashes), see `signerAt`.
 * - A rotation entry can anchor records: the person approves each of them with the rotation key. The first
 *   anchor of an ID counts. `signerAt` never reads anchors, so a device removal never touches an approval.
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
  /**
   * The records that the person approves with the rotation key of this entry, sorted by ID. The field is
   * absent when the entry anchors nothing. A device key cannot write an entry, so it cannot approve.
   */
  anchors?: Anchor[]
}

/** One approval: the ID of a record and its slot, the place that the record takes (see `rotation.ts`). */
export type Anchor = { id: string; slot: string }

/** A key log holds at most this number of entries, for all projects of the person. */
export const MAX_LOG_ENTRIES = 128
/** One entry anchors at most this number of records. */
export const MAX_ANCHORS = 64
/** The bytes of one entry are at most this long. */
export const MAX_ENTRY_BYTES = 65536
/** One entry names at most this number of device keys. */
export const MAX_ENTRY_DEVICES = 16
/** One entry names at most this number of next rotation keys. */
export const MAX_ENTRY_NEXT = 16
/** One entry has at most this number of signatures. So a rotation adds at most 15 devices at once. */
export const MAX_ENTRY_SIGNATURES = 16
/** One signature of an entry (its armored text) has at most this number of characters. */
export const MAX_SIGNATURE_TEXT = 32768

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const SLOT = /^slot1:[0-9a-f]{64}$/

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

/** The bytes of an entry. An entry that anchors nothing has no field `anchors`, so its bytes have 9 fields. */
export function encodeEntry(entry: Entry): Uint8Array {
  const { anchors, ...rest } = entry
  return encodeRecord((anchors === undefined ? rest : { ...rest, anchors }) as unknown as Value)
}

const strings = (list: unknown) => Array.isArray(list) && list.every((x) => typeof x === 'string')
const textOrNull = (value: unknown) => value === null || typeof value === 'string'
/** Strictly ascending, so also distinct. The IDs are ASCII, so this order is the order of their UTF-8 bytes. */
const ascending = (list: readonly string[]) => list.every((x, i) => i === 0 || list[i - 1]! < x)

function anchorList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ANCHORS) return false
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item) || Object.keys(item).length !== 2) return false
    const { id, slot } = item as Record<string, unknown>
    if (typeof id !== 'string' || !STATEMENT.test(id) || typeof slot !== 'string' || !SLOT.test(slot)) return false
  }
  return ascending((value as Anchor[]).map((item) => item.id))
}

function decodeEntry(bytes: Uint8Array): Entry {
  const entry = decodeRecord(bytes) as unknown as Entry
  if (
    typeof entry !== 'object' ||
    entry === null ||
    Array.isArray(entry) ||
    entry.v !== 1 ||
    (entry.kind !== 'inception' && entry.kind !== 'rotation') ||
    !Number.isSafeInteger(entry.seq) ||
    !textOrNull(entry.previous) ||
    !textOrNull(entry.reveal) ||
    !strings(entry.devices) ||
    !strings(entry.next) ||
    !strings(entry.retain) ||
    !entry.retain.every((id) => STATEMENT.test(id)) ||
    !ascending(entry.retain) ||
    !strings(entry.suites) ||
    (entry.anchors !== undefined && !anchorList(entry.anchors)) ||
    Object.keys(entry).length !== (entry.anchors === undefined ? 9 : 10)
  )
    throw new Error('The entry does not have the fields of a key log entry.')
  return entry
}

/** A signature of a human act: a hardware key must show a touch and a PIN. */
function human(key: string): Policy {
  return {
    namespace: KEYLOG_NAMESPACE,
    key: readPublicKey(key).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  }
}

/**
 * Checks a key log from its first entry to its head. The checks of an entry run in one order, so each reader
 * gives one reason for one entry (docs/packages/protocol/policy-change.md lists them with their texts):
 * (1) bytes, (2) signatures: their number and the size of each, (3) the form, (4) the sequence, (5) no empty list,
 * (6) the number of device keys and of next rotation keys, (7) no device key twice, (8) the suites, (9) canonical
 * device lines, none a next rotation key; for a rotation: (10) the reveal is its key line and was committed, (11) it
 * is not and was not a device, (12) it is not a device of the entry, (13) no earlier reveal is a device of the
 * entry; then (14) no record anchored twice, (15) the number of signatures, (16) a good signature of each signer.
 */
export async function verifyLog(log: readonly Signed[]): Promise<LogResult> {
  // Before any work. `at` names the first entry over the limit.
  if (log.length > MAX_LOG_ENTRIES)
    return { status: 'invalid', at: MAX_LOG_ENTRIES, reason: 'The key log has more than 128 entries.' }
  const entries: { id: string; entry: Entry }[] = []
  const anchored = new Set<string>()
  // The key lines that any entry so far had as a device, and the key lines that rotated the log.
  const wereDevices = new Set<string>()
  const rotated = new Set<string>()
  for (let at = 0; at < log.length; at++) {
    const { bytes, signatures } = log[at]!
    const invalid = (reason: string): LogResult => ({ status: 'invalid', at, reason })
    // (1) and (2): the limits come before any decode, hash or signature. With them the signature loop below checks
    // at most 16 x 16 pairs of at most 32,768 characters each.
    if (bytes.length > MAX_ENTRY_BYTES) return invalid('An entry of the key log is too large.')
    if (signatures.length > MAX_ENTRY_SIGNATURES) return invalid('An entry has more than 16 signatures.')
    if (signatures.some((signature) => signature.length > MAX_SIGNATURE_TEXT))
      return invalid('A signature of the entry is too long.')
    // (3) The form.
    let entry: Entry
    try {
      entry = decodeEntry(bytes)
    } catch (error) {
      return invalid(error instanceof Error ? error.message : String(error))
    }
    // (4) The sequence. The devices sign the first entry. An approval needs a rotation key.
    if (entry.seq !== at) return invalid('The entry has the wrong number.')
    const before = at === 0 ? undefined : entries[at - 1]!
    if (!before) {
      if (entry.anchors !== undefined)
        return invalid('The first entry cannot anchor a record. Only a rotation key can.')
      if (entry.kind !== 'inception' || entry.previous !== null || entry.reveal !== null || entry.retain.length)
        return invalid('The first entry must be an inception with nothing before it.')
    } else if (entry.kind !== 'rotation' || entry.previous !== before.id || entry.reveal === null)
      return invalid('A later entry must be a rotation that names the entry before it.')
    // (5) No empty list.
    if (!entry.devices.length || !entry.next.length || !entry.suites.length)
      return invalid('An entry needs device keys, next rotation keys and suites.')
    // (6) The limits of the lists.
    if (entry.devices.length > MAX_ENTRY_DEVICES) return invalid('An entry names more than 16 device keys.')
    if (entry.next.length > MAX_ENTRY_NEXT) return invalid('An entry names more than 16 next rotation keys.')
    // (7) One key twice would be a signer twice, and a junk signature would fill its second place. The texts are
    // compared as they are: (9) then refuses each text that is not the one line of its key.
    const named = new Set(entry.devices)
    if (named.size !== entry.devices.length) return invalid('An entry names one device key twice.')
    // (8) The suites.
    for (const suite of entry.suites) {
      if (!(KEY_TYPES as readonly string[]).includes(suite)) return invalid(`The suite ${suite} is not known.`)
      if (!entry.devices.some((d) => d.startsWith(suite + ' ')))
        return invalid(`No device can sign the suite ${suite}.`)
    }
    // (9) Each device is the one line of its key, and a rotation key is never a device key. A key that is not in
    // its one form gives the text of `readPublicKey`.
    for (const device of entry.devices) {
      let line: string
      try {
        line = keyLine(device)
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error))
      }
      if (line !== device) return invalid('A device key must be a .pub line with no comment.')
      if (entry.next.includes(await commitment(device))) return invalid('A device key is also a next rotation key.')
    }
    let signers: string[]
    if (!before) {
      // Each first device proves that the person holds it.
      signers = entry.devices
    } else {
      // (10) A text that is not a key in its one form has no commitment. The reveal is its key line, as a device is:
      // else one rotation would have an entry ID for each spelling of its key.
      let reveal: string
      try {
        reveal = keyLine(entry.reveal!)
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error))
      }
      if (reveal !== entry.reveal) return invalid('A rotation key must be a .pub line with no comment.')
      if (!before.entry.next.includes(await commitment(reveal)))
        return invalid('The rotation key was not committed in the entry before. A device key cannot change the log.')
      // (11) Also a key that an older entry had as a device, and that a later entry removed. A thief of that
      // device must never change the log, even when an entry names the key as a next rotation key by mistake.
      if (wereDevices.has(reveal)) return invalid('A key that is or was a device key cannot rotate the log.')
      // (12) and (13): the other direction, for the whole life of the log: a rotation key never becomes a device
      // key. Else one signature could stand for the rotation key and for an added device.
      if (named.has(reveal)) return invalid('The rotation key of an entry cannot be one of its device keys.')
      for (const key of named)
        if (rotated.has(key)) return invalid('A key that rotated the log cannot be a device key.')
      rotated.add(reveal)
      // Each device that the entry adds proves that the person holds it, as each first device does. A key that
      // an older entry held and a later entry removed is added again. A rotation that only removes devices adds
      // nothing, so the rotation key alone signs it. Work: (devices of the entry) x (devices of the entry before).
      const added = entry.devices.filter((device) => !before.entry.devices.includes(device))
      signers = [entry.reveal!, ...added]
    }
    // (14) An ID twice in one entry is a form error of `decodeEntry`; here an ID in two entries.
    for (const item of entry.anchors ?? []) {
      if (anchored.has(item.id)) return invalid('The key log anchors one record twice.')
      anchored.add(item.id)
    }
    // (15) and (16).
    if (signatures.length !== signers.length) return invalid('The entry has the wrong number of signatures.')
    for (const signer of signers) {
      // Key Log v1 accepts only active `KEY_TYPES`; reserved PQ and WebAuthn suites cannot enroll or rotate here.
      if (!(KEY_TYPES as readonly string[]).includes(readPublicKey(signer).type))
        return invalid('A signature of the entry is missing or bad.')
      let found = false
      for (const signature of signatures) {
        const result = await verifySignature(signature, bytes, human(signer))
        if (result.status === 'valid') found = true
        if (result.status === 'unsupported') return { status: 'cannot-verify', at, reason: result.reason }
      }
      if (!found) return invalid('A signature of the entry is missing or bad.')
    }
    for (const key of named) wereDevices.add(key)
    entries.push({ id: await recordId('keylog1', bytes), entry })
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

/** The number of the entry that anchors `id`, or -1. `verifyLog` refuses a log that anchors one ID twice. */
export function anchoredAt(state: LogState, id: string): number {
  return state.entries.findIndex(({ entry }) => (entry.anchors ?? []).some((item) => item.id === id))
}

/** An anchor item with the number of its entry. */
export type AnchorItem = Anchor & { at: number }

/**
 * Each anchor item of the log, in the order of the log, with the number of its entry. A check of an approval
 * reads from it which items are in an earlier entry and which are in the same entry.
 */
export function anchorItems(state: LogState): AnchorItem[] {
  return state.entries.flatMap(({ entry }, at) => (entry.anchors ?? []).map(({ id, slot }) => ({ id, slot, at })))
}

/** A copy of a key log that a program, a file or a node gives, with the name of that file or node. */
export type OfferedLog = { state: LogState; source: string }

/** Copies of the key log of one person that differ. `kept` is true when the reader keeps a log of the person. */
export type Forked = { person: string; at: number; kept: boolean; sources: string[]; reason: string }

/** `mergeLogs` takes at most this number of trusted copies, and at most this number of offered copies. */
export const MAX_TRUSTED_LOGS = 4096
export const MAX_OFFERED_LOGS = 4096

/** The number of the first entry where two copies differ. For a copy that continues the other: its length. */
function firstDifference(a: LogState, b: LogState): number {
  const shared = Math.min(a.entries.length, b.entries.length)
  for (let i = 0; i < shared; i++) if (a.entries[i]!.id !== b.entries[i]!.id) return i
  return shared
}

type Copy = { state: LogState; sources: string[] }

/**
 * Where copies of one log differ: `at` is the lowest entry number where two of them differ, `longest` the
 * longest copy (the lowest head ID of equal lengths), `differ` the copies that have entry `at`. Nothing when
 * the copies lie on one chain. Two copies that differ at entry n each agree with `longest` up to n, and one
 * of them differs from it at n, so a comparison with `longest` alone finds the lowest n.
 * Work: (number of copies) x (entries of a copy).
 */
function divergence(copies: readonly Copy[]): { at: number; longest: Copy; differ: Copy[] } | { longest: Copy } {
  let longest = copies[0]!
  for (const copy of copies) if (copy.state.entries.length > longest.state.entries.length) longest = copy
  let at = Infinity
  for (const copy of copies) {
    const n = firstDifference(copy.state, longest.state)
    if (n < copy.state.entries.length) at = Math.min(at, n)
  }
  if (at === Infinity) return { longest }
  return { at, longest, differ: copies.filter((copy) => copy.state.entries.length > at) }
}

/** The first `length` entries of a verified log. They are also a verified log. */
function prefix(state: LogState, length: number): LogState {
  const entries = state.entries.slice(0, length)
  return { person: state.person, head: entries.at(-1)!.id, entries }
}

const sourcesOf = (copies: readonly Copy[]) => [...new Set(copies.flatMap((copy) => copy.sources))].toSorted()

function checkCopy(state: LogState): void {
  if (state.entries.length < 1 || state.entries.length > MAX_LOG_ENTRIES)
    throw new Error(`A copy of a key log must have 1 to ${MAX_LOG_ENTRIES} entries.`)
  // The merge keeps one copy for each head. A state of `verifyLog` always has these two IDs.
  if (state.person !== state.entries[0]!.id || state.head !== state.entries.at(-1)!.id)
    throw new Error('A copy of a key log must name its first entry as the person and its last entry as the head.')
}

/**
 * Merges the copies of key logs that this reader trusts with the copies that it gets from others.
 *
 * - The caller checks each copy with `verifyLog` first and gives the state of each valid copy. A copy that is
 *   not valid never comes here.
 * - `trusted` holds one copy for each person, filed under the ID of the person. TRUSTED = a copy that no
 *   program and no node can rewrite: the own log, a contact, a log that this reader accepted before.
 * - `offered` holds the copies of files, nodes and programs, each with its source. A copy of a person with a
 *   trusted copy changes the log of that person only when it continues the trusted copy.
 * - `names` gives the name of a person for the texts. Without a name the texts use the ID.
 *
 * The answer does not depend on the order of the offered copies. Nothing of an ignored copy counts. A copy
 * that continues the trusted copy is taken also after a fork: a thief of the CURRENT recovery key is the
 * person for each reader that sees the thief first (a limit). A trusted copy that ends before the entry where
 * two newer copies differ cannot tell them apart: the reader keeps the entries before the fork.
 *
 * Limits: at most `MAX_TRUSTED_LOGS` trusted and `MAX_OFFERED_LOGS` offered copies, each with 1 to
 * `MAX_LOG_ENTRIES` entries. Work: (number of copies) x (entries of a copy).
 */
export function mergeLogs(
  trusted: ReadonlyMap<string, LogState>,
  offered: readonly OfferedLog[],
  names: ReadonlyMap<string, string> = new Map(),
): { logs: Map<string, LogState>; forked: Forked[] } {
  if (trusted.size > MAX_TRUSTED_LOGS) throw new Error(`The reader holds more than ${MAX_TRUSTED_LOGS} key logs.`)
  if (offered.length > MAX_OFFERED_LOGS)
    throw new Error(`The reader got more than ${MAX_OFFERED_LOGS} copies of key logs. This is the limit.`)
  for (const [person, state] of trusted) {
    checkCopy(state)
    // The relation `other-person`: a trusted copy filed under another person is an error of the caller.
    if (state.person !== person) throw new Error(`The trusted copy for ${person} is the key log of another person.`)
  }
  // One copy for each head: entries name the entry before, so equal heads are equal copies.
  const byPerson = new Map<string, Map<string, Copy>>()
  for (const { state, source } of offered) {
    checkCopy(state)
    const heads = byPerson.get(state.person) ?? new Map<string, Copy>()
    byPerson.set(state.person, heads)
    const copy = heads.get(state.head) ?? { state, sources: [] }
    copy.sources.push(source)
    heads.set(state.head, copy)
  }
  const logs = new Map<string, LogState>()
  const forked: Forked[] = []
  for (const person of [...new Set([...trusted.keys(), ...byPerson.keys()])].toSorted()) {
    const name = names.get(person) ?? person
    const copies = [...(byPerson.get(person)?.values() ?? [])].toSorted((a, b) =>
      a.state.head < b.state.head ? -1 : 1,
    )
    const mine = trusted.get(person)
    if (mine) {
      const conflicts = copies.filter((copy) => compareLogs(copy.state, mine) === 'conflict')
      const ahead = copies.filter((copy) => compareLogs(copy.state, mine) === 'ahead')
      if (conflicts.length) {
        const at = Math.min(...conflicts.map((copy) => firstDifference(copy.state, mine)))
        const sources = sourcesOf(conflicts)
        forked.push({
          person,
          at,
          kept: true,
          sources,
          reason:
            `You hold a copy of the key log of ${name} (${mine.entries.length} entries, head ${mine.head}). ` +
            `Another copy from ${sources.join(', ')} differs from entry ${at}. You keep your copy; you need not do ` +
            'anything. If you own a project with this person, tell its owners: a recovery key leaked, or the ' +
            'person made two logs.',
        })
      }
      if (!ahead.length) {
        logs.set(person, mine)
        continue
      }
      const split = divergence(ahead)
      if (!('at' in split)) {
        logs.set(person, split.longest.state)
        continue
      }
      // Each ahead copy continues the trusted copy, so `at` is at or after its last entry.
      const sources = sourcesOf(split.differ)
      logs.set(person, prefix(split.longest.state, split.at))
      forked.push({
        person,
        at: split.at,
        kept: true,
        sources,
        reason:
          `You got two newer copies of the key log of ${name} that differ from entry ${split.at} ` +
          `(${sources.join(', ')}). You keep entries 0 to ${split.at - 1}.`,
      })
      continue
    }
    const split = divergence(copies)
    if (!('at' in split)) {
      logs.set(person, split.longest.state)
      continue
    }
    const heads = split.differ
      .flatMap((copy) =>
        [...new Set(copy.sources)].toSorted().map((source) => `head ${copy.state.head} from ${source}`),
      )
      .join(', ')
    forked.push({
      person,
      at: split.at,
      kept: false,
      sources: sourcesOf(split.differ),
      reason:
        `You got two copies of the key log of ${name} that differ from entry ${split.at}: ${heads}. Remove the ` +
        'owners file that does not belong (xpscapes doctor lists it), or ask the person for the head of their log ' +
        `on a channel that you trust and add it: xpscapes contact add ${person} --node <address> --name <name>.`,
    })
  }
  return { logs, forked }
}
