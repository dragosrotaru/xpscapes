import {
  MAX_REFERENCE,
  REFERENCE_NAME,
  closureVersion,
  encodeReference as sharedEncode,
  parseReference,
  type ClosureVersion,
  type DynamicReference,
  type Reference,
} from '../../../deps.ts'
import { sha256Hex } from '../../shared/_domain/bytes.ts'

/**
 * The record of a borrowed expression: `statements/borrow-<hex>.json` in the receiving Scape. It travels in
 * each later package, so the source keeps its credit.
 *
 * The bytes are compact JSON with the fields in a fixed order and no final newline. `<hex>` is the SHA-256 of
 * these bytes. So the same reference always gives the same file, and a changed file no longer matches its name.
 * The format belongs to the shared reader (`@xpscapes/scape-core/reuse`): this file adds only the synchronous
 * check of the name, so that the tool, the site and the node read one format.
 */

export type { DynamicReference, Reference, StaticReference } from '../../../deps.ts'

/** The largest record file that the reader takes. */
export const MAX_RECORD = MAX_REFERENCE

/** The folder of the records, from the root of the Scape. */
export const RECORD_FOLDER = 'statements'

/** The name of each file that claims to be a record. The reader checks the rest. */
export const RECORD_CANDIDATE = /^borrow-.*\.json$/

/** The exact bytes of a record. The field order is fixed: the reader compares bytes, not values. */
export function encodeReference(reference: Reference): Uint8Array {
  return sharedEncode(reference)
}

/** The file name of a record: `borrow-` and the SHA-256 of its bytes. */
export function recordName(bytes: Uint8Array): string {
  return `borrow-${sha256Hex(bytes)}.json`
}

/**
 * Reads one record file. It refuses a file that is too large, that is not UTF-8 JSON, that has a missing, an
 * extra or a wrong field, that has the fields in another order or another spelling, or whose name is not the
 * hash of its bytes. A closure ID of each version that the shared code knows is valid. Each refusal is a plain
 * `Error` with a short reason.
 */
export function readReference(name: string, bytes: Uint8Array): Reference {
  const match = REFERENCE_NAME.exec(name)
  if (!match) throw Error('The name must be borrow-<64 hex digits>.json.')
  if (bytes.byteLength > MAX_RECORD) throw Error('The record is larger than 16 KiB.')
  if (sha256Hex(bytes) !== match[1]) throw Error('The name is not the SHA-256 of the bytes.')
  return parseReference(bytes)
}

/**
 * True when a closure ID names the part with these IDs. The ID is compared with the ID of the same version: a
 * record of one version and a part that the tool calculates in another version still match. An ID of a version
 * that the shared code does not know is refused.
 */
export function sameClosure(id: string, ids: Readonly<Record<ClosureVersion, string>>): boolean {
  const version = closureVersion(id)
  if (version === undefined) throw Error('The part ID has a version that this tool does not know.')
  return ids[version] === id
}

/** The lines that show a reference to a person. */
export function describeReference(reference: Reference): string[] {
  const lines = [
    `Entry     ${reference.entry} (${reference.mode})`,
    `Manifest  ${reference.manifest}`,
    `Closure   ${reference.closure}`,
  ]
  if (reference.mode === '@dynamic')
    lines.push(
      `Project   ${reference.project}`,
      `Branch    ${reference.branch}`,
      `Release   ${reference.release}`,
      `Sequence  ${reference.sequence}`,
    )
  return lines
}

/**
 * The record with the highest sequence of the same project and branch. With `entry`, only a record of that entry
 * counts: the shared reader then accepts only the same release or its direct successor.
 */
export function latestDynamic(
  references: readonly Reference[],
  project: string,
  branch: string,
  entry?: string,
): DynamicReference | undefined {
  let latest: DynamicReference | undefined
  for (const item of references) {
    if (item.mode !== '@dynamic' || item.project !== project || item.branch !== branch) continue
    if (entry !== undefined && item.entry !== entry) continue
    if (!latest || item.sequence > latest.sequence) latest = item
  }
  return latest
}
