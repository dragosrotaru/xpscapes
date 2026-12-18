import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_PROOF } from '@xpscapes/scape-core/proof'
import { writePrivateBytesAtomic } from '../../../lib/store.ts'
import { VaultHttpError } from '../../../lib/security.ts'

type Change = { path: string; digest: string; slot: number | null }
export const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Match the CLI's scope. Logs can outlive a checkpoint, so listing checkpoints misses branches. */
export function logFiles(home: string) {
  const root = join(home, 'releases')
  const files: string[] = []
  if (!lstatSync(root, { throwIfNoEntry: false })) return files
  if (!lstatSync(root).isDirectory()) throw new VaultHttpError(409, 'Check the local releases folder.')
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const dir = join(root, project.name)
    for (const branch of readdirSync(dir, { withFileTypes: true })) {
      if (!branch.isDirectory()) continue
      const path = join(dir, branch.name, 'logs.json')
      if (lstatSync(path, { throwIfNoEntry: false })) files.push(path)
      if (files.length > 4096) throw new VaultHttpError(409, 'This operation can check at most 4,096 branch histories.')
    }
  }
  return files.toSorted()
}

function read(path: string) {
  const info = lstatSync(path)
  if (!info.isFile() || info.size > MAX_PROOF)
    throw new VaultHttpError(409, 'A saved key history is damaged or too large.')
  return readFileSync(path)
}

export function snapshot(path: string) {
  const bytes = read(path)
  const raw = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  return { raw, digest: digest(bytes) }
}

export function revised(raw: Record<string, unknown>, slot: number | null, update: Record<string, unknown>) {
  if (slot === null) Object.assign(raw, update)
  else (raw.logs as unknown[])[slot] = update.log
  const bytes = Buffer.from(JSON.stringify(raw) + '\n')
  if (bytes.length > MAX_PROOF) throw new VaultHttpError(409, 'A revised key history would exceed 2 MiB.')
  return bytes
}

/** Preflight ran on all files. Keep private copies and restore completed writes on an I/O error. */
export function applyChanges(changes: Change[], update: Record<string, unknown>) {
  const suffix = '.before-replacement-' + randomUUID() + '.json'
  const done: { path: string; after: string }[] = []
  try {
    for (const change of changes) {
      const before = read(change.path)
      if (digest(before) !== change.digest)
        throw new VaultHttpError(409, 'Your records changed. Start the review again.')
      const bytes = revised(JSON.parse(before.toString('utf8')), change.slot, update)
      writePrivateBytesAtomic(change.path + suffix, before)
      writePrivateBytesAtomic(change.path, bytes)
      done.push({ path: change.path, after: digest(bytes) })
    }
  } catch (error) {
    let restored = true
    for (const { path, after } of done.toReversed()) {
      try {
        if (digest(read(path)) === after) writePrivateBytesAtomic(path, read(path + suffix))
        else restored = false
      } catch {
        restored = false
      }
    }
    if (!restored)
      throw new VaultHttpError(
        409,
        'A write failed. Check the old copies beside the contact and branch files before continuing.',
      )
    throw error
  }
}
