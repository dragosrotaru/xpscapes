import {
  anchorItems,
  MAX_LOG_ENTRIES,
  mergeLogs,
  type LogResult,
  type Forked,
  type LogState,
  type OfferedLog,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { policyId, type HeadSigners } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { MAX_RELEASE_SIGNATURES, verifyRelease, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import {
  approvedBy,
  decodeResolve,
  decodeRotation,
  followPolicy,
  MAX_CHANGES,
  staleCheckpoint,
  type Carry,
  type Checkpoint,
  type Cut,
  type Need,
  type PolicyResolve,
  type PolicyRotation,
  type StaleCheckpoint,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import {
  checkpointMoves,
  noRoleText,
  noRootText,
  readerOf,
  roleNameText,
  ROOT_BOOTSTRAP,
  UNDER_ROOT,
  usableText,
  type RootRef,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import { readIdeas } from './ideas.ts'
import { unpack } from './package.ts'
import {
  bindOpened,
  boundOpened,
  bytes,
  checkWithLater,
  cleanSource,
  fields,
  fromBase64,
  isObject,
  keptChains,
  laterChains,
  laterLimits,
  list,
  LOG_BASE64,
  MAX_CHANGE_TEXT,
  MAX_LATER_CHAINS,
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
  MAX_OFFERED,
  MAX_OFFERED_CHANGES,
  MAX_OFFERED_ENTRIES,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  PROOF_BASE64,
  read,
  readSignature,
  readLocalTrust,
  signed,
  toBase64,
  TRUST_FIELDS,
  TRUST_ROOT_POLICY,
  trustFromJson,
  trustToJson,
  type LaterRelease,
  type OpenedRelease,
  type Trust,
  type TrustFile,
  type TrustHead,
} from './proof-trust.ts'
import { openScoped, SCOPE_NOW_REQUIRED } from './scope-proof.ts'

export {
  checkWithLater,
  keptChains,
  laterChains,
  MAX_CHANGE_TEXT,
  MAX_LATER_CHAINS,
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
  MAX_OFFERED,
  MAX_OFFERED_CHANGES,
  MAX_OFFERED_ENTRIES,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  TRUST_FIELDS,
  TRUST_ROOT_POLICY,
  trustFromJson,
  trustToJson,
  type LaterRelease,
  type OpenedRelease,
  type Trust,
  type TrustFile,
  type TrustHead,
}
export * from './scope-proof.ts'

/**
 * The two JSON files beside a package, and the reader of a release.
 *
 * - The proof `{ bytes, signatures }`: the bytes of the release record and the signatures of the owners. The
 *   author gives it.
 * - The trust file `{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }`: what the READER
 *   accepts. One form for every place. `policy` is the FIRST policy of the project (or of the root on a scope).
 *   `logs` are the key logs that the reader trusts, of any person. `changes` are the changes of owners and the
 *   resolve records of the branch (and grants and revokes on a scope). `follow` holds the choices of the reader at
 *   a conflict. `root` is null on a plain place; on a scope it names the root place and its chain. `heads` is `[]`
 *   on a plain place. `checkpoint` is the last release that the reader accepted: `{ id, sequence, rotation,
 *   segment }`, with `segment: null` on a plain place and the ID of a grant on a scope.
 * - `openRelease` dispatches a role project or a trust with a root to `openScoped`, never falling back to the
 *   plain reader. `readTrust` and `mergeTrust` stay for plain places and refuse a trust with a root (`UNDER_ROOT`).
 */

/** A reader accepts these answers when it holds a checkpoint. */
const ACCEPTED: readonly string[] = ['same', 'next', 'resolved']

/** Refuses a trust under a root or for a role project before any plain reader sees it. */
function plainOnly(trust: { project: string; root: RootRef | null }): void {
  if (trust.root !== null) throw Error(UNDER_ROOT)
  const reader = readerOf(trust.project)
  if (reader === 'bad') throw Error(roleNameText(trust.project))
  if (reader === 'scope') throw Error(noRootText(trust.project))
}

/** The checkpoint of a trust with no root, in the form of the plain walk. */
function plainCheckpoint(checkpoint: ScopeCheckpoint | undefined): Checkpoint | undefined {
  if (!checkpoint) return undefined
  if (checkpoint.segment !== null) throw Error(UNDER_ROOT)
  return { id: checkpoint.id, sequence: checkpoint.sequence, rotation: checkpoint.rotation, segment: null }
}

/** A copy of a key log that a node or a file gives: the JSON form of one log of `logs`, and its source. */
export type OfferedCopy = { log: unknown; source: string }

/** A change or a resolve record that a node or a file gives: the base64 text of its bytes, and its source. */
export type OfferedChange = { record: string; source: string }

/** What a node or a file offers beside a trust: copies of key logs and records of changes of owners. */
export type Offered = { logs?: readonly OfferedCopy[]; changes?: readonly OfferedChange[] }

/** The decoded change or resolve of `raw`, or undefined for junk. */
function decodeAny(raw: Uint8Array): PolicyRotation | PolicyResolve | undefined {
  try {
    return decodeRotation(raw)
  } catch {
    try {
      return decodeResolve(raw)
    } catch {
      return undefined
    }
  }
}

/** An offered record that decodes for the project and the branch of the trust. */
type Fresh = { raw: Uint8Array; record: PolicyRotation | PolicyResolve }

/**
 * The offered records, read: each change or resolve that decodes for the project, the branch and the chain (the
 * ID of the first policy) of the trust and that the trust does not hold yet (by record ID), by ID. A record needs
 * no trust: the walk checks it against the trusted logs. Each other one is ignored (junk, another project, branch
 * or chain, a copy). `sources` holds the source of each offered copy of each record of the branch and chain, also
 * of a record that the trust holds.
 * The limits before any work: the number of offered records and the size of each one. Work: one decode and one
 * hash for each offered record (at most 256).
 */
async function offeredRecords(
  trust: Trust,
  offered: readonly OfferedChange[] | undefined,
): Promise<{ fresh: Map<string, Fresh>; ignored: number; sources: Map<string, Set<string>> }> {
  const sources = new Map<string, Set<string>>()
  if (offered === undefined) return { fresh: new Map(), ignored: 0, sources }
  if (!Array.isArray(offered)) throw Error('The offered changes of owners are not a list.')
  if (offered.length > MAX_OFFERED_CHANGES)
    throw Error(`The list of offered changes of owners holds more than ${MAX_OFFERED_CHANGES} records.`)
  for (const item of offered as readonly unknown[])
    if (isObject(item) && typeof item.record === 'string' && item.record.length > MAX_CHANGE_TEXT)
      throw Error(`An offered change of owners is larger than ${MAX_CHANGE_TEXT} characters.`)
  const held = new Set<string>()
  for (const raw of trust.changes) held.add(await recordId('stmt1', raw))
  const fresh = new Map<string, Fresh>()
  let ignored = 0
  for (const item of offered as readonly unknown[]) {
    let raw: Uint8Array
    let source: string
    try {
      if (!isObject(item) || typeof item.source !== 'string' || typeof item.record !== 'string') throw Error('junk')
      source = cleanSource(item.source)
      raw = fromBase64(item.record, 'junk')
    } catch {
      ignored++
      continue
    }
    // A record of another place or chain is junk here, dropped before any limit counts it, as the walk does.
    const record = decodeAny(raw)
    if (
      !record ||
      record.project !== trust.project ||
      record.branch !== trust.branch ||
      record.chain !== trust.policy.id
    ) {
      ignored++
      continue
    }
    const id = await recordId('stmt1', raw)
    sources.set(id, (sources.get(id) ?? new Set<string>()).add(source))
    if (held.has(id) || fresh.has(id)) ignored++
    else fresh.set(id, { raw, record })
  }
  return { fresh, ignored, sources }
}

/** The answer of a merge: the merged trust, the texts of each fork, the counts and the source of each record. */
type Merged = {
  trust: Trust
  forked: Forked[]
  changesAdded: number
  changesIgnored: number
  logsIgnored: number
  /** The sources of the offered copies of each record of the branch, by record ID. */
  sources: Map<string, Set<string>>
}

/** The JSON text of a log in a trust file. */
const logText = (entries: readonly Signed[]) =>
  JSON.stringify(entries.map((entry) => ({ bytes: toBase64(entry.bytes), signatures: entry.signatures })))

/**
 * Merges what a node or a file offers into a trust. Offered material never stops a reader: only the trust's OWN
 * content can break a limit of a trust file. Offered material is taken by priority up to the limits (64 records,
 * 64 key logs, 2 MiB of JSON text); the rest is counted as ignored.
 *
 * - Key logs (L1, `mergeLogs`): a copy that continues a trusted log is taken, a copy that differs from it is
 *   ignored, and a person with two offered copies that differ and no trusted copy gets no log. A copy that
 *   `verifyLog` refuses is ignored. `forked` holds the texts for the person. Work: `verifyLog` of each copy, then
 *   (copies) x (entries).
 * - Records (see `offeredRecords`): they go after the records of the trust.
 *
 * The priority, each group in the order of the IDs:
 * 1. each longer copy of a trusted log that `mergeLogs` takes (no new log);
 * 2. each offered record that a merged key log anchors (an anchor item with its ID), or that a held or offered
 *    resolve names in `drop` or `keep`;
 * 3. the log of each new person that the first policy names or that the next policy of a record of group 2
 *    names (choice: also of a change that the trust holds: its new owners are on the path too);
 * 4. each other offered record of the branch;
 * 5. each other new log.
 * An item that makes the text larger than 2 MiB is left out, and the next one is tried. A left-out longer copy
 * leaves the trusted copy. The limits before work stay plain refusals: the caller chose that input.
 * Work after the merge: each anchor item of each merged log once (at most 192 logs of 128 entries with 64 items
 * each), then each offered record and each new person once for each group, with a check against at most 64 taken
 * persons (64 x 192).
 *
 * The answer is a trust whose logs and records are the merged ones: a reader that accepts a release under it
 * trusts them from then on. It does not depend on the order of the offered lists.
 */
async function merged(
  trust: Trust,
  offered: Offered,
  checkLog: (entries: readonly Signed[]) => Promise<LogResult>,
): Promise<Merged> {
  if (!isObject(offered)) throw Error('The offered logs and changes are not an object.')
  const offeredLogs: unknown = offered.logs === undefined ? [] : offered.logs
  if (!Array.isArray(offeredLogs)) throw Error('The offered key logs are not a list.')
  if (offeredLogs.length > MAX_OFFERED)
    throw Error(`The list of offered key logs holds more than ${MAX_OFFERED} copies.`)
  const { fresh, ignored, sources } = await offeredRecords(trust, offered.changes)
  type Copy = { state: LogState; entries: readonly Signed[] }
  // `trustFromJson` verified each log of `logs` in order and filed it in `keylogs` in the same order.
  const states = [...trust.keylogs.values()]
  const own = new Map(trust.logs.map((entries, i) => [states[i]!.person, entries] as const))
  const copies: Copy[] = []
  const offeredStates: OfferedLog[] = []
  let logsIgnored = 0
  // Each offered copy in a form that can be read, with the person that its first entry gives. The order of the
  // work must not depend on the order of the input, and the work has a bound (`MAX_OFFERED_ENTRIES`): the copies
  // of a person of the trust come first, then the other persons by their ID, a longer copy before a shorter one.
  type Read = { person: string; entries: Signed[]; source: string; text: string }
  const readable: Read[] = []
  for (const copy of offeredLogs as readonly unknown[]) {
    try {
      if (!isObject(copy) || typeof copy.source !== 'string') throw Error('junk')
      const entries = list(copy.log, MAX_LOG_ENTRIES).map((entry) => signed(entry, LOG_BASE64))
      if (!entries.length) throw Error('junk')
      const person = await recordId('keylog1', entries[0]!.bytes)
      readable.push({ person, entries, source: cleanSource(copy.source), text: JSON.stringify(copy.log) })
    } catch {
      logsIgnored++
    }
  }
  const rank = (item: Read) => (trust.keylogs.has(item.person) ? 0 : 1)
  readable.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.person < b.person ? -1 : a.person > b.person ? 1 : 0) ||
      b.entries.length - a.entries.length ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0) ||
      (a.source < b.source ? -1 : a.source > b.source ? 1 : 0),
  )
  let checked = 0
  const done = new Map<string, LogState | null>()
  for (const item of readable) {
    // The same copy from two sources is checked one time.
    const key = item.person + '\n' + item.text
    let state = done.get(key)
    if (state === undefined) {
      if (checked + item.entries.length > MAX_OFFERED_ENTRIES) {
        logsIgnored++
        continue
      }
      checked += item.entries.length
      const result = await checkLog(item.entries)
      state = result.status === 'valid' ? result.state : null
      done.set(key, state)
    }
    if (state === null) {
      logsIgnored++
      continue
    }
    copies.push({ state, entries: item.entries })
    offeredStates.push({ state, source: item.source })
  }
  const result = mergeLogs(trust.keylogs, offeredStates)
  const signedOf = (state: LogState): Signed[] => {
    const n = state.entries.length
    const copy = copies.find((c) => c.state.person === state.person && c.state.entries[n - 1]?.id === state.head)!
    return copy.entries.slice(0, n)
  }
  /** The offered copies of a person: the count when the limits leave the log of that person out. */
  const copiesOf = (person: string) => copies.filter((c) => c.state.person === person).length

  // The budget of the JSON text. The trust's own text fits (`trustFromJson` read it): its limits are its own.
  let room = MAX_PROOF - trustToJson(trust).length
  const logs = new Map<string, Signed[]>([...own].map(([person, entries]) => [person, [...entries]]))
  const keylogs = new Map(trust.keylogs)

  // Group 1: a longer copy of a trusted log replaces it, when it fits.
  for (const person of [...trust.keylogs.keys()].toSorted()) {
    const state = result.logs.get(person)!
    if (state.head === trust.keylogs.get(person)!.head) continue
    const entries = signedOf(state)
    const cost = logText(entries).length - logText(own.get(person)!).length
    if (cost > room) {
      logsIgnored += copiesOf(person)
      continue
    }
    room -= cost
    logs.set(person, entries)
    keylogs.set(person, state)
  }

  // Groups 2 and 4: the records. Each item of a JSON list costs its text and one comma.
  const anchored = new Set<string>()
  const anchoredBy = new Map<string, Set<string>>()
  for (const state of result.logs.values())
    for (const item of anchorItems(state)) {
      anchored.add(item.id)
      anchoredBy.set(item.id, (anchoredBy.get(item.id) ?? new Set<string>()).add(state.person))
    }
  const named = new Set<string>()
  const namesOf = (record: PolicyRotation | PolicyResolve | undefined): string[] =>
    record?.kind === 'policy-resolve' && record.project === trust.project && record.branch === trust.branch
      ? [...record.drop, ...(record.keep === null ? [] : [record.keep])]
      : []
  const ownRecords = trust.changes.map(decodeAny)
  const resolves = [...ownRecords, ...[...fresh.values()].map((f) => f.record)]
  for (const record of resolves) for (const id of namesOf(record)) named.add(id)
  const ids = [...fresh.keys()].toSorted()
  // Choice (the decision orders group 2 by ID only): a stranger can anchor junk in their own log or write a junk
  // resolve that names junk, and then 64 junk records with lower IDs push out a change of an owner. So group 2
  // first takes the records on the path: each one that a log of an owner on the path anchors (an owner of the first
  // policy or of the next policy of a held change or of a record of this part), or that a held resolve or a
  // resolve of this part names. Then the other records of group 2. Work: at most 256 rounds of 256 records.
  const pathOwners = new Set(trust.policy.owners)
  for (const record of ownRecords)
    if (record?.kind === 'policy-rotate' && record.project === trust.project && record.branch === trust.branch)
      for (const owner of record.next.owners) pathOwners.add(owner)
  const pathNamed = new Set(ownRecords.flatMap(namesOf))
  const pathIds = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const id of ids) {
      if (pathIds.has(id)) continue
      if (!pathNamed.has(id) && ![...(anchoredBy.get(id) ?? [])].some((person) => pathOwners.has(person))) continue
      pathIds.add(id)
      grew = true
      const record = fresh.get(id)!.record
      if (record.kind === 'policy-rotate') for (const owner of record.next.owners) pathOwners.add(owner)
      for (const name of namesOf(record)) pathNamed.add(name)
    }
  }
  const first = [
    ...ids.filter((id) => pathIds.has(id)),
    ...ids.filter((id) => !pathIds.has(id) && (anchored.has(id) || named.has(id))),
  ]
  const rest = ids.filter((id) => !anchored.has(id) && !named.has(id))
  const added: string[] = []
  // A plain trust takes offered records up to the limit of ONE walk (64), counted over the records of its own
  // place and chain: more records of its chain would stop the walk (step 3), and a record of another place or
  // chain is never counted. The form of a trust file allows 192 records (three walks).
  const ownCount = ownRecords.filter(
    (r) => r && r.project === trust.project && r.branch === trust.branch && r.chain === trust.policy.id,
  ).length
  const takeRecords = (group: readonly string[]) => {
    for (const id of group) {
      const cost = toBase64(fresh.get(id)!.raw).length + 3
      if (
        ownCount + added.length >= MAX_CHANGES ||
        trust.changes.length + added.length >= MAX_TRUST_CHANGES ||
        cost > room
      )
        continue
      room -= cost
      added.push(id)
    }
  }

  // Groups 3 and 5: the logs of new persons.
  const fresher = [...result.logs.keys()].filter((person) => !trust.keylogs.has(person)).toSorted()
  const newPersons: string[] = []
  const takeLogs = (group: readonly string[]) => {
    for (const person of group) {
      if (newPersons.includes(person)) continue
      const entries = signedOf(result.logs.get(person)!)
      const cost = logText(entries).length + 1
      if (logs.size >= MAX_TRUST_LOGS || cost > room) continue
      room -= cost
      newPersons.push(person)
      logs.set(person, entries)
      keylogs.set(person, result.logs.get(person)!)
    }
  }
  takeRecords(first)
  const onPath = new Set(trust.policy.owners)
  const pathRecords = [
    ...trust.changes.map(decodeAny),
    ...first.filter((id) => added.includes(id)).map((id) => fresh.get(id)!.record),
  ]
  for (const record of pathRecords)
    if (record?.kind === 'policy-rotate' && record.project === trust.project && record.branch === trust.branch)
      for (const owner of record.next.owners) onPath.add(owner)
  takeLogs(fresher.filter((person) => onPath.has(person)))
  takeRecords(rest)
  takeLogs(fresher)
  for (const person of fresher) if (!newPersons.includes(person)) logsIgnored += copiesOf(person)

  // The trusted persons first, in the order of the file, then each new person by ID.
  const order = [...trust.keylogs.keys(), ...newPersons.toSorted()]
  const taken = added.toSorted()
  return {
    trust: {
      ...trust,
      logs: order.map((person) => logs.get(person)!),
      keylogs: new Map(order.map((p) => [p, keylogs.get(p)!])),
      changes: [...trust.changes, ...taken.map((id) => fresh.get(id)!.raw)],
    },
    forked: result.forked,
    changesAdded: taken.length,
    changesIgnored: ignored + fresh.size - taken.length,
    logsIgnored,
    sources,
  }
}

