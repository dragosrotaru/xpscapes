import { sharedFriends, type MetFact } from '@xpscapes/protocol/people/attention'
import {
  isPath,
  saltedId,
  type Discovery,
  type Met,
  type Signature,
  type Withdraw,
} from '@xpscapes/protocol/people/records'
import type { WireLogEntry } from '../../identity/_domain/identity.ts'
import type { SerializedVaultPublicKey } from '../../vault/_repo/vault-repo.ts'

export type StoredContact = {
  readonly person: string
  readonly personHex: string
  readonly displayName: string
  readonly trustNote?: string
  readonly head: string
  readonly seq: number
  readonly devices: readonly string[]
  readonly suites: readonly string[]
  readonly log: readonly WireLogEntry[]
  /** Mirror of `log` under Contract 1's `contacts/<hex>.json` field name expected by `tooling/cli`. */
  readonly keylog?: readonly WireLogEntry[]
  readonly vaultPublicKey?: SerializedVaultPublicKey
  readonly addedAt: string
}

export type StoredMetRecord = {
  readonly id: string
  readonly met: Met
  readonly signer: Signature
  readonly bytesBase64: string
  readonly savedAt: string
}

export type StoredWithdrawRecord = {
  readonly id: string
  readonly withdraw: Withdraw
  readonly signer: Signature
  readonly bytesBase64: string
  readonly savedAt: string
}

export type StoredDiscoveryRecord = {
  readonly id: string
  readonly discovery: Discovery
  readonly signer: Signature
  readonly bytesBase64: string
  readonly savedAt: string
}

export type AudiencePreview = {
  readonly peer: string
  readonly peerName: string
  readonly metInPerson: boolean
  readonly mutualConsent: boolean
  readonly reachablePeople: readonly { person: string; displayName: string; excluded: boolean }[]
  readonly explanation: string
}

/** Collects the newest withdrawal salted-hash set per issuer and returns active (non-withdrawn, non-expired) mets. */
export async function filterActiveMets(
  mets: readonly StoredMetRecord[],
  withdraws: readonly StoredWithdrawRecord[],
  now = new Date(),
): Promise<{ activeMets: StoredMetRecord[]; withdrawnIds: Set<string> }> {
  const latestByIssuer = new Map<string, StoredWithdrawRecord>()
  for (const w of withdraws) {
    const prev = latestByIssuer.get(w.withdraw.issuer)
    if (!prev || w.withdraw.sequence > prev.withdraw.sequence) {
      latestByIssuer.set(w.withdraw.issuer, w)
    }
  }
  const withdrawnByIssuer = new Map<string, Set<string>>()
  for (const [issuer, rec] of latestByIssuer) {
    withdrawnByIssuer.set(issuer, new Set(rec.withdraw.withdrawn))
  }

  const activeMets: StoredMetRecord[] = []
  const withdrawnIds = new Set<string>()
  const nowMs = now.getTime()
  for (const m of mets) {
    const set = withdrawnByIssuer.get(m.met.issuer)
    if (set) {
      const hash = await saltedId(m.met.salt, m.id)
      if (set.has(hash)) {
        withdrawnIds.add(m.id)
        continue
      }
    }
    if (nowMs >= Date.parse(m.met.expires)) continue
    activeMets.push(m)
  }
  return { activeMets, withdrawnIds }
}

export async function buildDiscoveryPreview(options: {
  selfPerson: string
  peerPerson: string
  contacts: readonly StoredContact[]
  mets: readonly StoredMetRecord[]
  withdraws?: readonly StoredWithdrawRecord[]
  discoveries: readonly StoredDiscoveryRecord[]
  pendingExcluded: readonly string[]
}): Promise<AudiencePreview> {
  const { activeMets } = await filterActiveMets(options.mets, options.withdraws ?? [])
  const byId = new Map(options.contacts.map((c) => [c.person, c]))
  const peerName = byId.get(options.peerPerson)?.displayName ?? options.peerPerson.slice(0, 18)
  const metInPerson = (x: string, y: string) =>
    activeMets.some(
      (m) =>
        m.met.channel === 'in-person' &&
        ((m.met.issuer === x && m.met.subject === y) || (m.met.issuer === y && m.met.subject === x)),
    )

  const hasMutual =
    options.discoveries.some(
      (d) => d.discovery.person === options.peerPerson && d.discovery.peer === options.selfPerson,
    ) &&
    options.discoveries.some(
      (d) => d.discovery.person === options.selfPerson && d.discovery.peer === options.peerPerson,
    )

  const excludedSet = new Set(options.pendingExcluded)
  const peerContacts = new Set<string>()
  for (const m of activeMets) {
    if (m.met.channel !== 'in-person') continue
    if (m.met.issuer === options.peerPerson && m.met.subject !== options.selfPerson) peerContacts.add(m.met.subject)
    if (m.met.subject === options.peerPerson && m.met.issuer !== options.selfPerson) peerContacts.add(m.met.issuer)
  }
  for (const c of options.contacts) {
    if (c.person !== options.peerPerson && c.person !== options.selfPerson) peerContacts.add(c.person)
  }

  const reachablePeople = [...peerContacts]
    .map((person) => ({
      person,
      displayName: byId.get(person)?.displayName ?? person.slice(0, 20),
      excluded: excludedSet.has(person),
    }))
    .toSorted((a, b) => a.displayName.localeCompare(b.displayName))

  const allowedCount = reachablePeople.filter((r) => !r.excluded).length
  const explanation = metInPerson(options.selfPerson, options.peerPerson)
    ? `Turning on friend-of-friend discovery with ${peerName} lets ${peerName} introduce you to ${allowedCount} person(s) (excluding ${excludedSet.size}). Discovery only activates when ${peerName} also enables mutual discovery with you.`
    : `You have not recorded an active in-person meeting with ${peerName} yet. 2-hop discovery paths stay inactive until both people hold an in-person meeting record and mutual consent.`

  return {
    peer: options.peerPerson,
    peerName,
    metInPerson: metInPerson(options.selfPerson, options.peerPerson),
    mutualConsent: hasMutual,
    reachablePeople,
    explanation,
  }
}

export async function evaluateSocialPaths(options: {
  selfPerson: string
  contacts: readonly StoredContact[]
  mets: readonly StoredMetRecord[]
  withdraws?: readonly StoredWithdrawRecord[]
  discoveries: readonly StoredDiscoveryRecord[]
}) {
  const { activeMets, withdrawnIds } = await filterActiveMets(options.mets, options.withdraws ?? [])
  const metFacts: MetFact[] = activeMets.map((m) => ({
    issuer: m.met.issuer,
    subject: m.met.subject,
    channel: m.met.channel,
  }))
  const contactSet = new Set(options.contacts.map((c) => c.person))
  const metInPerson = (x: string, y: string) =>
    metFacts.some(
      (m) => m.channel === 'in-person' && ((m.issuer === x && m.subject === y) || (m.issuer === y && m.subject === x)),
    )
  const consents = options.discoveries.map((d) => d.discovery)
  const paths: { via: string; target: string; allowed: boolean }[] = []

  for (const a of options.contacts) {
    for (const b of options.contacts) {
      if (a.person === b.person) continue
      const allowed = await isPath(a.person, b.person, options.selfPerson, { consents, metInPerson })
      if (allowed) paths.push({ via: a.person, target: b.person, allowed })
    }
  }

  const sharedByPerson: Record<string, string[]> = {}
  for (const c of options.contacts) {
    sharedByPerson[c.person] = sharedFriends(c.person, contactSet, metFacts)
  }

  return { paths, sharedByPerson, withdrawnMetIds: [...withdrawnIds] }
}
