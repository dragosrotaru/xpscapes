import { KEY_TYPES } from '../../identity/_domain/sshsig.ts'
import { encodeRecord, hex, type Value } from './record.ts'
import type { OwnerPolicy } from './release.ts'

/**
 * The content of an ownership policy: each field of `OwnerPolicy` except its ID.
 *
 * Each optional field has one canonical form, so that one meaning has one ID. An absent field has the meaning of
 * its default. A field that holds its default is not valid (see `policyProblem`).
 */
export type PolicyContent = {
  readonly owners: readonly string[]
  readonly threshold: number
  /** Absent: version 1, the first policy of a project (the genesis). Present: 2 or more. */
  readonly version?: number
  /** The ID of the genesis policy. Present exactly when `version` is present. */
  readonly chain?: string
  readonly requiredSuites?: readonly string[]
  /** Absent: false. Present: `true` only. */
  readonly requireAttested?: boolean
  /** Absent: false. Present: `true` only. */
  readonly requireSourceTree?: boolean
  /** Absent: true. Present: `false` only. */
  readonly forbidGuardians?: boolean
}

export const POLICY_ID_PREFIX = 'policy1:'

/**
 * The canonical record bytes of an ownership policy: `{ v: 1, kind: 'policy', owners, threshold }`. The record
 * holds each optional field only when the policy has it, so an empty list of suites is a different policy from a
 * policy with no list. The order of the owners is kept.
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
]
const OWNER = /^keylog1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
export const MAX_POLICY_OWNERS = 16
export const MAX_POLICY_SUITES = 4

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
    !distinctTexts(p.requiredSuites, MAX_POLICY_SUITES, (suite) => (KEY_TYPES as readonly string[]).includes(suite))
  )
    return `The required suites are not at most ${MAX_POLICY_SUITES} distinct key types.`
  if (p.requireAttested !== undefined && p.requireAttested !== true)
    return 'requireAttested is true or absent. Absent means false.'
  if (p.requireSourceTree !== undefined && p.requireSourceTree !== true)
    return 'requireSourceTree is true or absent. Absent means false.'
  if (p.forbidGuardians !== undefined && p.forbidGuardians !== false)
    return 'forbidGuardians is false or absent. Absent means true.'
  return undefined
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
  return read
}