/**
 * The trust file with what a node or a file offers merged in (see `merged`), as JSON text, the texts of each fork
 * and the counts of the offered records that it added and ignored and of the offered copies of key logs that it
 * ignored. A caller that holds logs or records from a node or a file calls this before `openRelease`:
 * `openRelease` does not merge, because each log of a trust file is trusted. Offered material never makes it
 * throw; only the form of the trust and the limits before work do (see `merged`).
 */
export async function mergeTrust(
  trustJSON: string,
  offered: Offered,
): Promise<{ trust: string; forked: Forked[]; changesAdded: number; changesIgnored: number; logsIgnored: number }> {
  const { trust, checkLog } = await readLocalTrust(trustJSON)
  plainOnly(trust)
  const result = await merged(trust, offered, checkLog)
  return {
    trust: trustToJson(result.trust),
    forked: result.forked,
    changesAdded: result.changesAdded,
    changesIgnored: result.changesIgnored,
    logsIgnored: result.logsIgnored,
  }
}

/**
 * The walk of a trust (`followPolicy`) with its own checkpoint. `chosenHere` holds the IDs of `follow` that the
 * person of this computer chose: each other pick of the trust is one that the trust file chooses (the walk,
 * policy-change.md).
 */
function walkOf(trust: Trust, chosenHere: readonly string[] = []): Promise<Walk> {
  const here = new Set(Array.isArray(chosenHere) ? chosenHere : [])
  return followPolicy({
    first: trust.policy,
    records: trust.changes,
    logs: trust.keylogs,
    project: trust.project,
    branch: trust.branch,
    follow: trust.follow,
    trustFollow: trust.follow.filter((id) => !here.has(id)),
    checkpoint: plainCheckpoint(trust.checkpoint) ?? null,
  })
}

