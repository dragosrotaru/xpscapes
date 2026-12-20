import { lstatSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  CopyReadFault,
  GitReadFault,
  MAX_BYTES,
  MAX_PROOF,
  TreeFault,
  compareLogs,
  keyLine,
  openRelease,
  packageAgainstSource,
  playback,
  readCopy,
  readIdeas,
  readWorkTree,
  showPath,
  trustText,
  unpack,
  verifyLog,
  verifyRelease,
  type CommitWalk,
  type Need,
  type OwnerPolicy,
  type PackageAgainstSource,
  type Signed,
  type WalkCheckpoint,
} from '../../deps.ts'
import { contactRecord, saveContact } from '../identity/_repo/contacts.ts'
import {
  checkpointAgrees,
  hasIdentity,
  loadIdentity,
  readCheckpoint,
  walkCheckpoint,
  resetCheckpoint,
  writeBranchLogs,
  writeCheckpoint,
  type Checkpoint,
  type Identity,
} from '../identity/_repo/home.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import { readArgs, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { MANIFEST } from '../shared/_domain/shape.ts'
import { readLimited, readText } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { FRESHNESS, acceptedFreshness, changedLines, needLines, pathPersons } from './_domain/release.ts'
import { plainTrustFromJson, proofFromJson, type Trust } from './_schemas/proof.ts'
import { laterProofs } from './_services/later.ts'
import { sourcesText, trustOf, type FolderTrust, type NodeOffer } from './_services/trust.ts'
import { detectScopedTarget, runScopedReset, runScopedVerify } from '../scope/_services/verify.ts'
import {
  askNode,
  contactNamer,
  leftOutLines,
  manifestOf,
  policyAt,
  printForked,
  readerTrust,
  resetTarget,
  shownNeeds,
  walkNeeds,
  type Reader,
} from './_services/walk.ts'

const USAGE = `xpscapes verify <package.scape> [--pin <sha256:...>] [--json]
xpscapes verify <package.scape> --proof <file> [--trust <file>] [--evidence <file>] [--fetch]
                [--root <file>] [--node <address>]... [--pin <sha256:...>] [--source <dir>] [--accept] [--json]
xpscapes verify --reset [--trust <file>] [--evidence <file>] [--fetch] [--root <file>] [--node <address>]... [--json]

The first form checks that the package is whole. With --pin it also checks that the package is the one that a
source you trust named. It cannot tell you who made the package.

The second form checks the approval of the owners. The proof comes from the author. For a plain project, the
trust file is YOURS: it names the project, the branch, the first owners and the key logs that you accept. In
the folder of a plain project that you own, you can leave --trust out. For a role project (software:<name> or
registry:<name>), the command checks the release under the pinned root and its grants and scope heads; pass
--evidence <file> for an offline portable evidence file or --fetch to query nodes in memory.

The command starts at the first owners and goes through each change of owners in releases/ (and in the trust
file). It reads the key logs in the owners files and from a node as offered copies: a copy that does not
continue the copy that you trust is ignored, with a warning. When something is missing and the project names a
node, the command asks the node once for its changes of owners.

The command also reads the other proof files in the folder of the proof. A release after this one in that folder
can keep this one after an owner removed the device that signed it.

The answer is one of: verified, invalid, cannot verify. Freshness is a separate answer: a file cannot prove that
no newer release exists.

  --evidence <file>  Portable scope evidence file (<= 2 MiB) to merge in memory for a role project.
  --fetch            Fetch scope evidence from nodes in memory (writes nothing without --accept).
  --root <file>      Path to root.json for a non-official role project (not allowed for registry:xpscapes main).
  --node <address>   Node address to query with --fetch.
  --accept           Remember this release as the last one that you accepted for this branch. A later check then
                     accepts only this release or the next one. It also keeps the key logs of the owners for this
                     branch (and scope records and heads for a role project), and takes a newer key log of a contact.
  --reset            Go back to an older release when a change of owners or a scope cut ends a release you accepted.
                     It works only when the check says so, and it shows the releases that stop being valid.
  --source           Check that the folder <dir> holds the source that the owners signed. The release names a commit
                     and the digest of its source tree. When <dir> holds .git, the command reads the objects of that
                     commit with Git (a full clone that holds the commit). Else <dir> must be a copy of the commit,
                     made with:
                       git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive
                         --end-of-options <commit> | tar -x -C <dir>
                     in a clone with no file .git/info/attributes, into an empty folder on an APFS or ext4 disk. The
                     check runs after the release is verified and before --accept writes: a failed check stores
                     nothing.

Exit code: 0 verified or whole, 1 invalid, 2 a wrong command line, 3 cannot verify.`

const invalid = (why: string) => new Failure('invalid: ' + why)
const unknown = (why: string) => new Failure('cannot verify: ' + why, EXIT.unknown)

/** The folder of `--source`: as the person typed it (for the texts) and as a path. */
type SourceDir = { shown: string; typed: string; path: string; form: 'git' | 'copy' }

/**
 * The folder of `--source` (the guide docs/tooling/cli.md, 'Check the source with `verify --source`'). V2 when it is
 * no folder. A `.git` of any kind (a folder, the file of a
 * worktree, a link) selects the Git form; Git then decides what it is. Else the copy form, which never starts Git.
 * Choice where the text does not decide: the command checks the folder before it verifies the release, because a
 * wrong command line is exit 2 and needs no work.
 */
