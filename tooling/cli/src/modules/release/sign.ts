import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  MAX_BYTES,
  MAX_PROOF,
  MAX_RELEASE_BYTES,
  RELEASE_NAMESPACE,
  decodeRecord,
  encodeRelease,
  recordId,
  unpack,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '../../deps.ts'
import { readKeyFile, type KeyFile } from '../identity/_domain/keys.ts'
import { deviceKeys, loadIdentity, readCheckpoint, samePolicy, type Identity } from '../identity/_repo/home.ts'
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
import { laterChains } from './_services/later.ts'
import { sourceCommit } from './_services/source.ts'
import { approvers, ownerLogs } from './_services/trust.ts'

const USAGE = `xpscapes sign [folder] [--with <person>]... [--key <file>]... [--allow-dirty] [--allow-faults] [--allow-unlisted] [--json]
xpscapes sign [folder] --proof <file> --package <file> [--key <file>]... [--json]

The first form makes the next release of the Scape in this folder and approves it with your keys. It packs the
files, names the last commit as the source and writes two files in releases/: the package and the proof. The
Scape folder must be the top folder of its own Git repository.

  --with <person>     Another owner who will also approve this release. The release names the head of their
                      key log, which you hold in your contacts. Send them the package and the proof.
  --owner <person>    Before the first release only: another owner of the project. You can give more than one.
  --threshold <n>     Before the first release only: how many owners must approve. The default is all of them.
  --key <file>        Sign with this device key, for example your second hardware key.
  --allow-dirty       Sign although a packed file is not in the last commit as it is in the folder.
  --allow-faults      Sign although an entry has a fault.
  --allow-unlisted    Sign although the files of the last release that you accepted are not on this computer, so
                      the command cannot list the changes.

The second form adds your approval to a release that another owner made. Run it in your copy of the project.
You approve exactly the package that you give: check it first.

Before a key signs, the command shows what you approve, with one line for each file that was added, changed or
removed since the last release that you accepted. It finds the old files in the package of that release in
releases/, or else in the Git commit that its proof in releases/ names. Marks from the history of edits in
.scape-live/ follow each changed entry: a label, "the player", "no label", "file change", or "no record" when
the history does not hold the text of the file now. A mark is a hint: each program can write the history.
A hardware key then asks for its PIN and a touch. An agent key can never approve a release. The command stores nothing about the release in your private folder:
xpscapes verify with --accept, or xpscapes publish, remembers a release as the last one that you accepted.`

const isHybrid = (type: string) => type.startsWith('ssh-mldsa44-ed25519')
const short = (manifest: string) => manifest.slice('sha256:'.length, 'sha256:'.length + 12)

