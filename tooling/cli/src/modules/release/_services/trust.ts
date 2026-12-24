import {
  fingerprint,
  followPolicy,
  MAX_OFFERED,
  MAX_PROOF,
  MAX_TRUST_LOGS,
  mergeTrust,
  readPublicKey,
  recordId,
  staleCheckpoint,
  trustText,
  verifyLog,
  verifyRelease,
  type Forked,
  type LogState,
  type OfferedChange,
  type OfferedCopy,
  type OwnerPolicy,
  type ReleaseSignature,
  type Signed,
  type StaleCheckpoint,
  type Step,
  type TrustFile,
  type Walk,
  type WalkCheckpoint,
} from '../../../deps.ts'
import { contactRecord, listContacts } from '../../identity/_repo/contacts.ts'
import { readBranchLogs, readFollow, type Identity } from '../../identity/_repo/home.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { decodeOwners, offeredLogs, type History } from '../../owners/_repo/history.ts'
import { toBase64 } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { trustFromJson, type Trust } from '../_schemas/proof.ts'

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

/**
 * The key logs of a node answer (`GET /owners`, or any answer with logs): OFFERED, with the node as the source.
 * `logsLeftOut`: the persons whose key logs the node left out because its answer was full
 * (docs/packages/protocol/policy-change.md, 'Read a branch').
 */
export type NodeOffer = {
  source: string
  changes: readonly Uint8Array[]
  logs: readonly (readonly Signed[])[]
  logsLeftOut?: readonly string[]
}

/** What the trust of a Scape folder reads. Each list from outside has its limit in the reader that made it. */
export type TrustSources = {
  home: string
  identity: Identity | undefined
  project: string
  branch: string
  /** The first policy of the project: `xpscapes.json`, or the policy of a `--trust` file. */
  first: OwnerPolicy
  /** The owners files of the Scape folder. Their records go to the walk; their logs are OFFERED. */
  history?: History
  /** A `--trust` file. Its logs are TRUSTED after the private ones; its changes go to the walk. */
  trust?: Trust
  /** An answer of a node. Its logs are OFFERED; its changes go to the walk. */
  node?: NodeOffer
  /**
   * Owners files that the person names outside `releases/` (`owners approve` and `join`): their key logs
   * and their records are OFFERED for that run, as those of `releases/`.
   */
  files?: readonly { source: string; record?: Uint8Array; logs: readonly (readonly Signed[])[] }[]
  /** The last accepted release, for the walk (step 5 of the walk). */
  checkpoint?: WalkCheckpoint | null
}

/** The trust of a Scape folder: the merged logs, the records and the walk. */
export type FolderTrust = {
  project: string
  branch: string
  first: OwnerPolicy
  /** Each record for the walk, each ID once: the changes of the trust file, then the offered records it took. */
  records: Uint8Array[]
  /** The TRUSTED copy of each person before the merge, in the order of 2.6. */
  trusted: Map<string, LogState>
  /** The log of each person of the walk after the merge (`mergeTrust`). */
  logs: Map<string, LogState>
  /** The signed entries of each log of `logs`. */
  signed: Map<string, Signed[]>
  /** The name of each contact, for the texts. */
  names: Map<string, string>
  /** The texts of `mergeTrust` for copies of a key log that differ, with the name of a contact in place of its ID. */
  forked: Forked[]
  /** The number of offered records (owners files, a node answer) that the merge took, and that it ignored. */
  changesAdded: number
  changesIgnored: number
  /** The number of offered copies of key logs that the merge ignored. */
  logsIgnored: number
  /**
   * Where each record of this project and branch comes from, by ID: 'the trust file' for a record of a
   * `--trust` file, and the source of each offered copy (an owners file, a node), sorted, each one once.
   */
  sources: Map<string, string[]>
  /** `follow.json` and the `follow` of the trust file, sorted, each ID once. */
  follow: string[]
  /** The `follow` of the trust file. */
  trustFollow: string[]
  /** The IDs of `follow.json`: the picks that the person of this computer chose (`chosenHere` of `openRelease`). */
  chosenHere: string[]
  walk: Walk
  /** A valid walk whose checkpoint sits at or past the next cut (row 7, `staleCheckpoint`), or null. */
  stale: StaleCheckpoint | null
}

