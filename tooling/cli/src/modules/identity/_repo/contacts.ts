import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { decodeRecord, recordId, verifyLog, type LogState, type Signed } from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON } from '../../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../../shared/_services/files.ts'
import { logFromJson, logToJson } from '../_schemas/keylog.ts'

/**
 * The contacts of a person: `contacts/<hex of the ID>.json` in the private folder. A contact is a person whose
 * key log the reader accepted. A contact file is an object with `person`, `personHex`, `displayName` and `log`
 * (the key log). The companion app writes the same files and adds fields beside these. The tool reads only
 * `log` and `displayName`, and it keeps each other field on a write.
 */

const MAX_FILE = 4 * 1024 * 1024
const MAX_NAME = 120

export type Contact = { person: string; name: string; log: Signed[]; state: LogState }

export function contactFile(home: string, person: string): string {
  return join(home, 'contacts', person.slice('keylog1:'.length) + '.json')
}

/** The name of a contact, safe to print. */
export function contactName(value: unknown): string {
  return typeof value === 'string' ? plain(value, MAX_NAME).trim() : ''
}

/** The key log of a key log file: the list of entries of identity/keylog.json. */
export function keyLogFile(value: unknown): Signed[] {
  if (!Array.isArray(value)) throw Error('It is not a list of key log entries.')
  return logFromJson(value)
}

/** The key log in the field `log` of an object: a contact file, or the answer of a node for a person. */
export function logField(value: unknown): Signed[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('It is not an object.')
  const log = (value as Record<string, unknown>).log
  if (log === undefined) throw Error('It has no key log in the field log.')
  return logFromJson(log)
}

/** Share local source files only for this read. Each history has to prove the exact entries it names. */
export function localLogReader(home: string) {
  const sources = new Map<string, Signed[] | undefined>()
  return async (log: Signed[]) => {
    const initial = await verifyLog(log)
    if (initial.status !== 'cannot-verify') return initial
    const pins = new Map<string, Set<string>>()
    for (const { bytes } of log.slice(initial.at)) {
      let entry
      try {
        entry = decodeRecord(bytes)
      } catch {
        return initial
      }
      if (!entry || typeof entry !== 'object' || !('kind' in entry) || entry.kind !== 'guardian-rotation') continue
      if (!('guardianSigners' in entry) || !Array.isArray(entry.guardianSigners) || entry.guardianSigners.length > 16)
        return initial
      for (const signer of entry.guardianSigners) {
        if (!signer || typeof signer.person !== 'string' || !PERSON.test(signer.person)) return initial
        if (typeof signer.keylog !== 'string' || !PERSON.test(signer.keylog)) return initial
        const required = pins.get(signer.person) ?? new Set<string>()
        required.add(signer.keylog)
        pins.set(signer.person, required)
        if (pins.size > 32) return initial
      }
    }
    const guardianLogs = new Map<string, LogState>()
    for (const [person, required] of pins) {
      if (!sources.has(person)) {
        if (sources.size >= 32) return initial
        try {
          sources.set(person, contactSource(home, person)?.found)
        } catch {
          sources.set(person, undefined)
        }
      }
      const local = sources.get(person)
      if (!local) continue
      // Check through the last named entry in the local file. A later recovery cannot change an old approval.
      let end = 0
      for (const entry of local) {
        end++
        required.delete(await recordId('keylog1', entry.bytes))
        if (!required.size) break
      }
      if (required.size) continue
      // Plain verification, with no further lookups. A recovery inside this prefix still needs evidence.
      const checked = await verifyLog(local.slice(0, end))
      if (checked.status === 'valid' && checked.state.person === person) guardianLogs.set(person, checked.state)
    }
    if (!guardianLogs.size) return initial
    const options = { allowedWebAuthnRpIds: [], guardianLogs }
    return verifyLog(log, options)
  }
}

