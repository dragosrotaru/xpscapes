/**
 * A small world for tests of scopes, with real keys, real key logs, real record bytes and real signatures, on top
 * of the world of changes of owners (`rotation.testing.ts`): root owners and head signers with their key logs, the
 * first policy of a root, the root file and its pin, grants, renewals and revokes approved in the logs of the root
 * owners, changes of owners of the root (with a carry list) and of a delegate, heads, releases of a delegate, and
 * the view of one reader (its logs, records, heads and follow list).
 *
 * Each key comes from the label of its person, and each time from a day number, so two runs give the same bytes.
 * Node only. The player never imports this file.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { mergeLogs, type Anchor, type LogState, type OfferedLog, type Signed } from '../../identity/_domain/keylog.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { policyId, type PolicyContent } from './policy.ts'
import { recordId } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release, type ReleaseSignature } from './release.ts'
import { change, firstStep, ids, Person, verified, type Rec } from './rotation.testing.ts'
import type { Carry, PolicyRotation, Step } from './rotation.ts'
import {
  encodeBootstrap,
  encodeGrant,
  encodeHead,
  encodeRevoke,
  HEAD_NAMESPACE,
  loadBootstrap,
  scopeSlot,
  type DelegateBounds,
  type HeadFile,
  type HeadScope,
  type LoadedBootstrap,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from './scope-records.ts'
import { followScope, type ScopeInput, type ScopeWalk } from './scope-walk.ts'

export { firstStep, ids, Person, stepOf } from './rotation.testing.ts'

/** The root place of the worlds. */
export const ROOT = 'xpscapes'
/** The branch of the root place and of the scopes. */
export const B = 'main'
/** A software scope. */
export const SW = 'software:xp-cli'
/** A registry scope. */
export const REG = 'registry:xp'

/** Day 0 of each world, in UTC milliseconds. */
export const DAY0 = Date.UTC(2027, 0, 1)
export const DAY = 86_400_000
/** A time in the one form `YYYY-MM-DDTHH:MM:SSZ`. */
export const time = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
/** The time of day `n` of the world (a fraction of a day is allowed). */
export const day = (n: number) => time(DAY0 + Math.round(n * DAY))

/** A grant or a revoke of this world: its bytes, ID, slot and decoded form. */
export type ScopeRec<T extends ScopeGrant | ScopeRevoke = ScopeGrant | ScopeRevoke> = {
  bytes: Uint8Array
  id: string
  slot: string
  record: T
}

/** A head of this world: the file that a reader gets, its ID and its record. */
export type HeadRec = { file: HeadFile; id: string; record: ScopeHead }

/** A release of this world: its bytes, ID, record and the signature items of its signers. */
export type ReleaseRec = {
  bytes: Uint8Array
  id: string
  record: Release
  signatures: ReleaseSignature[]
}

// ------------------------------------------------------------------ persons and policies

/**
 * A person whose keys come from its label: one device key (a hardware key by default) and a rotation key that the
 * label fixes, so two runs give the same key log.
 */
export function person(label: string, kind: 'ed25519' | 'sk-ed25519' = 'sk-ed25519'): Promise<Person> {
  return Person.make(label, [testKey(kind, `scope world ${label} device`)], `scope world ${label} recovery`)
}

/** A first policy (no head signers) with its ID. */
export async function policy(owners: Person[], threshold: number): Promise<OwnerPolicy> {
  const content: PolicyContent = { owners: ids(owners), threshold }
  return { id: await policyId(content), ...content }
}

/** The first policy of a root: its owners and its head signers. */
export async function rootPolicy(
  owners: Person[],
  threshold: number,
  heads: Person[],
  headThreshold = 1,
): Promise<OwnerPolicy> {
  const content: PolicyContent = {
    owners: ids(owners),
    threshold,
    headSigners: { owners: ids(heads), threshold: headThreshold },
  }
  return { id: await policyId(content), ...content }
}

/** The root of a first policy: the root place and the ID of the policy. */
export const rootRef = (first: OwnerPolicy, project = ROOT, branch = B): RootRef => ({
  project,
  branch,
  chain: first.id,
})