/**
 * The text (docs/tooling/cli.md, 'After the change', `verify --trust`) when the trust file and `follow.json` pick
 * different rivals at one version.
 */
const twoPicks = (y: string, x: string, version: number) =>
  `Your trust file follows ${y} and this computer follows ${x}. Remove one: xpscapes owners follow --none ` +
  `${version}, or edit the trust file.`

/** Where a record comes from: its sources, or nothing when this computer holds no copy of it. */
export function sourcesText(folder: Pick<FolderTrust, 'sources'>, id: string): string | undefined {
  const sources = folder.sources.get(id)
  return sources?.length ? sources.join(', ') : undefined
}

/**
 * The plain text of the number of offered records and offered key logs that the merge did not take, or nothing
 * for none. The limits of a trust file (64 records, 64 key logs, 2 MiB, 2,048 checked entries) also leave them out.
 */
export function ignoredText(folder: Pick<FolderTrust, 'changesIgnored' | 'logsIgnored'>): string | undefined {
  const n = folder.changesIgnored
  const l = folder.logsIgnored
  const out: string[] = []
  if (n > 0)
    out.push(
      `This computer did not take ${n} offered ${n === 1 ? 'record' : 'records'} of changes of owners: a copy of ` +
        'a record that it holds already, no change of owners of this project and branch, or the limits of a trust ' +
        'file leave it out.',
    )
  if (l === 1)
    out.push(
      'This computer did not take 1 offered key log: it cannot be read, or the limits of a trust file leave it out.',
    )
  if (l > 1)
    out.push(
      `This computer did not take ${l} offered key logs: they cannot be read, or the ` +
        'limits of a trust file leave them out.',
    )
  return out.length ? out.join(' ') : undefined
}

/**
 * The persons whose key logs a walk of this branch can read: the owners of the first policy, the person of this
 * computer, and the owners of the next policy of each change of this project and branch in `records`. A trust
 * file holds at most 64 key logs, so the trust holds only these.
 */
function walkPersons(o: { project: string; branch: string; first: OwnerPolicy; me?: string }, records: Uint8Array[]) {
  const persons = new Set(o.first.owners)
  if (o.me !== undefined) persons.add(o.me)
  for (const bytes of records) {
    const decoded = decodeOwners(bytes)
    if (decoded.kind !== 'change') continue
    // A change of another place or chain is never in the walk nor in the trust file (`trustOf`): the key logs of
    // its owners would only add the releases that they keep (`keptIds`) to the chains of a check.
    if (
      decoded.record.project !== o.project ||
      decoded.record.branch !== o.branch ||
      decoded.record.chain !== o.first.id
    )
      continue
    for (const owner of decoded.record.next.owners) persons.add(owner)
  }
  return persons
}

/**
 * The trust of a Scape folder (policy-change.md, 'What a reader stores, and what it never does'; cli.md, 'After
 * the change'). ONE merge: `mergeTrust` of scape-core.
 *
 * TRUSTED copies, in this order; the first source that holds a person gives its trusted copy, and a copy of a
 * later source is OFFERED: the own log, the contact files, `releases/<p>/<b>/logs.json`, the logs of a `--trust`
 * file. OFFERED copies: the owners files whose record decodes for this project and branch, and the node answer.
 * OFFERED records: each record of the owners files and of the node answer; the changes of a `--trust` file are
 * the trust's own. `mergeTrust` keeps a trusted copy and takes an offered copy only when it continues it (L1), and
 * takes each offered record that decodes for this project and branch and that the trust lacks. Then the walk
 * from the first policy, with `follow.json` and the `follow` of the trust file (L3).
 *
 * The trust holds the logs of the persons of `walkPersons` only: at most 64 (the limit of a trust file). A
 * trusted log of a person that only an offered record names does not count as the trust's own (see below). A copy
 * of a key log that is the same as another one (the same person and head) is offered once, with each source.
 * A limit of the merge (offered copies, records) is a plain refusal.
 *
 * A contact file that cannot be read stops the command when its person is an owner of the first policy (as
 * before any change of owners); another one is left out, so its person has no trusted copy here.
 */
