import { resolve } from 'node:path'
import {
  MAX_BYTES,
  MAX_PROOF,
  keyLine,
  openRelease,
  playback,
  readIdeas,
  unpack,
  verifyLog,
  type Signed,
} from '../../deps.ts'
import {
  POLICY_CHANGED,
  hasIdentity,
  loadIdentity,
  readCheckpoint,
  writeCheckpoint,
  type Checkpoint,
} from '../identity/_repo/home.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import { readArgs, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { MANIFEST } from '../shared/_domain/shape.ts'
import { readJson, readLimited, readText } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { FRESHNESS, acceptedFreshness } from './_domain/release.ts'
import { proofFromJson, trustFromJson, trustToJson, type Trust } from './_schemas/proof.ts'
import { laterChains, type Follower } from './_services/later.ts'
import { ownerLogs } from './_services/trust.ts'

const USAGE = `xpscapes verify <package.scape> [--pin <sha256:...>] [--json]
xpscapes verify <package.scape> --proof <file> [--trust <file>] [--pin <sha256:...>] [--accept] [--json]

The first form checks that the package is whole. With --pin it also checks that the package is the one that a
source you trust named. It cannot tell you who made the package.

The second form checks the approval of the owners. The proof comes from the author. The trust file is YOURS:
it names the project, the branch, the owners and the key logs that you accept. A trust file from a stranger can
name anyone as the owner. In the folder of a project that you own, you can leave --trust out: the command then
uses xpscapes.json, your key log and the key logs of your contacts. In any other folder you must give --trust.

The command also reads the other proof files in the folder of the proof. A release after this one in that folder
can keep this one after an owner removed the device that signed it.

The answer is one of: verified, invalid, cannot verify. Freshness is a separate answer: a file cannot prove that
no newer release exists.

  --accept    Remember this release as the last one that you accepted for this branch. A later check then
              accepts only this release or the next one, under the same owners. It refuses an older release,
              a release that skips releases and a release that follows another release.

Exit code: 0 verified or whole, 1 invalid, 3 cannot verify.`

const invalid = (why: string) => new Failure('invalid: ' + why)

/**
 * True when the proof names a key that a later entry of the signer's key log removed. The signature is not
 * checked here: the answer is for a hint only.
 */