/**
 * Opens a release with the trust of the reader (policy-change.md, `openRelease`).
 *
 * For a plain project with `root: null`, runs the plain owner walk (`followPolicy`) and `verifyRelease`.
 * For a role project (`software:<name>` or `registry:<name>`, valid or malformed prefix) or any trust with a
 * non-null `root`, dispatches to `openScoped`, requires `options.now` when a root is present, and throws
 * `<status> — <reason>` for every answer except `verified`. Never falls back to the plain reader.
 */
export async function openRelease(
  data: Uint8Array<ArrayBuffer>,
  proofJSON: string,
  trustJSON: string,
  pin?: string,
  options?: {
    later?: readonly string[]
    chosenHere?: readonly string[]
    now?: Date
    evidence?: string
    bootstrap?: string | null
  },
): Promise<OpenedRelease> {
  const proof = fields(read(proofJSON, 'proof'), ['bytes', 'signatures'])
  const trust = await trustFromJson(trustJSON)
  const reader = readerOf(trust.project)
  if (reader !== 'plain' || trust.root !== null) {
    if (reader === 'plain') throw Error('invalid — ' + noRoleText(trust.project))
    if (reader === 'bad') throw Error('invalid — ' + roleNameText(trust.project))
    const bootstrapHex = options?.bootstrap === undefined ? ROOT_BOOTSTRAP : options.bootstrap
    if (bootstrapHex === null) throw Error('cannot-verify — ' + noRootText(trust.project))
    if (!(options?.now instanceof Date) || Number.isNaN(options.now.getTime())) throw Error(SCOPE_NOW_REQUIRED)
    if (!(data instanceof Uint8Array)) throw Error('Unknown package format.')
    const res = await openScoped(data, proofJSON, trustJSON, {
      now: options.now,
      ...(options.later === undefined ? {} : { later: options.later }),
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      bootstrap: bootstrapHex,
      ...(pin === undefined ? {} : { pin }),
    })
    if (res.check.status !== 'verified' || res.opened === undefined)
      throw Error(res.check.status + ' — ' + (res.check.status === 'verified' ? 'Incomplete proof.' : res.check.reason))
    return res.opened
  }

  const { project, branch, policy } = trust
  const checkpoint = plainCheckpoint(trust.checkpoint)
  const record = bytes(proof.bytes, PROOF_BASE64)
  const signatures = list(proof.signatures, MAX_RELEASE_SIGNATURES).map(readSignature)
  const later = options?.later
  if (later !== undefined) laterLimits(later)
  const walk = await walkOf(trust, options?.chosenHere)
  if (walk.status !== 'valid') throw Error(walk.status + ' — ' + walk.reason)
  const check = (chain?: readonly LaterRelease[]) =>
    verifyRelease(record, signatures, {
      steps: walk.steps,
      logs: trust.keylogs,
      checkpoint,
      expected: { project, branch },
      pending: walk.pending,
      candidates: walk.candidates,
      records: trust.changes,
      ...(chain === undefined ? {} : { later: chain.map((item) => item.bytes) }),
    })
  const release = (await checkWithLater(record, signatures, trust.keylogs, later, check)).answer
  if (
    release.status !== 'verified' ||
    !release.manifest ||
    !release.id ||
    !release.policy ||
    release.rotation === undefined
  )
    throw Error(release.status + ' — ' + (release.reason ?? 'Incomplete proof.'))
  const claim = decodeRecord(record) as unknown as Release
  if (release.freshness === 'rollback' || release.freshness === 'conflict')
    throw Error('Release ' + release.freshness + '. Keep the last accepted release.')
  if (release.freshness === 'fork')
    throw Error(
      'Release fork. The release is not the next one after the release that you accepted: it follows another release. Keep the last accepted release.',
    )
  // `jump`: the release skips releases. The command-line tool reads this exact text and asks for the releases between.
  if (checkpoint && !ACCEPTED.includes(release.freshness)) throw Error('Missing chain from the last accepted release.')
  if (pin !== undefined && pin !== release.manifest) throw Error('Expected digest differs from the signed selection.')
  const item = await unpack(data, release.manifest)
  const rotation = release.rotation
  const at = walk.steps.findIndex((step) => step.rotation === rotation)
  const answer: OpenedRelease = {
    item,
    ideas: await readIdeas(item.files),
    // The fields of the claim come from the bytes that `verifyRelease` accepted, never from a text beside them.
    release: {
      ...release,
      id: release.id,
      manifest: release.manifest,
      previous: claim.previous,
      sequence: claim.sequence,
      commit: claim.commit,
      ...(claim.policyVersion === undefined ? {} : { policyVersion: claim.policyVersion }),
      ...(claim.policyRotation === undefined ? {} : { policyRotation: claim.policyRotation }),
      ...(claim.sourceTree === undefined ? {} : { sourceTree: claim.sourceTree }),
      ...(claim.resolves === undefined ? {} : { resolves: [claim.resolves[0], claim.resolves[1]] as const }),
    },
    project,
    branch,
    /** The ID of the first policy of the trust: the walk starts there. */
    first: policy.id,
    /** The policy of the step of the release, and the change of owners that made it (null: the first policy). */
    policy: release.policy,
    rotation,
    warnings: release.warnings ?? [],
    /** The steps of the walk from the first policy to the step of the release. */
    steps: walk.steps.slice(0, at + 1),
    /** The needs of the walk when it holds changes or key logs that it cannot check yet. */
    need: walk.pending.length || walk.candidates.length ? [...(release.need ?? walk.pending)] : ([] as Need[]),
  }
  bindOpened(answer, {
    trust: trustJSON,
    project,
    branch,
    checkpoint: { id: release.id, sequence: claim.sequence, rotation, segment: null },
    usableUntil: null,
    scoped: false,
  })
  return answer
}