function sourceDir(env: Env, typed: string): SourceDir {
  const path = resolve(env.cwd, typed)
  const shown = plain(typed, 2000)
  let folder = false
  try {
    folder = statSync(path).isDirectory()
  } catch {
    folder = false
  }
  if (!folder) throw wrongUse(`There is no folder at ${shown}.`)
  const git = lstatSync(join(path, '.git'), { throwIfNoEntry: false }) !== undefined
  return { shown, typed, path, form: git ? 'git' : 'copy' }
}

/** A word for a shell: as it is when it holds no character that the shell reads, else in single quotes. */
const shellWord = (text: string) =>
  /^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

/**
 * The command of cli.md that makes a copy of commit `id` in `dir`, with its two conditions: a clone with no
 * .git/info/attributes, and an APFS or ext4 disk. Choice where the text does not decide: V15 ends with this command,
 * and both conditions go into the text, because each one alone changes the copy.
 */
function copyCommand(id: string, dir: SourceDir): string {
  return (
    'git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options ' +
    `${plain(id)} | tar -x -C ${plain(shellWord(dir.typed), 2000)} (in a clone with no file .git/info/attributes, ` +
    'into an empty folder on an APFS or ext4 disk)'
  )
}

/** True when the folder holds `HEAD`, `objects/` and `refs/` at its top: a bare repository given as a copy. */
function looksBare(path: string): boolean {
  const at = (name: string) => lstatSync(join(path, name), { throwIfNoEntry: false })
  return at('HEAD')?.isFile() === true && at('objects')?.isDirectory() === true && at('refs')?.isDirectory() === true
}

/** The last sentence of V15 (and V12) for a bare repository given as a copy, with its leading space; else ''. */
const bareHint = (dir: SourceDir) =>
  looksBare(dir.path) ? ` ${dir.shown} looks like a bare repository. Give a clone with a work folder.` : ''

/**
 * F0 is a fault of this program, not of the source: the runtime knows a Unicode version older than 16.0. Choice
 * where the text does not decide: it is `cannot verify` in both forms (never V9 `invalid`), with the text of F0.
 */
const tooOldUnicode = (error: TreeFault) => (error.code === 'unicode' ? unknown(error.text) : undefined)

/** The answer V3 to V9, V16, V18 and V19 for a refusal of the Git reader (cli.md, the table of V1 to V19). */
function gitSourceFailure(error: unknown, dir: SourceDir, commit: { algorithm: string; id: string }): Error {
  const id = plain(commit.id)
  if (error instanceof TreeFault)
    return tooOldUnicode(error) ?? invalid(`The source holds a path that no release can hold. ${error.text}`)
  if (!(error instanceof GitReadFault)) return error instanceof Error ? error : new Error(String(error))
  switch (error.code) {
    case 'not-top':
      // Choice where the text does not decide: V3 is for a top folder that Git names. When Git finds no repository
      // at all (`.git` is empty or damaged), the detail is the error line of Git, and the answer is V16 with it.
      if (/^(fatal|error):/.test(error.detail)) return unknown(`Git failed: ${plain(error.detail)}`)
      return wrongUse(
        `${dir.shown} holds .git, but Git reads another folder as the top of the repository. Give the top folder of a clone.`,
      )
    case 'dubious':
      return unknown(
        `Git does not trust ${dir.shown}, because another user owns it. The tool does not use your safe.directory ` +
          'setting. Check it as that user, or check a clone that you own.',
      )
    case 'object-format':
      return unknown(
        `The release names a ${plain(commit.algorithm)} commit, and the repository in ${dir.shown} uses ` +
          `${plain(error.detail)}. Check a clone with the object format ${plain(commit.algorithm)}.`,
      )
    case 'no-commit':
      return unknown(
        `The repository in ${dir.shown} does not have commit ${id}. Fetch the branch of the release, then check again.`,
      )
    case 'missing':
      return unknown(
        `The repository in ${dir.shown} does not hold all objects of commit ${id}, or one is damaged. Run git fsck. ` +
          'Make a full clone with no --filter, then check again.',
      )
    case 'changed':
      return unknown(
        `The repository in ${dir.shown} holds a changed copy of ${plain(error.detail, 2000)}. Run git fsck, or check ` +
          'a fresh clone.',
      )
    case 'signal':
      return unknown(`Git stopped with signal ${plain(error.detail)}.`)
    case 'timeout':
      // One text for both limits, as the text of V18 in cli.md writes it.
      return unknown(
        'Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a file in the ' +
          `repository in ${dir.shown} can make Git wait. Check a fresh clone.`,
      )
    case 'git-old':
      return unknown(`This tool needs Git 2.44 or later. This computer has Git ${plain(error.detail)}.`)
    // `failed`, and `not-bare`, which the work-tree reader never gives.
    default:
      return unknown(`Git failed: ${plain(error.detail)}`)
  }
}

/** The path of a fault of the copy form for a person. The empty path is the folder itself. */
const copyPath = (path: Uint8Array, dir: SourceDir) => (path.length === 0 ? dir.shown : showPath(path))

