import { keyLine, signerAt, type LogState } from '../../identity/_domain/keylog.ts'
import { headHasHardwareDevice, isHardwareSuite } from '../../identity/_domain/suites.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from '../../release/_domain/record.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'

/**
 * The records of the network of people. Each record is signed by a device key of a person, with a touch and a
 * PIN on a hardware key: these are acts of a human. An agent key is no device, so it can never make one.
 *
 * - `met`: "I met this person". The subject holds it and shows it to whom they choose. It says how they met:
 *   in person, or online only. Only an in-person record is proof that a shared friend knows someone.
 * - `withdraw`: a list of withdrawn records, as salted hashes. Only the holder of a record can find it there.
 * - `delegate`: a person lets an agent key sign drafts of some kinds, a limited number of times.
 * - `discovery`: a person lets one other person find them through one shared contact. A link is a path for
 *   discovery only when both people on it hold such a record for each other.
 */

export const NAMESPACES = {
  met: 'xpscapes-met@1',
  withdraw: 'xpscapes-withdraw@1',
  delegate: 'xpscapes-delegate@1',
  discovery: 'xpscapes-discovery@1',
} as const

/** The longest life of a record, in days. A renewal makes a new record. */
export const MAX_DAYS = { 'in-person': 90, online: 30 } as const

export type Met = {
  v: 1
  kind: 'met'
  issuer: string
  subject: string
  channel: 'in-person' | 'online'
  /** Dates that the issuer claims, as ISO texts. The reader compares them with its own clock. */
  issued: string
  expires: string
  /** A random value. With it the holder finds a withdrawal of this record; nobody else can. */
  salt: string
}

export type Withdraw = {
  v: 1
  kind: 'withdraw'
  issuer: string
  sequence: number
  previous: string | null
  withdrawn: string[]
}

/** What an agent may never do, whatever its delegation says. */
export const NEVER_FOR_AGENTS = [
  'met',
  'withdraw',
  'delegate',
  'discovery',
  'release',
  'pass-on',
  'keylog',
  'checkpoint',
  'policy-rotate',
  'policy-resolve',
  'scope-grant',
  'scope-revoke',
  'scope-head',
] as const

export type Delegate = {
  v: 1
  kind: 'delegate'
  person: string
  agent: string
  /** The kinds of statement that the agent may sign, as `draft` or `idea`. */
  kinds: string[]
  /** The most statements that the agent may sign under this delegation. */
  count: number
  expires: string
}

export type Discovery = {
  v: 1
  kind: 'discovery'
  person: string
  /** The other person on the link. */
  peer: string
  /** Salted hashes of the persons who must never find this person through the link. */
  exclude: string[]
  salt: string
  expires: string
}

export type Signature = { key: string; keylog: string; signature: string }
export type Status = 'valid' | 'invalid' | 'expired' | 'withdrawn' | 'cannot-verify'
export type Check = { status: Status; reason?: string; id?: string }

const FIELDS = { met: 8, withdraw: 6, delegate: 7, discovery: 7 } as const

export function encode(record: Met | Withdraw | Delegate | Discovery): Uint8Array {
  return encodeRecord(record as unknown as Value)
}

function decode<T extends { kind: keyof typeof FIELDS }>(bytes: Uint8Array, kind: T['kind']): T {
  const record = decodeRecord(bytes) as unknown as T & { v: number }
  if (typeof record !== 'object' || record === null || record.v !== 1 || record.kind !== kind)
    throw new Error(`The record is not a ${kind} record.`)
  if (Object.keys(record).length !== FIELDS[kind]) throw new Error(`The ${kind} record has other fields.`)
  return record
}

