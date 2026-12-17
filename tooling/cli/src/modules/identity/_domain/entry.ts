import { commitment, type Entry } from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'

/**
 * The first entry of a key log. Its hash is the ID of the person.
 *
 * - `devices`: the keys that sign for the person, as `.pub` lines with no comment.
 * - `recovery`: the keys that can change the log later. The entry holds only their hashes. Keep these keys
 *   away from this computer: a thief of a device then cannot change the log.
 * - `suites`: the key types that each release needs one signature of.
 */
export async function inceptionEntry(devices: readonly string[], recovery: readonly string[]): Promise<Entry> {
  if (!devices.length) throw new Failure('An identity needs at least one device key.')
  if (!recovery.length)
    throw new Failure(
      'An identity needs a recovery key. Give the public key of a key that you keep away from this computer.',
    )
  if (new Set(devices).size !== devices.length) throw new Failure('You gave one device key more than once.')
  if (recovery.some((key) => devices.includes(key)))
    throw new Failure('A recovery key cannot be a device key. Use a separate key and keep it in a safe place.')
  const next = [...new Set(await Promise.all(recovery.map((key) => commitment(key))))]
  // One suite for each key type among the devices, in the order of the devices.
  const suites = [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))]
  return {
    v: 1,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [...devices],
    next,
    reveal: null,
    retain: [],
    suites,
  }
}

/**
 * The next entry of a key log: a change of the device keys, made with a recovery key.
 *
 * - `reveal`: the recovery key that makes the change. The entry before holds its hash. It signs this entry.
 * - `devices`: the device keys after the change.
 * - `recovery`: the recovery keys for the change after this one. The entry holds only their hashes.
 * - `retain`: the statements of removed devices that the person keeps. A reader no longer accepts any other
 *   statement of a removed device, so a thief of that device cannot sign in its name with an old date.
 */
export async function rotationEntry(
  before: { id: string; entry: Entry },
  reveal: string,
  devices: readonly string[],
  recovery: readonly string[],
  retain: readonly string[],
): Promise<Entry> {
  if (!devices.length) throw new Failure('An identity needs at least one device key.')
  if (!recovery.length)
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
    v: 1,
    kind: 'rotation',
    seq: before.entry.seq + 1,
    previous: before.id,
    devices: [...devices],
    next: [...new Set(await Promise.all(recovery.map((key) => commitment(key))))],
    reveal,
    retain: [...new Set(retain)].toSorted(),
    suites: [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))],
  }
}