/**
 * The NEXT trust file of a reader that accepts a release: the same project, branch, first policy, follow and root,
 * with the checkpoint `{ id, sequence, rotation, segment }` of the release. When `openScoped` verified the release
 * with a merged evidence file, it also writes the merged records (up to 192, in priority order), kept heads (up to
 * 16), and merged key logs (up to 64) within the 2 MiB limit so the saved trust can re-verify the release on its
 * own. A browser and a tool use this one function, so that none of them writes a checkpoint by hand.
 *
 * The checkpoint comes from the VERIFIED answer that `openRelease` or `openScoped` made with this exact trust
 * text, never from mutable fields of the answer or of the old trust. For a scoped answer, `now` is required and
 * `now >= usableUntil` is refused with `usableText` (`D-USABLE`). The checkpoint only moves forward through
 * `checkpointMoves`.
 */
export async function acceptedTrust(trustJSON: string, answer: OpenedRelease, now?: Date): Promise<string> {
  const bound = boundOpened(answer)
  if (!bound) throw Error('This answer does not come from openRelease. Open the release again.')
  if (bound.trust !== trustJSON) throw Error('The answer is for another trust file. Open the release with this one.')
  if (bound.scoped) {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw Error(SCOPE_NOW_REQUIRED)
    if (bound.usableUntil !== null && now.getTime() >= Date.parse(bound.usableUntil))
      throw Error(usableText(bound.usableUntil))
  }
  const trust = await trustFromJson(trustJSON)
  if (bound.project !== trust.project || bound.branch !== trust.branch)
    throw Error('This release belongs to another project or branch.')
  const next = bound.checkpoint
  // The one guard of a checkpoint (`checkpointMoves`), as the command-line tool uses it.
  const refusal = checkpointMoves(trust.checkpoint ?? null, next)
  if (refusal !== null) throw Error(refusal)
  const carried = bound.merged
  return trustToJson({
    ...trust,
    ...(carried === undefined
      ? {}
      : {
          logs: carried.logs,
          changes: carried.changes,
          heads: carried.heads,
        }),
    checkpoint: { ...next },
  })
}