export async function folderTrust(o: TrustSources): Promise<FolderTrust> {
  const { home, identity, project, branch, first } = o
  const trusted = new Map<string, LogState>()
  const trustedLogs = new Map<string, Signed[]>()
  const names = new Map<string, string>()
  /** Each offered copy once, by person and head, with each of its sources. */
  const offered = new Map<string, { state: LogState; log: Signed[]; sources: string[] }>()
  const offer = (state: LogState, log: readonly Signed[], source: string) => {
    const key = state.person + ' ' + state.head
    const held = offered.get(key) ?? { state, log: [...log], sources: [] }
    if (!held.sources.includes(source)) held.sources.push(source)
    offered.set(key, held)
  }
  const trustedSource = new Map<string, string>()
  const add = (state: LogState, log: readonly Signed[], source: string) => {
    if (trusted.has(state.person)) offer(state, log, source)
    else {
      trusted.set(state.person, state)
      trustedLogs.set(state.person, [...log])
      trustedSource.set(state.person, source)
    }
  }
  if (identity) add(identity.state, identity.log, 'your key log')
  for (const contact of await listContacts(home)) {
    if ('problem' in contact) {
      if (first.owners.includes(contact.person)) throw new Failure(contact.problem)
      continue
    }
    if (contact.name) names.set(contact.person, contact.name)
    add(contact.state, contact.log, 'your contacts')
  }
  for (const { state, log } of await readBranchLogs(home, project, branch)) add(state, log, 'logs.json')
  if (o.trust) {
    // `trustFromJson` filed each log of `logs` in `keylogs` in the same order.
    const states = [...o.trust.keylogs.values()]
    o.trust.logs.forEach((log, i) => add(states[i]!, log, 'the trust file'))
  }
  for (const { state, log, source } of o.history ? offeredLogs(o.history) : []) offer(state, log, source)
  const outside = [
    ...(o.node?.logs ?? []).map((log) => ({ log, source: o.node!.source })),
    ...(o.files ?? []).flatMap((file) => file.logs.map((log) => ({ log, source: file.source }))),
  ]
  for (const { log, source } of outside) {
    const result = await verifyLog(log)
    // A copy that `verifyLog` refuses is ignored: nothing of it counts.
    if (result.status === 'valid') offer(result.state, log, source)
  }

  // The records: those of the trust file are the trust's own; the owners files and the node OFFER theirs.
  const own = [...(o.trust?.changes ?? [])]
  const offeredRecords = [
    ...(o.history ? o.history.entries.map((entry) => ({ bytes: entry.bytes, source: `releases/${entry.file}` })) : []),
    ...(o.node?.changes ?? []).map((bytes) => ({ bytes, source: o.node!.source })),
    ...(o.files ?? []).flatMap((file) =>
      file.record && file.record.byteLength > 0 ? [{ bytes: file.record, source: file.source }] : [],
    ),
  ]
  const sources = new Map<string, Set<string>>()
  for (const item of [...own.map((raw) => ({ bytes: raw, source: 'the trust file' })), ...offeredRecords]) {
    const decoded = decodeOwners(item.bytes)
    if (decoded.kind === undefined || decoded.record.project !== project || decoded.record.branch !== branch) continue
    const id = await recordId('stmt1', item.bytes)
    sources.set(id, (sources.get(id) ?? new Set<string>()).add(item.source))
  }
  const who = { project, branch, first, ...(identity ? { me: identity.config.person } : {}) }
  const persons = walkPersons(who, [...own, ...offeredRecords.map((item) => item.bytes)])
  // Offered records can name any person, so they must not decide how many trusted logs the trust holds. The
  // trusted logs of the persons that the trust's own records name are its own content. A trusted log of a person
  // that only an offered record names goes in while the trust holds fewer than 64 logs and stays within 2 MiB
  // (by person ID); else it is offered, and the priority of `mergeTrust` decides.
  const ownPersons = walkPersons(who, own)
  const base: TrustFile = { project, branch, policy: first, logs: [], changes: own, follow: [], root: null, heads: [] }
  const baseLogs = [...trustedLogs].filter(([person]) => ownPersons.has(person)).map(([, log]) => log)
  let room = MAX_PROOF - trustText({ ...base, logs: baseLogs }).length
  const others = [...trustedLogs.keys()].filter((p) => persons.has(p) && !ownPersons.has(p)).toSorted()
  // An offered copy over the limit of 128 is left out: the limit before work of `mergeTrust` must not stop it.
  let passed = [...offered.values()].filter((copy) => persons.has(copy.state.person)).length
  for (const person of others) {
    const log = trustedLogs.get(person)!
    const cost = JSON.stringify(logToJson(log)).length + 1
    if (baseLogs.length < MAX_TRUST_LOGS && cost <= room) {
      baseLogs.push(log)
      room -= cost
    } else if (passed < MAX_OFFERED) {
      offer(trusted.get(person)!, log, trustedSource.get(person)!)
      passed++
    }
  }
  const merged = await merge({
    base: { ...base, logs: baseLogs },
    logs: [...offered.values()]
      .filter((copy) => persons.has(copy.state.person))
      .map((copy) => ({ log: logToJson(copy.log), source: copy.sources.join(', ') })),
    changes: offeredRecords.map((item) => ({ record: toBase64(item.bytes), source: item.source })),
  })
  const read = await trustFromJson(merged.trust)
  const logs = read.keylogs
  const signed = new Map<string, Signed[]>()
  const states = [...logs.keys()]
  read.logs.forEach((log, i) => signed.set(states[i]!, [...log]))
  const records = [...read.changes]

  const mine = readFollow(home, project, branch)
  const trustFollow = [...(o.trust?.follow ?? [])]
  const follow = [...new Set([...mine, ...trustFollow])].toSorted()
  // The split of `openRelease` (`chosenHere`): a pick in follow.json AND in the trust file is a pick of this
  // computer, so each command says 'because you chose it.' for it.
  let walk = await followPolicy({
    first,
    records,
    logs,
    project,
    branch,
    follow,
    trustFollow: byTrustOnly({ trustFollow, chosenHere: mine }),
    checkpoint: o.checkpoint ?? null,
  })
  if (walk.status === 'conflict') {
    const y = walk.ids.find((id) => trustFollow.includes(id) && !mine.includes(id))
    const x = walk.ids.find((id) => mine.includes(id) && id !== y)
    if (y !== undefined && x !== undefined) walk = { ...walk, reason: twoPicks(y, x, walk.version) }
  }
  return {
    project,
    branch,
    first,
    records,
    trusted,
    logs,
    signed,
    names,
    forked: merged.forked.map((fork) => named(fork, names)),
    changesAdded: merged.changesAdded,
    changesIgnored: merged.changesIgnored,
    logsIgnored: merged.logsIgnored,
    sources: new Map([...sources].map(([id, set]) => [id, [...set].toSorted()])),
    follow,
    trustFollow,
    chosenHere: [...mine],
    walk,
    stale: walk.status === 'valid' ? (staleCheckpoint(walk.steps, o.checkpoint) ?? null) : null,
  }
}

