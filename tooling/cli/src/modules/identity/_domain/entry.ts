import {
  compareUtf8,
  MAX_ANCHORS,
  MAX_ENTRY_GUARDIANS,
  GUARDIAN_CONSENT_WARNING,
  commitment,
  suiteInfo,
  type Anchor,
  type Entry,
  type Guardians,
} from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { PERSON } from '../../shared/_domain/shape.ts'

/**
 * Validates and canonicalizes a social guardian set (`2 <= threshold <= members.length <= MAX_ENTRY_GUARDIANS`,
 * strictly ascending unique `keylog1:` IDs, no self-guardian).
 */
export function parseGuardianSet(members: readonly string[], threshold: number, selfPerson?: string): Guardians {
  if (members.length < 2)
    throw new Failure('A guardian set needs at least 2 guardians. Give --guardian <keylog1:...> at least twice.')
  if (members.length > MAX_ENTRY_GUARDIANS)
    throw new Failure(`A guardian set can hold at most ${MAX_ENTRY_GUARDIANS} guardians.`)
  for (const id of members) {
    if (!PERSON.test(id)) throw new Failure(`A guardian must be a person ID (keylog1: and 64 hex digits), not ${id}.`)
    if (selfPerson !== undefined && id === selfPerson) throw new Failure('You cannot name yourself as a guardian.')
  }
  if (new Set(members).size !== members.length) throw new Failure('You gave one guardian more than once.')
  if (!Number.isSafeInteger(threshold) || threshold < 2 || threshold > members.length)
    throw new Failure(
      `The guardian threshold must be a whole number from 2 to ${members.length} (the number of guardians).`,
    )
  return {
    threshold,
    members: [...members].toSorted(compareUtf8),
  }
}

/**
 * The first entry of a key log. Its hash is the ID of the person.
 *
 * - `devices`: the keys that sign for the person, as `.pub` lines with no comment.
 * - `recovery`: the keys that can change the log later. The entry holds only their hashes. Keep these keys
 *   away from this computer: a thief of a device then cannot change the log. May be empty only when `guardians` is set.
 * - `suites`: the key types that each release needs one signature of.
 */
export async function inceptionEntry(
  devices: readonly string[],
  recovery: readonly string[],
  options?: { guardians?: Guardians },
): Promise<Entry> {
  const guardians = options?.guardians
  if (!devices.length) throw new Failure('An identity needs at least one device key.')
  if (!recovery.length && guardians === undefined)
    throw new Failure(
      'An identity needs a recovery key. Give the public key of a key that you keep away from this computer.',
    )
  if (new Set(devices).size !== devices.length) throw new Failure('You gave one device key more than once.')
  if (recovery.some((key) => devices.includes(key)))
    throw new Failure('A recovery key cannot be a device key. Use a separate key and keep it in a safe place.')
  const next = [...new Set(await Promise.all(recovery.map((key) => commitment(key))))].toSorted(compareUtf8)
  // One suite for each key type among the devices, sorted by UTF-8 bytes.
  const suites = [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))].toSorted(compareUtf8)
  return {
    v: 2,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [...devices].toSorted(compareUtf8),
    next,
    retain: [],
    suites,
    ...(guardians !== undefined
      ? { guardians: { threshold: guardians.threshold, members: [...guardians.members].toSorted(compareUtf8) } }
      : {}),
  }
}

/** A device change or an approval must not quietly change who can recover the account.
 * Only the current policy carries over unless the caller explicitly changes or clears guardians.
 * An earlier guardian signature approves one entry only.
 */
function recoveryRules(
  before: Entry,
  reveal: string,
  replacements?: readonly string[],
  guardiansOverride?: Guardians | null,
): Pick<Entry, 'guardians' | 'nextRequiredSuites'> {
  if ((before.nextThreshold ?? 1) > 1 || (before.nextRequiredSuites?.length ?? 0) > 1)
    throw new Failure(
      'This change needs more than one recovery key. This command can sign with only one. Nothing was signed.',
    )
  const rules: Pick<Entry, 'guardians' | 'nextRequiredSuites'> = {}
  if (guardiansOverride === undefined) {
    if (before.guardians) {
      const { threshold, members } = before.guardians
      rules.guardians = { threshold, members: [...members] }
    }
  } else if (guardiansOverride !== null) {
    rules.guardians = {
      threshold: guardiansOverride.threshold,
      members: [...guardiansOverride.members].toSorted(compareUtf8),
    }
  }
  if (before.nextRequiredSuites) {
    for (const suite of before.nextRequiredSuites) {
      if (suiteInfo(reveal)?.id !== suite)
        throw new Failure(`Use a signing key from the required recovery suite ${suite}. Nothing was signed.`)
      if (replacements && !replacements.some((key) => suiteInfo(key)?.id === suite))
        throw new Failure(`Give a new key from the required recovery suite ${suite}. Nothing was signed.`)
    }
    rules.nextRequiredSuites = [...before.nextRequiredSuites]
  }
  return rules
}

