import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { verifyLog, type LogState, type Signed } from '../../../deps.ts'
import { Failure, EXIT, reason } from '../../shared/_domain/failure.ts'
import { MANIFEST, PERSON, STATEMENT, matching, record, string, whole } from '../../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../../shared/_services/files.ts'
import { readKeyFile, type KeyFile } from '../_domain/keys.ts'
import { readConfig, type IdentityConfig } from '../_schemas/config.ts'
import { logFromJson, logToJson } from '../_schemas/keylog.ts'

/**
 * The private folder of a person (`$XPSCAPES_HOME`, or `.xpscapes` in the home folder). It never holds a key
 * or a passphrase: only public records and the paths of key files. The companion app uses the same files.
 */

const MAX_FILE = 4 * 1024 * 1024

export function homeFolder(vars: Readonly<Record<string, string | undefined>>): string {
  const chosen = vars.XPSCAPES_HOME
  if (chosen && !isAbsolute(chosen)) throw new Failure('XPSCAPES_HOME must be a full path.')
  return chosen || join(homedir(), '.xpscapes')
}

export const identityFiles = (home: string) => ({
  config: join(home, 'identity', 'config.json'),
  keylog: join(home, 'identity', 'keylog.json'),
})

export type Identity = { config: IdentityConfig; log: Signed[]; state: LogState }

export function hasIdentity(home: string): boolean {
  return existsSync(identityFiles(home).config)
}

/** Reads the identity and checks its key log from the first entry to the head. */
export async function loadIdentity(home: string): Promise<Identity> {
  const files = identityFiles(home)
  if (!existsSync(files.config)) throw new Failure('You have no identity on this computer yet. Run xpscapes init.')
  let config: IdentityConfig
  let log: Signed[]
  try {
    config = readConfig(readJson(files.config, MAX_FILE, 'identity file'))
    log = logFromJson(readJson(files.keylog, MAX_FILE, 'key log'))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The identity in ${home} cannot be read: ${reason(error)}`)
  }
  const result = await verifyLog(log)
  if (result.status === 'cannot-verify')
    throw new Failure(`This computer cannot check your key log: ${result.reason}`, EXIT.unknown)
  if (result.status !== 'valid') throw new Failure(`Your key log is not valid at entry ${result.at}: ${result.reason}`)
  if (result.state.person !== config.person)
    throw new Failure('The identity file and the key log are of different persons.')
  return { config, log, state: result.state }
}

export function saveIdentity(home: string, config: IdentityConfig, log: readonly Signed[]): void {
  const files = identityFiles(home)
  privateDir(home)
  privateDir(join(home, 'identity'))
  writeWhole(files.keylog, jsonText(logToJson(log)))
  writeWhole(files.config, jsonText(readConfig(config)))
}

/** The key files of the identity that are devices at the head of its key log. A file that is absent is left out. */
export function deviceKeys(identity: Identity): KeyFile[] {
  const { primaryKeyPath, backupKeyPath, pqKeyPath } = identity.config
  const devices = identity.state.entries.at(-1)!.entry.devices
  const keys: KeyFile[] = []
  for (const path of [primaryKeyPath, backupKeyPath, pqKeyPath]) {
    if (path === undefined || !existsSync(path + '.pub')) continue
    const key = readKeyFile(path)
    if (devices.includes(key.line)) keys.push(key)
  }
  return keys
}

/** The key log of another person, from `contacts/<hex>.json`: its entries and its checked state. */
export async function contactRecord(
  home: string,
  person: string,
): Promise<{ log: Signed[]; state: LogState } | undefined> {
  if (!PERSON.test(person)) return undefined
  const path = join(home, 'contacts', person.slice('keylog1:'.length) + '.json')
  if (!existsSync(path)) return undefined
  let log: Signed[]
  try {
    const contact = readJson(path, MAX_FILE, 'contact file')
    if (!contact || typeof contact !== 'object' || !('keylog' in contact)) throw Error('It has no key log.')
    log = logFromJson(contact.keylog)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The contact file ${path} cannot be read: ${reason(error)}`)
  }
  const result = await verifyLog(log)
  if (result.status !== 'valid' || result.state.person !== person)
    throw new Failure(`The key log in ${path} is not a valid log of ${person}.`)
  return { log, state: result.state }
}

/** The checked key log of another person. Nothing when the person is not a contact. */
export async function contactLog(home: string, person: string): Promise<LogState | undefined> {
  return (await contactRecord(home, person))?.state
}

/** The last release that this person accepted for a branch of a project. */
export type Checkpoint = { id: string; sequence: number; manifest: string; updatedAt: string }

/** The folder name of an ID. An ID holds a colon, which is not a safe file name everywhere. */
function folderName(id: string): string {
  const name = encodeURIComponent(id).replace(/\*/g, '%2A')
  if (!name || name === '.' || name === '..' || name.length > 200)
    throw new Failure(`The ID ${id.slice(0, 40)} cannot name a folder of your private folder.`)
  return name
}

export function checkpointFile(home: string, project: string, branch: string): string {
  return join(home, 'releases', folderName(project), folderName(branch), 'checkpoint.json')
}

export function readCheckpoint(home: string, project: string, branch: string): Checkpoint | undefined {
  const path = checkpointFile(home, project, branch)
  if (!existsSync(path)) return undefined
  try {
    const c = record(readJson(path, MAX_FILE, 'checkpoint'), ['id', 'sequence', 'manifest', 'updatedAt'])
    return {
      id: matching(c.id, 'id', STATEMENT),
      sequence: whole(c.sequence, 'sequence', 0),
      manifest: matching(c.manifest, 'manifest', MANIFEST),
      updatedAt: string(c.updatedAt, 'updatedAt', 64),
    }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The checkpoint ${path} cannot be read: ${reason(error)}`)
  }
}

export function writeCheckpoint(home: string, project: string, branch: string, checkpoint: Checkpoint): void {
  privateDir(home)
  writeWhole(checkpointFile(home, project, branch), jsonText(checkpoint))
}