/** The answer V11 to V14 and V17 for a refusal of the copy reader (cli.md, the table of V1 to V19). */
function copySourceFailure(error: unknown, dir: SourceDir): Error {
  if (error instanceof TreeFault)
    return (
      tooOldUnicode(error) ??
      unknown(
        `${error.text} Some disks (HFS+, FAT, exFAT) change file names or modes, so the copy in ${dir.shown} cannot ` +
          'show the signed tree. Make the copy on an APFS or ext4 disk, or check a Git clone with --source.',
      )
    )
  if (!(error instanceof CopyReadFault)) return error instanceof Error ? error : new Error(String(error))
  const p = copyPath(error.path, dir)
  switch (error.code) {
    case 'special':
      return invalid(`${p} is ${plain(error.detail)}. A copy of a Git tree holds only files, links and folders.`)
    case 'empty-folder':
      // A bare repository given as a copy: `git clone --bare` leaves empty folders (refs/tags, objects/info), so it
      // ends here, and V12 gets the same hint as V15 (cli.md, the paragraph after the table of V1 to V19).
      return invalid(
        `The folder ${p} is empty. A copy of a Git tree has no empty folder. Make the copy again with git archive.` +
          bareHint(dir),
      )
    case 'attributes':
      return unknown(
        `${p} sets ${plain(error.detail)}. Git changes the bytes of files under this setting, so a copy cannot show ` +
          'the signed bytes. Check a Git clone with --source instead.',
      )
    case 'unstable':
      return unknown(
        `The command cannot read ${p} as one stable file: ${plain(error.detail)}. Check again when no program ` +
          `writes to ${dir.shown}.`,
      )
  }
}

/** The entries of the walk of a commit, as the readers of a copy and of a tar give them. */
function* walkEntries(walk: CommitWalk) {
  for (let i = 0; i < walk.count; i++)
    yield { path: walk.path(i), mode: walk.mode(i), size: walk.size(i), sha256: walk.sha256(i) }
}

/** The result of `verify --source`: the digest that matched, its line, and the package against the source tree. */
type SourceMatch = { tree: string; line: string; package: PackageAgainstSource | null }

/**
 * `verify --source` (cli.md, 'Check the source with `verify --source`'): the `tree1` digest of the commit of the
 * release in a clone (G0-G5 on its objects, never its files), or of a copy of that commit, against the digest that the
 * owners signed. It runs after the release is verified and before `--accept` writes. It gives the answer of a match, or
 * throws V1 or V3 to V19. Only after a match it compares the files of the package (`rows`) with the files of the source
 * tree; that comparison never changes the answer.
 */
async function checkSource(
  dir: SourceDir,
  release: Opened['release'],
  rows: Opened['item']['rows'],
): Promise<SourceMatch> {
  const want = release.sourceTree
  if (want === undefined)
    throw unknown(
      `The release names no digest of the source tree, so nothing can show that ${dir.shown} is its source.`,
    )
  const { commit } = release
  const id = plain(commit.id)
  if (dir.form === 'git') {
    let read: Awaited<ReturnType<typeof readWorkTree>>
    try {
      read = await readWorkTree(dir.path, commit.id, { algorithm: commit.algorithm })
    } catch (error) {
      throw gitSourceFailure(error, dir, commit)
    }
    const got = read.tree
    if (got !== want)
      throw invalid(
        `Commit ${id} in ${dir.shown} gives ${got}, and the release names ${plain(want)}. The owners signed a digest ` +
          "that is not this commit's tree.",
      )
    return {
      tree: got,
      line: `Source   ${got} matches commit ${id} in ${dir.shown}`,
      package: packageAgainstSource(rows, walkEntries(read.walk)),
    }
  }
  let read: Awaited<ReturnType<typeof readCopy>>
  try {
    read = await readCopy(dir.path)
  } catch (error) {
    throw copySourceFailure(error, dir)
  }
  const got = read.tree
  if (got !== want)
    throw invalid(
      `The copy in ${dir.shown} gives ${got}, and the release names ${plain(want)}. The release holds only the ` +
        'digest, so the command cannot tell which file differs. A copy must hold each file of the commit and no ' +
        'other file. Line endings, a lost executable bit or link, a file that the archive left out, or files that ' +
        `the disk adds (._*, .DS_Store) also give this answer. Make the copy with: ${copyCommand(commit.id, dir)}, ` +
        'or check a Git clone with --source.' +
        bareHint(dir),
    )
  return {
    tree: got,
    line: `Source   ${got} matches the copy in ${dir.shown}`,
    package: packageAgainstSource(rows, read.files),
  }
}

/**
 * The `Package` lines of `verify --source`: the files of the package against the files of the source tree. The word
 * after `Package` starts in the column of the other lines of the answer.
 */
export function packageLines(against: PackageAgainstSource): string[] {
  const lists = [
    ['not in the source tree', against.absent],
    ['other bytes than in the source tree', against.differs],
    ['a link in the source tree', against.link],
    ['in the source tree and not in the package', against.omitted],
  ] as const
  if (against.same === against.files && lists.every(([, list]) => list.paths.length === 0 && list.more === 0))
    return [
      `Package  its ${against.files} files are the files of the source tree that the tool packs, with the same bytes`,
    ]
  return [
    `Package  ${against.same} of its ${against.files} files are in the source tree with the same bytes`,
    ...lists
      .filter(([, list]) => list.paths.length > 0)
      .map(
        ([label, list]) =>
          `  ${label}: ${list.paths.map((path) => plain(path, 2000)).join(', ')}` +
          (list.more > 0 ? ` and ${list.more} more` : ''),
      ),
    'Warning: the package was not made from the source tree as it is. Its signer used --allow-dirty, or the package ' +
      'comes from other files.',
  ]
}

