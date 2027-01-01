import { domainSha256 } from '../../canonical/_domain/canonical.ts'
import { decodeRecord, encodeRecord, type Value } from '../../release/_domain/record.ts'
import { parseIsoMs } from '../../../lib/iso.ts'
import { PKG_SLUG_RE, PKG_TAG_RE, isSafeMultilineText, isSafeSingleLineText, parsePackageRef } from './pkg.ts'

export const PROMPT_NAMESPACE = 'xpscapes-prompt@1'
export const PROMPT_ID_RE = /^prompt1:[0-9a-f]{64}$/
export const MAX_PROMPT_RECORD_BYTES = 32 * 1024
export const MAX_PROMPT_TEXT_LEN = 4000
export const MAX_PROMPT_TAGS = 12
export const MAX_PROMPT_SKILLS = 16
export const MAX_PROMPT_PACKAGES = 16
export const MAX_PROMPT_CLOCK_SKEW_MS = 15 * 60 * 1000

export const PROMPT_VISIBILITIES = ['private', 'circle', 'venue'] as const
export type PromptVisibility = (typeof PROMPT_VISIBILITIES)[number]

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const VISIBILITY_SET: ReadonlySet<string> = new Set(PROMPT_VISIBILITIES)

export type PromptAttachment = {
  readonly release: string
  readonly manifest: string
  readonly project: string
  readonly branch: string
  readonly title?: string
  readonly slug?: string
}

export type PromptRecord = {
  readonly v: 1
  readonly kind: 'prompt'
  readonly author: string
  readonly title?: string
  readonly text: string
  readonly tags?: readonly string[]
  readonly skills?: readonly string[]
  readonly packages?: readonly string[]
  readonly attachment?: PromptAttachment
  readonly visibility: PromptVisibility
  readonly issued: string
}

export type SignedPromptStatement = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

function assertObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`${label} must be an object.`)
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) {
    throw Error(`${label} must be a plain object.`)
  }
  return raw as Record<string, unknown>
}

