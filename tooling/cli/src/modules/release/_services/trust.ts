import { verifyRelease, type LogState, type OwnerPolicy, type ReleaseSignature, type Signed } from '../../../deps.ts'
import { contactRecord } from '../../identity/_repo/contacts.ts'
import type { Identity } from '../../identity/_repo/home.ts'

/**
 * The key logs that this person holds for the owners of a policy: their own, and those of their contacts.
 * A reader decides whose logs to accept. The tool never takes a key log from a package or from a proof.
 */
export async function ownerLogs(
  home: string,
  identity: Identity | undefined,
  policy: OwnerPolicy,
): Promise<{ states: Map<string, LogState>; logs: Signed[][]; missing: string[] }> {
  const states = new Map<string, LogState>()
  const logs: Signed[][] = []
  const missing: string[] = []
  for (const owner of policy.owners) {
    if (identity && owner === identity.config.person) {
      states.set(owner, identity.state)
      logs.push(identity.log)
      continue
    }
    const contact = await contactRecord(home, owner)
    if (!contact) missing.push(owner)
    else {
      states.set(owner, contact.state)
      logs.push(contact.log)
    }
  }
  return { states, logs, missing }
}

type Options = Parameters<typeof verifyRelease>[2]

/** The owners whose approval of a release is complete: each one counted alone. */
export async function approvers(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: Options,
): Promise<string[]> {
  const out: string[] = []
  for (const owner of options.policy.owners) {
    const own = signatures.filter((signature) => signature.person === owner)
    if (!own.length) continue
    const alone = await verifyRelease(bytes, own, { ...options, policy: { ...options.policy, threshold: 1 } })
    if (alone.status === 'verified') out.push(owner)
  }
  return out
}