/** The content of a policy: every field but `id`. */
function contentOf(p: OwnerPolicy | PolicyContent): PolicyContent {
  const { id: _id, ...rest } = p as OwnerPolicy
  return rest as PolicyContent
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

/**
 * The root file of a first policy and its loaded pin. `persons` holds the owners and the head signers (any order):
 * the file holds the first entry of the key log of each, sorted by person.
 */
export async function bootstrap(
  first: OwnerPolicy,
  persons: Person[],
  project = ROOT,
  branch = B,
): Promise<{
  bytes: Uint8Array
  loaded: LoadedBootstrap
  pin: LoadedBootstrap['pin']
}> {
  const sorted = persons.toSorted((a, b) => compareUtf8(a.id, b.id))
  const bytes = encodeBootstrap({
    v: 1,
    project,
    branch,
    first: contentOf(first),
    logs: sorted.map((p) => ({
      bytes: base64(p.log[0]!.bytes),
      signatures: [...p.log[0]!.signatures],
    })),
  })
  const loaded = await loadBootstrap(bytes)
  return { bytes, loaded, pin: loaded.pin }
}

// ------------------------------------------------------------------ grants and revokes

async function scopeRec<T extends ScopeGrant | ScopeRevoke>(record: T, bytes: Uint8Array): Promise<ScopeRec<T>> {
  return {
    bytes,
    id: await recordId('stmt1', bytes),
    slot: await scopeSlot(record),
    record,
  }
}

/** The record of this world for a grant or a revoke that a test builds by hand (for example a junk form). */
export function scopeRecOf<T extends ScopeGrant | ScopeRevoke>(record: T): Promise<ScopeRec<T>> {
  return scopeRec(record, record.kind === 'scope-grant' ? encodeGrant(record) : encodeRevoke(record as ScopeRevoke))
}

/** The last kept release of a cut: a release of this world, or a number and an ID. */
type Cut = ReleaseRec | { sequence: number; id: string } | null

const throughOf = (cut: Cut | undefined, project: string, branch: string) =>
  cut === null || cut === undefined
    ? null
    : 'record' in cut
      ? { project, branch, sequence: cut.record.sequence, id: cut.id }
      : { project, branch, sequence: cut.sequence, id: cut.id }

/** A grant. `previous` is a record of this world, an ID, or null for the first record of a chain. */
export function grant(o: {
  root: RootRef
  delegate: OwnerPolicy | PolicyContent
  expires: string
  previous: ScopeRec | string | null
  rootVersion?: number
  through?: Cut
  rotation?: DelegateBounds | null
  project?: string
  branch?: string
}): Promise<ScopeRec<ScopeGrant>> {
  const project = o.project ?? SW
  const branch = o.branch ?? B
  const delegate = contentOf(o.delegate)
  return scopeRecOf<ScopeGrant>({
    v: 1,
    kind: 'scope-grant',
    root: { ...o.root },
    rootVersion: o.rootVersion ?? 1,
    project,
    branch,
    previous: typeof o.previous === 'object' && o.previous !== null ? o.previous.id : o.previous,
    validThrough: throughOf(o.through, project, branch),
    delegate: { owners: [...delegate.owners], threshold: delegate.threshold },
    rotation: o.rotation ?? null,
    expires: o.expires,
  })
}

/** A renewal of the live grant `live`: the same delegate, no cut, the same bounds unless given, a new end. */
export function renewal(o: {
  live: ScopeRec<ScopeGrant>
  previous: ScopeRec | string
  expires: string
  rootVersion?: number
  rotation?: DelegateBounds | null
}): Promise<ScopeRec<ScopeGrant>> {
  const g = o.live.record
  return grant({
    root: g.root,
    delegate: g.delegate,
    expires: o.expires,
    previous: o.previous,
    rootVersion: o.rootVersion ?? g.rootVersion,
    through: null,
    rotation: o.rotation !== undefined ? o.rotation : g.rotation,
    project: g.project,
    branch: g.branch,
  })
}

/** A revoke. */
export function revoke(o: {
  root: RootRef
  previous: ScopeRec | string
  through: Cut
  rootVersion?: number
  project?: string
  branch?: string
}): Promise<ScopeRec<ScopeRevoke>> {
  const project = o.project ?? SW
  const branch = o.branch ?? B
  return scopeRecOf<ScopeRevoke>({
    v: 1,
    kind: 'scope-revoke',
    root: { ...o.root },
    rootVersion: o.rootVersion ?? 1,
    project,
    branch,
    previous: typeof o.previous === 'string' ? o.previous : o.previous.id,
    validThrough: throughOf(o.through, project, branch),
  })
}

/** The bounds of a delegate: these persons may be owners, with at least `minThreshold`. */
export const bounds = (allowed: Person[], minThreshold = 1): DelegateBounds => ({
  minThreshold,
  allowedOwners: ids(allowed),
})

/** One entry of `owner` that approves each record (an anchor item with its ID and its slot). */
export async function anchorAll(owner: Person, records: (ScopeRec | Rec | Anchor)[]): Promise<void> {
  await owner.anchor(...records)
}

// ------------------------------------------------------------------ changes of owners

/** The carry item of a record: its scope and its ID as the tip. */
export const carry = (tip: ScopeRec): Carry => ({
  project: tip.record.project,
  branch: tip.record.branch,
  tip: tip.id,
})

/**
 * A change of owners of the root after the step `before`: the next owners, their threshold, the head signers and
 * the carry list (sorted here). Each new owner joins it.
 */
export function rootChange(o: {
  before: Step
  owners: Person[]
  threshold: number
  heads: Person[]
  headThreshold?: number
  carry: Carry[]
  project?: string
  branch?: string
}): Promise<Rec<PolicyRotation>> {
  return change({
    before: o.before,
    owners: o.owners,
    threshold: o.threshold,
    from: 0,
    project: o.project ?? ROOT,
    branch: o.branch ?? B,
    extra: {
      headSigners: { owners: ids(o.heads), threshold: o.headThreshold ?? 1 },
    },
    carryDelegations: o.carry.toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch)),
  })
}

