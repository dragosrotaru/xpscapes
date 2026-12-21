import { headHasHardwareDevice } from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import type { KeyFile } from '../_domain/keys.ts'
import { deviceKeys, type Identity } from '../_repo/home.ts'

/**
 * The key for an act of the person alone: a grant to an agent, a request to a node. A key file can sign with no
 * person present, so an identity that has a hardware key signs these acts only with a hardware key. There is no
 * second choice: when the file of that key is not on this computer, the act is refused.
 */
export function humanKey(identity: Identity): KeyFile {
  const head = identity.state.entries.at(-1)!.entry
  const keys = deviceKeys(identity)
  if (headHasHardwareDevice(head)) {
    const key = keys.find((candidate) => candidate.hardware)
    if (!key)
      throw new Failure(
        'This act needs your hardware key, and this computer does not have its key file. ' +
          'Run xpscapes init --show to see your keys.',
      )
    return key
  }
  const key = keys[0]
  if (!key)
    throw new Failure('This computer has no key file of your identity. Run xpscapes init --show to see your keys.')
  return key
}
