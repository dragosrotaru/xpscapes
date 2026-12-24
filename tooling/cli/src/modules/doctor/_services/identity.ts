import { existsSync } from 'node:fs'
import { isHardwareSuite } from '../../../deps.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { readKeyFile } from '../../identity/_domain/keys.ts'
import { hasIdentity, loadIdentity, type Identity } from '../../identity/_repo/home.ts'
import type { IdentityFacts, KeyFact } from '../_domain/checks.ts'

/** Reads the identity in the private folder and the public part of each key file that it names. */
export async function readIdentityFacts(home: string): Promise<IdentityFacts> {
  if (!hasIdentity(home)) return { state: 'none' }
  let identity: Identity
  try {
    identity = await loadIdentity(home)
  } catch (error) {
    return { state: 'refused', reason: reason(error) }
  }
  const { config, state } = identity
  const head = state.entries.at(-1)!.entry
  const paths: [KeyFact['role'], string | undefined][] = [
    ['primary', config.primaryKeyPath],
    ['backup', config.backupKeyPath],
    ['pq', config.pqKeyPath],
  ]
  const keys: KeyFact[] = []
  for (const [role, path] of paths) {
    if (path === undefined) continue
    keys.push({ role, path, key: readKey(path) })
  }
  // An entry that anchors a record is signed by the recovery key(s) that it reveals: a key file proves no touch.
  const fileApprovals = state.entries.filter(
    (item) => item.entry.anchors !== undefined && (item.entry.reveals ?? []).some((key) => !isHardwareSuite(key)),
  ).length
  return {
    state: 'loaded',
    person: config.person,
    label: config.label,
    entries: state.entries.length,
    recovery: head.next.length,
    devices: [...head.devices],
    keys,
    fileApprovals,
  }
}

function readKey(path: string): KeyFact['key'] {
  if (!existsSync(path + '.pub'))
    return { fault: `There is no public key at ${path}.pub. Put the .pub file of the key back at this place.` }
  try {
    const { line, type, hardware, application } = readKeyFile(path)
    return { value: { line, type, hardware, ...(application === undefined ? {} : { application }) } }
  } catch (error) {
    return { fault: reason(error) }
  }
}