/** One signature for each key type that the release needs from this person. */
async function approve(
  env: Env,
  identity: Identity,
  policy: OwnerPolicy,
  bytes: Uint8Array,
  chosen: readonly KeyFile[],
): Promise<ReleaseSignature[]> {
  const head = identity.state.entries.at(-1)!.entry
  const keys = [...chosen, ...deviceKeys(identity)]
  const out: ReleaseSignature[] = []
  for (const suite of suitesOf(head.suites, policy)) {
    const key = keys.find((candidate) => candidate.type === suite)
    if (!key)
      throw new Failure(
        `This release needs a signature of your ${suite} key, and this computer does not have its file. ` +
          'Run xpscapes init --show to see your keys.',
      )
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

/** A policy that was changed by hand no longer has the ID that releases name. Only an owner approves. */
function checkPolicy(policy: OwnerPolicy, me: string): OwnerPolicy {
  if (policyId(policy) !== policy.id)
    throw new Failure(
      'The ownership policy in xpscapes.json was changed by hand: its ID is not the hash of its content. ' +
        'Put the old content back. This version of the tool cannot change the owners of a project.',
    )
  if (!policy.owners.includes(me))
    throw new Failure('You are not an owner of this project, so you cannot approve a release.')
  // A reader refuses each release under these rules that this tool can make, so no key signs one.
  if (policy.requireAttested === true)
    throw new Failure(
      'The ownership policy needs attested keys, and this version of the tool cannot check an attestation. ' +
        'It cannot approve a release under this policy.',
    )
  if (policy.requireSourceTree === true)
    throw new Failure(
      'The ownership policy needs a digest of the source tree, and this version of the tool cannot make one. ' +
        'It cannot approve a release under this policy.',
    )
  return policy
}

function projectPolicy(project: Project, me: string): OwnerPolicy {
  if (!project.policy)
    throw new Failure('This project has no ownership policy yet. Its author makes it with the first xpscapes sign.')
  return checkPolicy(project.policy, me)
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

  // The owners are chosen before the first release. After that, each release names the same policy.
  const asksOwners = args.texts('owner').length > 0 || args.text('threshold') !== undefined
  if (asksOwners && (saved !== undefined || hasProof(root)))
    throw wrongUse(
      'This project has a release already. --owner and --threshold are for the time before the first release: ' +
        'this version of the tool cannot change the owners of a project.',
    )
  const made = asksOwners || !project.policy
  const policy = made ? checkPolicy(await firstPolicy(args, env, identity), me) : projectPolicy(project, me)
  samePolicy(saved, policy.id)

  const packed = await packFolder(root)
  if (packed.faults.length && !args.flag('allow-faults'))
    throw new Failure(
      ['Repair these entries, or add --allow-faults:', ...packed.faults.map((fault) => '  ' + fault)].join('\n'),
    )
  const source = await sourceCommit(root, env.vars, packed.paths)
  if (source.changed.length && !args.flag('allow-dirty'))
    throw new Failure(
      [
        'The last commit does not hold these packed files as they are in the folder. Commit them, or add --allow-dirty:',
        ...source.changed.slice(0, 20).map((path) => '  ' + path),
        ...(source.changed.length > 20 ? [`  and ${source.changed.length - 20} more`] : []),
      ].join('\n'),
    )

  const { states } = await ownerLogs(env.home, identity, policy)
  const signers: Release['signers'] = [{ person: me, keylog: identity.state.head }]
  for (const person of new Set(args.texts('with'))) {
    if (person === me) continue
    if (!policy.owners.includes(person)) throw new Failure(`${person} is not an owner of this project.`)
    const state = states.get(person)
    if (!state)
      throw new Failure(`You do not have the key log of ${person}. Add this person with xpscapes contact add first.`)
    signers.push({ person, keylog: state.head })
  }

  const checkpoint = saved && { id: saved.id, sequence: saved.sequence }
  const release = nextRelease({
    project: project.project,
    branch: project.branch,
    commit: source.commit,
    manifest: packed.id,
    ...(checkpoint ? { checkpoint } : {}),
    policy,
    signers,
  })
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
  // The list comes from the bytes of the old and the new files. The history gives only marks.
  const listed = await listChanges({ root, vars: env.vars, accepted: saved, data: packed.data, manifest: packed.id })
  if (listed.changes === null && !args.flag('allow-unlisted'))
    throw new Failure(
      `The files of release ${saved!.sequence}, the last release that you accepted, are not on this computer: no ` +
        `package in releases/ has the manifest ${saved!.manifest}, and no proof in releases/ names a commit that Git ` +
        'holds with exactly the files of that manifest. So the command cannot show what changed. Put that package ' +
        'in releases/, or add --allow-unlisted.',
    )
  for (const line of listed.lines) env.io.err(line)

  const signatures = await approve(env, identity, policy, bytes, chosen)
  const options = {
    logs: states,
    policy,
    ...(checkpoint ? { checkpoint } : {}),
    expected: { manifest: packed.id, commit: source.commit },
  }
  const own = await verifyRelease(bytes, signatures, { ...options, policy: { ...policy, threshold: 1 } })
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
  const policy = projectPolicy(project, me)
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
  const { states } = await ownerLogs(env.home, identity, policy)
  const saved = readCheckpoint(env.home, project.project, project.branch)
  samePolicy(saved, policy.id)
  const checkpoint = saved && { id: saved.id, sequence: saved.sequence }
  const plainOptions = { logs: states, policy, ...(checkpoint ? { checkpoint } : {}), expected: { manifest } }
  let options: Parameters<typeof verifyRelease>[2] = plainOptions
  let before = await verifyRelease(proof.bytes, proof.signatures, { ...options, policy: { ...policy, threshold: 1 } })
  // The releases after this one in the folder of the proof: a removal of a device that keeps a later release
  // keeps this one too. Only an `invalid` answer can change, so only then the command tries each chain.
  if (before.status === 'invalid')
    for (const chain of await laterChains(
      proofFile,
      proof.bytes,
      new Set([...states.values()].flatMap((state) => state.entries.flatMap((item) => item.entry.retain))),
    )) {
      const later = chain.map((item) => item.bytes)
      const tried = await verifyRelease(proof.bytes, proof.signatures, {
        ...plainOptions,
        policy: { ...policy, threshold: 1 },
        later,
      })
      if (tried.status === 'verified') {
        before = tried
        options = { ...plainOptions, later }
        break
      }
    }
  // A `cannot-verify` answer is no approval: the person gets what is missing first, then approves.
  if (before.status === 'cannot-verify')
    throw new Failure(`This computer cannot check this release: ${before.reason} Do not approve it yet.`, EXIT.unknown)
  if (before.status !== 'verified')
    throw new Failure(`No owner that you know approved this release of this package: ${before.reason}`, EXIT.failed)
  const release = decodeRecord(proof.bytes) as unknown as Release
  if (saved && before.freshness === 'jump')
    throw new Failure(
      `${FRESHNESS.jump} You accepted release ${saved.sequence} of this branch, and this is release ` +
        `${release.sequence}. Check each release between them first: xpscapes verify <package> --proof <file> ` +
        '--accept. Then approve this one.',
    )
  if (checkpoint && !acceptedFreshness(before.freshness, true))
    throw new Failure(`${FRESHNESS[before.freshness]} Do not approve it.`)
  // This tool cannot compute the digest of a source tree yet, so it cannot check the one that the release names.
  if (release.sourceTree !== undefined)
    throw new Failure(
      'The release names a digest of the source tree, and this version of the tool cannot check it. Do not approve it.',
    )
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
  const done = await approvers(proof.bytes, proof.signatures, options)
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
        complete: done.length >= policy.threshold,
        changed: false,
      },
      ['You approved this release already. Nothing changed.'],
    )
    return 0
  }
  for (const line of describe(release, before.id!, undefined, policy)) env.io.err(line)
  // Here a missing old package is a warning: the person checks a package that another owner made.
  const listed = await listChanges({ root, vars: env.vars, accepted: saved, data, manifest })
  if (listed.changes === null)
    env.io.err(
      `Warning: the files of release ${saved!.sequence}, the last release that you accepted, are not on this ` +
        'computer. The command cannot show what changed. Check the package with care.',
    )
  for (const line of listed.lines) env.io.err(line)

  const mine = await approve(env, identity, policy, proof.bytes, chosen)
  const own = await verifyRelease(proof.bytes, mine, { ...options, policy: { ...policy, threshold: 1 } })
  if (own.status !== 'verified')
    throw new Failure(`Your approval does not pass its own check: ${own.reason}. Nothing was written.`)
  const signatures = [...proof.signatures.filter((signature) => signature.person !== me), ...mine]
  const approved = await approvers(proof.bytes, signatures, options)
  const complete = approved.length >= policy.threshold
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