async function signedByRemovedKey(proofText: string, logs: readonly Signed[][]): Promise<boolean> {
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
 * The chains of releases after this one in the folder of its proof, each one to a release that a key log of the
 * trust keeps. A proof that cannot be read has none.
 */
async function followers(proofFile: string, proofText: string, logs: readonly Signed[][]): Promise<Follower[][]> {
  let bytes: Uint8Array
  try {
    bytes = proofFromJson(JSON.parse(proofText)).bytes
  } catch {
    return []
  }
  const retained = new Set<string>()
  for (const log of logs) {
    const checked = await verifyLog(log)
    // A key log that is not valid keeps nothing: the reader of scape-core refuses it again.
    if (checked.status === 'valid')
      for (const item of checked.state.entries) for (const id of item.entry.retain) retained.add(id)
  }
  return laterChains(proofFile, bytes, retained)
}

/**
 * The trust of a person for a project that they own: the project file, their key log and those of their
 * contacts. A folder from a stranger names the owners that the stranger chose, so it is no trust of the reader.
 */
async function ownTrust(env: Env): Promise<Trust> {
  const refusal = 'Give your trust file with --trust <file>. It names the owners and the key logs that you accept.'
  let root: string
  try {
    root = findScape(env.cwd)
  } catch {
    throw wrongUse(refusal)
  }
  const project = readProjectFile(root)
  if (!project?.policy) throw wrongUse(refusal)
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  if (!identity || !project.policy.owners.includes(identity.config.person))
    throw wrongUse('The project in this folder is not yours: its policy does not name you as an owner. ' + refusal)
  const { logs } = await ownerLogs(env.home, identity, project.policy)
  return { project: project.project, branch: project.branch, policy: project.policy, logs }
}

/**
 * The checkpoint for a check: the newer one of the trust file and the private folder. An old trust file must
 * never make the reader accept an older release than one that they accepted already.
 */
function newer(
  stored: Checkpoint | undefined,
  given: Trust['checkpoint'],
): { id: string; sequence: number } | undefined {
  const kept = stored && { id: stored.id, sequence: stored.sequence }
  if (!kept || !given) return kept ?? given
  if (kept.sequence === given.sequence && kept.id !== given.id)
    throw invalid(
      `Your trust file and your private folder name two different releases ${kept.sequence} of this branch: a conflict.`,
    )
  return given.sequence > kept.sequence ? given : kept
}

async function verify(args: Args, env: Env, json: boolean): Promise<number> {
  const pin = args.text('pin')
  if (pin !== undefined && !MANIFEST.test(pin)) throw wrongUse('Give --pin the full digest: sha256: and 64 hex digits.')
  const proofPath = args.text('proof')
  if (proofPath === undefined && (args.text('trust') !== undefined || args.flag('accept')))
    throw wrongUse('--trust and --accept go with --proof: without a proof there is no approval to check.')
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
  const trustPath = args.text('trust')
  let trust: Trust
  if (trustPath === undefined) trust = await ownTrust(env)
  else
    try {
      trust = trustFromJson(readJson(resolve(env.cwd, trustPath), MAX_PROOF, 'trust file'))
    } catch (error) {
      if (error instanceof Failure) throw error
      throw new Failure(`The trust file cannot be read: ${reason(error)}`)
    }

  // A release under other owners never follows a release that this person accepted.
  const stored = readCheckpoint(env.home, trust.project, trust.branch)
  if (stored?.policy !== undefined && stored.policy !== trust.policy.id) throw invalid(POLICY_CHANGED)
  const checkpoint = newer(stored, trust.checkpoint)
  const trustText = JSON.stringify(trustToJson({ ...trust, ...(checkpoint ? { checkpoint } : {}) }))

  let opened: Awaited<ReturnType<typeof openRelease>> | undefined
  let failure: { error: unknown } | undefined
  // The releases after this one in the folder of the proof: a removal of a device that keeps a later release
  // keeps this one too. Each chain is a separate try. The first answer of the longest chain is the one shown.
  const chains = await followers(proofFile, proofText, trust.logs)
  for (const chain of chains.length ? chains : [undefined]) {
    try {
      const later = chain && { later: chain.map((item) => item.text) }
      opened = await openRelease(data, proofText, trustText, pin, later)
      break
    } catch (error) {
      failure ??= { error }
    }
  }
  if (!opened) {
    const why = reason(failure?.error)
    if (why.startsWith('cannot-verify')) {
      const text = plain(why.replace(/^cannot-verify — /, ''))
      // The usual cause: an owner changed their keys, and the reader holds the key log from before the change.
      // The reader cannot tell this from a signature of a stranger, so the hint does not say that it is so.
      const hint = /newer version of the ownership policy/.test(text)
        ? // Anyone whose key log the reader holds can write a higher version, so the hint does not say that it is so.
          ' The release says that the owners changed the ownership policy. This version of the tool cannot check ' +
          'such a change yet.'
        : !/head of the key log|copy of the key log/.test(text)
          ? ''
          : trustPath === undefined
            ? ' If an owner changed their keys, ask this owner for their key log and add it with xpscapes contact add.'
            : ' If an owner changed their keys, ask this owner for their key log and put it into your trust file.'
      throw new Failure('cannot verify: ' + text + hint, EXIT.unknown)
    }
    // The reader of scape-core gives this text when the release skips releases after the checkpoint.
    if (checkpoint && why === 'Missing chain from the last accepted release.')
      throw new Failure(
        `cannot verify: ${FRESHNESS.jump} You accepted release ${checkpoint.sequence} of this branch. ` +
          'Get each release between them and check it with --accept first.',
        EXIT.unknown,
      )
    // The usual cause after a change of keys: the owner kept a later release, and the reader does not hold the
    // proofs of the releases between. The hint says what the reader can do; it does not say that it is so.
    const kept =
      why.endsWith('owners approved it.') && (await signedByRemovedKey(proofText, trust.logs))
        ? ' The proof names a key that its owner removed from their key log later. If the owner kept a later ' +
          'release, put the proofs of the releases after this one into the folder of this proof and check again.'
        : ''
    throw invalid(plain(why.replace(/^invalid — /, '')) + kept)
  }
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
  let accepted = false
  if (args.flag('accept')) {
    writeCheckpoint(env.home, project, branch, {
      id: release.id,
      sequence: release.sequence,
      manifest: item.id,
      updatedAt: env.now().toISOString(),
      policy: trust.policy.id,
    })
    accepted = true
  }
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
    },
    [
      `verified: release ${release.sequence} of ${plain(project)} (${plain(branch)})`,
      `Release  ${release.id}`,
      `Manifest ${item.id}`,
      trustPath === undefined
        ? 'The owners are those of xpscapes.json in this folder. You are one of them.'
        : 'The owners are those of your trust file.',
      `Freshness: ${freshness}. ${FRESHNESS[freshness]}`,
      accepted
        ? 'You accepted this release. A later check accepts only this release or the next one.'
        : 'Nothing was stored. Add --accept to remember this release.',
    ],
  )
  return EXIT.ok
}

export const run: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    { proof: { type: 'string' }, trust: { type: 'string' }, pin: { type: 'string' }, accept: { type: 'boolean' } },
    { min: 1, max: 1 },
  )
  if (!args) return 0
  const json = args.flag('json')
  try {
    return await verify(args, env, json)
  } catch (error) {
    // A program that reads the result gets one JSON value for each answer, also for a refusal.
    if (json && error instanceof Failure && error.exit !== EXIT.usage) {
      const unknown = error.exit === EXIT.unknown
      const why = error.message.replace(/^(invalid|cannot verify): /, '')
      env.io.out(
        JSON.stringify({ status: unknown ? 'cannot verify' : 'invalid', reason: why, accepted: false }, null, 2),
      )
    }
    throw error
  }
}
