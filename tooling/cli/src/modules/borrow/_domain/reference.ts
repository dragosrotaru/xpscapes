import { NAME } from '../../../deps.ts'
import { sameBytes, sha256Hex, text, utf8 } from '../../shared/_domain/bytes.ts'
import { hasControl } from '../../shared/_domain/plain.ts'
import { CLOSURE, MANIFEST, STATEMENT, matching, record, string, whole } from '../../shared/_domain/shape.ts'

/**
 * The record of a borrowed expression: `statements/borrow-<hex>.json` in the receiving Scape. It travels in
 * each later package, so the source keeps its credit.
 *
 * The bytes are compact JSON with the fields in a fixed order and no final newline. `<hex>` is the SHA-256 of
 * these bytes. So the same reference always gives the same file, and a changed file no longer matches its name.
 */

type Selection = { entry: string; manifest: string; closure: string }

/** An exact package that the person pinned. */
export type StaticReference = Selection & { mode: '@static' }

/** A release that the owners signed. A later release of the same branch can replace it. */
export type DynamicReference = Selection & {
  mode: '@dynamic'
  project: string
  branch: string
  release: string
  sequence: number
}

export type Reference = StaticReference | DynamicReference

/** The largest record file that the reader takes. */
export const MAX_RECORD = 16 * 1024

/** The folder of the records, from the root of the Scape. */
export const RECORD_FOLDER = 'statements'

/** The name of each file that claims to be a record. The reader checks the rest. */
export const RECORD_CANDIDATE = /^borrow-.*\.json$/

const RECORD_NAME = /^borrow-([0-9a-f]{64})\.json$/

/** The exact bytes of a record. The field order is fixed: the reader compares bytes, not values. */
export function encodeReference(reference: Reference): Uint8Array {
  const base = {
    borrowed: true,
    mode: reference.mode,
    entry: reference.entry,
    manifest: reference.manifest,
    closure: reference.closure,
  }
  const value =
    reference.mode === '@dynamic'
      ? {
          ...base,
          project: reference.project,
          branch: reference.branch,
          release: reference.release,
          sequence: reference.sequence,
        }
      : base
  return utf8(JSON.stringify(value))
}

/** The file name of a record: `borrow-` and the SHA-256 of its bytes. */
export function recordName(bytes: Uint8Array): string {
  return `borrow-${sha256Hex(bytes)}.json`
}

/** A name of a project or a branch. The list prints it, so a control character is refused. */
function label(input: unknown, name: string): string {
  const value = string(input, name, 512)
  if (hasControl(value)) throw Error(`The field ${name} holds a control character.`)
  return value
}

/** The fields of a record, with each value checked. */
function fields(input: unknown): Reference {
  const head = record(
    input,
    ['borrowed', 'mode', 'entry', 'manifest', 'closure'],
    ['project', 'branch', 'release', 'sequence'],
  )
  if (head.borrowed !== true) throw Error('The field borrowed must be true.')
  const selection = {
    entry: matching(head.entry, 'entry', NAME),
    manifest: matching(head.manifest, 'manifest', MANIFEST),
    closure: matching(head.closure, 'closure', CLOSURE),
  }
  if (head.mode === '@static') {
    record(input, ['borrowed', 'mode', 'entry', 'manifest', 'closure'])
    return { mode: '@static', ...selection }
  }
  if (head.mode !== '@dynamic') throw Error('The field mode must be @static or @dynamic.')
  const r = record(input, [
    'borrowed',
    'mode',
    'entry',
    'manifest',
    'closure',
    'project',
    'branch',
    'release',
    'sequence',
  ])
  return {
    mode: '@dynamic',
    ...selection,
    project: label(r.project, 'project'),
    branch: label(r.branch, 'branch'),
    release: matching(r.release, 'release', STATEMENT),
    sequence: whole(r.sequence, 'sequence', 0),
  }
}

/**
 * Reads one record file. It refuses a file that is too large, that is not UTF-8 JSON, that has a missing, an
 * extra or a wrong field, that has the fields in another order or another spelling, or whose name is not the
 * hash of its bytes. Each refusal is a plain `Error` with a short reason.
 */
export function readReference(name: string, bytes: Uint8Array): Reference {
  const match = RECORD_NAME.exec(name)
  if (!match) throw Error('The name must be borrow-<64 hex digits>.json.')
  if (bytes.byteLength > MAX_RECORD) throw Error('The record is larger than 16 KiB.')
  if (sha256Hex(bytes) !== match[1]) throw Error('The name is not the SHA-256 of the bytes.')
  let value: unknown
  try {
    value = JSON.parse(text(bytes))
  } catch {
    // Show no part of a bad file in a message.
    throw Error('The record is not UTF-8 JSON.')
  }
  const reference = fields(value)
  if (!sameBytes(encodeReference(reference), bytes))
    throw Error('The record is not in its exact form: compact JSON, fields in the fixed order, no final newline.')
  return reference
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