/**
 * The picks of the trust file that `follow.json` does not hold: the walk says 'because your trust file chooses
 * it.' for these only, as `openRelease` does with `chosenHere`. The pick of this computer wins.
 */
export function byTrustOnly(folder: Pick<FolderTrust, 'trustFollow' | 'chosenHere'>): string[] {
  return folder.trustFollow.filter((id) => !folder.chosenHere.includes(id))
}

/**
 * `mergeTrust` of scape-core over the trust of this computer. A limit of a trust file or of the merge is a plain
 * refusal: the texts of scape-core name the list and the limit.
 */
async function merge(o: { base: TrustFile; logs: OfferedCopy[]; changes: OfferedChange[] }) {
  try {
    return await mergeTrust(trustText(o.base), { logs: o.logs, changes: o.changes })
  } catch (error) {
    throw new Failure(
      `The key logs and the changes of owners of this computer do not fit one trust: ${plain(reason(error), 2000)} ` +
        'Remove the owners files that do not belong.',
    )
  }
}

/**
 * A text of `mergeLogs` names a person by the name of a contact (rule L1). `mergeTrust` knows no names, so the first
 * ID of the person in the text becomes the name. Each text names the person before any head of an entry.
 */
function named(fork: Forked, names: ReadonlyMap<string, string>): Forked {
  const name = names.get(fork.person)
  return name === undefined ? fork : { ...fork, reason: fork.reason.replace(fork.person, name) }
}