function assertExactFields(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw Error(`Unexpected field in ${label}: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) throw Error(`Missing field in ${label}: ${key}`)
  }
}

function readSingleLine(raw: unknown, field: string, maxLen: number): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > maxLen || !isSafeSingleLineText(raw)) {
    throw Error(`${field} must be 1..${maxLen} safe characters.`)
  }
  if (raw !== raw.trim()) {
    throw Error(`${field} must not have leading or trailing whitespace.`)
  }
  return raw
}

function readRefList(raw: unknown, field: string, max: number): string[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw Error(`${field} must be an array of at most ${max} package references.`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw Error(`${field} entries must be strings.`)
    parsePackageRef(item)
    if (seen.has(item)) throw Error(`Duplicate reference in ${field}: ${item}`)
    seen.add(item)
    out.push(item)
  }
  return out
}

function readAttachment(raw: unknown): PromptAttachment {
  const obj = assertObject(raw, 'prompt attachment')
  assertExactFields(obj, ['release', 'manifest', 'project', 'branch'], ['title', 'slug'], 'prompt attachment')
  if (typeof obj.release !== 'string' || !STMT_ID_RE.test(obj.release)) {
    throw Error('prompt attachment.release must be stmt1:<64 hex>.')
  }
  if (typeof obj.manifest !== 'string' || !SHA256_RE.test(obj.manifest)) {
    throw Error('prompt attachment.manifest must be sha256:<64 hex>.')
  }
  const project = readSingleLine(obj.project, 'prompt attachment.project', 256)
  const branch = readSingleLine(obj.branch, 'prompt attachment.branch', 256)
  const title = obj.title !== undefined ? readSingleLine(obj.title, 'prompt attachment.title', 120) : undefined
  let slug: string | undefined
  if (obj.slug !== undefined) {
    if (typeof obj.slug !== 'string' || !PKG_SLUG_RE.test(obj.slug)) {
      throw Error('prompt attachment.slug must be a valid package slug.')
    }
    slug = obj.slug
  }
  return {
    release: obj.release,
    manifest: obj.manifest,
    project,
    branch,
    ...(title !== undefined ? { title } : {}),
    ...(slug !== undefined ? { slug } : {}),
  }
}

function validatePromptBody(raw: unknown, now?: Date): PromptRecord {
  const r = assertObject(raw, 'prompt record')
  assertExactFields(
    r,
    ['v', 'kind', 'author', 'text', 'visibility', 'issued'],
    ['title', 'tags', 'skills', 'packages', 'attachment'],
    'prompt record',
  )
  if (r.v !== 1 || r.kind !== 'prompt') {
    throw Error('Expected v:1 and kind:"prompt".')
  }
  if (typeof r.author !== 'string' || !PERSON_ID_RE.test(r.author)) {
    throw Error('prompt author must be keylog1:<64 hex>.')
  }
  const title = r.title !== undefined ? readSingleLine(r.title, 'prompt.title', 120) : undefined
  if (
    typeof r.text !== 'string' ||
    !r.text.trim() ||
    r.text.length > MAX_PROMPT_TEXT_LEN ||
    !isSafeMultilineText(r.text)
  ) {
    throw Error(`prompt.text must be 1..${MAX_PROMPT_TEXT_LEN} safe characters.`)
  }
  let tags: string[] | undefined
  if (r.tags !== undefined) {
    if (!Array.isArray(r.tags) || r.tags.length > MAX_PROMPT_TAGS) {
      throw Error(`prompt.tags must be an array of at most ${MAX_PROMPT_TAGS} tags.`)
    }
    const seen = new Set<string>()
    tags = []
    for (const tag of r.tags) {
      if (typeof tag !== 'string' || !PKG_TAG_RE.test(tag)) {
        throw Error('Each prompt tag must match /^[a-z0-9][a-z0-9-]{0,31}$/.')
      }
      if (seen.has(tag)) throw Error(`Duplicate prompt tag: ${tag}`)
      seen.add(tag)
      tags.push(tag)
    }
  }
  const skills = r.skills !== undefined ? readRefList(r.skills, 'prompt.skills', MAX_PROMPT_SKILLS) : undefined
  const packages =
    r.packages !== undefined ? readRefList(r.packages, 'prompt.packages', MAX_PROMPT_PACKAGES) : undefined
  const attachment = r.attachment !== undefined ? readAttachment(r.attachment) : undefined
  if (typeof r.visibility !== 'string' || !VISIBILITY_SET.has(r.visibility)) {
    throw Error('prompt.visibility must be "private", "circle", or "venue".')
  }
  const issued = parseIsoMs(r.issued, 'prompt.issued')
  if (now !== undefined) {
    const nowMs = now.getTime()
    if (!Number.isFinite(nowMs)) throw Error('Invalid time for checking the prompt record.')
    if (issued.ms > nowMs + MAX_PROMPT_CLOCK_SKEW_MS) {
      throw Error('prompt issued timestamp is in the future.')
    }
  }
  return {
    v: 1,
    kind: 'prompt',
    author: r.author,
    ...(title !== undefined ? { title } : {}),
    text: r.text,
    ...(tags !== undefined ? { tags } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(packages !== undefined ? { packages } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
    visibility: r.visibility as PromptVisibility,
    issued: issued.iso,
  }
}

export async function derivePromptId(recordBytes: Uint8Array): Promise<string> {
  return 'prompt1:' + (await domainSha256('xpscapes:prompt1', recordBytes))
}

export function readPromptBody(bytes: Uint8Array, now?: Date): PromptRecord {
  if (bytes.byteLength > MAX_PROMPT_RECORD_BYTES) {
    throw Error(`Prompt record exceeds ${MAX_PROMPT_RECORD_BYTES} bytes.`)
  }
  const raw: unknown = decodeRecord(bytes)
  return validatePromptBody(raw, now)
}

export function encodePromptBody(body: PromptRecord): Uint8Array {
  const valid = validatePromptBody(body)
  const bytes = encodeRecord(valid as unknown as Value)
  if (bytes.byteLength > MAX_PROMPT_RECORD_BYTES) {
    throw Error(`Prompt record exceeds ${MAX_PROMPT_RECORD_BYTES} bytes.`)
  }
  return bytes
}