/** A change of owners of a delegate after the step `before`, with the cut `{ afterId, from }`. */
export function delegateChange(o: {
  before: Step
  owners: Person[]
  threshold: number
  from: number
  afterId: string | null
  project?: string
  branch?: string
  carry?: Carry[]
}): Promise<Rec<PolicyRotation>> {
  return change({
    before: o.before,
    owners: o.owners,
    threshold: o.threshold,
    from: o.from,
    effectiveAfter: o.afterId,
    project: o.project ?? SW,
    branch: o.branch ?? B,
    carryDelegations: o.carry ?? [],
  })
}

// ------------------------------------------------------------------ heads

/** The item of a head for the chain tip `tip`. */
export const headScope = (tip: ScopeRec, delegateTop: string | null = null): HeadScope => ({
  project: tip.record.project,
  branch: tip.record.branch,
  tip: tip.id,
  delegateTop,
})

/**
 * A head. `by` sign it, each with the first device of its newest entry (or each device with `allDevices`);
 * `signers` lists the persons of the record (by default `by`).
 */
export async function head(o: {
  root: RootRef
  scopes: HeadScope[]
  expires: string
  by: Person[]
  rootTop?: string | null
  signers?: Person[]
  allDevices?: boolean
}): Promise<HeadRec> {
  const record: ScopeHead = {
    v: 1,
    kind: 'scope-head',
    root: { ...o.root },
    rootTop: o.rootTop ?? null,
    scopes: o.scopes.toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch)),
    expires: o.expires,
    signers: ids(o.signers ?? o.by),
  }
  const bytes = encodeHead(record)
  const signatures: ReleaseSignature[] = []
  for (const p of o.by)
    for (const device of o.allDevices ? p.devices : p.devices.slice(0, 1))
      signatures.push({
        person: p.id,
        key: device.publicKey,
        signature: await device.sign(bytes, HEAD_NAMESPACE),
      })
  return {
    file: { bytes, signatures },
    id: await recordId('stmt1', bytes),
    record,
  }
}

// ------------------------------------------------------------------ releases

/**
 * A release of a delegate, signed by each device of each signer. `previous` is the release before (null for
 * release 0). The fields of a step after the first: `policyVersion`, and `policyRotation` at the first release of
 * the step.
 */
export async function release(o: {
  sequence: number
  previous: ReleaseRec | string | null
  step: Step
  signers: Person[]
  project?: string
  branch?: string
}): Promise<ReleaseRec> {
  const record: Release = {
    v: 1,
    kind: 'release',
    project: o.project ?? SW,
    branch: o.branch ?? B,
    commit: {
      algorithm: 'sha1',
      id: o.sequence.toString(16).padStart(40, '0'),
    },
    manifest: 'sha256:' + 'b'.repeat(64),
    previous: o.previous === null ? null : typeof o.previous === 'string' ? o.previous : o.previous.id,
    sequence: o.sequence,
    policy: o.step.policy.id,
    signers: await Promise.all(o.signers.map(async (p) => ({ person: p.id, keylog: await p.head() }))),
  }
  if (o.step.version >= 2) record.policyVersion = o.step.version
  if (o.step.rotation !== null && o.step.cut?.from === o.sequence) record.policyRotation = o.step.rotation
  const bytes = encodeRelease(record)
  const signatures: ReleaseSignature[] = []
  for (const p of o.signers)
    for (const device of p.devices)
      signatures.push({
        person: p.id,
        key: device.publicKey,
        signature: await device.sign(bytes, RELEASE_NAMESPACE),
      })
  return { bytes, id: await recordId('stmt1', bytes), record, signatures }
}

/** `count` releases in a row after `after` (or from release 0), each signed by `signer` under `step`. */
export async function releases(count: number, step: Step, signer: Person, after: ReleaseRec | null = null) {
  const list: ReleaseRec[] = []
  let previous = after
  for (let i = 0; i < count; i++) {
    previous = await release({
      sequence: previous ? previous.record.sequence + 1 : 0,
      previous,
      step,
      signers: [signer],
    })
    list.push(previous)
  }
  return list
}