/**
 * The records of this place and chain, and the persons whose key logs the trust file for `openRelease` holds
 * (`trustOf`): the first owners and the next owners of each change. A record of another place or chain is never in
 * the trust: the walk does not count it either.
 */
function trustRecords(folder: FolderTrust): { persons: Set<string>; changes: Uint8Array[] } {
  const persons = new Set(folder.first.owners)
  const changes: Uint8Array[] = []
  for (const bytes of folder.records) {
    const decoded = decodeOwners(bytes)
    if (decoded.kind === undefined) continue
    if (
      decoded.record.project !== folder.project ||
      decoded.record.branch !== folder.branch ||
      decoded.record.chain !== folder.first.id
    )
      continue
    changes.push(bytes)
    if (decoded.kind === 'change') for (const owner of decoded.record.next.owners) persons.add(owner)
  }
  return { persons, changes }
}

/**
 * The key logs that `openRelease` gets for this folder (`trustOf`), as states. A check that must give the answer of
 * `openRelease` (`withLater`, `chainsOf`, `countOf`) uses them and no other log: the log of any other person, also
 * the person of this computer when it is no owner, can keep later releases (`keptIds`), and then the check tries
 * chains that `openRelease` never tries.
 */
export function readerLogs(folder: FolderTrust): Map<string, LogState> {
  const { persons } = trustRecords(folder)
  return new Map([...folder.logs].filter(([person]) => persons.has(person)))
}

/**
 * The trust file for `openRelease` from the trust of a folder: the first policy, the merged log of each person
 * that the first policy or a change of owners of this branch names, the changes and resolves of this branch, the
 * follow and the checkpoint. scape-core throws its limit text when they are more than a trust file holds.
 */
export function trustOf(folder: FolderTrust, checkpoint?: WalkCheckpoint): TrustFile {
  const { persons, changes } = trustRecords(folder)
  const logs = [...persons]
    .toSorted()
    .flatMap((person) => (folder.signed.has(person) ? [folder.signed.get(person)!] : []))
  return {
    project: folder.project,
    branch: folder.branch,
    policy: folder.first,
    logs,
    changes,
    follow: folder.follow,
    root: null,
    heads: [],
    ...(checkpoint ? { checkpoint } : {}),
  }
}

/**
 * The steps of a walk with the threshold of each step set to 1, the IDs kept. A check of one owner's signatures
 * alone against these steps tells whether that owner's approval is complete.
 */
export function alone(steps: readonly Step[]): Step[] {
  return steps.map((step) => ({ ...step, policy: { ...step.policy, threshold: 1 } }))
}