/**
 * True when the proof names a key that a later entry of the signer's key log removed. The signature is not
 * checked here: the answer is for a hint only.
 */
async function signedByRemovedKey(proofText: string, logs: readonly (readonly Signed[])[]): Promise<boolean> {
  let signatures: { person: string; key: string }[]
  try {
    signatures = proofFromJson(JSON.parse(proofText)).signatures
  } catch {
    return false
  }
  for (const log of logs) {
    const checked = await verifyLog(log)
    if (checked.status !== 'valid') continue
    const { person, entries } = checked.state
    for (const signature of signatures) {
      if (signature.person !== person) continue
      let key: string
      try {
        key = keyLine(signature.key)
      } catch {
        continue
      }
      const first = entries.findIndex((item) => item.entry.devices.includes(key))
      if (first >= 0 && entries.slice(first + 1).some((item) => !item.entry.devices.includes(key))) return true
    }
  }
  return false
}

/**
 * What the check reads: the first policy, the trust file (with --trust), the Scape folder whose owners files the
 * walk reads, and the repository on a node that the project names.
 */
type Source = {
  own: boolean
  root: string | undefined
  identity: Identity | undefined
  project: string
  branch: string
  first: OwnerPolicy
  trust?: Trust
  repo: string | undefined
}

const OWN_REFUSAL = 'Give your trust file with --trust <file>. It names the owners and the key logs that you accept.'
const NOT_YOURS = 'The project in this folder is not yours: its policy does not name you as an owner. ' + OWN_REFUSAL

/** The Scape folder at or above a folder, or nothing. */
function scapeAt(folder: string): string | undefined {
  try {
    return findScape(folder)
  } catch {
    return undefined
  }
}

/**
 * The source of a check. With --trust: the trust file, and the Scape folder of `near` (the folder of the proof)
 * when there is one. Without it: the Scape folder of the working folder, which must be a project of this person.
 * A folder from a stranger names the owners that the stranger chose, so it is no trust of the reader: the owner
 * check comes after the walk, with the owners of the top step.
 */
async function sourceOf(env: Env, trustPath: string | undefined, near: string): Promise<Source> {
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  if (trustPath !== undefined) {
    let trust: Trust
    try {
      trust = await plainTrustFromJson(readText(resolve(env.cwd, trustPath), MAX_PROOF, 'trust file'))
    } catch (error) {
      if (error instanceof Failure) throw error
      // The message of the JSON parser can quote the file.
      throw new Failure(`The trust file cannot be read: ${plain(reason(error), 300)}`)
    }
    const root = scapeAt(near)
    // Choice: the owners files of a Scape folder count only when its project file names the same project and
    // branch as the trust file. The repository on a node comes from the same file.
    let project: ReturnType<typeof readProjectFile>
    try {
      project = root === undefined ? undefined : readProjectFile(root)
    } catch {
      project = undefined
    }
    const same = project !== undefined && project.project === trust.project && project.branch === trust.branch
    return {
      own: false,
      root: same ? root : undefined,
      identity,
      project: trust.project,
      branch: trust.branch,
      first: trust.policy,
      trust,
      repo: same ? project!.repo : undefined,
    }
  }
  const root = scapeAt(env.cwd)
  if (root === undefined) throw wrongUse(OWN_REFUSAL)
  const project = readProjectFile(root)
  if (!project?.policy) throw wrongUse(OWN_REFUSAL)
  if (!identity) throw wrongUse(NOT_YOURS)
  return {
    own: true,
    root,
    identity,
    project: project.project,
    branch: project.branch,
    first: project.policy,
    repo: project.repo,
  }
}

/**
 * The checkpoint for a check: the newer one of the trust file and the private folder. An old trust file must
 * never make the reader accept an older release than one that they accepted already.
 */
function newer(stored: Checkpoint | undefined, given: Trust['checkpoint']): WalkCheckpoint | undefined {
  // A checkpoint of a scope stops the command here, before it writes anything.
  const kept = walkCheckpoint(stored)
  const plainGiven: WalkCheckpoint | undefined = given ? { ...given, segment: null } : undefined
  if (!kept || !plainGiven) return kept ?? plainGiven
  if (kept.sequence === plainGiven.sequence && kept.id !== plainGiven.id)
    throw invalid(
      `Your trust file and your private folder name two different releases ${kept.sequence} of this branch: a conflict.`,
    )
  return plainGiven.sequence > kept.sequence ? plainGiven : kept
}

/** The trust of the reader and the walk, with one answer of a node when the caller gives it. */
function readerOf(env: Env, src: Source, checkpoint: WalkCheckpoint | undefined, node?: NodeOffer) {
  return readerTrust(env, {
    root: src.root,
    identity: src.identity,
    project: src.project,
    branch: src.branch,
    first: src.first,
    ...(src.trust ? { trust: src.trust } : {}),
    ...(node ? { node } : {}),
    checkpoint,
  })
}

/** A `cannot verify` refusal with its need lines, each on a line of its own. */
function cannot(text: string, needs: readonly Need[], folder: FolderTrust): Failure {
  const lines = needLines(shownNeeds(needs, folder), contactNamer(folder))
  return new Failure(['cannot verify: ' + text, ...lines].join('\n'), EXIT.unknown)
}

