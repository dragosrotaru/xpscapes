import { DAY_MS } from './carry.ts'

/**
 * Pure warning rules for scopes (`xpscapes doctor`, `xpscapes owners status`, `xpscapes scope status`):
 * - 60 and 30 days before a grant ends;
 * - 7 days before the newest covering head ends;
 * - a head signer who is also inside a delegate team (their head signature does not count for that scope);
 * - a head signer key on a computer that also holds a root owner key.
 *
 * Pure module: no I/O, no clock (`now` is passed in).
 */

export type ScopeWarningKind =
  | 'grant-expired'
  | 'grant-30d'
  | 'grant-60d'
  | 'head-expired'
  | 'head-7d'
  | 'head-in-delegate'
  | 'head-on-root-machine'

export interface ScopeWarning {
  kind: ScopeWarningKind
  subject: string
  detail: string
}

export interface ScopeWarningInput {
  project: string
  branch: string
  now: Date
  rootOwners: readonly string[]
  headSigners: readonly string[]
  delegateTeam: readonly string[]
  liveGrant?: { id: string; expires: string } | null
  newestHeadExpires?: string | null
  /** Public key lines whose private key files are configured on this computer. */
  localKeyLines?: readonly string[]
  /** Known device key lines per person (from merged key logs). */
  personDevices?: ReadonlyMap<string, readonly string[]>
  /** Identity person ID on this computer, if any. */
  localPerson?: string
  /** True when this computer recorded root-owner approvals in its private folder. */
  hasLocalRootApprovals?: boolean
}

export function evaluateScopeWarnings(input: ScopeWarningInput): ScopeWarning[] {
  const warnings: ScopeWarning[] = []
  const nowMs = input.now.getTime()
  const label = `${input.project} ${input.branch}`

  if (input.liveGrant) {
    const endsMs = Date.parse(input.liveGrant.expires)
    const leftMs = endsMs - nowMs
    if (leftMs <= 0) {
      warnings.push({
        kind: 'grant-expired',
        subject: `Grant (${label})`,
        detail: `Grant ${input.liveGrant.id} for ${label} ended on ${input.liveGrant.expires}. Renew it with xpscapes scope renew.`,
      })
    } else if (leftMs <= 30 * DAY_MS) {
      const days = Math.max(1, Math.ceil(leftMs / DAY_MS))
      warnings.push({
        kind: 'grant-30d',
        subject: `Grant (${label})`,
        detail:
          `Grant ${input.liveGrant.id} for ${label} ends on ${input.liveGrant.expires} ` +
          `(${days} ${days === 1 ? 'day' : 'days'} left, within 30 days). Renew it with xpscapes scope renew.`,
      })
    } else if (leftMs <= 60 * DAY_MS) {
      const days = Math.ceil(leftMs / DAY_MS)
      warnings.push({
        kind: 'grant-60d',
        subject: `Grant (${label})`,
        detail:
          `Grant ${input.liveGrant.id} for ${label} ends on ${input.liveGrant.expires} ` +
          `(${days} days left, within 60 days). Plan a renewal with xpscapes scope renew.`,
      })
    }
  }

  if (input.newestHeadExpires) {
    const headMs = Date.parse(input.newestHeadExpires)
    const leftMs = headMs - nowMs
    if (leftMs <= 0) {
      warnings.push({
        kind: 'head-expired',
        subject: `Scope head (${label})`,
        detail: `The newest head for ${label} ended on ${input.newestHeadExpires}. Run xpscapes scope head.`,
      })
    } else if (leftMs <= 7 * DAY_MS) {
      const days = Math.max(1, Math.ceil(leftMs / DAY_MS))
      warnings.push({
        kind: 'head-7d',
        subject: `Scope head (${label})`,
        detail:
          `The newest head for ${label} ends on ${input.newestHeadExpires} ` +
          `(${days} ${days === 1 ? 'day' : 'days'} left, within 7 days). Run xpscapes scope head.`,
      })
    }
  }

  const teamSet = new Set(input.delegateTeam)
  for (const signer of input.headSigners) {
    if (teamSet.has(signer)) {
      warnings.push({
        kind: 'head-in-delegate',
        subject: `Head signer (${label})`,
        detail:
          `Head signer ${signer} is also in the delegate team of ${label}. ` +
          'Their head signature does not count for this scope.',
      })
    }
  }

  if (hasHeadKeyWithRootOwnerKey(input)) {
    warnings.push({
      kind: 'head-on-root-machine',
      subject: `Head key separation (${label})`,
      detail:
        'A head signer key is on a computer that also holds a root owner key. ' +
        'Keep head signer keys on a separate computer.',
    })
  }

  return warnings
}

/**
 * Checks whether a head signer key appears on the same computer as a root owner key:
 * - a device key line is shared between a root owner and a head signer;
 * - local configured key files include both a root owner device key and a head signer device key;
 * - the local identity is a head signer and this computer has recorded root-owner approvals;
 * - the local identity is a root owner and a local key file matches a head signer device (or reverse).
 */
export function hasHeadKeyWithRootOwnerKey(
  input: Pick<
    ScopeWarningInput,
    'rootOwners' | 'headSigners' | 'localKeyLines' | 'personDevices' | 'localPerson' | 'hasLocalRootApprovals'
  >,
): boolean {
  const rootSet = new Set(input.rootOwners)
  const headSet = new Set(input.headSigners)
  if (!rootSet.size || !headSet.size) return false

  const devices = input.personDevices ?? new Map<string, readonly string[]>()
  const rootDeviceLines = new Set<string>()
  const headDeviceLines = new Set<string>()
  for (const owner of rootSet) for (const line of devices.get(owner) ?? []) rootDeviceLines.add(line)
  for (const signer of headSet) for (const line of devices.get(signer) ?? []) headDeviceLines.add(line)

  for (const line of headDeviceLines) {
    if (rootDeviceLines.has(line)) return true
  }

  const localKeys = input.localKeyLines ?? []
  const hasLocalRootKey = localKeys.some((line) => rootDeviceLines.has(line))
  const hasLocalHeadKey = localKeys.some((line) => headDeviceLines.has(line))
  if (hasLocalRootKey && hasLocalHeadKey) return true

  if (input.localPerson !== undefined) {
    if (headSet.has(input.localPerson) && (input.hasLocalRootApprovals === true || hasLocalRootKey)) return true
    if (rootSet.has(input.localPerson) && hasLocalHeadKey) return true
  }

  return false
}