// ------------------------------------------------------------------ the view of one reader

/**
 * What one reader holds: its pin (null: a build with no root), the key logs (each a person as it is now or a copy
 * of a log), the records (grants, revokes, changes, resolves and junk, in the order given), the heads and the list
 * `follow`. The reader merges every log copy; it adds no log from the pin.
 */
export interface View {
  pin: LoadedBootstrap['pin'] | null
  logs: (Person | Signed[])[]
  records: (ScopeRec | Rec | Uint8Array)[]
  heads?: (HeadRec | HeadFile)[]
  follow?: string[]
  project?: string
  branch?: string
}

/** The merged logs of a view: each copy verified, then merged with no trusted copy. */
export async function viewLogs(logs: View['logs']): Promise<Map<string, LogState>> {
  const offered: OfferedLog[] = []
  for (const [i, copy] of logs.entries())
    offered.push({
      state: await verified(copy instanceof Person ? copy.log : copy),
      source: `copy ${i}`,
    })
  return mergeLogs(new Map(), offered).logs
}

/** The input of `followScope` for a view. */
export async function inputOf(view: View): Promise<ScopeInput> {
  return {
    pin: view.pin,
    records: view.records.map((r) => (r instanceof Uint8Array ? r : r.bytes)),
    heads: (view.heads ?? []).map((h) => ('file' in h ? h.file : h)),
    logs: await viewLogs(view.logs),
    project: view.project ?? SW,
    branch: view.branch ?? B,
    follow: (view.follow ?? []).toSorted(compareUtf8),
  }
}

/** The walk of one reader of a view. */
export async function walkOf(view: View): Promise<{ walk: ScopeWalk; input: ScopeInput }> {
  const input = await inputOf(view)
  return { walk: await followScope(input), input }
}

// ------------------------------------------------------------------ the small world of most tests

/**
 * A small world: the root O (1 of 1) with the head signer H; the delegate D = {Ann, Bea} 1 of 2 with bounds
 * {Ann, Bea} ({Ann, Bea, Cy} with `wide`, none with `bounds: false`); the grant G, approved by O; Cy for a second delegate Dc = {Cy} 1 of 1.
 * `publish(n)` adds n releases of D signed by Ann. `view` gives the pin of the root and every log of the world.
 */
export async function base(o: { bounds?: boolean; wide?: boolean; life?: number } = {}) {
  const O = await person('O')
  const H = await person('H', 'ed25519')
  const Ann = await person('Ann')
  const Bea = await person('Bea')
  const Cy = await person('Cy')
  const rootFirst = await rootPolicy([O], 1, [H])
  const RR = rootRef(rootFirst)
  const boot = await bootstrap(rootFirst, [O, H])
  const D = await policy([Ann, Bea], 1)
  const Dc = await policy([Cy], 1)
  const G = await grant({
    root: RR,
    previous: null,
    delegate: D,
    rotation: o.bounds === false ? null : bounds(o.wide ? [Ann, Bea, Cy] : [Ann, Bea]),
    expires: day(o.life ?? 365),
  })
  await anchorAll(O, [G])
  const s1 = firstStep(D)
  const rels: ReleaseRec[] = []
  const publish = async (count: number, signer = Ann, step = s1) => {
    rels.push(...(await releases(count, step, signer, rels.at(-1) ?? null)))
    return rels.at(-1)!
  }
  const hd = (
    tip: ScopeRec,
    h: {
      rootTop?: string | null
      delegateTop?: string | null
      expires?: string
      by?: Person[]
    } = {},
  ) =>
    head({
      root: RR,
      rootTop: h.rootTop ?? null,
      scopes: [headScope(tip, h.delegateTop ?? null)],
      expires: h.expires ?? day(60),
      by: h.by ?? [H],
    })
  const view = (v: Partial<View> & { records: View['records'] }): View => ({
    pin: boot.pin,
    logs: [O, H, Ann, Bea, Cy],
    ...v,
  })
  const read = async (v: Partial<View> & { records: View['records'] }) => (await walkOf(view(v))).walk
  return {
    O,
    H,
    Ann,
    Bea,
    Cy,
    rootFirst,
    RR,
    boot,
    D,
    Dc,
    G,
    s1,
    rels,
    publish,
    hd,
    view,
    read,
  }
}

/** The walk when it is valid; it throws with the answer otherwise. */
export function valid(walk: ScopeWalk) {
  if (walk.status !== 'valid') throw new Error(`The walk is not valid: ${JSON.stringify(walk)}`)
  return walk
}