/** The answer of a walk that is not valid, as a refusal. */
function walkFailure(folder: FolderTrust): Failure | undefined {
  const walk = folder.walk
  if (walk.status === 'valid') return undefined
  if (walk.status === 'invalid') return invalid(plain(walk.reason, 2000))
  // A conflict stops every reader until its person chooses (L3). Choice: exit 1, as `owners status` gives.
  // Each rival names where it came from: an owners file, a node, the trust file.
  if (walk.status === 'conflict') {
    const rivals = walk.ids.map((id) => {
      const where = sourcesText(folder, id)
      return where === undefined ? `  ${id}` : `  ${id}  (${plain(where)})`
    })
    return new Failure(['conflict: ' + plain(walk.reason, 2000), ...rivals].join('\n'), EXIT.failed)
  }
  return cannot(plain(walk.reason, 2000), walk.need, folder)
}

type Opened = Awaited<ReturnType<typeof openRelease>>

/** One check of the release against one trust of the reader. */
async function check(
  src: Source,
  reader: Reader,
  checkpoint: WalkCheckpoint | undefined,
  data: Uint8Array<ArrayBuffer>,
  proof: { file: string; text: string },
  pin: string | undefined,
): Promise<{ opened: Opened } | { failure: Failure }> {
  const { folder } = reader
  const refused = walkFailure(folder)
  if (refused) return { failure: refused }
  const walk = folder.walk as Extract<FolderTrust['walk'], { status: 'valid' }>
  // The refusal of the own trust uses the owners of the TOP step: a new owner checks in their own folder.
  if (src.own && !walk.steps.at(-1)!.policy.owners.includes(src.identity!.config.person)) throw wrongUse(NOT_YOURS)
  // Row 7 of verifyRelease (`staleCheckpoint`): the checkpoint sits at or past the next cut, so each release check
  // fails. The text of the shared rule ends with the line of xpscapes verify --reset.
  if (folder.stale) return { failure: invalid(plain(folder.stale.reason, 2000)) }
  let trustJson: string
  try {
    trustJson = trustText(trustOf(folder, checkpoint))
  } catch (error) {
    throw new Failure(`The trust of this computer is too large for one trust file: ${plain(reason(error))}`)
  }
  const logs = [...folder.signed.values()]
  // The proofs of the releases after this one in the folder of its proof, in any order: a removal of a device
  // that keeps a later release keeps this one too. `openRelease` finds each chain to a kept release.
  // `chosenHere`: the picks of follow.json say 'because you chose it.', each other pick of the trust file says
  // 'because your trust file chooses it.' (the walk, docs/packages/protocol/policy-change.md).
  let later: string[] = []
  try {
    later = await laterProofs(proof.file, proofFromJson(JSON.parse(proof.text)).bytes)
  } catch {
    // A proof that cannot be read has no later releases: `openRelease` refuses it with its own text.
  }
  let failure: unknown
  try {
    const opened = await openRelease(data, proof.text, trustJson, pin, { later, chosenHere: folder.chosenHere })
    return { opened }
  } catch (error) {
    failure = error
  }
  const why = reason(failure)
  if (why.startsWith('cannot-verify')) {
    const text = plain(why.replace(/^cannot-verify — /, ''), 2000)
    // The usual cause: an owner changed their keys, and the reader holds the key log from before the change.
    // The reader cannot tell this from a signature of a stranger, so the hint does not say that it is so.
    const next = walk.steps.at(-1)!.version + 1
    const hint = /This reader knows the owners only up to version/.test(text)
      ? // Anyone whose key log the reader holds can write a higher version, so the hint does not say that it is so.
        // A change of the next version that the walk cannot verify yet (a candidate) is held: then the approvals
        // are missing, not the change.
        walk.candidates.some((one) => one.version === next)
        ? ` This computer holds a change of owners to version ${next}, but it cannot count its approvals yet.`
        : ' The release says that the owners changed the ownership policy, and this computer does not hold that change.'
      : !/head of the key log|copy of the key log/.test(text)
        ? ''
        : src.trust === undefined
          ? ' If an owner changed their keys, ask this owner for their key log and add it with xpscapes contact add.'
          : ' If an owner changed their keys, ask this owner for their key log and put it into your trust file.'
    return { failure: cannot(text + hint, await releaseNeeds(proof.text, src, folder, checkpoint), folder) }
  }
  // The reader of scape-core gives this text when the release skips releases after the checkpoint.
  if (checkpoint && why === 'Missing chain from the last accepted release.')
    return {
      failure: new Failure(
        `cannot verify: ${FRESHNESS.jump} You accepted release ${checkpoint.sequence} of this branch. ` +
          'Get each release between them and check it with --accept first.',
        EXIT.unknown,
      ),
    }
  // The usual cause after a change of keys: the owner kept a later release, and the reader does not hold the
  // proofs of the releases between. The hint says what the reader can do; it does not say that it is so.
  const kept =
    why.endsWith('owners approved it.') && (await signedByRemovedKey(proof.text, logs))
      ? ' The proof names a key that its owner removed from their key log later. If the owner kept a later ' +
        'release, put the proofs of the releases after this one into the folder of this proof and check again.'
      : ''
  return { failure: invalid(plain(why.replace(/^invalid — /, ''), 2000) + kept) }
}

