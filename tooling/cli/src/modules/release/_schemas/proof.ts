import {
  CHECKPOINT_GRANT,
  MAX_FOLLOW,
  MAX_RELEASE_SIGNATURES,
  readTrustText,
  trustText,
  type CheckedTrust,
  type ReleaseSignature,
  type RootRef,
  type ScopeCheckpoint,
  type TrustFile,
  type WalkCheckpoint,
} from '../../../deps.ts'
import { fromBase64, toBase64 } from '../../shared/_domain/bytes.ts'
import { PERSON, STATEMENT, list, matching, record, string } from '../../shared/_domain/shape.ts'
import type { SignedJson } from '../../identity/_schemas/keylog.ts'
import { Failure } from '../../shared/_domain/failure.ts'

/**
 * The two JSON files beside a package, in the exact form that the viewer reads.
 *
 * - The proof: the bytes of the release record and the signatures of the owners. The author gives it.
 * - The trust file `{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }`: what the READER
 *   accepts. `policy` is the first policy of the project (or of the root on a scope), `logs` the key logs that the
 *   reader trusts, `changes` the changes of owners, resolve records and scope records, `follow` the choices of the
 *   person at a conflict. `root` is null and `heads` is `[]` on a plain place; the checkpoint has `segment: null`
 *   there. A trust file from a stranger can name anyone as the owner.
 *
 * The trust file has one form for the tool, the viewer, the vault and the site: scape-core reads and writes it
 * (`trustFromJson`, `trustToJson` of its `proof.ts`). This file only gives that form to the tool.
 */
export type Proof = { bytes: Uint8Array; signatures: ReleaseSignature[] }
export type ProofJson = { bytes: string; signatures: ReleaseSignature[] }

/**
 * A trust file that scape-core read: each limit checked, each key log verified, one log for each person.
 * Covers both plain places (`root: null`) and scoped places (`root: RootRef`).
 */
export type Trust = CheckedTrust
/** A trust file for a plain place (`root: null`, checkpoint `segment: null`). */
export type PlainTrust = Omit<CheckedTrust, 'root' | 'checkpoint'> & { root: null; checkpoint?: WalkCheckpoint }
export type { TrustFile }

/** The JSON value of a trust file, as `trustToJson` writes it. */
export type TrustJson = {
  project: string
  branch: string
  policy: Record<string, unknown>
  logs: SignedJson[][]
  changes: string[]
  follow: string[]
  root: RootRef | null
  heads: { bytes: string; signatures: ReleaseSignature[] }[]
  checkpoint?: ScopeCheckpoint
}

export function proofToJson(proof: Proof): ProofJson {
  return { bytes: toBase64(proof.bytes), signatures: proof.signatures.map((s) => ({ ...s })) }
}

export function proofFromJson(input: unknown): Proof {
  const p = record(input, ['bytes', 'signatures'])
  return {
    bytes: fromBase64(string(p.bytes, 'bytes', 262144)),
    signatures: list(p.signatures, 'signatures', MAX_RELEASE_SIGNATURES).map((item) => {
      const s = record(item, ['person', 'key', 'signature'])
      return {
        person: matching(s.person, 'person', PERSON),
        key: string(s.key, 'key', 32768),
        signature: string(s.signature, 'signature', 32768),
      }
    }),
  }
}

/**
 * The JSON value of a trust file. scape-core writes it and checks the form and each limit, so the tool never
 * writes a file that a reader refuses for its form or its size. It throws the reason.
 */
export function trustToJson(trust: TrustFile): TrustJson {
  return JSON.parse(trustText(trust)) as TrustJson
}

/**
 * Reads the text of a trust file with the reader of scape-core: the form and each limit, the first policy (a
 * policy with a `version` is refused) and its ID, then each key log with `verifyLog`. Supports both plain and
 * scoped trust files.
 */
export async function trustFromJson(text: string): Promise<Trust> {
  return readTrustText(text)
}

/** Reads a trust file that must be for a plain place (no root pin, checkpoint segment null). */
export async function plainTrustFromJson(text: string): Promise<PlainTrust> {
  const trust = await readTrustText(text)
  if (trust.root !== null) throw new Failure(CHECKPOINT_GRANT)
  const { checkpoint, ...rest } = trust
  if (checkpoint && checkpoint.segment !== null) throw new Failure(CHECKPOINT_GRANT)
  return {
    ...rest,
    root: null,
    ...(checkpoint
      ? {
          checkpoint: {
            id: checkpoint.id,
            sequence: checkpoint.sequence,
            rotation: checkpoint.rotation,
            segment: null,
          },
        }
      : {}),
  }
}

/**
 * The text of the list `follow` (docs/packages/protocol/policy-change.md, 'The trust file') with its limit: the text of
 * scape-core.
 */
export const FOLLOW_FORM = `The list follow is not valid. It holds at most ${MAX_FOLLOW} statement IDs, sorted.`

/**
 * The list `follow` of `follow.json`, in the form of the trust field: at most 16 statement IDs, sorted. The IDs
 * are ASCII, so the order of `<` is the order of their UTF-8 bytes.
 */
export function followFromJson(input: unknown): string[] {
  const valid =
    Array.isArray(input) &&
    input.length <= MAX_FOLLOW &&
    input.every((id, i) => typeof id === 'string' && STATEMENT.test(id) && (i === 0 || input[i - 1] < id))
  if (!valid) throw Error(FOLLOW_FORM)
  return [...(input as string[])]
}