/** A change of owners as a page shows it. Each field comes from a record that the walk found valid. */
export type ChangeView = {
  kind: 'change'
  id: string
  version: number
  /** The ID of the next policy, its owners and its threshold. */
  policy: string
  owners: string[]
  threshold: number
  requiredSuites?: string[]
  /** The new owners who joined the change. */
  joined: string[]
  /** The cut for this branch: the last release under the policy before, and the first under the next one. */
  cut: Cut
  /** The scope chains that go on after the change, as the record names them. `[]` when none. */
  carryDelegations: Carry[]
  /** The head signers of the next policy. Absent when the next policy names none. */
  headSigners?: HeadSigners
  /** The owners of the policy before whose approval counts (check 11 of `checkRotation`). */
  approvedBy: string[]
  /** Where the record comes from: 'trust' for a record of the trust itself, and the source of each offered copy. */
  sources: string[]
}

/** A resolve record as a page shows it. */
export type ResolveView = {
  kind: 'resolve'
  id: string
  version: number
  keep: string | null
  drop: string[]
  /** The owners of the policy before who anchored it with its slot (step 4a of `checkResolve`). */
  approvedBy: string[]
  /** Where the record comes from: 'trust' for a record of the trust itself, and the source of each offered copy. */
  sources: string[]
}

