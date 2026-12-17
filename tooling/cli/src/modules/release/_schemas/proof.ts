import type { LogState, OwnerPolicy, ReleaseSignature, Signed } from '../../../deps.ts'
import { fromBase64, toBase64 } from '../../shared/_domain/bytes.ts'
import { hasControl } from '../../shared/_domain/plain.ts'
import { PERSON, STATEMENT, list, matching, record, string, whole } from '../../shared/_domain/shape.ts'
import { logFromJson, logToJson, type SignedJson } from '../../identity/_schemas/keylog.ts'
import { readPolicy } from '../../scape/_schemas/project.ts'

/**
 * The two JSON files beside a package, in the exact form that the viewer reads.
 *
 * - The proof: the bytes of the release record and the signatures of the owners. The author gives it.
 * - The trust file: the project, the branch, the ownership policy and the key logs that the READER accepts.
 *   A trust file from a stranger can name anyone as the owner.
 */
export type Proof = { bytes: Uint8Array; signatures: ReleaseSignature[] }
export type ProofJson = { bytes: string; signatures: ReleaseSignature[] }

export type Trust = {
  project: string
  branch: string
  policy: OwnerPolicy
  logs: Signed[][]
  checkpoint?: { id: string; sequence: number }
}
export type TrustJson = Omit<Trust, 'logs'> & { logs: SignedJson[][] }

export function proofToJson(proof: Proof): ProofJson {
  return { bytes: toBase64(proof.bytes), signatures: proof.signatures.map((s) => ({ ...s })) }
}

export function proofFromJson(input: unknown): Proof {
  const p = record(input, ['bytes', 'signatures'])
  return {
    bytes: fromBase64(string(p.bytes, 'bytes', 262144)),
    signatures: list(p.signatures, 'signatures', 64).map((item) => {
      const s = record(item, ['person', 'key', 'signature'])
      return {
        person: matching(s.person, 'person', PERSON),
        key: string(s.key, 'key', 32768),
        signature: string(s.signature, 'signature', 32768),
      }
    }),
  }
}

export function trustToJson(trust: Trust): TrustJson {
  return {
    project: trust.project,
    branch: trust.branch,
    policy: trust.policy,
    logs: trust.logs.map(logToJson),
    ...(trust.checkpoint ? { checkpoint: { id: trust.checkpoint.id, sequence: trust.checkpoint.sequence } } : {}),
  }
}

export function trustFromJson(input: unknown): Trust {
  const t = record(input, ['project', 'branch', 'policy', 'logs'], ['checkpoint'])
  const policy = readPolicy(t.policy)
  let checkpoint: Trust['checkpoint']
  if (t.checkpoint !== undefined) {
    const c = record(t.checkpoint, ['id', 'sequence'])
    checkpoint = { id: matching(c.id, 'checkpoint id', STATEMENT), sequence: whole(c.sequence, 'sequence', 0) }
  }
  const project = string(t.project, 'project', 512)
  const branch = string(t.branch, 'branch', 512)
  if (hasControl(project) || hasControl(branch)) throw Error('The project or the branch holds a control character.')
  return {
    project,
    branch,
    policy,
    logs: list(t.logs, 'logs', policy.owners.length).map(logFromJson),
    ...(checkpoint ? { checkpoint } : {}),
  }
}

/** The key logs of a trust file as the release reader takes them: one checked log for each person. */
export function logsByPerson(states: readonly LogState[]): Map<string, LogState> {
  return new Map(states.map((state) => [state.person, state]))
}
