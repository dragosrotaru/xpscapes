import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  MAX_PROOF,
  MAX_RECORDS,
  MAX_TRUST_LOGS,
  decodeRotation,
  recordId,
  verifyLog,
  type LogState,
  type OwnerPolicy,
  type PolicyRotation,
  type Signed,
} from '../../../deps.ts'
import { Failure, EXIT, reason } from '../../shared/_domain/failure.ts'
import { MANIFEST, POLICY, STATEMENT, matching, record, string, whole } from '../../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../../shared/_services/files.ts'
import { readKeyFile, type KeyFile } from '../_domain/keys.ts'
import { readConfig, type IdentityConfig } from '../_schemas/config.ts'
import { logFromJson, logToJson } from '../_schemas/keylog.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { logsFromJson, logsToJson } from '../../owners/_schemas/owners-file.ts'
import { followFromJson } from '../../release/_schemas/proof.ts'
import { policyId } from '../../scape/_schemas/project.ts'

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

/**
 * The last release that this person accepted for a branch of a project.
 *
 * The file also holds the project, the branch, the ID of the ownership policy of the release and the change of
 * owners that made that policy (`rotation`, or null under the first policy). So a file for one project is never
 * read for another one. The tool and the companion app write each field, and the reader refuses a file with a
 * field missing. `checkpointAgrees` checks that `policy` is the policy of the step `rotation`.
 */
export type Checkpoint = {
  id: string
  sequence: number
  manifest: string
  updatedAt: string
  project: string
  branch: string
  policy: string
  rotation: string | null
}

/**
 * The text (docs/packages/protocol/policy-change.md, 'The checkpoint of a reader') for a checkpoint whose policy is not
 * the policy of its change of owners: a damaged private file. `verify --reset` does not apply to it: the person moves
 * it away and accepts a release again.
 */
export const checkpointDisagrees = (path: string) =>
  `The checkpoint ${path} does not agree with the changes of owners. Move it away, then run xpscapes verify ` +
  '--accept on the last release that you trust.'

/**
 * The folder name of an ID. An ID holds a colon, which is not a safe file name everywhere. An ID that is long, or
 * that a disk could mix up with another ID because it ignores the case of letters, becomes a digest. The
 * companion app uses the same rule, so both read the same files.
 */
function folderName(id: string): string {
  if (id === '' || id === '.' || id === '..' || id.length > 100 || /[A-Z]/.test(id))
    return 'sha256-' + createHash('sha256').update(id, 'utf8').digest('hex')
  return encodeURIComponent(id)
}

/** The private folder of a branch of a project: `releases/<project>/<branch>/`. */
function branchFolder(home: string, project: string, branch: string): string {
  return join(home, 'releases', folderName(project), folderName(branch))
}

export function checkpointFile(home: string, project: string, branch: string): string {
  return join(branchFolder(home, project, branch), 'checkpoint.json')
}