/** A rival of a conflict, or of a choice of `follow`: `chosen` when `follow` picks it. */
export type RivalView = (ChangeView | ResolveView) & { chosen: boolean }

export type TrustReading = {
  project: string
  branch: string
  /** The ID of the first policy: the walk starts there. */
  first: string
  /** The first policy. */
  policy: OwnerPolicy
  /** The answer of the walk (`followPolicy`) with the checkpoint of the trust. */
  walk: Walk
  /** With a `valid` walk: the change of each step after the first, in order. */
  changes: ChangeView[]
  /** At a `conflict`: each rival. With a `valid` walk: each rival of a version where `follow` picked one. */
  rivals: RivalView[]
  /** The texts of the copies of key logs that differ (`mergeLogs`), when the caller gave offered copies. */
  forked: Forked[]
  /** The number of offered records that the trust took, and the number that it ignored (see `mergeTrust`). */
  changesAdded: number
  changesIgnored: number
  /** The number of offered copies of key logs that the trust did not take (see `mergeTrust`). */
  logsIgnored: number
  /**
   * With a `valid` walk: the checkpoint of the trust sits at or past the cut of the next step (row 7 of
   * `verifyRelease`). Each release check then fails; the person goes back with `reset`. Else null.
   */
  stale: StaleCheckpoint | null
  /** The trust that was walked, as JSON text: with the offered copies merged in. */
  trust: string
}

