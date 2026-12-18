import { readLaterProofs } from '../../../lib/later-proofs.ts'
import { readSoftwareFile } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { digest } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import {
  MAX_PROOF,
  openRelease,
  trustFromJson,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'

export const PIN = /^policy1:[0-9a-f]{64}$/
const LIMIT = 256 * 1024 * 1024

export type ProofFiles = { file: File; proof: File; trust: File; pin: string; later?: readonly File[] }

function archiveSize(archive: File) {
  if (!archive.size || archive.size > LIMIT) throw Error('Choose a nonempty CLI archive no larger than 256 MiB.')
}

export async function checkDigest(archive: File, expected: string) {
  archiveSize(archive)
  if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(expected))
    throw Error('Enter the 64 lowercase hexadecimal digits of the expected SHA-256.')
  const id = await digest(new Uint8Array(await archive.arrayBuffer()))
  if (id.slice(7) !== expected.replace(/^sha256:/, '')) throw Error('Different bytes. Do not install this file.')
  return id
}

export async function verifySoftware(archive: File, { file, proof, trust, pin, later }: ProofFiles) {
  archiveSize(archive)
  if (!PIN.test(pin)) throw Error('Enter the policy ID you checked separately. It starts with policy1:.')
  if (!file.size || file.size > 4 * 1024 * 1024) throw Error('Choose a signed description package of at most 4 MiB.')
  if (!proof.size || !trust.size || proof.size > MAX_PROOF || trust.size > MAX_PROOF)
    throw Error('Choose a proof and trust file of at most 2 MiB each.')
  const text = await trust.text()
  // The independently confirmed policy starts the history. A later policy may sign the selected release.
  if ((await trustFromJson(text)).policy.id !== pin) throw Error('The trust file names a different owner policy.')
  const { project, branch, item, release, first, policy, rotation, warnings, need, steps } = await openRelease(
    new Uint8Array(await file.arrayBuffer()),
    await proof.text(),
    text,
    undefined,
    { later: await readLaterProofs(later) },
  )
  if (project !== 'software:xpscapes-cli' || branch !== 'main')
    throw Error('The owners signed a different product or branch.')
  const description = readSoftwareFile(
    item.files.get('statements/software.json'),
    { project, sequence: release.sequence },
    new Date(),
  )
  const cli = description.artifacts.find((entry) => entry.id === 'cli')
  if (!cli || archive.name !== cli.filename || archive.size !== cli.bytes)
    throw Error('The archive name or size differs from the signed description.')
  const id = await checkDigest(archive, cli.sha256)
  return {
    project,
    branch,
    version: description.version,
    issued: description.issued,
    filename: cli.filename,
    id,
    release: release.id,
    sequence: release.sequence,
    first,
    policy: policy.id,
    policyVersion: steps.at(-1)!.version,
    rotation,
    warnings,
    need,
    commit: release.commit.id,
    sourceTree: release.sourceTree,
    freshness: release.freshness,
  }
}
