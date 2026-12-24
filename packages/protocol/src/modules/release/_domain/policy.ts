import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { suiteInfo } from '../../identity/_domain/suites.ts'
import { encodeRecord, hex, type Value } from './record.ts'
import type { OwnerPolicy } from './release.ts'

/**
 * The content of an ownership policy: each field of `OwnerPolicy` except its ID.
 *
 * Each optional field has one canonical form, so that one meaning has one ID. An absent field has the meaning of
 * its default. A field that holds its default is not valid (see `policyProblem`). Each list is in `policyOrder`.
 */
export type PolicyContent = {
  /** Sorted with `policyOrder`. */
  readonly owners: readonly string[]
  readonly threshold: number
  /** Absent: version 1, the first policy of a project (the genesis). Present: 2 or more. */
  readonly version?: number
  /** The ID of the genesis policy. Present exactly when `version` is present. */
  readonly chain?: string
  /** Absent: no suite is required. Present: 1 or more key types, sorted with `policyOrder`. */
  readonly requiredSuites?: readonly string[]
  /** Absent: false. Present: `true` only. */
  readonly requireAttested?: boolean
  /** Absent: false. Present: `true` only. */
  readonly requireSourceTree?: boolean
  /** Absent: true. Present: `false` only. */
  readonly forbidGuardians?: boolean
  /**
   * Absent: no person signs heads. Present: the persons who sign the heads of the scopes of this root place, and
   * how many of them must sign. No owner of the same policy is a head signer.
   */
  readonly headSigners?: HeadSigners
}

/** The head signers of a policy: 1 to 16 key log IDs, sorted with `policyOrder`, and a threshold of 1 to their number. */
export type HeadSigners = {
  readonly owners: readonly string[]
  readonly threshold: number
}

export const POLICY_ID_PREFIX = 'policy1:'

/**
 * The one order of the owners and of the required suites of a policy: ascending by UTF-8 bytes. Each writer of a
 * policy sorts its lists with this function, and `policyProblem` refuses a list that this function changes. The
 * owners are key log IDs and the suites are key types. Both are ASCII, so this order is also the order of the text.
 * The function keeps a duplicate: `policyProblem` refuses it with its own reason.
 */
export function policyOrder(list: readonly string[]): string[] {
  return list.toSorted(compareUtf8)
}

const inPolicyOrder = (list: readonly string[]) => policyOrder(list).every((item, i) => item === list[i])

/**
 * The canonical record bytes of an ownership policy: `{ v: 1, kind: 'policy', owners, threshold }`. The record
 * holds each optional field only when the policy has it. It keeps the order of each list: `policyProblem` refuses a
 * list that is not in `policyOrder`, so one policy has one record and one ID.
 */
export function policyRecord(policy: PolicyContent): Uint8Array {
  const record: Record<string, Value> = {
    v: 1,
    kind: 'policy',
    owners: [...policy.owners],
    threshold: policy.threshold,
  }
  if (policy.version !== undefined) record.version = policy.version
  if (policy.chain !== undefined) record.chain = policy.chain
  if (policy.requiredSuites !== undefined) record.requiredSuites = [...policy.requiredSuites]
  if (policy.requireAttested !== undefined) record.requireAttested = policy.requireAttested
  if (policy.requireSourceTree !== undefined) record.requireSourceTree = policy.requireSourceTree
  if (policy.forbidGuardians !== undefined) record.forbidGuardians = policy.forbidGuardians
  if (policy.headSigners !== undefined)
    record.headSigners = { owners: [...policy.headSigners.owners], threshold: policy.headSigners.threshold }
  return encodeRecord(record)
}

/**
 * The ID of an ownership policy: `policy1:` and the hex SHA-256 of its record. A release names this ID inside its
 * signed bytes, so each approval of a release is also an approval of the owners and the threshold.
 */
export async function policyId(policy: PolicyContent): Promise<string> {
  return POLICY_ID_PREFIX + (await hex('SHA-256', policyRecord(policy)))
}

const CONTENT_KEYS: readonly string[] = [
  'owners',
  'threshold',
  'version',
  'chain',
  'requiredSuites',
  'requireAttested',
  'requireSourceTree',
  'forbidGuardians',
  'headSigners',
]
const OWNER = /^keylog1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
export const MAX_POLICY_OWNERS = 16
export const MAX_POLICY_SUITES = 6
/** A policy names at most this number of head signers. */
export const MAX_HEAD_SIGNERS = 16