/** The follow warning of the walk: the rivals of one version and the pick. */
const FOLLOW =
  /^\d+ changes of owners have version (\d+): (stmt1:[0-9a-f]{64}(?:, stmt1:[0-9a-f]{64})*)\. You follow (stmt1:[0-9a-f]{64}) because/

/**
 * Reads a trust and gives its WALK as data, without a release: a page shows the path of the owners, a conflict,
 * the choices and the needs, and never reads the JSON of a trust itself.
 *
 * - `options.first`: the ID of the first policy that the caller got from a separate, trusted place. A trust that
 *   starts at another first policy is refused before the walk.
 * - `options.offered`: copies of key logs and records of changes of owners from a node or a file. They are merged
 *   first (`mergeTrust`); `forked` holds the texts, `changesAdded` and `changesIgnored` the counts of the records,
 *   `logsIgnored` the count of the copies of key logs, and `trust` the merged trust for `openRelease`. Offered
 *   material never makes it throw.
 * - `options.chosenHere`: as for `openRelease`.
 *
 * It throws only for a trust that does not have the form (and for another first policy): a conflict, a need or
 * an invalid record is an answer of the walk. Each view comes from a record that the walk found valid, and its
 * approvals from the trusted logs. Work: one walk, then for each step and rival one check of its approvals.
 */