export function readCheckpoint(home: string, project: string, branch: string): Checkpoint | undefined {
  const path = checkpointFile(home, project, branch)
  if (!existsSync(path)) return undefined
  let checkpoint: Checkpoint
  try {
    const c = record(readJson(path, MAX_FILE, 'checkpoint'), [
      'id',
      'sequence',
      'manifest',
      'updatedAt',
      'project',
      'branch',
      'policy',
      'rotation',
    ])
    checkpoint = {
      id: matching(c.id, 'id', STATEMENT),
      sequence: whole(c.sequence, 'sequence', 0),
      manifest: matching(c.manifest, 'manifest', MANIFEST),
      updatedAt: string(c.updatedAt, 'updatedAt', 64),
      project: string(c.project, 'project', 512),
      branch: string(c.branch, 'branch', 512),
      policy: matching(c.policy, 'policy', POLICY),
      rotation: c.rotation === null ? null : matching(c.rotation, 'rotation', STATEMENT),
    }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The checkpoint ${path} cannot be read: ${reason(error)}`)
  }
  if (checkpoint.project !== project || checkpoint.branch !== branch)
    throw new Failure(`The checkpoint ${path} is for another project or branch. Move it away, then check again.`)
  return checkpoint
}

/**
 * Refuses a checkpoint whose `policy` is not the policy of the step of its `rotation` (policy-change.md, 'The
 * checkpoint of a reader'): the first policy
 * when `rotation` is null, else the next policy of that change of owners in `records` (the raw records that the
 * reader holds). When the reader holds no change with the ID `rotation` for this project and branch, the
 * check cannot apply here: the walk then answers that the change is not on the chain that the reader holds
 * (step 5 of the walk), and `verifyRelease` refuses to verify (row 6).
 */
export async function checkpointAgrees(
  home: string,
  stored: Checkpoint | undefined,
  first: OwnerPolicy,
  records: readonly Uint8Array[],
): Promise<void> {
  if (!stored) return
  const disagrees = () => new Failure(checkpointDisagrees(checkpointFile(home, stored.project, stored.branch)))
  if (stored.rotation === null) {
    if (stored.policy !== first.id) throw disagrees()
    return
  }
  // At most MAX_RECORDS records: the walk reads no more.
  for (const bytes of records.slice(0, MAX_RECORDS)) {
    if ((await recordId('stmt1', bytes)) !== stored.rotation) continue
    let change: PolicyRotation
    try {
      change = decodeRotation(bytes)
    } catch {
      continue
    }
    if (change.project !== stored.project || change.branch !== stored.branch) continue
    if (policyId(change.next) !== stored.policy) throw disagrees()
    return
  }
}

/** The form of a checkpoint without the project and the branch, which the file name gives. */
type Accepted = Omit<Checkpoint, 'project' | 'branch'>

/**
 * Stores the release that the person accepted. The checkpoint only moves forward: an older release and another
 * release with the same number are refused. `resetCheckpoint` is the one way back.
 */
export function writeCheckpoint(home: string, project: string, branch: string, checkpoint: Accepted): void {
  const stored = readCheckpoint(home, project, branch)
  if (stored) {
    if (checkpoint.sequence < stored.sequence)
      throw new Failure(
        `You accepted release ${stored.sequence} of this branch already. Release ${checkpoint.sequence} is older and cannot replace it.`,
      )
    if (checkpoint.sequence === stored.sequence && checkpoint.id !== stored.id)
      throw new Failure(
        `You accepted another release ${stored.sequence} of this branch already. Two releases with one number are a conflict: ask the owners.`,
      )
  }
  saveCheckpoint(home, project, branch, checkpoint)
}

/**
 * Moves the checkpoint BACK, for `xpscapes verify --reset` only (docs/tooling/cli.md, '`verify` asks you to go back'):
 * to an older release (`to`), or to no release at all (`null`: the change of owners starts at release 0). The caller
 * checks first that the walk asks for this reset. It refuses when there is no checkpoint, and a `to` that is not older
 * than the checkpoint.
 */
export function resetCheckpoint(home: string, project: string, branch: string, to: Accepted | null): void {
  const stored = readCheckpoint(home, project, branch)
  if (!stored) throw new Failure('You accepted no release of this branch. There is nothing to go back from.')
  if (to === null) {
    rmSync(checkpointFile(home, project, branch), { force: true })
    return
  }
  if (to.sequence >= stored.sequence)
    throw new Failure(
      `A reset goes back to an older release. You accepted release ${stored.sequence}, and release ${to.sequence} is not older.`,
    )
  saveCheckpoint(home, project, branch, to)
}

function saveCheckpoint(home: string, project: string, branch: string, checkpoint: Accepted): void {
  const { id, sequence, manifest, updatedAt, policy, rotation } = checkpoint
  privateDir(home)
  writeWhole(
    checkpointFile(home, project, branch),
    jsonText({ id, sequence, manifest, updatedAt, project, branch, policy, rotation }),
  )
}

/** `follow.json` and `logs.json` are at most 2 MiB: the logs of `logs.json` go into a trust file of that limit. */
const MAX_BRANCH_FILE = MAX_PROOF

export function followFile(home: string, project: string, branch: string): string {
  return join(branchFolder(home, project, branch), 'follow.json')
}

/**
 * The changes or resolves that the person chose at a conflict for this branch (L3): `{ "follow": [STMT] }`, the
 * form of the trust field `follow`. No file gives []. Only `xpscapes owners follow` writes it.
 */
export function readFollow(home: string, project: string, branch: string): string[] {
  const path = followFile(home, project, branch)
  if (!existsSync(path)) return []
  try {
    return followFromJson(record(readJson(path, MAX_BRANCH_FILE, 'follow file'), ['follow']).follow)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The follow file ${path} cannot be read: ${reason(error)}`)
  }
}

