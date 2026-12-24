import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  MAX_BYTES,
  MAX_PROOF,
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  RELEASE_NAMESPACE,
  GitReadFault,
  boundsText,
  TreeFault,
  decodeRecord,
  decodeRotation,
  encodeRelease,
  firstSteps,
  followPolicy,
  followScope,
  noRootText,
  readWorkTree,
  recordId,
  releaseFields,
  roleOf,
  staleCheckpoint,
  unpack,
  verifyRelease,
  type LogState,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
  type Segment,
  type Step,
  type WalkCheckpoint,
} from '../../deps.ts'
import { readKeyFile, type KeyFile } from '../identity/_domain/keys.ts'
import {
  checkpointAgrees,
  deviceKeys,
  loadIdentity,
  readCheckpoint,
  scopeCheckpoint,
  walkCheckpoint,
  type Identity,
} from '../identity/_repo/home.ts'
import { openChanges, openFolder, walkExit, warnForked, type OwnersFolder } from '../owners/_services/folder.ts'
import { DAY_MS, segmentExpires } from '../scope/_domain/carry.ts'
import { SCOPE_REFUSE, SCOPE_WARN } from '../scope/_domain/refusals.ts'
import { loadScopeWorkspace, resolveAuthorBootstrap, trustMaterial } from '../scope/_services/context.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { packFolder, packagePath, writePackage } from '../package/pack.ts'
import { findScape, readProjectFile, writeProjectFile } from '../scape/_repo/folder.ts'
import { makePolicy, policyId, slug, type Project } from '../scape/_schemas/project.ts'
import { readArgs, wholeNumber, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import type { Bytes } from '../shared/_domain/bytes.ts'
import { plain } from '../shared/_domain/plain.ts'
import { PERSON } from '../shared/_domain/shape.ts'
import { jsonText, readJson, readLimited, writeNew, writeWhole } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { FRESHNESS, acceptedFreshness, claimProblem, describe, nextRelease, suitesOf } from './_domain/release.ts'
import { proofFromJson, proofToJson, type Proof } from './_schemas/proof.ts'
import { listChanges, markRelease } from './_services/changes.ts'
import { chainsOf, laterProofs, withLater } from './_services/later.ts'
import { SourceFailure, dirtyText, readSource, readerText, topProblem } from './_services/source.ts'
import { alone, appliedStep, approvers, countOf, ownerLogs, readerLogs, sharedRefusal } from './_services/trust.ts'

const USAGE = `xpscapes sign [folder] [--with <person>]... [--key <file>]... [--allow-dirty] [--allow-faults] [--allow-unlisted] [--json]
xpscapes sign [folder] --proof <file> --package <file> [--key <file>]... [--json]

The first form makes the next release of the Scape in this folder and approves it with your keys. It packs the
files, names the last commit as the source with the digest of its tree (tree1), and writes two files in releases/:
the package and the proof. The Scape folder must be the top folder of its own Git repository. The command reads the
tree from the Git objects of the commit, and it refuses when the folder or the Git index does not hold that commit
as it is. It needs Git 2.44 or later, and it never fetches an object.

  --with <person>     Another owner who will also approve this release. The release names the head of their
                      key log, which you hold in your contacts. Send them the package and the proof.
  --owner <person>    Before the first release only: another owner of the project. You can give more than one.
  --threshold <n>     Before the first release only: how many owners must approve. The default is all of them.
  --key <file>        Sign with this device key, for example your second hardware key.
  --allow-dirty       Sign although the folder or the Git index does not hold the last commit as it is (a tracked
                      file or a packed file). The release still names the commit and its source tree, not the
                      folder.
  --allow-faults      Sign although an entry has a fault.
  --allow-unlisted    Sign although the files of the last release that you accepted are not on this computer, so
                      the command cannot list the changes.

The second form adds your approval to a release that another owner made. Run it in your copy of the project.
You approve exactly the package that you give: check it first. The command reads the commit of the release from
your Git repository and computes its source tree again: a release that names another digest, or no digest, is
refused.

Before a key signs, the command shows what you approve, with one line for each file that was added, changed or
removed since the last release that you accepted. It finds the old files in the package of that release in
releases/, or else in the Git commit that its proof in releases/ names. Marks from the history of edits in
.scape-live/ follow each changed entry: a label, "the player", "no label", "file change", or "no record" when
the history does not hold the text of the file now. A mark is a hint: each program can write the history.
A hardware key then asks for its PIN and a touch. An agent key can never approve a release. The command stores nothing about the release in your private folder:
xpscapes verify with --accept, or xpscapes publish, remembers a release as the last one that you accepted.`

const isHybrid = (type: string) => type.startsWith('ssh-mldsa44-ed25519')
const short = (manifest: string) => manifest.slice('sha256:'.length, 'sha256:'.length + 12)

/** The key of each type that the release needs from this person: a key of --key first, then a device key. */
function signingKeys(identity: Identity, policy: OwnerPolicy, chosen: readonly KeyFile[]): KeyFile[] {
  const head = identity.state.entries.at(-1)!.entry
  const keys = [...chosen, ...deviceKeys(identity)]
  return suitesOf(head.suites, policy).map((suite) => {
    const key = keys.find((candidate) => candidate.type === suite)
    if (!key)
      throw new Failure(
        `This release needs a signature of your ${suite} key, and this computer does not have its file. ` +
          'Run xpscapes init --show to see your keys.',
      )
    return key
  })
}

/** One signature for each key type that the release needs from this person (`signingKeys`). */
async function approve(
  env: Env,
  identity: Identity,
  keys: readonly KeyFile[],
  bytes: Uint8Array,
): Promise<ReleaseSignature[]> {
  const out: ReleaseSignature[] = []
  for (const key of keys) {
    const signature = await signChecked(env.signer, key, RELEASE_NAMESPACE, bytes)
    out.push({ person: identity.config.person, key: key.line, signature })
  }
  return out
}

/** The device keys that the person chose with --key. Each one must be a device at the head of the key log. */
function chosenKeys(args: Args, env: Env, identity: Identity): KeyFile[] {
  const devices = identity.state.entries.at(-1)!.entry.devices
  return args.texts('key').map((path) => {
    const key = readKeyFile(resolve(env.cwd, path))
    if (!devices.includes(key.line))
      throw new Failure(`${key.path} is not a device key of your identity. Only your device keys approve a release.`)
    return key
  })
}

/**
 * A policy that was changed by hand no longer has the ID that releases name. Only an owner of the policy
 * approves: an owner of the top step for a new release, an owner of the step of the release for an approval.
 */
function checkPolicy(policy: OwnerPolicy, me: string): OwnerPolicy {
  if (policyId(policy) !== policy.id) throw new Failure(HAND_EDITED)
  if (!policy.owners.includes(me))
    throw new Failure('You are not an owner of this project, so you cannot approve a release.')
  // A reader refuses each release under these rules that this tool can make, so no key signs one.
  if (policy.requireAttested === true)
    throw new Failure(
      'The ownership policy needs attested keys, and the tool cannot check an attestation. ' +
        'It cannot approve a release under this policy.',
    )
  return policy
}

/** The policy was changed by hand: it no longer has the ID that releases name. */
const HAND_EDITED =
  'The ownership policy in xpscapes.json was changed by hand: its ID is not the hash of its content. ' +
  'Put the old content back. The tool cannot change the owners of a project.'

/** The first policy of `xpscapes.json`. The changes of owners in releases/ come after it. */
function projectPolicy(project: Project): OwnerPolicy {
  if (!project.policy)
    throw new Failure('This project has no ownership policy yet. Its author makes it with the first xpscapes sign.')
  if (policyId(project.policy) !== project.policy.id) throw new Failure(HAND_EDITED)
  return project.policy
}

/**
 * The policy of a new project. It asks each owner for a post-quantum signature only when each owner has a
 * hybrid key of the same type: a suite that one owner cannot sign would make every release incomplete.
 */
async function firstPolicy(args: Args, env: Env, identity: Identity): Promise<OwnerPolicy> {
  const me = identity.config.person
  const others = args.texts('owner')
  for (const owner of others)
    if (!PERSON.test(owner)) throw wrongUse('Give --owner the ID of a person: keylog1: and 64 hex digits.')
  const owners = [...new Set([me, ...others])]
  const threshold = wholeNumber(args.text('threshold'), 'threshold', 1, owners.length) ?? owners.length
  const { states, missing } = await ownerLogs(env.home, identity, { id: 'new', owners, threshold })
  if (missing.length)
    throw new Failure(
      `You do not have the key log of ${missing.join(', ')}. Add each owner with xpscapes contact add first.`,
    )
  const typesOf = (person: string) =>
    states
      .get(person)!
      .entries.at(-1)!
      .entry.devices.map((line) => line.slice(0, line.indexOf(' ')))
  const hybrid = typesOf(me).find(isHybrid)
  const shared = hybrid !== undefined && owners.every((owner) => typesOf(owner).includes(hybrid))
  if (!shared)
    env.io.err(
      owners.length > 1
        ? 'Not every owner has a hybrid key of one type: this policy asks for no post-quantum signature.'
        : 'You have no hybrid key: this policy asks for no post-quantum signature.',
    )
  return makePolicy({ owners, threshold, ...(shared ? { requiredSuites: [hybrid] } : {}) })
}

/** The folder of the packages and proofs. A link in its place would send the files somewhere else. */
function releasesFolder(root: string): string {
  const folder = join(root, 'releases')
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Failure(`${folder} is a symbolic link. Make it a plain folder.`)
  return folder
}

function hasProof(root: string): boolean {
  const folder = releasesFolder(root)
  return existsSync(folder) && readdirSync(folder).some((name) => name.endsWith('.proof.json'))
}

/**
 * The walk of the Scape folder (docs/tooling/cli.md, 'After the change', `sign`): `xpscapes.json` holds the first
 * policy, `releases/owners-*.json` the changes of owners. A walk that is not valid stops the command with its answer;
 * nothing signs.
 */
async function walkOf(env: Env, root: string): Promise<{ folder: OwnersFolder; steps: Step[] }> {
  const folder = await openFolder({ ...env, cwd: root }, true)
  warnForked(env, folder)
  const walk = folder.trust.walk
  if (walk.status !== 'valid') throw new Failure(plain(walk.reason, 2000), walkExit(walk.status))
  return { folder, steps: walk.steps }
}

/**
 * The policy fields of the next release (`releaseFields`, docs/packages/protocol/policy-change.md). A new owner who
 * accepted no release yet gets the release to accept first: the first release under a change must come right after the
 * release that it names.
 */
function fieldsOf(steps: readonly Step[], checkpoint: WalkCheckpoint | undefined) {
  const top = steps.at(-1)!
  // Row 7 of `verifyRelease`: the last accepted release is under a policy that a later change ended before it. The way
  // back is verify --reset, not a resolve that drops the change in force: the text of row 7.
  // The one rule of row 7: `staleCheckpoint` of the protocol gives its text with the line of verify --reset.
  const stale = staleCheckpoint(steps, checkpoint)
  if (stale) throw new Failure(stale.reason)
  // Choice: the guides give no text for a reader whose last accepted release is before the release that
  // the top change names. That release exists, so the person accepts it first; the change is not stale.
  if (top.cut && top.rotation !== (checkpoint?.rotation ?? null) && (checkpoint?.sequence ?? -1) < top.cut.from - 1)
    throw new Failure(
      `The owners changed the policy at release ${top.cut.from}, and you accepted ` +
        (checkpoint ? `release ${checkpoint.sequence} of this branch last. ` : 'no release of this branch. ') +
        `Run xpscapes verify --accept on release ${top.cut.from - 1} (${top.cut.effectiveAfter}) first.`,
    )
  try {
    return releaseFields(steps, checkpoint ?? null)
  } catch (error) {
    throw new Failure(reason(error))
  }
}

/**
 * The guide docs/tooling/cli.md, 'What `sign --proof` refuses': the co-signer computes the source tree of the commit of
 * the release from their own repository (G0-G5, no dirty check) and approves only the digest that it gives. Each
 * refusal comes before a key signs.
 */
async function checkSourceTree(root: string, release: Release): Promise<void> {
  const want = release.sourceTree
  if (want === undefined)
    throw new Failure(
      'The release names no digest of its source tree. This tool writes one in each release. Ask its author to ' +
        'sign it again. Do not approve it.',
    )
  const { id } = release.commit
  const absent = () =>
    new Failure(
      `This computer does not have commit ${plain(id)}. Fetch the branch of the release, then approve it.`,
      EXIT.unknown,
    )
  let got: string
  try {
    // Choice: no `algorithm` option. A repository of the other object format cannot name an ID of this length, so the
    // reader answers `no-commit`, and the person gets the text of a missing commit.
    const read = await readWorkTree(root, id)
    if (read.algorithm !== release.commit.algorithm) throw absent()
    got = read.tree
  } catch (error) {
    if (error instanceof GitReadFault && error.code === 'no-commit') throw absent()
    // S1 (G1 fails) gets the text of S1, as a new release gets it, with the same addition ' Do not approve it.'.
    if (error instanceof GitReadFault && error.code === 'not-top')
      throw new Failure(`${new SourceFailure(topProblem(root, error.detail)).message} Do not approve it.`)
    if (error instanceof GitReadFault || error instanceof TreeFault)
      throw new Failure(`${await readerText(error, async () => id)} Do not approve it.`)
    throw error
  }
  if (got !== want)
    throw new Failure(
      `The release names the source tree ${plain(want)}, and commit ${plain(id)} gives ${got}. Do not approve it.`,
    )
}

/**
 * Loads the live grant, bounded delegate walk steps, and merged key logs for a role project
 * (`software:<name>` or `registry:<name>`). Refuses if the live grant ended and warns under 30 days.
 */
async function loadRoleSigningContext(
  env: Env,
  rootDir: string,
  project: Project,
  identity: Identity,
  explicitRoot: string | undefined,
): Promise<{ open: Segment; steps: Step[]; banned: Step | null; logs: ReadonlyMap<string, LogState> }> {
  const resolved = await resolveAuthorBootstrap(env, project.project, project.branch, explicitRoot)
  if (resolved === null) throw new Failure(noRootText(project.project), EXIT.unknown)
  const ws = await loadScopeWorkspace(env, resolved.root, {
    workspaceDir: rootDir,
    project: project.project,
    branch: project.branch,
    identity,
  })
  for (const fork of ws.forked) env.io.err(plain(fork.reason, 2000))
  // The logs of the trust file that `verify` gives openScoped (`trustMaterial`): the walks and the counts of this
  // command use them and no other log, so `sign` and `verify` give the same answer.
  const material = await trustMaterial(ws, project.project, project.branch)
  const logs = new Map<string, LogState>()
  for (const person of material.persons) {
    const state = ws.logs.get(person)
    if (state) logs.set(person, state)
  }
  const walk = await followScope({
    pin: ws.pin,
    records: ws.records,
    heads: ws.heads,
    logs,
    project: project.project,
    branch: project.branch,
    follow: ws.follow,
  })
  if (walk.status !== 'valid') throw new Failure(plain(walk.reason, 2000), walkExit(walk.status))
  if (walk.ended !== null) {
    throw new Failure(SCOPE_REFUSE.chainEnded(project.project, project.branch, walk.ended))
  }
  const open = walk.segments.find((seg) => seg.closedBy === null)
  if (!open) throw new Failure(SCOPE_REFUSE.alreadyEnded())

  const liveExpires = segmentExpires(walk, open)
  const nowMs = env.now().getTime()
  const endsMs = Date.parse(liveExpires)
  if (nowMs >= endsMs) {
    throw new Failure(SCOPE_REFUSE.liveGrantEnded(open.live, project.project, project.branch, liveExpires))
  }
  if (endsMs - nowMs <= 30 * DAY_MS) {
    env.io.err(SCOPE_WARN.grantUnder30Days(open.live, project.project, project.branch, liveExpires))
  }

  const raw = await followPolicy({
    first: open.delegate,
    records: ws.records,
    logs,
    project: project.project,
    branch: project.branch,
    follow: ws.follow,
  })
  if (raw.status !== 'valid') throw new Failure(plain(raw.reason, 2000), walkExit(raw.status))

  // The bounded walk of row 10 of the scope check (`verifyScoped`): `banned` is the first step outside the bounds
  // of the live grant. It refuses each release from its cut on, whatever policy version the release claims.
  const bounded: Step[] = [raw.steps[0]!]
  let banned: Step | null = null
  for (const step of raw.steps.slice(1)) {
    const cut = step.cut!
    const bounds = open.rotation
    const rawRot = step.rotation ? ws.recordsById.get(step.rotation) : undefined
    let carries = 0
    if (rawRot) {
      try {
        carries = decodeRotation(rawRot).carryDelegations.length
      } catch {
        carries = 1
      }
    }
    const inside =
      bounds !== null &&
      cut.from >= open.start &&
      step.policy.owners.every((owner) => bounds.allowedOwners.includes(owner)) &&
      step.policy.threshold >= bounds.minThreshold &&
      step.policy.headSigners === undefined &&
      carries === 0
    if (!inside) {
      banned = step
      break
    }
    bounded.push(step)
  }

  return { open, steps: bounded, banned, logs }
}

/** A stored checkpoint of another grant at or past the start of the live grant: the way back is verify --reset. */
const pastStart = (sequence: number, open: Segment) =>
  `Your last accepted release (${sequence}) is at or past the start (${open.start}) of the live grant ${open.opener}. ` +
  'Run xpscapes verify --reset first.'

/** Row 10 of the scope check (D-BOUNDS), before a key signs. */
function checkBounds(sequence: number, banned: Step | null, open: Segment): void {
  if (banned !== null && sequence >= banned.cut!.from)
    throw new Failure(`${boundsText(banned.rotation!, open.opener)} Nothing was signed.`)
}

const ACCEPT_HINT = (pack: string, proof: string) =>
  `To remember it as the last release that you accepted: xpscapes verify ${pack} --proof ${proof} --accept`

async function signNew(args: Args, env: Env): Promise<number> {
  const identity = await loadIdentity(env.home)
  const me = identity.config.person
  const root = findScape(resolve(env.cwd, args.positionals[0] ?? '.'))
  const project = readProjectFile(root)
  if (!project) throw new Failure('This Scape has no xpscapes.json. Run xpscapes new --here in its folder first.')
  const chosen = chosenKeys(args, env, identity)
  const saved = readCheckpoint(env.home, project.project, project.branch)
  const isRole = roleOf(project.project) !== null
  const asksOwners = args.texts('owner').length > 0 || args.text('threshold') !== undefined

  let checkpoint: WalkCheckpoint | undefined
  let made = false
  let policy: OwnerPolicy
  let steps: Step[]
  let logs: ReadonlyMap<string, LogState>
  let folder: OwnersFolder | undefined
  let roleSegmentStart: { sequence: number; previous: string | null } | undefined
  let role: { open: Segment; banned: Step | null } | undefined

  if (isRole) {
    if (asksOwners) throw new Failure(SCOPE_REFUSE.roleProjectOwnersFromGrant())
    const scopedSaved = scopeCheckpoint(saved)
    const ctx = await loadRoleSigningContext(env, root, project, identity, args.text('root'))
    steps = ctx.steps
    logs = ctx.logs
    role = { open: ctx.open, banned: ctx.banned }
    policy = checkPolicy(steps.at(-1)!.policy, me)
    if (scopedSaved !== undefined && scopedSaved.segment === ctx.open.opener) {
      checkpoint = { ...scopedSaved, segment: null }
    } else {
      if (scopedSaved !== undefined && scopedSaved.sequence >= ctx.open.start)
        throw new Failure(pastStart(scopedSaved.sequence, ctx.open))
      roleSegmentStart = { sequence: ctx.open.start, previous: ctx.open.after }
    }
  } else {
    // A checkpoint of a scope stops a plain command here, before it writes anything.
    checkpoint = walkCheckpoint(saved)
    if (asksOwners && (saved !== undefined || hasProof(root)))
      throw wrongUse(
        'This project has a release already. --owner and --threshold are for the time before the first release: ' +
          'the tool cannot change the owners of a project.',
      )
    made = asksOwners || !project.policy
    if (made) {
      policy = checkPolicy(await firstPolicy(args, env, identity), me)
      await checkpointAgrees(env.home, saved, policy, [])
      steps = firstSteps(policy)
      logs = (await ownerLogs(env.home, identity, policy)).states
    } else {
      projectPolicy(project)
      const walked = await walkOf(env, root)
      folder = walked.folder
      steps = walked.steps
      // The signers are the owners of the top step.
      policy = checkPolicy(steps.at(-1)!.policy, me)
      logs = readerLogs(folder.trust)
    }
  }

  const packed = await packFolder(root)
  if (packed.faults.length && !args.flag('allow-faults'))
    throw new Failure(
      ['Repair these entries, or add --allow-faults:', ...packed.faults.map((fault) => '  ' + fault)].join('\n'),
    )
  // G0-G6, the checks of the paths, the blobs and tree1 of exactly the commit at HEAD (S1-S5, S7-S10), then the
  // dirty check (S6), also of the bytes of the package. Each refusal comes before a key signs, and nothing is written.
  const source = await readSource(root, packed.rows)
  if (source.dirty.length && !args.flag('allow-dirty')) throw new Failure(dirtyText(source.dirty))

  const signers: Release['signers'] = [{ person: me, keylog: identity.state.head }]
  for (const person of new Set(args.texts('with'))) {
    if (person === me) continue
    if (!policy.owners.includes(person)) throw new Failure(`${person} is not an owner of this project.`)
    const state = logs.get(person)
    if (!state)
      throw new Failure(`You do not have the key log of ${person}. Add this person with xpscapes contact add first.`)
    signers.push({ person, keylog: state.head })
  }

  // The first release of a segment that starts after release `after`: the steps read it as the release after that
  // one, as the scope check does. A change of the delegate at the start of the segment is then not one to accept
  // first.
  const atStart: WalkCheckpoint | undefined =
    roleSegmentStart !== undefined && roleSegmentStart.previous !== null
      ? { id: roleSegmentStart.previous, sequence: roleSegmentStart.sequence - 1, rotation: null, segment: null }
      : undefined
  const fields = fieldsOf(steps, checkpoint ?? atStart)
  const built = nextRelease({
    project: project.project,
    branch: project.branch,
    commit: source.commit,
    sourceTree: source.sourceTree,
    manifest: packed.id,
    ...(checkpoint ? { checkpoint } : {}),
    fields,
    signers,
  })
  const release: Release =
    roleSegmentStart !== undefined
      ? { ...built, sequence: roleSegmentStart.sequence, previous: roleSegmentStart.previous }
      : built
  if (role) checkBounds(release.sequence, role.banned, role.open)
  const bytes = encodeRelease(release)
  if (bytes.byteLength > MAX_RELEASE_BYTES) throw new Failure('The release record is too large.')
  const id = await recordId('stmt1', bytes)
  const packageFile = packagePath(root, packed.title, packed.id)
  const proofFile = join(
    releasesFolder(root),
    `${slug(packed.title)}-r${release.sequence}-${short(packed.id)}.proof.json`,
  )
  if (existsSync(proofFile))
    throw new Failure(
      `A proof of release ${release.sequence} of this package is there already: ${proofFile}. Move it to sign again.`,
    )

  if (made)
    env.io.err(
      `The ownership policy of this project: ${policy.threshold} of ${policy.owners.length} owners must approve a release.`,
    )
  for (const line of describe(release, id, packed.title, policy)) env.io.err(line)
  env.io.err(`  Files     ${packed.paths.length} files, ${packed.data.byteLength} bytes`)
  if (source.dirty.length)
    env.io.err(
      `Warning: the folder does not hold commit ${source.commit.id} as it is (${source.dirty.length} ` +
        `${source.dirty.length === 1 ? 'path' : 'paths'}). The release names the commit and its source tree, not the folder.`,
    )
  // An open change does not refuse: the release makes it stale, and its owners drop it.
  if (folder)
    for (const open of await openChanges(folder, steps.at(-1)!))
      env.io.err(
        `Warning: A change of owners is open: ${open.file ? 'releases/' + open.file : open.id}. This release makes it stale.`,
      )
  // The list comes from the bytes of the old and the new files. The history gives only marks.
  const listed = await listChanges({ root, accepted: saved, data: packed.data, manifest: packed.id })
  if (listed.changes === null && !args.flag('allow-unlisted'))
    throw new Failure(
      `The files of release ${saved!.sequence}, the last release that you accepted, are not on this computer: no ` +
        `package in releases/ has the manifest ${saved!.manifest}, and no proof in releases/ names a commit that Git ` +
        'holds with exactly the files of that manifest. So the command cannot show what changed. Put that package ' +
        'in releases/, or add --allow-unlisted.',
    )
  for (const line of listed.lines) env.io.err(line)

  const signatures = await approve(env, identity, signingKeys(identity, policy, chosen), bytes)
  const options = {
    logs,
    steps,
    ...(checkpoint ? { checkpoint } : {}),
    expected: { manifest: packed.id, commit: source.commit, sourceTree: source.sourceTree },
  }
  const own = await verifyRelease(bytes, signatures, { ...options, steps: alone(options.steps) })
  if (own.status !== 'verified' || own.freshness !== (checkpoint ? 'next' : 'unknown'))
    throw new Failure(
      `The new release does not pass its own check: ${own.reason ?? own.freshness}. Nothing was written.`,
    )
  const approved = await approvers(bytes, signatures, options)
  const complete = approved.length >= policy.threshold

  // The policy goes into the project file only now: a refusal above leaves the folder as it was.
  if (made) writeProjectFile(root, { ...project, policy })
  writePackage(packageFile, packed.data)
  writeNew(proofFile, jsonText(proofToJson({ bytes, signatures })))
  const unmarked = markRelease(root, id, packed.id)
  if (unmarked !== undefined)
    env.io.err(`Warning: the history in .scape-live/ has no mark of this release: ${plain(unmarked)}`)
  const shown = (file: string) => relative(env.cwd, file) || file
  report(
    env.io,
    args.flag('json'),
    {
      release: id,
      sequence: release.sequence,
      project: release.project,
      branch: release.branch,
      manifest: packed.id,
      commit: release.commit,
      sourceTree: source.sourceTree,
      package: packageFile,
      proof: proofFile,
      approved,
      threshold: policy.threshold,
      complete,
      changes: listed.changes,
    },
    [
      `Signed release ${release.sequence}: ${id}`,
      `Package ${shown(packageFile)}`,
      `Proof   ${shown(proofFile)}`,
      ...(made ? ['Wrote the ownership policy to xpscapes.json. Commit that file.'] : []),
      complete
        ? 'The approval is complete. xpscapes publish sends it to a node.'
        : `${approved.length} of ${policy.threshold} owners approved it. Send the package and the proof to the next owner, who runs: xpscapes sign --proof <file> --package <file>`,
      ACCEPT_HINT(shown(packageFile), shown(proofFile)),
    ],
  )
  return 0
}

async function countersign(args: Args, env: Env): Promise<number> {
  const proofPath = args.text('proof')!
  const packagePathGiven = args.text('package')
  if (!packagePathGiven) throw wrongUse('Give the package that you approve with --package <file>.')
  for (const name of ['with', 'owner'])
    if (args.texts(name).length) throw wrongUse(`--${name} is for a new release. Leave it out with --proof.`)
  if (args.text('threshold') !== undefined)
    throw wrongUse('--threshold is for a new release. Leave it out with --proof.')
  for (const name of ['allow-dirty', 'allow-faults', 'allow-unlisted'])
    if (args.flag(name)) throw wrongUse(`--${name} is for a new release. Leave it out with --proof.`)
  const json = args.flag('json')
  const identity = await loadIdentity(env.home)
  const me = identity.config.person
  const root = findScape(resolve(env.cwd, args.positionals[0] ?? '.'))
  const project = readProjectFile(root)
  if (!project) throw new Failure('Run this command in your copy of the project: the folder with xpscapes.json.')
  const isRole = roleOf(project.project) !== null
  let steps: Step[]
  let states: ReadonlyMap<string, LogState>
  let saved = readCheckpoint(env.home, project.project, project.branch)
  let checkpoint: WalkCheckpoint | undefined
  let role: { open: Segment; banned: Step | null } | undefined
  if (isRole) {
    const ctx = await loadRoleSigningContext(env, root, project, identity, args.text('root'))
    steps = ctx.steps
    states = ctx.logs
    role = { open: ctx.open, banned: ctx.banned }
    checkPolicy(steps.at(-1)!.policy, me)
    const scopedSaved = scopeCheckpoint(saved)
    // As `sign` does: a checkpoint of another grant at or past the start of the live grant goes back first.
    if (scopedSaved && scopedSaved.segment !== ctx.open.opener && scopedSaved.sequence >= ctx.open.start)
      throw new Failure(pastStart(scopedSaved.sequence, ctx.open))
    checkpoint = scopedSaved && scopedSaved.segment === ctx.open.opener ? { ...scopedSaved, segment: null } : undefined
  } else {
    projectPolicy(project)
    const walked = await walkOf(env, root)
    steps = walked.steps
    states = readerLogs(walked.folder.trust)
    saved = walked.folder.checkpoint
    checkpoint = walkCheckpoint(saved)
    // An owner of the top step approves. The check below applies the step of the release.
    checkPolicy(steps.at(-1)!.policy, me)
  }
  const chosen = chosenKeys(args, env, identity)

  const proofFile = resolve(env.cwd, proofPath)
  const packageFile = resolve(env.cwd, packagePathGiven)
  let proof: Proof
  let manifest: string
  let data: Bytes
  try {
    proof = proofFromJson(readJson(proofFile, MAX_PROOF, 'proof'))
    data = readLimited(packageFile, MAX_BYTES, 'package')
    manifest = (await unpack(data)).id
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The proof or the package cannot be read: ${reason(error)}`)
  }

  // Verify before parse: read the record only after a good signature of an owner that this person knows.
  const plainOptions = { logs: states, steps, ...(checkpoint ? { checkpoint } : {}), expected: { manifest } }
  // The releases after this one in the folder of the proof: a removal of a device that keeps a later release
  // keeps this one too, and a later release can make a second owner of a shared device key complete. The rule of
  // `openRelease` decides which check gives the answer; this command only reads the proof files.
  const texts = await laterProofs(proofFile, proof.bytes)
  const { answer: before, later } = await withLater(proof.bytes, proof.signatures, states, texts, (chain) =>
    verifyRelease(proof.bytes, proof.signatures, {
      ...plainOptions,
      steps: alone(steps),
      ...(chain ? { later: chain } : {}),
    }),
  )
  const options: Parameters<typeof verifyRelease>[2] = later ? { ...plainOptions, later } : plainOptions
  // A `cannot-verify` answer is no approval: the person gets what is missing first, then approves.
  if (before.status === 'cannot-verify')
    throw new Failure(`This computer cannot check this release: ${before.reason} Do not approve it yet.`, EXIT.unknown)
  if (before.status !== 'verified')
    throw new Failure(`No owner that you know approved this release of this package: ${before.reason}`, EXIT.failed)
  const release = decodeRecord(proof.bytes) as unknown as Release
  if (role) checkBounds(release.sequence, role.banned, role.open)
  // The policy of the step of the release: the one that the check applied.
  // `alone` keeps the IDs and sets each threshold to 1: the step with the ID of the applied policy is the one.
  const policy = checkPolicy(appliedStep(steps, before.policy)!.policy, me)
  if (saved && before.freshness === 'jump')
    throw new Failure(
      `${FRESHNESS.jump} You accepted release ${saved.sequence} of this branch, and this is release ` +
        `${release.sequence}. Check each release between them first: xpscapes verify <package> --proof <file> ` +
        '--accept. Then approve this one.',
    )
  if (checkpoint && !acceptedFreshness(before.freshness, true))
    throw new Failure(`${FRESHNESS[before.freshness]} Do not approve it.`)
  await checkSourceTree(root, release)
  const problem = claimProblem(release, { project: project.project, branch: project.branch, policy })
  if (problem) throw new Failure(`${problem} Do not approve it.`)
  const named = release.signers.find((signer) => signer.person === me)
  if (!named)
    throw new Failure(
      'The release does not name you as a signer. Ask its author to sign again with --with and your ID.',
    )
  if (named.keylog !== identity.state.head)
    throw new Failure(
      'The release names another head of your key log. Ask its author to sign again with your current key log.',
    )

  const shown = (file: string) => relative(env.cwd, file) || file
  // The answer of `openRelease` for the proof as it is, and the owners that its check counts, with its chain.
  const current = await withLater(proof.bytes, proof.signatures, states, texts, (chain) =>
    verifyRelease(proof.bytes, proof.signatures, { ...plainOptions, ...(chain ? { later: chain } : {}) }),
  )
  const done = await approvers(
    proof.bytes,
    proof.signatures,
    current.later ? { ...plainOptions, later: current.later } : plainOptions,
  )
  if (done.includes(me)) {
    report(
      env.io,
      json,
      {
        release: before.id,
        sequence: release.sequence,
        manifest,
        proof: proofFile,
        approved: done,
        threshold: policy.threshold,
        complete: current.answer.status === 'verified',
        changed: false,
      },
      ['You approved this release already. Nothing changed.'],
    )
    return 0
  }
  const keys = signingKeys(identity, policy, chosen)
  const others = proof.signatures.filter((signature) => signature.person !== me)
  if (others.length + keys.length > MAX_RELEASE_SIGNATURES)
    throw new Failure(
      `The proof holds ${others.length} signatures of other persons, and your approval adds ${keys.length}. ` +
        `A proof holds at most ${MAX_RELEASE_SIGNATURES}. Nothing was signed.`,
    )
  const chains = await chainsOf(proof.bytes, others, states, texts)
  const refusal = await sharedRefusal(proof.bytes, others, { options: plainOptions, chains, me, keys })
  if (refusal) throw new Failure(refusal)
  for (const line of describe(release, before.id!, undefined, policy)) env.io.err(line)
  // Here a missing old package is a warning: the person checks a package that another owner made.
  const listed = await listChanges({ root, accepted: saved, data, manifest })
  if (listed.changes === null)
    env.io.err(
      `Warning: the files of release ${saved!.sequence}, the last release that you accepted, are not on this ` +
        'computer. The command cannot show what changed. Check the package with care.',
    )
  for (const line of listed.lines) env.io.err(line)

  const mine = await approve(env, identity, keys, proof.bytes)
  const own = await verifyRelease(proof.bytes, mine, { ...options, steps: alone(options.steps) })
  if (own.status !== 'verified')
    throw new Failure(`Your approval does not pass its own check: ${own.reason}. Nothing was written.`)
  const signatures = [...others, ...mine]
  // The whole approval is the answer of `openRelease` for the new proof in its folder, and the owners that it
  // counts are those of the same check: a device key that two complete owners share counts for none of them.
  const run = await withLater(proof.bytes, signatures, states, texts, (chain) =>
    verifyRelease(proof.bytes, signatures, { ...plainOptions, ...(chain ? { later: chain } : {}) }),
  )
  const whole = run.answer
  const count = await countOf(proof.bytes, signatures, run.later ? { ...plainOptions, later: run.later } : plainOptions)
  const approved = count.owners
  const complete = whole.status === 'verified'
  // Your approval must count, no key of yours may count for another owner too (then it counts for none of you), and
  // a proof that verifies must still verify with it: in a folder with two chains of later releases, an approval can
  // move the answer to a chain where the proof does not verify. The check before the touch rules out a shared key
  // only when each chain agrees.
  const lines = new Set(keys.map((key) => key.line))
  const sharing = [
    ...new Set(count.keys.filter((item) => item.person !== me && lines.has(item.key)).map((item) => item.person)),
  ].toSorted()
  const broken = current.answer.status === 'verified' && !complete
  if (!approved.includes(me) || sharing.length || broken) {
    const answer = (whole.reason ?? whole.status).replace(/\.$/, '')
    const why = sharing.length
      ? `a device key of yours counts for ${sharing.join(', ')} too, so it counts for none of you`
      : broken
        ? `the proof verifies now, and with your approval it does not (${answer})`
        : complete
          ? 'the check does not count it'
          : answer
    throw new Failure(`Your approval does not pass its own check: ${why}. Nothing was written.`)
  }
  // The new file holds each approval of the old one and yours: nothing is lost by the replacement.
  writeWhole(proofFile, jsonText(proofToJson({ bytes: proof.bytes, signatures })), 0o644)
  report(
    env.io,
    json,
    {
      release: before.id,
      sequence: release.sequence,
      manifest,
      proof: proofFile,
      approved,
      threshold: policy.threshold,
      complete,
      changed: true,
      changes: listed.changes,
    },
    [
      `Added your approval to ${shown(proofFile)}`,
      complete
        ? 'The approval is complete. xpscapes publish sends it to a node.'
        : `${approved.length} of ${policy.threshold} owners approved it. Send the proof to the next owner.`,
      ACCEPT_HINT(shown(packageFile), shown(proofFile)),
    ],
  )
  return 0
}

export const run: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      with: { type: 'string', multiple: true },
      owner: { type: 'string', multiple: true },
      threshold: { type: 'string' },
      key: { type: 'string', multiple: true },
      proof: { type: 'string' },
      package: { type: 'string' },
      root: { type: 'string' },
      'allow-dirty': { type: 'boolean' },
      'allow-faults': { type: 'boolean' },
      'allow-unlisted': { type: 'boolean' },
    },
    { max: 1 },
  )
  if (!args) return 0
  if (args.text('proof') !== undefined) return countersign(args, env)
  if (args.text('package') !== undefined)
    throw wrongUse('--package goes with --proof. A new release packs the folder itself.')
  return signNew(args, env)
}