export function guardianNotice(guardians: NonNullable<Entry['guardians']>, changed = false): string {
  const prefix = changed
    ? `Guardian recovery is set to ${guardians.threshold} of ${guardians.members.length} guardians.`
    : `The guardian list stays the same. Recovery still needs ${guardians.threshold} of ${guardians.members.length} guardians.`
  return `${prefix} ${GUARDIAN_CONSENT_WARNING}`
}

/**
 * The next entry of a key log: a change of the device keys, made with a recovery key.
 *
 * - `reveal`: the recovery key that makes the change. The entry before holds its hash. It signs this entry.
 * - `devices`: the device keys after the change.
 * - `recovery`: the recovery keys for the change after this one. The entry holds only their hashes.
 *   May be empty only when the resulting entry has `guardians` configured.
 * - `retain`: the statements of removed devices that the person keeps. A reader no longer accepts any other
 *   statement of a removed device, so a thief of that device cannot sign in its name with an old date.
 */
export async function rotationEntry(
  before: { id: string; entry: Entry },
  reveal: string,
  devices: readonly string[],
  recovery: readonly string[],
  retain: readonly string[],
  options?: { guardians?: Guardians | null },
): Promise<Entry> {
  const rules = recoveryRules(before.entry, reveal, recovery, options?.guardians)
  if (!devices.length) throw new Failure('An identity needs at least one device key.')
  if (!recovery.length && rules.guardians === undefined)
    throw new Failure(
      'An identity needs a recovery key for the next change. Give the public key of a key that you keep away from this computer.',
    )
  if (new Set(devices).size !== devices.length) throw new Failure('You gave one device key more than once.')
  if (!before.entry.next.includes(await commitment(reveal)))
    throw new Failure(
      'This key is not a recovery key of your identity. Only a key that the last entry of your key log named can change the log.',
    )
  if (before.entry.devices.includes(reveal) || devices.includes(reveal))
    throw new Failure('A recovery key cannot be a device key. Use a separate key for each purpose.')
  if (recovery.some((key) => devices.includes(key)))
    throw new Failure('A recovery key cannot be a device key. Use a separate key and keep it in a safe place.')
  return {
    v: 2,
    kind: 'rotation',
    seq: before.entry.seq + 1,
    previous: before.id,
    devices: [...devices].toSorted(compareUtf8),
    next: [...new Set(await Promise.all(recovery.map((key) => commitment(key))))].toSorted(compareUtf8),
    retain: [...new Set(retain)].toSorted(compareUtf8),
    suites: [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))].toSorted(compareUtf8),
    reveals: [reveal],
    ...rules,
  }
}

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const SLOT = /^slot1:[0-9a-f]{64}$/

/**
 * The next entry of a key log that only approves records: it anchors their IDs and slots
 * (docs/packages/protocol/policy-change.md, 'The anchor in a key log entry'), with the rotation
 * key that the entry before committed to. The devices and the suites stay as they are, and no statement is kept.
 *
 * - `reveal`: the recovery key that signs this entry. The entry before holds its hash.
 * - `anchors`: 1 to 64 items `{ id, slot }`, each ID once. The entry holds them sorted by ID.
 * - `recovery`: the public keys of new recovery keys. Without them the entry commits the same recovery keys again
 *   (the `next` of the entry before): the key that signs now is then known, and the log no longer hides it.
 */
export async function anchorEntry(
  before: { id: string; entry: Entry },
  reveal: string,
  anchors: readonly Anchor[],
  recovery?: readonly string[],
): Promise<Entry> {
  if (!anchors.length || anchors.length > MAX_ANCHORS)
    throw new Failure(`One entry approves 1 to ${MAX_ANCHORS} records.`)
  for (const item of anchors)
    if (!STATEMENT.test(item.id) || !SLOT.test(item.slot))
      throw new Failure('An approval needs a record ID and a slot.')
  if (new Set(anchors.map((item) => item.id)).size !== anchors.length)
    throw new Failure('You gave one record more than once.')
  if (!before.entry.next.includes(await commitment(reveal)))
    throw new Failure(
      'This key is not a recovery key of your identity. Only a key that the last entry of your key log named can change the log.',
    )
  if (before.entry.devices.includes(reveal))
    throw new Failure('A recovery key cannot be a device key. Use a separate key for each purpose.')
  if (recovery !== undefined) {
    if (!recovery.length) throw new Failure('Give at least one new recovery key, or none to keep the one you have.')
    if (recovery.some((key) => before.entry.devices.includes(key)))
      throw new Failure('A recovery key cannot be a device key. Use a separate key and keep it in a safe place.')
  }
  return {
    v: 2,
    kind: 'rotation',
    seq: before.entry.seq + 1,
    previous: before.id,
    devices: [...before.entry.devices].toSorted(compareUtf8),
    next: (recovery === undefined
      ? [...before.entry.next]
      : [...new Set(await Promise.all(recovery.map((key) => commitment(key))))]
    ).toSorted(compareUtf8),
    retain: [],
    suites: [...before.entry.suites].toSorted(compareUtf8),
    reveals: [reveal],
    ...recoveryRules(before.entry, reveal, recovery),
    anchors: anchors.map(({ id, slot }) => ({ id, slot })).toSorted((a, b) => compareUtf8(a.id, b.id)),
  }
}
