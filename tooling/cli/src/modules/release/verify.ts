import { resolve } from 'node:path'
import { MAX_BYTES, MAX_PROOF, openRelease, playback, readIdeas, unpack } from '../../deps.ts'
import { hasIdentity, loadIdentity, readCheckpoint, writeCheckpoint } from '../identity/_repo/home.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import { readArgs } from '../shared/args.ts'
import { text } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { MANIFEST } from '../shared/_domain/shape.ts'
import { readLimited } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { trustFromJson, trustToJson, type Trust } from './_schemas/proof.ts'
import { ownerLogs } from './_services/trust.ts'

const USAGE = `xpscapes verify <package.scape> [--pin <sha256:...>] [--json]
xpscapes verify <package.scape> --proof <file> [--trust <file>] [--pin <sha256:...>] [--accept] [--json]

The first form checks that the package is whole. With --pin it also checks that the package is the one that a
source you trust named. It cannot tell you who made the package.

The second form checks the approval of the owners. The proof comes from the author. The trust file is YOURS:
it names the project, the branch, the owners and the key logs that you accept. A trust file from a stranger can
name anyone as the owner. In your own project folder you can leave --trust out: the command then uses
xpscapes.json, your key log and the key logs of your contacts.

The answer is one of: verified, invalid, cannot verify. Freshness is a separate answer: a file cannot prove that
no newer release exists.

  --accept    Remember this release as the last one that you accepted for this branch. A later check then
              accepts only this release or the next one, and refuses an older one.

Exit code: 0 verified or whole, 1 invalid, 3 cannot verify.`

const FRESHNESS: Record<string, string> = {
  unknown: 'You accepted no release of this branch before, so this check cannot tell if it is the newest.',
  same: 'This is the release that you accepted last.',
  next: 'This is the next release after the one that you accepted.',
}

/** The trust of a person for their own project: the project file, their key log and those of their contacts. */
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
  const { logs } = await ownerLogs(env.home, identity, project.policy)
  return { project: project.project, branch: project.branch, policy: project.policy, logs }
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
  const pin = args.text('pin')
  if (pin !== undefined && !MANIFEST.test(pin)) throw wrongUse('Give --pin the full digest: sha256: and 64 hex digits.')
  const data = readLimited(resolve(env.cwd, args.positionals[0]!), MAX_BYTES, 'package')
  const proofPath = args.text('proof')

  if (proofPath === undefined) {
    if (args.text('trust') !== undefined || args.flag('accept'))
      throw wrongUse('--trust and --accept go with --proof: without a proof there is no approval to check.')
    try {
      const item = await unpack(data, pin)
      await readIdeas(item.files)
      if (item.book === undefined) playback(item).close()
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
    } catch (error) {
      throw new Failure(`invalid: ${reason(error)}`)
    }
  }

  const proofText = text(readLimited(resolve(env.cwd, proofPath), MAX_PROOF, 'proof'))
  const trustPath = args.text('trust')
  let trust: Trust
  if (trustPath === undefined) trust = await ownTrust(env)
  else
    try {
      trust = trustFromJson(JSON.parse(text(readLimited(resolve(env.cwd, trustPath), MAX_PROOF, 'trust file'))))
    } catch (error) {
      if (error instanceof Failure) throw error
      throw new Failure(`The trust file cannot be read: ${reason(error)}`)
    }
  // A checkpoint in the trust file wins. Else the one that this person stored with --accept.
  const stored = readCheckpoint(env.home, trust.project, trust.branch)
  const checkpoint = trust.checkpoint ?? (stored && { id: stored.id, sequence: stored.sequence })
  const trustText = JSON.stringify(trustToJson({ ...trust, ...(checkpoint ? { checkpoint } : {}) }))

  let opened: Awaited<ReturnType<typeof openRelease>>
  try {
    opened = await openRelease(data, proofText, trustText, pin)
  } catch (error) {
    const why = reason(error)
    const unknown = why.startsWith('cannot-verify')
    const status = unknown ? 'cannot verify' : 'invalid'
    const detail = why.replace(/^(cannot-verify|invalid) — /, '')
    if (json) env.io.out(JSON.stringify({ status, reason: detail, accepted: false }, null, 2))
    throw new Failure(`${status}: ${detail}`, unknown ? EXIT.unknown : EXIT.failed)
  }
  const { release, project, branch, item } = opened
  const freshness = checkpoint ? release.freshness : 'unknown'
  let accepted = false
  if (args.flag('accept')) {
    writeCheckpoint(env.home, project, branch, {
      id: release.id,
      sequence: release.sequence,
      manifest: item.id,
      updatedAt: env.now().toISOString(),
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
      `verified: release ${release.sequence} of ${project} (${branch})`,
      `Release  ${release.id}`,
      `Manifest ${item.id}`,
      trustPath === undefined
        ? 'The owners are those of xpscapes.json in this folder.'
        : 'The owners are those of your trust file.',
      `Freshness: ${freshness}. ${FRESHNESS[freshness] ?? ''}`,
      accepted
        ? 'You accepted this release. A later check accepts only this release or the next one.'
        : 'Nothing was stored. Add --accept to remember this release.',
    ],
  )
  return EXIT.ok
}
