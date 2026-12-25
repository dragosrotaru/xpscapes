import { join } from 'node:path'
import { MAX_LOG_ENTRIES, compareLogs, type LogState } from '@xpscapes/protocol/keylog'
import { MAX_TRUST_LOGS } from '@xpscapes/scape-core/proof'
import { VaultHttpError } from '../../../lib/security.ts'
import { encodeB64 } from '../../../lib/store.ts'
import { decodeWireLog } from '../../identity/_domain/identity.ts'
import { vaultLogReader } from '../../identity/_repo/local-guardians.ts'
import { IdentityRepo } from '../../identity/_repo/identity-repo.ts'
import { applyChanges, digest, logFiles, revised, snapshot } from '../_repo/contact-history.ts'

async function checked(raw: unknown, verify: ReturnType<typeof vaultLogReader>) {
  if (
    !Array.isArray(raw) ||
    !raw.length ||
    raw.length > MAX_LOG_ENTRIES ||
    !raw.every(
      (entry) =>
        entry &&
        typeof entry.bytes === 'string' &&
        Array.isArray(entry.signatures) &&
        entry.signatures.every((s: unknown) => typeof s === 'string') &&
        Object.keys(entry).length === 2,
    )
  )
    throw new VaultHttpError(409, 'The key history has an invalid format.')
  const log = decodeWireLog(raw)
  const result = await verify(log)
  if (result.status !== 'valid' || log.some((entry, i) => encodeB64(entry.bytes) !== raw[i].bytes))
    throw new VaultHttpError(409, 'The signatures on a key history could not be verified.')
  return result.state
}

function difference(old: LogState, next: LogState) {
  let at = 0
  while (at < old.entries.length && old.entries[at]?.id === next.entries[at]?.id) at++
  function copy(log: LogState) {
    return { head: log.head, count: log.entries.length, entries: log.entries.slice(at).map((entry) => entry.id) }
  }
  return { at, old: copy(old), next: copy(next) }
}

async function replace(home: string, input: Record<string, unknown>) {
  const { person, log, confirm, review, head } = input
  if (typeof person !== 'string' || !/^keylog1:[0-9a-f]{64}$/.test(person))
    throw new VaultHttpError(400, 'Select an existing contact.')
  const preview = confirm === undefined && review === undefined && head === undefined
  if (!preview && (confirm !== true || typeof review !== 'string' || typeof head !== 'string'))
    throw new VaultHttpError(400, 'Review the two copies and enter the full confirmed head.')
  const verify = vaultLogReader(home)
  const next = await checked(log, verify)
  if (next.person !== person) throw new VaultHttpError(409, 'The file belongs to a different person.')
  if (!preview && head !== next.head)
    throw new VaultHttpError(409, 'The full head you confirmed differs from the new copy. Check with the person again.')
  const identity = new IdentityRepo(home)
  const mine = identity.readKeylog()
  if (identity.readConfig().person === person || (mine && (await checked(mine, verify)).person === person))
    throw new VaultHttpError(409, 'You cannot replace your own key history here.')
  const hex = person.slice(8)
  const path = join(home, 'contacts', hex + '.json')
  const contact = snapshot(path)
  const old = await checked(contact.raw.log, verify)
  if (
    old.person !== person ||
    contact.raw.person !== person ||
    contact.raw.personHex !== hex ||
    typeof contact.raw.displayName !== 'string' ||
    !contact.raw.displayName.trim()
  )
    throw new VaultHttpError(409, 'Check the saved contact before continuing.')
  const relation = compareLogs(next, old)
  if (relation !== 'behind' && relation !== 'conflict')
    throw new VaultHttpError(409, 'The histories agree. Use Refresh Key Log to check for newer entries.')
  const { seq, devices, suites } = next.entries.at(-1)!.entry
  const update = { log, head: next.head, seq, devices, suites }
  revised(contact.raw, null, update)
  const changes: { path: string; digest: string; slot: number | null }[] = []
  const files = logFiles(home)
  const snapshots = new Map<string, string>()
  for (const file of files) {
    const saved = snapshot(file)
    snapshots.set(file, saved.digest)
    const logs = saved.raw.logs
    if (Object.keys(saved.raw).length !== 1 || !Array.isArray(logs) || logs.length > MAX_TRUST_LOGS)
      throw new VaultHttpError(409, 'A saved branch history has an invalid format.')
    const owners = new Set<string>()
    let slot = -1
    for (const [i, copy] of logs.entries()) {
      const state = await checked(copy, verify)
      if (owners.has(state.person)) throw new VaultHttpError(409, 'One branch holds two histories for the same person.')
      owners.add(state.person)
      if (state.person === person && state.head !== next.head) slot = i
    }
    if (slot < 0) continue
    revised(saved.raw, slot, update)
    changes.push({ path: file, slot, digest: saved.digest })
  }
  const branches = changes.length
  changes.push({ path, digest: contact.digest, slot: null })
  const expected = digest(Buffer.from(JSON.stringify([changes, next.head, person])))
  const result = { ...difference(old, next), branches, person, review: expected }
  if (preview) return { ...result, applied: false }
  if (
    expected !== review ||
    JSON.stringify(logFiles(home)) !== JSON.stringify(files) ||
    files.some((file) => snapshot(file).digest !== snapshots.get(file)) ||
    identity.readConfig().person === person ||
    JSON.stringify(identity.readKeylog()) !== JSON.stringify(mine)
  )
    throw new VaultHttpError(409, 'Your records changed. Start the review again.')
  applyChanges(changes, update)
  return { ...result, applied: true }
}

/** A locally selected signed key log only. The file cannot replace any contact metadata or encryption keys. */
export async function replaceContactLog(home: string, input: Record<string, unknown>) {
  try {
    return await replace(home, input)
  } catch (error) {
    if (error instanceof VaultHttpError) throw error
    throw new VaultHttpError(
      409,
      'Could not check all saved contacts and branch files. Review the copies before continuing.',
    )
  }
}