/** Checks the signature of a human act of `person`: a device key at a head of the log, a touch and a PIN. */
async function human(
  bytes: Uint8Array,
  namespace: string,
  signer: Signature,
  log: LogState | undefined,
): Promise<Check> {
  if (!log) return { status: 'cannot-verify', reason: 'The reader does not have the key log of the signer.' }
  const id = await recordId('stmt1', bytes)
  const device = signerAt(log, signer.keylog, signer.key, id)
  if (device.status !== 'valid') return { status: device.status, reason: device.reason, id }
  // A key file can sign with no person present. When the person has a hardware key, only a hardware key signs.
  // The signer chooses the head, so each later head that still holds the key counts too.
  const key = keyLine(signer.key)
  const hardware = log.entries
    .slice(device.at)
    .some(({ entry }) => entry.devices.includes(key) && headHasHardwareDevice(entry))
  if (!isHardwareSuite(key) && hardware) return { status: 'invalid', reason: 'A human act needs a hardware key.', id }
  const result = await verifySignature(signer.signature, bytes, {
    namespace,
    key: readPublicKey(signer.key).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (result.status === 'unsupported') return { status: 'cannot-verify', reason: result.reason, id }
  return result.status === 'valid' ? { status: 'valid', id } : { status: 'invalid', reason: result.reason, id }
}

function validTime(value: string) {
  return (
    typeof value === 'string' && /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value) && Number.isFinite(Date.parse(value))
  )
}
const validSalt = (s: string) => typeof s === 'string' && /^(?:[0-9a-f]{2}){16,}$/.test(s)
const hashes = (items: string[]) =>
  Array.isArray(items) && items.every((x) => typeof x === 'string' && /^sha256:[0-9a-f]{64}$/.test(x))
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000

/** The salted hash of a record ID, as a withdrawal lists it. */
export async function saltedId(salt: string, id: string): Promise<string> {
  return 'sha256:' + (await hex('SHA-256', new TextEncoder().encode(salt + '\n' + id)))
}

/**
 * Checks a met record that its subject shows. `now` is the clock of the reader. `withdrawn` is the set of
 * salted hashes in the newest withdrawal log of the issuer that the reader has.
 */
export async function verifyMet(
  bytes: Uint8Array,
  signer: Signature,
  options: { issuer: LogState | undefined; now: Date; withdrawn?: ReadonlySet<string> },
): Promise<Check & { met?: Met }> {
  let met: Met
  try {
    met = decode<Met>(bytes, 'met')
    if (!validTime(met.issued) || !validTime(met.expires) || !(Date.parse(met.issued) <= options.now.getTime()))
      throw Error('Check the dates of this meeting.')
    if (typeof met.subject !== 'string' || !met.subject) throw Error('Missing subject.')
    if (met.channel !== 'in-person' && met.channel !== 'online') throw new Error('The channel is not known.')
    if (!(days(met.issued, met.expires) > 0 && days(met.issued, met.expires) <= MAX_DAYS[met.channel]))
      throw new Error(`A ${met.channel} record lives at most ${MAX_DAYS[met.channel]} days.`)
    if (met.issuer === met.subject) throw new Error('A person cannot vouch for themself.')
    if (!validSalt(met.salt)) throw new Error('The salt must be at least 16 random bytes in hex.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if (options.issuer && options.issuer.person !== met.issuer)
    return { status: 'invalid', reason: 'The log is of another person.' }
  const check = await human(bytes, NAMESPACES.met, signer, options.issuer)
  if (check.status !== 'valid') return check
  if (options.withdrawn?.has(await saltedId(met.salt, check.id!))) return { status: 'withdrawn', id: check.id, met }
  if (options.now.getTime() >= Date.parse(met.expires)) return { status: 'expired', id: check.id, met }
  return { status: 'valid', id: check.id, met }
}

/** Checks a withdrawal log entry and gives the salted hashes that it lists. */
export async function verifyWithdraw(
  bytes: Uint8Array,
  signer: Signature,
  issuer: LogState | undefined,
): Promise<Check & { withdrawn?: Set<string> }> {
  let record: Withdraw
  try {
    record = decode<Withdraw>(bytes, 'withdraw')
    if (
      !Number.isSafeInteger(record.sequence) ||
      record.sequence < 0 ||
      (record.sequence === 0
        ? record.previous !== null
        : typeof record.previous !== 'string' || !/^stmt1:[a-f0-9]{64}$/.test(record.previous))
    )
      throw Error('Check the withdrawal sequence and its predecessor.')
    if (!hashes(record.withdrawn)) throw new Error('A withdrawal lists salted hashes only.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if (issuer && issuer.person !== record.issuer) return { status: 'invalid', reason: 'The log is of another person.' }
  const check = await human(bytes, NAMESPACES.withdraw, signer, issuer)
  return check.status === 'valid' ? { ...check, withdrawn: new Set(record.withdrawn) } : check
}

type Work = { bytes: Uint8Array; kind: string; number: number }

/** Both signers and readers bind the work to one numbered place in one human grant. */
export async function delegatedInput(grant: Uint8Array, work: Work) {
  const { kind, number, bytes } = work
  const [delegation, body] = await Promise.all([recordId('stmt1', grant), hex('SHA-256', bytes)])
  return encodeRecord({ v: 1, delegation, kind, number, body: 'sha256:' + body })
}

/**
 * Checks a statement that an agent signed for a person: the delegation is a valid human act of the person, the
 * kind is allowed and is not one that an agent may never sign, and the number of the statement is in the limit.
 */
export async function verifyDelegated(
  statement: Work & { agentSignature: string; namespace: string },
  delegation: { bytes: Uint8Array; signer: Signature },
  // Each reader keeps this map with its local state. Separate readers can detect competing drafts when they compare it.
  options: { person: LogState | undefined; now: Date; accepted: Map<string, string> },
): Promise<Check> {
  const { number, kind, agentSignature, namespace } = statement
  const grant = Uint8Array.from(delegation.bytes)
  const body = Uint8Array.from(statement.bytes)
  let d: Delegate
  try {
    d = decode<Delegate>(grant, 'delegate')
    if (!validTime(d.expires) || !Number.isFinite(options.now.getTime())) throw Error('Invalid delegation date.')
    if (!Array.isArray(d.kinds) || !d.kinds.every((k) => typeof k === 'string' && /^[a-z][a-z0-9-]*$/.test(k)))
      throw Error('Invalid delegation kinds.')
    if (typeof d.agent !== 'string') throw Error('Missing agent key.')
    const agent = keyLine(d.agent)
    if (options.person?.entries.some(({ entry }) => entry.devices.includes(agent)))
      throw Error('Use a separate key for an agent.')
    if (!Number.isSafeInteger(d.count) || d.count < 1) throw new Error('A delegation needs a positive count.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if ((NEVER_FOR_AGENTS as readonly string[]).includes(kind))
    return { status: 'invalid', reason: `An agent can never sign a ${kind} statement.` }
  if (!d.kinds.includes(kind)) return { status: 'invalid', reason: 'The delegation does not allow this kind.' }
  if (d.kinds.some((k) => (NEVER_FOR_AGENTS as readonly string[]).includes(k)))
    return { status: 'invalid', reason: 'The delegation gives a right that an agent can never have.' }
  if (namespace !== 'xpscapes-' + kind + '@1') return { status: 'invalid', reason: 'Wrong purpose for this work.' }
  if (!Number.isSafeInteger(number) || number < 1 || number > d.count)
    return { status: 'invalid', reason: 'The agent signed more than its count.' }
  if (options.person && options.person.person !== d.person)
    return { status: 'invalid', reason: 'The log is of another person.' }
  const given = await human(grant, NAMESPACES.delegate, delegation.signer, options.person)
  if (given.status !== 'valid') return given
  if (options.now.getTime() >= Date.parse(d.expires)) return { status: 'expired', id: given.id }
  // An agent key is a software key: no touch is asked of it.
  const input = await delegatedInput(grant, { kind, number, bytes: body })
  const signed = await verifySignature(agentSignature, input, {
    namespace,
    key: readPublicKey(d.agent).blob,
    application: XPSCAPES_APPLICATION,
    present: false,
  })
  if (signed.status !== 'valid')
    return { status: signed.status === 'unsupported' ? 'cannot-verify' : 'invalid', reason: signed.reason }
  const id = await recordId('stmt1', input)
  const slot = given.id + '/' + number
  const previous = options.accepted.get(slot)
  if (previous !== undefined && previous !== id)
    return { status: 'invalid', reason: 'This number already has a different work.' }
  options.accepted.set(slot, id)
  return { status: 'valid', id }
}

/** Checks a discovery record: a human act of `person` for one peer, not past its date. */
export async function verifyDiscovery(
  bytes: Uint8Array,
  signer: Signature,
  options: { person: LogState | undefined; now: Date },
): Promise<Check & { discovery?: Discovery }> {
  let record: Discovery
  try {
    record = decode<Discovery>(bytes, 'discovery')
    if (!validTime(record.expires) || !Number.isFinite(options.now.getTime())) throw Error('Invalid discovery date.')
    if (!validSalt(record.salt) || !hashes(record.exclude)) throw Error('Check the salt and the excluded IDs.')
    if (typeof record.peer !== 'string' || !record.peer || record.peer === record.person)
      throw Error('Discovery needs a different peer.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if (options.person && options.person.person !== record.person)
    return { status: 'invalid', reason: 'The log is of another person.' }
  const check = await human(bytes, NAMESPACES.discovery, signer, options.person)
  if (check.status !== 'valid') return check
  if (options.now.getTime() >= Date.parse(record.expires)) return { status: 'expired', id: check.id }
  return { status: 'valid', id: check.id, discovery: record }
}

/**
 * Is the link between `a` and `b` a path for discovery, and may `reader` find `b` through `a`? Both people on
 * the link must hold a valid record for each other, the two must have met in person, and `b` must not exclude
 * the reader.
 */
export async function isPath(
  a: string,
  b: string,
  reader: string,
  facts: { consents: readonly Discovery[]; metInPerson: (x: string, y: string) => boolean },
): Promise<boolean> {
  const from = (x: string, y: string) => facts.consents.find((c) => c.person === x && c.peer === y)
  const ab = from(a, b)
  const ba = from(b, a)
  if (!ab || !ba || !facts.metInPerson(a, b)) return false
  return !ba.exclude.includes(await saltedId(ba.salt, reader))
}