/**
 * The needs of a release that the reader cannot verify: the answer of `verifyRelease` itself (`openRelease`
 * gives only its text). The walk is valid here. A proof that cannot be read gives the needs of the walk.
 */
async function releaseNeeds(
  proofText: string,
  src: Source,
  folder: FolderTrust,
  checkpoint: WalkCheckpoint | undefined,
): Promise<Need[]> {
  const walk = folder.walk
  if (walk.status !== 'valid') return walkNeeds(walk)
  try {
    const proof = proofFromJson(JSON.parse(proofText))
    const answer = await verifyRelease(proof.bytes, proof.signatures, {
      logs: folder.logs,
      steps: walk.steps,
      ...(checkpoint ? { checkpoint } : {}),
      expected: { project: src.project, branch: src.branch },
      pending: walk.pending,
      candidates: walk.candidates,
      records: folder.records,
    })
    return answer.need ?? walk.pending
  } catch {
    return walk.pending
  }
}

/** The first node of the identity, for the one request of `GET /owners`, when the project names a repository. */
const nodeOf = (src: Source) => (src.repo === undefined ? undefined : src.identity?.config.nodes[0])

/**
 * `verify --accept` (docs/tooling/cli.md, 'After the change'): the checkpoint with the policy and the change of owners
 * of the release; each merged key log that is `ahead` of a contact goes into that contact; `logs.json` gets the merged
 * log of each person on the accepted path. It adds no contact: it prints the command for each person who is none.
 */
async function accept(env: Env, src: Source, folder: FolderTrust, opened: Opened): Promise<string[]> {
  const { release, project, branch, item } = opened
  const lines: string[] = []
  const me = src.identity?.config.person
  // Choice: the persons of the path are the owners of each step up to the step of the release.
  const persons = pathPersons(opened.steps).filter((person) => folder.signed.has(person))
  // Each contact is read before the first write: a contact file that cannot be read stops the command, and then
  // nothing is written.
  const updates: Parameters<typeof saveContact>[1][] = []
  for (const person of persons) {
    if (person === me) continue
    const merged = folder.logs.get(person)!
    const held = await contactRecord(env.home, person)
    if (!held) {
      lines.push(`Add ${person} as a contact: xpscapes contact add ${person} --node <address> --name <name>.`)
      continue
    }
    if (compareLogs(merged, held.state) !== 'ahead') continue
    updates.push({ ...held, log: folder.signed.get(person)!, state: merged })
    lines.push(`Updated the key log of ${held.name || person}: ${merged.entries.length} entries.`)
  }
  writeCheckpoint(env.home, project, branch, {
    id: release.id,
    sequence: release.sequence,
    manifest: item.id,
    updatedAt: env.now().toISOString(),
    policy: opened.policy.id,
    rotation: opened.rotation,
    segment: null,
  })
  for (const contact of updates) saveContact(env.home, contact, env.now(), false)
  writeBranchLogs(
    env.home,
    project,
    branch,
    persons.map((person) => folder.signed.get(person)!),
  )
  return lines
}

