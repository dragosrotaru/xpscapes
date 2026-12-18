import { NAME } from '../../scape/_domain/media.ts'

/** The three words of playback that the TV and the phone follow. They are files, not records of the history. */
export const SESSION_NAMES = ['scene', 'look/palette', 'look/change'] as const
export type SessionName = (typeof SESSION_NAMES)[number]
export function isSessionName(name: unknown): name is SessionName {
  return typeof name === 'string' && (SESSION_NAMES as readonly string[]).includes(name)
}

/** A label that a writer gives for itself. A hint: each program can give each label. */
export const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._@:+-]{0,63}$/
/** null for undefined, null and ''. Throws Error('bad label') for each other value that is not a label. */
export function readLabel(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'string' && LABEL.test(value)) return value
  throw new Error('bad label')
}

export type Via = 'live' | 'tool' | 'file'
export type Writer = { via: Via; by: string | null }

export type EditRecord = {
  v: 1
  /** 1, 2, 3 … in the order of the log. */
  n: number
  /** ISO 8601, UTC, with milliseconds: 2026-12-18T01:30:00.000Z */
  time: string
  kind: 'entry' | 'media' | 'release'
  /** The entry or the media name. For a release: the release ID. */
  name: string
  /** `sha256:<64 hex>` of the trimmed text before and after. null: there was no file. null for media, release. */
  before: string | null
  after: string | null
  via: Via
  by: string | null
  /** The record that this edit takes back. */
  undoes?: number
  /** Entry only: the text after. Absent when `after` is null. */
  text?: string
  /** Entry only: the text before, when no earlier record of the log holds it. */
  base?: string
  /** Media only: the size of the file in bytes, null when the file is gone. */
  size?: number | null
  /** Release only: the manifest digest of the package, `sha256:<64 hex>`. */
  manifest?: string
}

/** The longest line that a reader takes: 1 MiB. A longer line is skipped. */
export const MAX_LINE = 1024 * 1024
/** The longest text of an entry, in UTF-16 code units, after trim. */
export const MAX_TEXT = 64 * 1024

const KEYS = [
  'v',
  'n',
  'time',
  'kind',
  'name',
  'before',
  'after',
  'via',
  'by',
  'undoes',
  'text',
  'base',
  'size',
  'manifest',
] as const
const COMMON = ['v', 'n', 'time', 'kind', 'name', 'before', 'after', 'via', 'by']
const KIND_KEYS: Record<string, readonly string[]> = {
  entry: [...COMMON, 'undoes', 'text', 'base'],
  media: [...COMMON, 'size'],
  release: [...COMMON, 'manifest'],
}
const VIAS: readonly string[] = ['live', 'tool', 'file']
const HASH = /^sha256:[0-9a-f]{64}$/
const RELEASE_ID = /^stmt1:[0-9a-f]{64}$/
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

/**
 * A text that a record can hold: trimmed, at most 64 KiB, well-formed UTF-16. The empty text is one: it is the
 * text of an entry file that holds only white space, which the player can write.
 */
export function isRecordText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT && value.trim() === value && value.isWellFormed()
}

function isHash(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && HASH.test(value))
}

function ordered(record: Record<string, unknown>): EditRecord {
  const out: Record<string, unknown> = {}
  for (const key of KEYS) if (record[key] !== undefined) out[key] = record[key]
  return out as EditRecord
}

function valid(value: unknown): value is EditRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const allowed = typeof record.kind === 'string' && Object.hasOwn(KIND_KEYS, record.kind) && KIND_KEYS[record.kind]
  if (!allowed) return false
  for (const key of Object.keys(record)) if (!allowed.includes(key)) return false
  for (const key of COMMON) if (!Object.hasOwn(record, key)) return false
  const { n, before, after, by } = record
  if (record.v !== 1) return false
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) return false
  if (typeof record.time !== 'string' || !TIME.test(record.time)) return false
  if (typeof record.via !== 'string' || !VIAS.includes(record.via)) return false
  if (by !== null && (typeof by !== 'string' || !LABEL.test(by))) return false
  if (!isHash(before) || !isHash(after)) return false
  if (typeof record.name !== 'string') return false
  if (record.kind === 'release') {
    return (
      RELEASE_ID.test(record.name) &&
      before === null &&
      after === null &&
      typeof record.manifest === 'string' &&
      HASH.test(record.manifest)
    )
  }
  if (!NAME.test(record.name)) return false
  if (record.kind === 'media') {
    const size = record.size
    return (
      before === null &&
      after === null &&
      Object.hasOwn(record, 'size') &&
      (size === null || (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0))
    )
  }
  // An entry.
  if (before === after) return false
  if (Object.hasOwn(record, 'undoes')) {
    const undoes = record.undoes
    if (typeof undoes !== 'number' || !Number.isSafeInteger(undoes) || undoes < 1 || undoes >= n) return false
  }
  if (Object.hasOwn(record, 'text') !== (after !== null)) return false
  if (Object.hasOwn(record, 'text') && !isRecordText(record.text)) return false
  if (Object.hasOwn(record, 'base') && (before === null || !isRecordText(record.base))) return false
  return true
}

/** One line of the log, with no line break. Keys in the order of the type. Throws for a record that `parseRecord` would refuse. */
export function formatRecord(record: EditRecord): string {
  const line = JSON.stringify(ordered(record as Record<string, unknown>))
  if (!parseRecord(line) || new TextEncoder().encode(line).length > MAX_LINE) throw new Error('bad record')
  return line
}

/** The record of a line, or undefined for a line that is not one valid record. Never throws. */
export function parseRecord(line: string): EditRecord | undefined {
  if (typeof line !== 'string' || line.length > MAX_LINE) return undefined
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  return valid(value) ? ordered(value as Record<string, unknown>) : undefined
}

/** The record with no `text` and no `base`: for a list. */
export function summary(record: EditRecord): EditRecord {
  const { text: _text, base: _base, ...rest } = record
  return rest
}
