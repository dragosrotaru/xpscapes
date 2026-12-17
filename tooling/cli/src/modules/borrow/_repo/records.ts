import { lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { contentPath } from '../../../deps.ts'
import { sameBytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { readLimited, writeNew } from '../../shared/_services/files.ts'
import {
  MAX_RECORD,
  RECORD_CANDIDATE,
  RECORD_FOLDER,
  encodeReference,
  readReference,
  recordName,
  type Reference,
} from '../_domain/reference.ts'

/** The borrow records in `statements/` of a Scape folder. */

export type Listed = { file: string; reference: Reference }
export type Fault = { file: string; reason: string }

/** The folder of the records. A link in its place is refused: the tool never follows a link out of the Scape. */
function recordFolder(root: string): string | undefined {
  const folder = contentPath(root, RECORD_FOLDER)
  if (folder === undefined) throw new Failure(`${join(root, RECORD_FOLDER)} is a link. Replace it with a plain folder.`)
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isDirectory()) throw new Failure(`${folder} is not a folder. Move the file away.`)
  return folder
}

/** Reads each `statements/borrow-*.json`. A file that does not pass the strict reader is a fault. */
export function listRecords(root: string): { records: Listed[]; faults: Fault[] } {
  const records: Listed[] = []
  const faults: Fault[] = []
  const folder = recordFolder(root)
  if (folder === undefined) return { records, faults }
  const names = readdirSync(folder)
    .filter((name) => RECORD_CANDIDATE.test(name))
    .toSorted()
  for (const name of names) {
    const file = `${RECORD_FOLDER}/${name}`
    try {
      const bytes = readLimited(join(folder, name), MAX_RECORD, 'borrow record')
      records.push({ file, reference: readReference(name, bytes) })
    } catch (error) {
      faults.push({ file, reason: reason(error) })
    }
  }
  return { records, faults }
}

/** The path of the record of a reference, from the root of the Scape, and its exact bytes. */
export function recordFile(reference: Reference): { file: string; bytes: Uint8Array } {
  const bytes = encodeReference(reference)
  return { file: `${RECORD_FOLDER}/${recordName(bytes)}`, bytes }
}

/** Writes the record of a reference. The same record twice is no fault: the name is the hash of the bytes. */
export function writeRecord(root: string, reference: Reference): { file: string; state: 'written' | 'unchanged' } {
  const { file, bytes } = recordFile(reference)
  recordFolder(root)
  const target = contentPath(root, file)
  if (target === undefined) throw new Failure(`${file} is a link. Remove the link and run the command again.`)
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (stat) {
    if (stat.isFile() && sameBytes(readLimited(target, MAX_RECORD, 'borrow record'), bytes))
      return { file, state: 'unchanged' }
    throw new Failure(`${target} holds something else. Move it away and run the command again.`)
  }
  mkdirSync(join(root, RECORD_FOLDER), { recursive: true })
  writeNew(target, bytes, 0o644)
  return { file, state: 'written' }
}
