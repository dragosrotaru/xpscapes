import {
  mayKeep,
  parseScopeTime,
  SCOPE_LIMITS,
  usableText,
  type ScopeCheck,
} from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { readLaterProofs, readOptionalBytes } from '../../../lib/later-proofs.ts'
import { readSoftwareFile } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { digest } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import {
  EVIDENCE_TOO_LARGE,
  MAX_PROOF,
  type OpenedRelease,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { ScopeRefusal } from '../_domain/scope-report.ts'
import { checkCli, CLI_BRANCH, CLI_PROJECT } from './check-cli.ts'

const LIMIT = 256 * 1024 * 1024
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type ProofFiles = { file: File; proof: File; evidence?: File; later?: readonly File[] }

function archiveSize(archive: File) {
  if (!archive.size || archive.size > LIMIT) throw Error('Choose a nonempty CLI archive no larger than 256 MiB.')
}

export async function checkDigest(archive: File, expected: string) {
  archiveSize(archive)
  const want = expected
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '')
  if (!/^[0-9a-f]{64}$/.test(want)) throw Error('Enter the 64-character expected SHA-256.')
  const id = await digest(new Uint8Array(await archive.arrayBuffer()))
  if (id !== 'sha256:' + want) throw Error('Different bytes. Expected sha256:' + want + ', got ' + id + '.')
  return id
}

// Some browsers can read a local File on the page but not in a worker.
// Send only bounded inputs. The archive stays on the page for the final hash.
export type DescriptionFiles = {
  file: ArrayBuffer
  proof: string
  evidence?: string
  later?: string[]
}

export class ApprovalEnded extends Error {
  readonly code = 'D-USABLE'

  readonly evidenceRefusal: string | null

  constructor(until: string, evidenceRefusal: string | null = null) {
    super(usableText(until))
    this.evidenceRefusal = evidenceRefusal
  }
}

export async function verifySoftware(
  archive: File,
  { file, proof, evidence, later }: ProofFiles,
  verify = readDescription,
  now: () => number = () => Date.now(),
  reportEvidence?: (reason: string) => void,
) {
  archiveSize(archive)
  if (!file.size || file.size > 4 * 1024 * 1024) throw Error('Choose a signed description package of at most 4 MiB.')
  if (!proof.size || proof.size > MAX_PROOF) throw Error('Choose a nonempty proof file of at most 2 MiB.')
  const extra = await readLaterProofs(later)
  const proofBytes = new Uint8Array(await proof.arrayBuffer())
  if (!proofBytes.byteLength || proofBytes.byteLength > MAX_PROOF)
    throw Error('Choose a nonempty proof file of at most 2 MiB.')
  let proofText: string
  try {
    proofText = UTF8.decode(proofBytes)
  } catch {
    throw Error('Choose a readable UTF-8 file for the release proof.')
  }
  let text: string | undefined
  // A refused offer never prevents a check with records already held.
  if (evidence) {
    if (evidence.size > SCOPE_LIMITS.evidenceBytes) reportEvidence?.(EVIDENCE_TOO_LARGE)
    else {
      const raw = await readOptionalBytes(evidence)
      if (!raw) reportEvidence?.('Could not read the evidence file. Choose it again.')
      else if (raw.byteLength > SCOPE_LIMITS.evidenceBytes) reportEvidence?.(EVIDENCE_TOO_LARGE)
      else {
        try {
          text = UTF8.decode(raw)
        } catch {
          reportEvidence?.('Choose a readable UTF-8 file for the evidence.')
        }
      }
    }
  }
  const { bytes, sha256, evidenceRefusal, ...description } = await verify({
    later: extra,
    file: await file.arrayBuffer(),
    proof: proofText,
    ...(text !== undefined && { evidence: text }),
  })
  if (evidenceRefusal) reportEvidence?.(evidenceRefusal)
  if (archive.name !== description.filename || archive.size !== bytes)
    throw Error('The archive name or size differs from the signed description.')
  const { usableUntil } = description
  const deadline = usableUntil === null ? null : parseScopeTime(usableUntil)
  const verifiedCheck: ScopeCheck =
    description.check !== undefined && description.check.usableUntil === usableUntil
      ? description.check
      : {
          status: 'verified',
          freshness:
            description.freshness === 'same' || description.freshness === 'next' ? description.freshness : 'unknown',
          checkpoint: {
            id: description.release,
            sequence: description.sequence,
            rotation: description.rotation,
            segment: null,
          },
          usableUntil,
          policy: { id: description.policy, owners: [], threshold: 1 },
          warnings: description.warnings,
        }
  function checkTime() {
    if (!mayKeep(verifiedCheck, new Date(now()))) throw new ApprovalEnded(usableUntil!, evidenceRefusal)
  }
  checkTime()
  const id = await checkDigest(archive, sha256)
  checkTime()
  return { ...description, id, deadline }
}

// The worker checks one package once. Only its verified result can
// supply a description or a source ID. A file cannot set the first policy.
export type OpenCli = (
  data: Uint8Array<ArrayBuffer>,
  proof: string,
  options: { now: Date; later?: string[]; evidence?: string },
) => Promise<{
  check: ScopeCheck
  opened?: OpenedRelease
  evidence?: { refused: string | null }
}>

export async function readDescription(
  { file, proof, later, evidence }: DescriptionFiles,
  open: OpenCli = checkCli,
  now: () => number = () => Date.now(),
) {
  const started = new Date(now())
  const { check, opened, evidence: offer } = await open(new Uint8Array(file), proof, { now: started, later, evidence })
  const evidenceRefusal = offer?.refused ?? null
  if (check.status !== 'verified') throw new ScopeRefusal(check, evidenceRefusal)
  if (!opened) throw Error('The check did not return a signed package.')
  const { project, branch, item, release, first, policy, rotation, warnings, need, steps } = opened
  if (project !== CLI_PROJECT || branch !== CLI_BRANCH) throw Error('The owners signed a different product or branch.')
  const description = readSoftwareFile(
    item.files.get('statements/software.json'),
    { project, sequence: release.sequence },
    new Date(now()),
  )
  const cli = description.artifacts.find((entry) => entry.id === 'cli')
  if (!cli) throw Error('The signed description does not list a CLI archive.')
  if (!mayKeep(check, new Date(now()))) throw new ApprovalEnded(check.usableUntil!, evidenceRefusal)
  return {
    check,
    project,
    branch,
    version: description.version,
    issued: description.issued,
    filename: cli.filename,
    sha256: cli.sha256,
    bytes: cli.bytes,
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
    usableUntil: check.usableUntil,
    evidenceRefusal,
  }
}
