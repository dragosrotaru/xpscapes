import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { compareLogs, verifyLog, type LogState, type Signed } from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON } from '../../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../../shared/_services/files.ts'
import { logFromJson, logToJson } from '../_schemas/keylog.ts'

/**
 * The contacts of a person: `contacts/<hex of the ID>.json` in the private folder. A contact is a person whose
 * key log the reader accepted. The companion app writes the same files, so the tool keeps its form: the key log
 * in `log` and the name in `displayName`. An older form has `keylog` and `label`: the tool reads both.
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

/**
 * The key logs in a JSON value: a key log file (a list of entries), or a record that holds one in `log` or in
 * `keylog`. A record that holds both gives both: the caller takes the newer one and refuses two that disagree.
 */
export function logsIn(value: unknown): Signed[][] {
  if (Array.isArray(value)) return [logFromJson(value)]
  if (!value || typeof value !== 'object') throw Error('It has no key log.')
  const item = value as Record<string, unknown>
  const found = [item.log, item.keylog].filter((log) => log !== undefined)
  if (!found.length) throw Error('It has no key log.')
  return found.map(logFromJson)
}

/** Checks the key logs of one record and gives the newest one. */
export async function newestLog(logs: readonly Signed[][], what: string): Promise<{ log: Signed[]; state: LogState }> {
  let best: { log: Signed[]; state: LogState } | undefined
  for (const log of logs) {
    const result = await verifyLog(log)
    // The reason can quote a field of the entry: a key log of another person must not write on the terminal.
    if (result.status === 'cannot-verify')
      throw new Failure(`This computer cannot check ${what}: ${plain(result.reason)}`, 3)
    if (result.status !== 'valid')
      throw new Failure(`${what} is not valid at entry ${result.at}: ${plain(result.reason)}`)
    if (!best) best = { log, state: result.state }
    else {
      const relation = compareLogs(result.state, best.state)
      if (relation === 'conflict' || relation === 'other-person')
        throw new Failure(`${what} holds two key logs that do not agree.`)
      if (relation === 'ahead') best = { log, state: result.state }
    }
  }
  if (!best) throw new Failure(`${what} has no key log.`)
  return best
}

/** The contact with this ID. Nothing when the person is not a contact. */
export async function contactRecord(home: string, person: string): Promise<Contact | undefined> {
  if (!PERSON.test(person)) return undefined
  const path = contactFile(home, person)
  if (!existsSync(path)) return undefined
  // A file system that ignores case finds `<HEX>.json` under the ID. The list never shows such a file, so the
  // tool never trusts it.
  if (!readdirSync(dirname(path)).includes(basename(path)))
    throw new Failure(`The contact file of ${person} has a name in upper case. Give it the name ${basename(path)}.`)
  let logs: Signed[][]
  let name: string
  try {
    const contact = readJson(path, MAX_FILE, 'contact file')
    logs = logsIn(contact)
    const item = contact as Record<string, unknown>
    name = Array.isArray(contact) ? '' : contactName(item.displayName) || contactName(item.label)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The contact file ${path} cannot be read: ${plain(reason(error))}`)
  }
  const { log, state } = await newestLog(logs, `The key log in ${path}`)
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
  const { keylog: _keylog, label: _label, ...kept } = old
  const named = [old.displayName, old.label].find((name) => typeof name === 'string' && name.trim())
  const displayName = !rename && typeof named === 'string' ? named : contact.name
  privateDir(home)
  privateDir(join(home, 'contacts'))
  // The folder can be there already with a wider mode: the companion app makes it private too.
  chmodSync(join(home, 'contacts'), 0o700)
  writeWhole(
    path,
    jsonText({
      ...kept,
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
