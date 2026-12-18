import { encodeRecord, hex, type Value } from './record.ts'

/** The content of an ownership policy: each field of `OwnerPolicy` except its ID. */
export type PolicyContent = {
  readonly owners: readonly string[]
  readonly threshold: number
  readonly version?: number
  readonly requiredSuites?: readonly string[]
}

export const POLICY_ID_PREFIX = 'policy1:'

/**
 * The canonical record bytes of an ownership policy: `{ v: 1, kind: 'policy', owners, threshold }`. The record
 * holds `version` and `requiredSuites` only when the policy has them, so an empty list of suites is a different
 * policy from a policy with no list. The order of the owners is kept.
 */
export function policyRecord(policy: PolicyContent): Uint8Array {
  const record: Record<string, Value> = {
    v: 1,
    kind: 'policy',
    owners: [...policy.owners],
    threshold: policy.threshold,
  }
  if (policy.version !== undefined) record.version = policy.version
  if (policy.requiredSuites !== undefined) record.requiredSuites = [...policy.requiredSuites]
  return encodeRecord(record)
}

/**
 * The ID of an ownership policy: `policy1:` and the hex SHA-256 of its record. A release names this ID inside its
 * signed bytes, so each approval of a release is also an approval of the owners and the threshold.
 */
export async function policyId(policy: PolicyContent): Promise<string> {
  return POLICY_ID_PREFIX + (await hex('SHA-256', policyRecord(policy)))
}