/** Checks a key log and gives its state. */
export async function checkedLog(
  log: Signed[],
  what: string,
  home: string,
): Promise<{ log: Signed[]; state: LogState }> {
  const result = await localLogReader(home)(log)
  // The reason can quote a field of the entry: a key log of another person must not write on the terminal.
  if (result.status === 'cannot-verify')
    throw new Failure(`This computer cannot check ${what}: ${plain(result.reason)}`, 3)
  if (result.status !== 'valid')
    throw new Failure(`${what} is not valid at entry ${result.at}: ${plain(result.reason)}`)
  return { log, state: result.state }
}

/** Read a local contact without granting its keys any authority. */
function contactSource(home: string, person: string) {
  if (!PERSON.test(person)) return undefined
  const path = contactFile(home, person)
  if (!existsSync(path)) return undefined
  // A file system that ignores case finds `<HEX>.json` under the ID. The list never shows such a file, so the
  // tool never trusts it.
  if (!readdirSync(dirname(path)).includes(basename(path)))
    throw new Failure(`The contact file of ${person} has a name in upper case. Give it the name ${basename(path)}.`)
  let found: Signed[]
  let name: string
  try {
    const contact = readJson(path, MAX_FILE, 'contact file')
    found = logField(contact)
    name = contactName((contact as Record<string, unknown>).displayName)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The contact file ${path} cannot be read: ${plain(reason(error))}`)
  }
  return { path, found, name }
}

/** The contact with this ID. Nothing when the person is not a contact. */
export async function contactRecord(home: string, person: string): Promise<Contact | undefined> {
  const source = contactSource(home, person)
  if (!source) return undefined
  const { path, found, name } = source
  const { log, state } = await checkedLog(found, `The key log in ${path}`, home)
  if (state.person !== person) throw new Failure(`The key log in ${path} is not a valid log of ${person}.`)
  return { person, name, log, state }
}

/** The checked key log of another person. Nothing when the person is not a contact. */
export async function contactLog(home: string, person: string): Promise<LogState | undefined> {
  return (await contactRecord(home, person))?.state
}

/** Each contact file, in the order of the IDs. A file that cannot be read gives its problem in place of a contact. */
export async function listContacts(home: string): Promise<(Contact | { person: string; problem: string })[]> {
  const folder = join(home, 'contacts')
  if (!existsSync(folder)) return []
  const out: (Contact | { person: string; problem: string })[] = []
  for (const file of readdirSync(folder).toSorted()) {
    if (!/^[0-9a-f]{64}\.json$/i.test(file)) continue
    const person = 'keylog1:' + file.slice(0, 64).toLowerCase()
    if (!/^[0-9a-f]{64}\.json$/.test(file)) {
      out.push({ person, problem: `The name of the file ${file} must be in lower case.` })
      continue
    }
    try {
      const contact = await contactRecord(home, person)
      if (contact) out.push(contact)
    } catch (error) {
      out.push({ person, problem: reason(error) })
    }
  }
  return out
}

/**
 * Writes a contact in the form of the companion app. Fields that the tool does not know stay as they are, so a
 * note or a record that the app keeps in the same file is not lost. With `rename` false, the name in the file
 * stays as the app wrote it: `contact.name` is only the form that is safe to print.
 */
export function saveContact(home: string, contact: Contact, now: Date, rename = true): void {
  const path = contactFile(home, contact.person)
  let old: Record<string, unknown> = {}
  if (existsSync(path)) {
    const value = readJson(path, MAX_FILE, 'contact file')
    if (value && typeof value === 'object' && !Array.isArray(value)) old = value as Record<string, unknown>
  }
  const head = contact.state.entries.at(-1)!
  const named = typeof old.displayName === 'string' && old.displayName.trim() ? old.displayName : undefined
  const displayName = !rename && named !== undefined ? named : contact.name
  privateDir(home)
  privateDir(join(home, 'contacts'))
  // The folder can be there already with a wider mode: the companion app makes it private too.
  chmodSync(join(home, 'contacts'), 0o700)
  writeWhole(
    path,
    jsonText({
      ...old,
      person: contact.person,
      personHex: contact.person.slice('keylog1:'.length),
      displayName,
      head: contact.state.head,
      seq: head.entry.seq,
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: logToJson(contact.log),
      addedAt: typeof old.addedAt === 'string' ? old.addedAt : now.toISOString(),
    }),
  )
}
