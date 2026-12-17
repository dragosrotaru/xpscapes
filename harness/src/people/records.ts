import { signerAt, type LogState } from '../trust/keylog.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from '../trust/record.ts'
import { readPublicKey, verifySignature } from '../trust/sshsig.ts'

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
export const NEVER_FOR_AGENTS = ['met', 'withdraw', 'delegate', 'discovery', 'release', 'pass-on', 'keylog'] as const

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
  const result = await verifySignature(signer.signature, bytes, {
    namespace,
    key: readPublicKey(signer.key).blob,
    present: true,
    verified: true,
  })
  if (result.status === 'unsupported') return { status: 'cannot-verify', reason: result.reason, id }
  return result.status === 'valid' ? { status: 'valid', id } : { status: 'invalid', reason: result.reason, id }
}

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
    if (met.channel !== 'in-person' && met.channel !== 'online') throw new Error('The channel is not known.')
    if (!(days(met.issued, met.expires) > 0 && days(met.issued, met.expires) <= MAX_DAYS[met.channel]))
      throw new Error(`A ${met.channel} record lives at most ${MAX_DAYS[met.channel]} days.`)
    if (met.issuer === met.subject) throw new Error('A person cannot vouch for themself.')
    if (!/^[0-9a-f]{32,}$/.test(met.salt)) throw new Error('The salt must be at least 16 random bytes in hex.')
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
    if (!record.withdrawn.every((h) => /^sha256:[0-9a-f]{64}$/.test(h)))
      throw new Error('A withdrawal lists salted hashes only.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if (issuer && issuer.person !== record.issuer) return { status: 'invalid', reason: 'The log is of another person.' }
  const check = await human(bytes, NAMESPACES.withdraw, signer, issuer)
  return check.status === 'valid' ? { ...check, withdrawn: new Set(record.withdrawn) } : check
}

/**
 * Checks a statement that an agent signed for a person: the delegation is a valid human act of the person, the
 * kind is allowed and is not one that an agent may never sign, and the number of the statement is in the limit.
 */
export async function verifyDelegated(
  statement: { bytes: Uint8Array; kind: string; number: number; agentSignature: string; namespace: string },
  delegation: { bytes: Uint8Array; signer: Signature },
  options: { person: LogState | undefined; now: Date },
): Promise<Check> {
  let d: Delegate
  try {
    d = decode<Delegate>(delegation.bytes, 'delegate')
    if (!Number.isSafeInteger(d.count) || d.count < 1) throw new Error('A delegation needs a positive count.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
  if ((NEVER_FOR_AGENTS as readonly string[]).includes(statement.kind))
    return { status: 'invalid', reason: `An agent can never sign a ${statement.kind} statement.` }
  if (!d.kinds.includes(statement.kind))
    return { status: 'invalid', reason: 'The delegation does not allow this kind.' }
  if (d.kinds.some((k) => (NEVER_FOR_AGENTS as readonly string[]).includes(k)))
    return { status: 'invalid', reason: 'The delegation gives a right that an agent can never have.' }
  if (!(statement.number >= 1 && statement.number <= d.count))
    return { status: 'invalid', reason: 'The agent signed more than its count.' }
  if (options.person && options.person.person !== d.person)
    return { status: 'invalid', reason: 'The log is of another person.' }
  const given = await human(delegation.bytes, NAMESPACES.delegate, delegation.signer, options.person)
  if (given.status !== 'valid') return given
  if (options.now.getTime() >= Date.parse(d.expires)) return { status: 'expired', id: given.id }
  // An agent key is a software key: no touch is asked of it.
  const signed = await verifySignature(statement.agentSignature, statement.bytes, {
    namespace: statement.namespace,
    key: readPublicKey(d.agent).blob,
    present: false,
  })
  if (signed.status !== 'valid')
    return { status: signed.status === 'unsupported' ? 'cannot-verify' : 'invalid', reason: signed.reason }
  return { status: 'valid', id: await recordId('stmt1', statement.bytes) }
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