/** The refusal of a policy that names one of its owners as a head signer. */
export const HEAD_SIGNER_IS_OWNER = 'headSigners: an owner cannot sign heads'
/** The refusal of a `headSigners` value that is not an object with exactly `owners` and `threshold`. */
export const HEAD_SIGNERS_FORM = 'headSigners is not an object with exactly the fields owners and threshold.'
/** The refusal of a list of head signers that is not 1 to 16 distinct key log IDs. */
export const HEAD_SIGNERS_LIST = `The head signers are not 1 to ${MAX_HEAD_SIGNERS} distinct key log IDs.`
/** The refusal of a list of head signers that is not in `policyOrder`. */
export const HEAD_SIGNERS_ORDER = 'The head signers are not sorted by their UTF-8 bytes.'
/** The refusal of a threshold of head signers that is out of bounds. */
export const HEAD_SIGNERS_THRESHOLD =
  'The threshold of the head signers is not a whole number from 1 to the number of head signers.'

function distinctTexts(value: unknown, max: number, test: (text: string) => boolean): value is string[] {
  if (!Array.isArray(value) || value.length > max) return false
  // A loop over each index: `every` skips a hole of a sparse list, and a hole is no text.
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i]
    if (typeof item !== 'string' || !test(item)) return false
  }
  return new Set(value).size === value.length
}

/**
 * Gives a short reason when `content` is not the content of a valid ownership policy, else undefined. The content
 * has no `id`. A key with the value `undefined` counts as absent, as in `policyRecord`.
 */
export function policyProblem(content: unknown): string | undefined {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return 'The policy is not an object.'
  const p = content as Record<string, unknown>
  for (const key of Object.keys(p))
    if (!CONTENT_KEYS.includes(key) && p[key] !== undefined) return `The policy has an unknown field "${key}".`
  if (!distinctTexts(p.owners, MAX_POLICY_OWNERS, (owner) => OWNER.test(owner)) || !p.owners.length)
    return `The owners are not 1 to ${MAX_POLICY_OWNERS} distinct key log IDs.`
  if (!inPolicyOrder(p.owners)) return 'The owners are not sorted by their UTF-8 bytes.'
  if (
    typeof p.threshold !== 'number' ||
    !Number.isSafeInteger(p.threshold) ||
    p.threshold < 1 ||
    p.threshold > p.owners.length
  )
    return 'The threshold is not a whole number from 1 to the number of owners.'
  if (p.version !== undefined) {
    if (typeof p.version !== 'number' || !Number.isSafeInteger(p.version) || p.version < 1)
      return 'The version is not a whole number of 2 or more.'
    // Version 1 has one form: the absent field. Two forms would give one policy two IDs.
    if (p.version === 1) return 'A genesis policy has no version field.'
  }
  if (p.chain !== undefined && (typeof p.chain !== 'string' || !POLICY.test(p.chain)))
    return 'The chain is not the ID of a policy.'
  if (p.version === undefined && p.chain !== undefined) return 'A policy with a chain must have a version.'
  if (p.version !== undefined && p.chain === undefined) return 'A policy with a version must have a chain.'
  if (
    p.requiredSuites !== undefined &&
    !distinctTexts(p.requiredSuites, MAX_POLICY_SUITES, (suite) => {
      const info = suiteInfo(suite)
      return info?.id === suite && info.allowsPolicyRotation === true
    })
  )
    return `The required suites are not at most ${MAX_POLICY_SUITES} distinct key types.`
  if (Array.isArray(p.requiredSuites) && !p.requiredSuites.length)
    return 'The required suites are an empty list. Absent means that no suite is required.'
  if (Array.isArray(p.requiredSuites) && !inPolicyOrder(p.requiredSuites as string[]))
    return 'The required suites are not sorted by their UTF-8 bytes.'
  if (p.requireAttested !== undefined && p.requireAttested !== true)
    return 'requireAttested is true or absent. Absent means false.'
  if (p.requireSourceTree !== undefined && p.requireSourceTree !== true)
    return 'requireSourceTree is true or absent. Absent means false.'
  if (p.forbidGuardians !== undefined && p.forbidGuardians !== false)
    return 'forbidGuardians is false or absent. Absent means true.'
  if (p.headSigners !== undefined) return headSignersProblem(p.headSigners, p.owners)
  return undefined
}

/** The checks of `headSigners`: its form, then that no owner of the same policy is a head signer. */
function headSignersProblem(value: unknown, owners: readonly string[]): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return HEAD_SIGNERS_FORM
  const h = value as Record<string, unknown>
  const keys = Object.keys(h)
  if (keys.length !== 2 || !keys.includes('owners') || !keys.includes('threshold')) return HEAD_SIGNERS_FORM
  if (!distinctTexts(h.owners, MAX_HEAD_SIGNERS, (signer) => OWNER.test(signer)) || !h.owners.length)
    return HEAD_SIGNERS_LIST
  if (!inPolicyOrder(h.owners)) return HEAD_SIGNERS_ORDER
  if (
    typeof h.threshold !== 'number' ||
    !Number.isSafeInteger(h.threshold) ||
    h.threshold < 1 ||
    h.threshold > h.owners.length
  )
    return HEAD_SIGNERS_THRESHOLD
  if (h.owners.some((signer) => owners.includes(signer))) return HEAD_SIGNER_IS_OWNER
  return undefined
}