export function writeFollow(home: string, project: string, branch: string, follow: readonly string[]): void {
  const checked = followFromJson([...follow])
  privateDir(home)
  writeWhole(followFile(home, project, branch), jsonText({ follow: checked }))
}

/**
 * `anchored.json` of a branch (cli.md, 'The steps', step 4): what `xpscapes owners approve` anchored on this machine.
 */
export function anchoredFile(home: string, project: string, branch: string): string {
  return join(branchFolder(home, project, branch), 'anchored.json')
}

/** Writes the own key log, as `xpscapes rotate` and `xpscapes owners approve` do after the recovery key signed. */
export function saveKeyLog(home: string, log: readonly Signed[]): void {
  writeWhole(identityFiles(home).keylog, jsonText(logToJson(log)))
}

export function branchLogsFile(home: string, project: string, branch: string): string {
  return join(branchFolder(home, project, branch), 'logs.json')
}

/**
 * The key logs that this person accepted for this branch (L1): `{ "logs": [...] }`, at most 64 logs, one for
 * each person, each one valid. `verify --accept` writes the merged log of each person on the accepted path. The
 * logs are TRUSTED for this branch (policy-change.md, 'What a reader stores, and what it never does'). No file gives
 * none.
 */
export async function readBranchLogs(
  home: string,
  project: string,
  branch: string,
): Promise<{ log: Signed[]; state: LogState }[]> {
  return readLogsAt(branchLogsFile(home, project, branch))
}

async function readLogsAt(path: string): Promise<{ log: Signed[]; state: LogState }[]> {
  if (!existsSync(path)) return []
  let logs: Signed[][]
  try {
    logs = logsFromJson(record(readJson(path, MAX_BRANCH_FILE, 'key logs file'), ['logs']).logs, MAX_TRUST_LOGS)
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The key logs file ${path} cannot be read: ${reason(error)}`)
  }
  const out: { log: Signed[]; state: LogState }[] = []
  for (const log of logs) {
    const result = await verifyLog(log)
    if (result.status !== 'valid')
      throw new Failure(`A key log in ${path} is not valid at entry ${result.at}: ${plain(result.reason)}`)
    if (out.some((item) => item.state.person === result.state.person))
      throw new Failure(`The key logs file ${path} holds two key logs of ${result.state.person}.`)
    out.push({ log, state: result.state })
  }
  return out
}

export function writeBranchLogs(
  home: string,
  project: string,
  branch: string,
  logs: readonly (readonly Signed[])[],
): void {
  privateDir(home)
  writeLogsAt(branchLogsFile(home, project, branch), logs)
}

function writeLogsAt(path: string, logs: readonly (readonly Signed[])[]): void {
  const json = { logs: logsToJson(logs) }
  logsFromJson(json.logs, MAX_TRUST_LOGS)
  const text = jsonText(json)
  if (text.length > MAX_BRANCH_FILE) throw new Failure('The key logs of this branch are larger than 2 MiB.')
  writeWhole(path, text)
}

/** At most this number of branch folders is read for `contact add --replace`. */
const MAX_BRANCH_FOLDERS = 4096

/**
 * Puts `log` in place of the copy of its person in each `logs.json` of the private folder that holds one
 * (`xpscapes contact add --replace`, cli.md, 'A second copy of a key log'). The caller checked the head with the
 * person. It gives the number of files that changed. Worst case: 4 096 files of 64 logs each.
 */
export async function replaceBranchLogs(home: string, person: string, log: readonly Signed[]): Promise<number> {
  const top = join(home, 'releases')
  if (!existsSync(top)) return 0
  const paths: string[] = []
  for (const project of readdirSync(top, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    for (const branch of readdirSync(join(top, project.name), { withFileTypes: true })) {
      if (!branch.isDirectory()) continue
      const path = join(top, project.name, branch.name, 'logs.json')
      if (existsSync(path)) paths.push(path)
      if (paths.length > MAX_BRANCH_FOLDERS)
        throw new Failure(
          `The private folder holds more than ${MAX_BRANCH_FOLDERS} files logs.json. This is the limit.`,
        )
    }
  }
  let changed = 0
  for (const path of paths) {
    const held = await readLogsAt(path)
    if (!held.some((item) => item.state.person === person)) continue
    writeLogsAt(
      path,
      held.map((item) => (item.state.person === person ? log : item.log)),
    )
    changed++
  }
  return changed
}
