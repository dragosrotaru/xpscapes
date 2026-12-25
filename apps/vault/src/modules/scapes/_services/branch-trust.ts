import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  anchorItems,
  compareLogs,
  localGuardianReader,
  verifyLog,
  type LogState,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { CHECKPOINT_GRANT, noRoleText, noRootText, readerOf, roleNameText } from '@xpscapes/protocol/scope'
import { decodeRotation } from '@xpscapes/protocol/rotation'
import {
  acceptedTrust,
  MAX_PROOF,
  MAX_TRUST_LOGS,
  MAX_OFFERED,
  MAX_OFFERED_ENTRIES,
  mergeTrust,
  readTrust,
  trustFromJson,
  trustToJson,
  type OpenedRelease,
  type OfferedChange,
  type OfferedCopy,
  type Trust,
  type TrustReading,
} from '@xpscapes/scape-core/proof'
import { ScopeVerificationError, VaultHttpError } from '../../../lib/security.ts'
import { decodeB64, encodeB64 } from '../../../lib/store.ts'
import type { StoredContact } from '../../contacts/_domain/social.ts'
import { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import { IdentityRepo } from '../../identity/_repo/identity-repo.ts'
import { BranchTrustRepo } from '../_repo/branch-trust-repo.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'
import type { OwnerRecords } from './owner-records.ts'

function wire(entries: readonly Signed[]) {
  return entries.map(({ bytes, signatures }) => ({ bytes: encodeB64(bytes), signatures }))
}

export class OwnershipProblem extends VaultHttpError {
  readonly review: Record<string, unknown>
  constructor(message: string, reading: TrustReading) {
    super(409, message)
    const { walk } = reading
    this.review = {
      project: reading.project,
      branch: reading.branch,
      first: reading.first,
      status: reading.stale ? 'stale' : walk.status,
      rivals: reading.rivals,
      forked: reading.forked,
      changesIgnored: reading.changesIgnored,
      logsIgnored: reading.logsIgnored,
      ...(walk.status === 'cannot-verify' ? { need: walk.need } : {}),
      ...(reading.stale ? { reset: reading.stale.reset } : 'reset' in walk ? { reset: walk.reset } : {}),
    }
  }
}

function requireConsistentHistory(reading: TrustReading) {
  const { walk } = reading
  if (reading.stale)
    throw new OwnershipProblem(
      'Your saved release came after a change of owners and uses the earlier rules. Check with the owners before going back.',
      reading,
    )
  if (walk.status === 'conflict')
    throw new OwnershipProblem(
      'Competing changes of owners. Check the record IDs with the owners before choosing.',
      reading,
    )
  if (walk.status !== 'valid') throw new OwnershipProblem(walk.reason, reading)
  return walk.steps
}

// A checkpoint adds two statement IDs, one safe integer and fixed JSON keys.
const CHECKPOINT_ROOM = 256

type LocalHistory = { entries: readonly Signed[]; state: LogState }

/** The first policy is local trust. Names from offered changes must never overflow that trust. */
async function readHistories(
  local: Trust,
  evidence: ReadonlyMap<string, readonly Signed[]>,
  copies: ReadonlyMap<string, LocalHistory>,
  savedCopies: ReadonlyMap<string, OfferedCopy>,
  successors: ReadonlyMap<string, readonly string[]>,
  logs: readonly { source: string; log: readonly WireLogEntry[] }[],
  changes: readonly OfferedChange[],
  first?: string,
): Promise<TrustReading> {
  const distinct = [...new Map(logs.map((copy) => [JSON.stringify(copy.log), copy])).values()]
  const base = new Set(local.policy.owners.filter((id) => copies.has(id)))
  // Keep required saved evidence in the base, even when optional offered copies fill the budget.
  for (const person of evidence.keys()) base.add(person)
  const baseText = () =>
    trustToJson({ ...local, logs: [...base].map((id) => copies.get(id)?.entries ?? evidence.get(id)!) })
  const others = [...copies.keys()].filter((person) => !base.has(person)).toSorted()
  const costs = new Map(others.map((person) => [person, JSON.stringify(wire(copies.get(person)!.entries)).length + 1]))
  const initial = baseText()
  let room = MAX_PROOF - initial.length
  // Allow for a checkpoint on first acceptance and for saved copies longer than a contact's.
  const external = JSON.stringify([distinct, changes, [...savedCopies.values()]]).length + CHECKPOINT_ROOM
  const priority = new Set(local.policy.owners)
  // An offer can name the whole address book. Under pressure, reserve space first for owners
  // reached from signed approvals. This is a sizing pass only. The shared reader decides validity.
  if (
    others.length &&
    (copies.size + distinct.length > MAX_TRUST_LOGS ||
      [...costs.values()].reduce((n, cost) => n + cost, external) > room)
  ) {
    const probe = await mergeTrust(initial, { logs: distinct, changes })
    const seen = (await trustFromJson(probe.trust)).keylogs
    for (const owner of priority) {
      const primary = copies.get(owner)?.state
      for (const state of [primary, local.keylogs.get(owner), seen.get(owner)]) {
        if (!state || (primary && compareLogs(state, primary) === 'conflict')) continue
        for (const anchor of anchorItems(state))
          for (const person of successors.get(anchor.id) ?? []) priority.add(person)
      }
    }
  }
  const deferred = new Set<string>()
  const take = (person: string, slots: number, bytes: number) => {
    const cost = costs.get(person)!
    if (base.size + slots >= MAX_TRUST_LOGS || cost + bytes > room) deferred.add(person)
    else {
      base.add(person)
      room -= cost
    }
  }
  for (const person of others) if (priority.has(person)) take(person, 0, 0)
  for (const person of others) if (!priority.has(person)) take(person, distinct.length, external)

  // Compare the two local sources separately. Two outside sources can already use all 128 offers.
  const savedFirst = [...savedCopies].filter(([person]) => base.has(person)).map(([, copy]) => copy)
  const trusted = others.length ? baseText() : initial
  const heldHistory = savedFirst.length ? await mergeTrust(trusted, { logs: savedFirst }) : null
  const offered: OfferedCopy[] = []
  let remaining = MAX_OFFERED_ENTRIES
  let leftOut = 0
  for (const copy of distinct) {
    // Never turn a known person's conflicting remote log into a first observation if the
    // local copy was deferred. The person ID comes from the bytes of their first entry.
    if (deferred.size && deferred.has(await recordId('keylog1', decodeB64(copy.log[0]!.bytes)))) leftOut++
    else {
      offered.push(copy)
      remaining -= copy.log.length
    }
  }
  const outsideCount = offered.length
  for (const person of deferred) {
    const entries = copies.get(person)!.entries
    if (offered.length >= MAX_OFFERED || entries.length > remaining) {
      leftOut++
      continue
    }
    remaining -= entries.length
    offered.push({ log: wire(entries), source: 'a saved key history' })
  }
  const read = (items: OfferedCopy[]) =>
    readTrust(heldHistory?.trust ?? trusted, {
      first,
      chosenHere: local.follow,
      offered: { logs: items, changes },
    })
  let combined = await read(offered)
  // A trust may fit just before acceptedTrust adds the new checkpoint. Optional contacts must
  // not use its last bytes. Retry without those copies only in this narrow boundary case.
  if (offered.length > outsideCount && combined.trust.length > MAX_PROOF - CHECKPOINT_ROOM) {
    leftOut += offered.length - outsideCount
    combined = await read(offered.slice(0, outsideCount))
  }
  return {
    ...combined,
    forked: [...(heldHistory?.forked ?? []), ...combined.forked],
    logsIgnored: (heldHistory?.logsIgnored ?? 0) + combined.logsIgnored + leftOut,
  }
}

/**
 * Build a reader from local evidence first. A server can offer signed histories or changes.
 * Its checkpoint and choice between rival changes never enter this branch's trust.
 */
export async function branchTrust(
  checkpoints: CheckpointsRepo,
  raw: Record<string, unknown>,
  node?: OwnerRecords,
  first?: string,
) {
  const remote = await trustFromJson(JSON.stringify({ ...raw, follow: [], checkpoint: undefined }))
  const reader = readerOf(remote.project)
  if (reader === 'bad') {
    throw new ScopeVerificationError(403, {
      code: 'D-ROLE',
      checkStatus: 'invalid',
      reason: roleNameText(remote.project),
    })
  }
  if (reader === 'scope') {
    throw new ScopeVerificationError(422, {
      code: 'D-NO-ROOT',
      checkStatus: 'cannot-verify',
      reason: noRootText(remote.project),
      need: [],
    })
  }
  if (remote.root !== null) {
    throw new ScopeVerificationError(403, {
      code: 'D-ROLE',
      checkStatus: 'invalid',
      reason: noRoleText(remote.project),
    })
  }
  const { project, branch, policy } = remote
  if ((first !== undefined && policy.id !== first) || (node && node.first !== policy.id))
    throw new VaultHttpError(409, 'The first ownership policy differs from the one you selected.')
  const repo = new BranchTrustRepo(checkpoints, project, branch)
  const saved = repo.readState()
  const cp = saved.checkpoint
  if (cp && cp.segment !== null) throw new VaultHttpError(409, CHECKPOINT_GRANT)
  if (cp && !cp.rotation && cp.policy !== policy.id)
    throw new VaultHttpError(409, 'Policy mismatch. Your saved release names another first policy.')

  const local = await trustFromJson(
    JSON.stringify({
      project,
      branch,
      policy,
      follow: saved.follow,
      logs: saved.logs,
      changes: [],
      root: null,
      heads: [],
      ...(cp ? { checkpoint: { id: cp.id, sequence: cp.sequence, rotation: cp.rotation, segment: null } } : {}),
    }),
  )
  const changes = [
    ...remote.changes.map((bytes) => ({ record: encodeB64(bytes), source: 'the release trust file' })),
    ...(node?.offered.changes ?? []).map((record) => ({ record, source: 'the server' })),
  ]
  const people = new Set(policy.owners)
  const successors = new Map<string, readonly string[]>()
  for (const { record } of changes) {
    try {
      const bytes = decodeB64(record)
      const change = decodeRotation(bytes)
      if (change.project === project && change.branch === branch && change.chain === policy.id) {
        successors.set(await recordId('stmt1', bytes), change.next.owners)
        for (const person of change.next.owners) people.add(person)
      }
    } catch {
      // Decisions add no owners. The shared reader will check all offered records.
    }
  }

  const savedLogs = new Map([...local.keylogs.keys()].map((id, i) => [id, local.logs[i]!]))
  const checkLog = policy.forbidGuardians === false ? localGuardianReader((id) => savedLogs.get(id)) : verifyLog
  const identity = new IdentityRepo(checkpoints.homeDir)
  const contacts = new ContactsRepo(checkpoints.homeDir)
  const mine = identity.readKeylog()
  const copies = new Map<string, LocalHistory>()
  const held = new Map<string, { contact: StoredContact; state: LogState }>()
  const savedCopies = new Map<string, OfferedCopy>()
  let me: string | undefined
  if (mine) {
    const own = decodeWireLog(mine)
    const result = await checkLog(own)
    if (result.status !== 'valid') throw new VaultHttpError(409, 'Check your own key history before continuing.')
    me = result.state.person
    if (people.has(me)) copies.set(me, { entries: own, state: result.state })
  }
  for (const person of people) {
    if (person === me) continue
    const hex = person.slice('keylog1:'.length)
    const contact = contacts.getContact(hex)
    if (!contact) {
      if (existsSync(join(contacts.contactsDir, hex + '.json')))
        throw new VaultHttpError(409, 'A saved contact is damaged. Check the contact before continuing.')
      continue
    }
    const entries = decodeWireLog(contact.log)
    const checked = await checkLog(entries)
    if (
      checked.status !== 'valid' ||
      checked.state.person !== person ||
      contact.person !== person ||
      contact.personHex !== hex
    )
      throw new VaultHttpError(409, 'A saved contact has an invalid key history. Check it before continuing.')
    held.set(person, { contact, state: checked.state })
    copies.set(person, { entries, state: checked.state })
  }
  for (const [person, entries] of savedLogs) {
    if (!people.has(person)) continue
    if (copies.has(person)) savedCopies.set(person, { log: wire(entries), source: 'the saved branch history' })
    else copies.set(person, { entries, state: local.keylogs.get(person)! })
  }
  const logs = [
    ...remote.logs.map((entries) => ({ log: wire(entries), source: 'the release trust file' })),
    ...(node?.offered.logs ?? []).map((log) => ({ log, source: 'the server' })),
  ]
  // Keep only the branch's own signed prefixes named by a relevant recovery. A name in a
  // downloaded log must never import a guardian from the address book or the server.
  const evidence = new Map<string, readonly Signed[]>()
  function keepPins(state: LogState | undefined) {
    if (!state) return
    for (const { entry } of state.entries) {
      for (const pin of entry.guardianSigners ?? []) {
        const signed = savedLogs.get(pin.person)
        const savedState = local.keylogs.get(pin.person)
        if (!signed || !savedState) continue
        const end = savedState.entries.findIndex((e) => e.id === pin.keylog) + 1
        if (end > (evidence.get(pin.person)?.length ?? 0)) evidence.set(pin.person, signed.slice(0, end))
      }
    }
  }
  if (policy.forbidGuardians === false) {
    for (const person of people) {
      keepPins(local.keylogs.get(person))
      keepPins(copies.get(person)?.state)
      keepPins(remote.keylogs.get(person))
    }
  }
  const reading = await readHistories(local, evidence, copies, savedCopies, successors, logs, changes, first)

  function unchanged() {
    if (
      JSON.stringify(repo.readState()) !== JSON.stringify(saved) ||
      JSON.stringify(identity.readKeylog()) !== JSON.stringify(mine)
    )
      throw new VaultHttpError(409, 'Your saved records changed. Check this release again.')
    for (const person of people) {
      if (person === me) continue
      const current = contacts.getContact(person.slice('keylog1:'.length))
      if (JSON.stringify(current) !== JSON.stringify(held.get(person)?.contact ?? null))
        throw new VaultHttpError(409, 'A saved contact changed. Check this release again.')
    }
  }

  function validate(candidate: TrustReading) {
    const steps = requireConsistentHistory(candidate)
    if (cp && steps.find((step) => step.rotation === cp.rotation)?.policy.id !== cp.policy) {
      throw new VaultHttpError(
        409,
        'Your saved release disagrees with the ownership records. Check your saved checkpoint before continuing.',
      )
    }
  }

  async function choose(id: string) {
    const { walk } = reading
    if (
      !first ||
      walk.status !== 'conflict' ||
      !walk.ids.includes(id) ||
      !reading.rivals.some((item) => item.id === id)
    )
      throw new VaultHttpError(409, 'This record is not one of the competing changes.')
    if (local.follow.some((pick) => walk.ids.includes(pick)))
      throw new VaultHttpError(409, 'You already chose a record at this step.')
    const follow = [...local.follow, id].toSorted()
    const next = trustToJson({ ...(await trustFromJson(reading.trust)), follow })
    const checked = await readTrust(next, { first, chosenHere: follow })
    if (checked.walk.status === 'conflict') {
      if (
        checked.walk.version < walk.version ||
        (checked.walk.version === walk.version && checked.walk.ids.includes(id))
      )
        throw new VaultHttpError(409, 'The choice did not resolve this conflict.')
    } else validate(checked)
    const saveChoice = repo.prepare('follow', follow)
    unchanged()
    saveChoice()
    return { project, branch, follow }
  }

  async function accept(opened: OpenedRelease, now = new Date()) {
    validate(reading)
    const nextText = await acceptedTrust(reading.trust, opened, now)
    const next = await trustFromJson(nextText)
    const path = new Set(opened.steps.flatMap((step) => step.policy.owners))
    const updates: StoredContact[] = []
    // A release may omit a person who was on an earlier accepted path. Keep that history privately.
    const branchLogs = new Map([...local.keylogs.keys()].map((person, i) => [person, wire(local.logs[i]!)]))
    let i = 0
    for (const [person, state] of next.keylogs) {
      const entries = next.logs[i++]!
      if (!path.has(person)) continue
      const log = wire(entries)
      const previous = local.keylogs.get(person)
      if (previous && !['same', 'ahead'].includes(compareLogs(state, previous)))
        throw new VaultHttpError(409, 'Your saved key histories disagree. Check the two copies before saving.')
      branchLogs.set(person, log)
      const known = held.get(person)
      if (!known || compareLogs(state, known.state) !== 'ahead') continue
      const { seq, devices, suites } = state.entries.at(-1)!.entry
      updates.push({ ...known.contact, seq, devices, suites, log, head: state.head })
    }
    const saveLogs = repo.prepare('logs', [...branchLogs.values()])
    unchanged()
    checkpoints.save(project, branch, {
      project,
      branch,
      policy: opened.policy.id,
      manifest: opened.item.id,
      ...next.checkpoint!,
      updatedAt: new Date().toISOString(),
    })
    for (const update of updates) contacts.saveContact(update)
    saveLogs()
    return JSON.parse(nextText) as Record<string, unknown>
  }

  return { reading, checkpoint: cp, follow: local.follow, unchanged, validate: () => validate(reading), choose, accept }
}