export type PolicyStep = { status: 'valid'; warnings: string[] } | { status: 'invalid'; reason: string }

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a === undefined || b === undefined ? a === b : a.length === b.length && a.every((item, i) => item === b[i])
const sameHeadSigners = (a: HeadSigners | undefined, b: HeadSigners | undefined) =>
  a === undefined || b === undefined ? a === b : a.threshold === b.threshold && sameList(a.owners, b.owners)

/**
 * May a change of owners go from the policy `before` to `next`? A flag that makes the policy stricter never goes
 * back (a floor). A change must change something. The answer warns when fewer owners must sign or when a suite
 * is no longer needed. Version and chain are not compared here: the check of the change compares them. Both
 * policies are in their one canonical form (`policyProblem`), so equal lists mean equal sets.
 */
export function policyStep(before: PolicyContent, next: PolicyContent): PolicyStep {
  if (before.requireAttested && !next.requireAttested)
    return { status: 'invalid', reason: 'The change turns off requireAttested. A change can never turn it off.' }
  if (before.requireSourceTree && !next.requireSourceTree)
    return { status: 'invalid', reason: 'The change turns off requireSourceTree. A change can never turn it off.' }
  if (before.forbidGuardians === undefined && next.forbidGuardians === false)
    return { status: 'invalid', reason: 'The change allows guardians. A change can never allow them again.' }
  if (
    sameList(before.owners, next.owners) &&
    before.threshold === next.threshold &&
    sameList(before.requiredSuites, next.requiredSuites) &&
    !!before.requireAttested === !!next.requireAttested &&
    !!before.requireSourceTree === !!next.requireSourceTree &&
    (before.forbidGuardians ?? true) === (next.forbidGuardians ?? true) &&
    sameHeadSigners(before.headSigners, next.headSigners)
  )
    return { status: 'invalid', reason: 'The change does not change the policy.' }
  const warnings: string[] = []
  if (next.threshold < before.threshold)
    warnings.push(
      `The number of owners who must sign a release goes down from ${before.threshold} to ${next.threshold}.`,
    )
  for (const suite of before.requiredSuites ?? [])
    if (!next.requiredSuites?.includes(suite))
      warnings.push(`The policy no longer needs a signature of the type ${suite}.`)
  return { status: 'valid', warnings }
}

/**
 * Reads an ownership policy: its `id` and its content. It refuses an unknown key, a content that `policyProblem`
 * refuses, and an `id` that is not the ID of the content. This is the one reader of a policy: each copy in the
 * project calls it. The result holds only the fields that the input has, in new arrays.
 */
export async function readOwnerPolicy(input: unknown): Promise<OwnerPolicy> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('The policy is not an object.')
  const { id, ...rest } = input as Record<string, unknown>
  // Each list is read once into a new list, so a getter cannot give the checks, the hash and the result other owners.
  for (const key of ['owners', 'requiredSuites'])
    if (Array.isArray(rest[key])) rest[key] = Array.from(rest[key] as unknown[])
  const signers = rest.headSigners
  if (typeof signers === 'object' && signers !== null && !Array.isArray(signers)) {
    const copy: Record<string, unknown> = { ...signers }
    if (Array.isArray(copy.owners)) copy.owners = Array.from(copy.owners as unknown[])
    rest.headSigners = copy
  }
  const problem = policyProblem(rest)
  if (problem) throw new Error(problem)
  if (typeof id !== 'string') throw new Error('The policy has no ID.')
  const policy = rest as PolicyContent
  if (id !== (await policyId(policy))) throw new Error('The ID of the policy is not the ID of its content.')
  const read: OwnerPolicy = { id, owners: [...policy.owners], threshold: policy.threshold }
  if (policy.version !== undefined) read.version = policy.version
  if (policy.chain !== undefined) read.chain = policy.chain
  if (policy.requiredSuites !== undefined) read.requiredSuites = [...policy.requiredSuites]
  if (policy.requireAttested !== undefined) read.requireAttested = policy.requireAttested
  if (policy.requireSourceTree !== undefined) read.requireSourceTree = policy.requireSourceTree
  if (policy.forbidGuardians !== undefined) read.forbidGuardians = policy.forbidGuardians
  if (policy.headSigners !== undefined)
    read.headSigners = { owners: [...policy.headSigners.owners], threshold: policy.headSigners.threshold }
  return read
}