async function verify(args: Args, env: Env, json: boolean): Promise<number> {
  const pin = args.text('pin')
  if (pin !== undefined && !MANIFEST.test(pin)) throw wrongUse('Give --pin the full digest: sha256: and 64 hex digits.')
  const proofPath = args.text('proof')
  if (
    proofPath === undefined &&
    (args.text('trust') !== undefined ||
      args.flag('accept') ||
      args.flag('fetch') ||
      args.text('evidence') !== undefined ||
      args.text('root') !== undefined)
  )
    throw wrongUse(
      '--trust, --evidence, --fetch, --root and --accept go with --proof: without a proof there is no approval to check.',
    )
  const sourceText = args.text('source')
  if (proofPath === undefined && sourceText !== undefined)
    throw wrongUse('--source goes with --proof: without a proof there is no signed source tree.')
  const source = sourceText === undefined ? undefined : sourceDir(env, sourceText)
  const data = readLimited(resolve(env.cwd, args.positionals[0]!), MAX_BYTES, 'package')

  if (proofPath === undefined) {
    let item: Awaited<ReturnType<typeof unpack>>
    try {
      item = await unpack(data, pin)
      await readIdeas(item.files)
      if (item.book === undefined) playback(item).close()
    } catch (error) {
      throw invalid(reason(error))
    }
    report(
      env.io,
      json,
      { status: 'whole', manifest: item.id, files: item.files.size, pinMatched: pin !== undefined },
      [
        `The package is whole: ${item.files.size} files.`,
        `Manifest ${item.id}`,
        pin === undefined
          ? 'No approval was checked. Compare the manifest with a value from a source that you trust, or give --proof.'
          : 'The manifest is the one that you gave with --pin. No approval of an owner was checked.',
      ],
    )
    return EXIT.ok
  }

  const proofFile = resolve(env.cwd, proofPath)
  const proofText = readText(proofFile, MAX_PROOF, 'proof')
  const detected = await detectScopedTarget(env, args.text('trust'), proofText)
  if (detected.scoped && detected.project !== undefined && detected.branch !== undefined) {
    return runScopedVerify({
      args,
      env,
      json,
      data,
      proofFile,
      proofText,
      pin,
      project: detected.project,
      branch: detected.branch,
      trustText: detected.trustText,
      parsedTrust: detected.parsedTrust,
      projectNode: detected.projectNode,
      ...(source !== undefined
        ? {
            checkSource: async (release, rows) => {
              const m = await checkSource(source, release, rows)
              return {
                tree: m.tree,
                line: m.line,
                form: source.form,
                package: m.package,
                packageLines: m.package === null ? [] : packageLines(m.package),
              }
            },
          }
        : {}),
    })
  }
  const src = await sourceOf(env, args.text('trust'), dirname(proofFile))
  const stored = readCheckpoint(env.home, src.project, src.branch)
  const checkpoint = newer(stored, src.trust?.checkpoint)

  const proof = { file: proofFile, text: proofText }
  let reader = await readerOf(env, src, checkpoint)
  // A release under other owners never follows a release that this person accepted.
  try {
    await checkpointAgrees(env.home, stored, src.first, reader.folder.records)
  } catch (error) {
    throw invalid(reason(error))
  }
  let result = await check(src, reader, checkpoint, data, proof, pin)
  // One request to a node of the project when something is missing: its records and logs are OFFERED (rule L1).
  // A walk with needs asks too when the release verifies: a newer log can start a change at or before it (row 16).
  const node = nodeOf(src)
  const missing = 'failure' in result ? result.failure.exit === EXIT.unknown : walkNeeds(reader.folder.walk).length > 0
  let offer: NodeOffer | undefined
  if (missing && node !== undefined) {
    offer = await askNode(env, node, src.repo!, src.branch)
    if (offer) {
      reader = await readerOf(env, src, checkpoint, offer)
      result = await check(src, reader, checkpoint, data, proof, pin)
    }
  }
  printForked(env, reader.folder)
  for (const line of leftOutLines(reader.folder, offer)) env.io.err(line)
  if ('failure' in result) throw result.failure
  const { opened } = result
  const { release, project, branch, item } = opened
  const freshness = checkpoint ? release.freshness : 'unknown'
  // The reader of scape-core refuses these answers already. This check keeps the rule if that reader changes.
  if (checkpoint && !acceptedFreshness(freshness, true)) {
    if (freshness === 'jump')
      throw new Failure(
        `cannot verify: ${FRESHNESS.jump} You accepted release ${checkpoint.sequence} of this branch. ` +
          'Get each release between them and check it with --accept first.',
        EXIT.unknown,
      )
    throw invalid(FRESHNESS[freshness])
  }
  // The source check runs after the release is verified and fresh, and before --accept writes anything.
  const matched = source === undefined ? undefined : await checkSource(source, release, item.rows)
  let accepted = false
  let notes: string[] = []
  if (args.flag('accept')) {
    notes = await accept(env, src, reader.folder, opened)
    accepted = true
  }
  const version = opened.steps.at(-1)!.version
  const warnings = opened.warnings.map((warning) => plain(warning, 2000))
  report(
    env.io,
    json,
    {
      status: 'verified',
      project,
      branch,
      release: release.id,
      sequence: release.sequence,
      manifest: item.id,
      files: item.files.size,
      freshness,
      accepted,
      policy: opened.policy.id,
      version,
      rotation: opened.rotation,
      warnings,
      need: opened.need,
      // Choice where the text does not decide: a release with no digest and no --source gives neither key.
      ...(matched !== undefined
        ? {
            source: {
              tree: matched.tree,
              form: source!.form,
              matched: true,
              ...(matched.package === null ? {} : { package: matched.package }),
            },
          }
        : release.sourceTree !== undefined
          ? { sourceTree: { tree: release.sourceTree, checked: false } }
          : {}),
    },
    [
      `verified: release ${release.sequence} of ${plain(project)} (${plain(branch)})`,
      `Release  ${release.id}`,
      `Manifest ${item.id}`,
      ...(matched !== undefined
        ? [matched.line, ...(matched.package === null ? [] : packageLines(matched.package))]
        : release.sourceTree !== undefined
          ? [
              `Source tree ${plain(release.sourceTree)} (named by the owners; not checked. Check it with --source ` +
                '<dir>.)',
            ]
          : []),
      ...changedLines(opened.steps),
      src.trust === undefined
        ? opened.steps.length > 1
          ? 'The owners are those of xpscapes.json and of the changes of owners in releases/. You are one of them.'
          : 'The owners are those of xpscapes.json in this folder. You are one of them.'
        : opened.steps.length > 1
          ? 'The owners are those of your trust file and of the changes of owners after it.'
          : 'The owners are those of your trust file.',
      ...warnings.map((warning) => 'Warning: ' + warning),
      ...needLines(shownNeeds(opened.need, reader.folder), contactNamer(reader.folder)),
      `Freshness: ${freshness}. ${FRESHNESS[freshness]}`,
      accepted
        ? 'You accepted this release. A later check accepts only this release or the next one.'
        : 'Nothing was stored. Add --accept to remember this release.',
      ...notes,
    ],
  )
  return EXIT.ok
}

/**
 * `verify --reset` (cli.md, '`verify` asks you to go back'): only when the walk answers step 5 with a `reset`, or
 * row 7 of `verifyRelease`. It prints
 * the releases that stop being valid, then moves the checkpoint back with the one writer of `home.ts`. It never
 * changes `follow.json` or a trust file. No key signs.
 */