type Options = Parameters<typeof verifyRelease>[2]

/**
 * The steps of a walk with the threshold of each step set to its number of owners, the IDs kept. A check reads the
 * later releases only when they can change its answer: with these steps it reads them whenever they can add an owner.
 */
export function everyOwner(steps: readonly Step[]): Step[] {
  return steps.map((step) => ({ ...step, policy: { ...step.policy, threshold: step.policy.owners.length } }))
}

/**
 * The count of the check of a release with these options and `everyOwner` (the hook `counted`): the owners whose
 * approval counts, in the order of the policy of the step of the release, and the items (person and key line) that
 * take part in the rule one device key, one person. So that rule and the later releases of `options` apply: a key
 * that two owners use counts for none of them, and an approval that only a later release keeps counts also when the
 * answer did not need it. Both lists are empty when the check stops before it counts.
 */
export async function countOf(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: Options,
): Promise<{ owners: string[]; keys: { person: string; key: string }[] }> {
  let out: { owners: string[]; keys: { person: string; key: string }[] } = { owners: [], keys: [] }
  await verifyRelease(bytes, signatures, {
    ...options,
    steps: everyOwner(options.steps),
    counted: (count) => {
      out = { owners: [...count.owners], keys: count.keys.map(({ person, key }) => ({ person, key })) }
    },
  })
  return out
}

/** The owners whose approval of a release counts (`countOf`). */
export async function approvers(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  options: Options,
): Promise<string[]> {
  return (await countOf(bytes, signatures, options)).owners
}

/**
 * One device key, one person (docs/packages/protocol/policy-change.md): a key with items for two owners in that rule
 * counts for none of them. So an approval with a key that the check counts for another owner takes that owner's
 * approval away. The text of the refusal, or undefined. A tool checks it before the key signs, so a refusal costs no
 * touch. `others`: the signatures of the proof without those of `me`. The check of the release itself gives the
 * items of the rule (the hook `counted`), with `everyOwner`, for each chain of later releases that it can use
 * (`chainsOf`). The refusal comes only when each chain counts the key for another owner: else the check after the
 * touch decides. With no chain known it never refuses. Work: one check for each chain.
 */
export async function sharedRefusal(
  bytes: Uint8Array,
  others: readonly ReleaseSignature[],
  o: {
    options: Options
    chains: readonly (readonly Uint8Array[] | undefined)[]
    me: string
    keys: readonly { line: string; type: string }[]
  },
): Promise<string | undefined> {
  if (!o.chains.length) return undefined
  const { later: _, ...base } = o.options
  const taken: Map<string, Set<string>>[] = []
  for (const chain of o.chains) {
    const byKey = new Map<string, Set<string>>()
    await verifyRelease(bytes, others, {
      ...base,
      steps: everyOwner(base.steps),
      ...(chain ? { later: chain } : {}),
      counted: (count) => {
        for (const { person, key } of count.keys) {
          if (person === o.me) continue
          const persons = byKey.get(key) ?? new Set<string>()
          persons.add(person)
          byKey.set(key, persons)
        }
      },
    })
    taken.push(byKey)
  }
  for (const key of o.keys) {
    if (!taken.every((byKey) => byKey.has(key.line))) continue
    const who = [...taken[0]!.get(key.line)!].toSorted().join(', ')
    return (
      `The approval of ${who} in the proof uses your device key ${await fingerprint(readPublicKey(key.line).blob)}. ` +
      'One device key counts for one person: with your approval it counts for none of you. Approve with another ' +
      `device key of the type ${key.type} (--key <file>), or ask ${who} to approve with another key. Nothing was signed.`
    )
  }
  return undefined
}

/** The step of the walk that a check applied: the step whose policy has the ID of `check.policy`. */
export function appliedStep(steps: readonly Step[], policy: OwnerPolicy | undefined): Step | undefined {
  return policy === undefined ? undefined : steps.find((step) => step.policy.id === policy.id)
}