export async function readTrust(
  trustJSON: string,
  options: { first?: string; offered?: Offered; chosenHere?: readonly string[] } = {},
): Promise<TrustReading> {
  const { trust: initial, checkLog } = await readLocalTrust(trustJSON)
  let trust = initial
  plainOnly(trust)
  if (options.first !== undefined && trust.policy.id !== options.first)
    throw Error(
      `The trust file starts at the first policy ${trust.policy.id}. You expect the first policy ${options.first}.`,
    )
  let forked: Forked[] = []
  let changesAdded = 0
  let changesIgnored = 0
  let logsIgnored = 0
  let offeredSources = new Map<string, Set<string>>()
  const own = new Set<string>()
  for (const raw of trust.changes) own.add(await recordId('stmt1', raw))
  if (options.offered !== undefined)
    ({
      trust,
      forked,
      changesAdded,
      changesIgnored,
      logsIgnored,
      sources: offeredSources,
    } = await merged(trust, options.offered, checkLog))
  const sourcesOf = (id: string) =>
    [...new Set([...(own.has(id) ? ['trust'] : []), ...(offeredSources.get(id) ?? [])])].toSorted()
  const walk = await walkOf(trust, options.chosenHere)
  const { project, branch } = trust
  // The held records of this branch and chain, decoded: the walk ignores the others in the same way (step 2 of the
  // walk), before it counts them.
  const held = new Map<string, { bytes: Uint8Array; record: PolicyRotation | PolicyResolve }>()
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const raw of trust.changes) {
    let record: PolicyRotation | PolicyResolve
    try {
      record = decodeRotation(raw)
    } catch {
      try {
        record = decodeResolve(raw)
      } catch {
        continue
      }
    }
    // A record of another chain is not held, so it is never in a view and never counts for an approval.
    if (record.project !== project || record.branch !== branch || record.chain !== trust.policy.id) continue
    const id = await recordId('stmt1', raw)
    held.set(id, { bytes: raw, record })
    if (record.kind === 'policy-rotate') changes.set(id, record)
    else resolves.set(id, record)
  }
  const context = (before: Step) => ({ project, branch, before, logs: trust.keylogs, changes, resolves })
  const view = async (id: string, before: Step): Promise<ChangeView | ResolveView> => {
    const { bytes: raw, record } = held.get(id)!
    const approved = await approvedBy(raw, context(before))
    if (record.kind === 'policy-resolve')
      return {
        kind: 'resolve',
        id,
        version: record.version,
        keep: record.keep,
        drop: [...record.drop],
        approvedBy: approved,
        sources: sourcesOf(id),
      }
    return {
      kind: 'change',
      id,
      version: record.version,
      policy: await policyId(record.next),
      owners: [...record.next.owners],
      threshold: record.next.threshold,
      ...(record.next.requiredSuites ? { requiredSuites: [...record.next.requiredSuites] } : {}),
      joined: [...new Set(record.joins.map((join) => join.person))],
      cut: { effectiveAfter: record.effectiveAfter, from: record.from },
      carryDelegations: record.carryDelegations.map((item) => ({ ...item })),
      ...(record.next.headSigners
        ? {
            headSigners: {
              owners: [...record.next.headSigners.owners],
              threshold: record.next.headSigners.threshold,
            },
          }
        : {}),
      approvedBy: approved,
      sources: sourcesOf(id),
    }
  }
  const out: ChangeView[] = []
  const rivals: RivalView[] = []
  if (walk.status === 'valid') {
    for (let i = 1; i < walk.steps.length; i++)
      out.push((await view(walk.steps[i]!.rotation!, walk.steps[i - 1]!)) as ChangeView)
    for (const step of walk.steps)
      for (const warning of step.warnings) {
        const match = FOLLOW.exec(warning)
        if (!match) continue
        const version = Number(match[1])
        for (const id of match[2]!.split(', '))
          if (held.has(id)) rivals.push({ ...(await view(id, walk.steps[version - 2]!)), chosen: id === match[3] })
      }
  } else if (walk.status === 'conflict') {
    const before = await stepBefore(walk.ids, walk.version, trust.policy, held)
    if (before) for (const id of walk.ids) rivals.push({ ...(await view(id, before)), chosen: false })
  }
  return {
    project,
    branch,
    first: trust.policy.id,
    policy: trust.policy,
    walk,
    changes: out,
    rivals,
    forked,
    changesAdded,
    changesIgnored,
    logsIgnored,
    stale: walk.status === 'valid' ? (staleCheckpoint(walk.steps, plainCheckpoint(trust.checkpoint)) ?? null) : null,
    trust: options.offered === undefined ? trustJSON : trustToJson(trust),
  }
}

/** The step that a valid change makes (with no warnings: an approval does not read them). */
async function stepOf(id: string, change: PolicyRotation): Promise<Step> {
  return {
    version: change.version,
    policy: { id: await policyId(change.next), ...change.next },
    rotation: id,
    cut: { effectiveAfter: change.effectiveAfter, from: change.from },
    warnings: [],
  }
}

/**
 * The step before a conflict at `version`: the walk gives no steps with a conflict. Each rival is valid against
 * that step, so a rival change names it (its `previousRotation`, a change on the walk) and a rival resolve names
 * its policy (`previousPolicy`). Approvals read only the version, the policy and the rotation of this step.
 */
async function stepBefore(
  ids: readonly string[],
  version: number,
  first: OwnerPolicy,
  held: ReadonlyMap<string, { record: PolicyRotation | PolicyResolve }>,
): Promise<Step | undefined> {
  const firstStep: Step = { version: 1, policy: first, rotation: null, cut: null, warnings: [] }
  for (const id of ids) {
    const record = held.get(id)?.record
    if (record?.kind !== 'policy-rotate') continue
    if (record.previousRotation === null) return firstStep
    const before = held.get(record.previousRotation)?.record
    if (before?.kind === 'policy-rotate') return stepOf(record.previousRotation, before)
  }
  // Only resolves: find the policy that they name. One ID is one content, so any change with it gives it.
  const resolve = ids.map((id) => held.get(id)?.record).find((r) => r?.kind === 'policy-resolve')
  if (!resolve) return undefined
  if (resolve.previousPolicy === first.id) return firstStep
  for (const [id, { record }] of held)
    if (
      record.kind === 'policy-rotate' &&
      record.version === version - 1 &&
      (await policyId(record.next)) === resolve.previousPolicy
    )
      return stepOf(id, record)
  return undefined
}