async function reset(args: Args, env: Env, json: boolean): Promise<number> {
  for (const name of ['proof', 'pin', 'source'])
    if (args.text(name) !== undefined) throw wrongUse(`--reset does not go with --${name}.`)
  if (args.flag('accept')) throw wrongUse('--reset does not go with --accept.')
  if (args.positionals.length === 1 || args.positionals.length > 2)
    throw wrongUse('--reset takes no package: xpscapes verify --reset [--trust <file>].')
  if (args.positionals.length === 2) {
    return runScopedReset({
      args,
      env,
      json,
      project: args.positionals[0]!,
      branch: args.positionals[1]!,
      trustText: undefined,
      parsedTrust: undefined,
      projectNode: undefined,
    })
  }
  const detected = await detectScopedTarget(env, args.text('trust'), undefined)
  if (detected.scoped && detected.project !== undefined && detected.branch !== undefined) {
    return runScopedReset({
      args,
      env,
      json,
      project: detected.project,
      branch: detected.branch,
      trustText: detected.trustText,
      parsedTrust: detected.parsedTrust,
      projectNode: detected.projectNode,
    })
  }
  const src = await sourceOf(env, args.text('trust'), env.cwd)
  const stored = readCheckpoint(env.home, src.project, src.branch)
  if (!stored) throw new Failure('You accepted no release of this branch. There is nothing to go back from.')
  const checkpoint = walkCheckpoint(stored)!
  const reader = await readerOf(env, src, checkpoint)
  printForked(env, reader.folder)
  const walk = reader.folder.walk
  if (walk.status === 'valid' && src.own && !walk.steps.at(-1)!.policy.owners.includes(src.identity!.config.person))
    throw wrongUse(NOT_YOURS)
  const target = resetTarget(walk, checkpoint)
  if (target === undefined)
    throw new Failure(
      'The changes of owners do not ask you to go back.' +
        (walk.status === 'valid' ? '' : ' ' + plain(walk.reason, 2000)) +
        ' Nothing changed.',
    )
  const lines = [
    walk.status === 'valid'
      ? `You accepted release ${stored.sequence} under the policy before, but the owners changed the policy at ` +
        `release ${target === null ? 0 : target.sequence + 1}.`
      : plain(walk.reason, 2000),
    `These releases stop being valid here: release ${target === null ? 0 : target.sequence + 1} to release ` +
      `${stored.sequence} (you accepted ${stored.id}).`,
  ]
  if (target === null) {
    resetCheckpoint(env.home, src.project, src.branch, null)
    lines.push('You have no accepted release of this branch now. Check the first release under the new owners.')
  } else {
    const manifest = await manifestOf(src.root ?? scapeAt(env.cwd), target.id)
    if (manifest === undefined)
      throw new Failure(
        `The proof of release ${target.sequence} (${target.id}) is not in releases/. Put it there, then run ` +
          'xpscapes verify --reset again. Nothing changed.',
      )
    const policy = await policyAt(reader.folder, target.rotation, walk.status === 'valid' ? walk.steps : [])
    if (policy === undefined)
      throw new Failure(
        `You do not hold the change of owners ${target.rotation} of release ${target.sequence}. Give the changes ` +
          'of owners from the first policy. Nothing changed.',
      )
    resetCheckpoint(env.home, src.project, src.branch, {
      id: target.id,
      sequence: target.sequence,
      manifest,
      updatedAt: env.now().toISOString(),
      policy,
      rotation: target.rotation,
      segment: null,
    })
    lines.push(`Your last accepted release is release ${target.sequence} now: ${target.id}.`)
  }
  if (src.trust?.checkpoint && src.trust.checkpoint.sequence > (target?.sequence ?? -1))
    lines.push(
      `Your trust file names release ${src.trust.checkpoint.sequence} as the last accepted release. Make the trust ` +
        'file again, or remove its field checkpoint.',
    )
  report(
    env.io,
    json,
    {
      status: 'reset',
      project: src.project,
      branch: src.branch,
      from: { id: stored.id, sequence: stored.sequence },
      to: target === null ? null : { id: target.id, sequence: target.sequence, rotation: target.rotation },
    },
    lines,
  )
  return EXIT.ok
}

export const run: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      proof: { type: 'string' },
      trust: { type: 'string' },
      evidence: { type: 'string' },
      fetch: { type: 'boolean' },
      root: { type: 'string' },
      node: { type: 'string', multiple: true },
      pin: { type: 'string' },
      source: { type: 'string' },
      accept: { type: 'boolean' },
      reset: { type: 'boolean' },
    },
    { max: 2 },
  )
  if (!args) return 0
  const json = args.flag('json')
  try {
    if (args.flag('reset')) return await reset(args, env, json)
    if (args.positionals.length !== 1) throw wrongUse(USAGE)
    return await verify(args, env, json)
  } catch (error) {
    // A program that reads the result gets one JSON value for each answer, also for a refusal.
    const alreadyPrinted = (error as { jsonPrinted?: boolean } | null)?.jsonPrinted === true
    if (json && !alreadyPrinted && error instanceof Failure && error.exit !== EXIT.usage) {
      const status = error.message.startsWith('conflict: ')
        ? 'conflict'
        : error.exit === EXIT.unknown
          ? 'cannot verify'
          : 'invalid'
      const why = error.message.replace(/^(invalid|cannot verify|conflict): /, '')
      env.io.out(JSON.stringify({ status, reason: why, accepted: false }, null, 2))
    }
    throw error
  }
}
