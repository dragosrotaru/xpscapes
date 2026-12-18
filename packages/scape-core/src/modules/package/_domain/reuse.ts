import { closure as dependenciesOf, inspect, related } from '../../scape/_domain/inspect.ts'
import { NAME } from '../../scape/_domain/media.ts'
import { CLOSURE_ID, closureIds, closureVersion, WRITE_VERSION, type ClosureFile } from './closure.ts'
import { digest, pack, playback, unpack } from './package.ts'
import { openRelease } from './proof.ts'

type Package = Awaited<ReturnType<typeof unpack>>
type Bytes = Uint8Array<ArrayBuffer>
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
type Source = { pin: string } | { proof: string; trust: string; saved?: DynamicReference }
const text = new TextEncoder()

/** The largest record file that the reader takes. */
export const MAX_REFERENCE = 16 * 1024

/** The file name of a record: `borrow-` and the SHA-256 of its bytes. The group is the hash. */
export const REFERENCE_NAME = /^borrow-([0-9a-f]{64})\.json$/

const MANIFEST = /^sha256:[0-9a-f]{64}$/
const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const STATIC_FIELDS = ['borrowed', 'mode', 'entry', 'manifest', 'closure']
const DYNAMIC_FIELDS = ['project', 'branch', 'release', 'sequence']
const CONTROL = /[\p{Cc}\p{Bidi_Control}]/u

/** The exact bytes of a record. The field order is fixed: the reader compares bytes, not values. */
export function encodeReference(reference: Reference): Uint8Array<ArrayBuffer> {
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
  return text.encode(JSON.stringify(value))
}

/** A field name that a message can show: no control or direction character, at most 40 characters. */
function shown(key: string): string {
  const safe = key.replace(new RegExp(CONTROL.source, 'gu'), '?')
  return safe.length > 40 ? safe.slice(0, 40) + '...' : safe
}

/** The fields of an object: each required field is there, and no field is outside the two lists. */
function fieldsOf(input: unknown, required: readonly string[], optional: readonly string[] = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('An object is needed.')
  for (const key of required) if (!Object.hasOwn(input, key)) throw Error(`The field ${key} is missing.`)
  for (const key of Object.keys(input))
    if (!required.includes(key) && !optional.includes(key)) throw Error(`The field ${shown(key)} is not known.`)
  return input as Record<string, unknown>
}

function textOf(input: unknown, name: string): string {
  if (typeof input !== 'string' || !input.length || input.length > 512) throw Error(`${name} must be a text.`)
  return input
}

function matching(input: unknown, name: string, pattern: RegExp): string {
  const value = textOf(input, name)
  if (!pattern.test(value)) throw Error(`${name} does not have the right form.`)
  return value
}

/** A name of a project or a branch. A list prints it, so a control or a direction character is refused. */
function label(input: unknown, name: string): string {
  const value = textOf(input, name)
  if (CONTROL.test(value)) throw Error(`The field ${name} holds a control character.`)
  return value
}

/** The fields of a record, with each value checked. */
function referenceOf(input: unknown): Reference {
  const head = fieldsOf(input, STATIC_FIELDS, DYNAMIC_FIELDS)
  if (head.borrowed !== true) throw Error('The field borrowed must be true.')
  const selection = {
    entry: matching(head.entry, 'entry', NAME),
    manifest: matching(head.manifest, 'manifest', MANIFEST),
    closure: matching(head.closure, 'closure', CLOSURE_ID),
  }
  if (head.mode === '@static') {
    fieldsOf(input, STATIC_FIELDS)
    return { mode: '@static', ...selection }
  }
  if (head.mode !== '@dynamic') throw Error('The field mode must be @static or @dynamic.')
  const all = fieldsOf(input, [...STATIC_FIELDS, ...DYNAMIC_FIELDS])
  const sequence = all.sequence
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0)
    throw Error('sequence must be a whole number.')
  return {
    mode: '@dynamic',
    ...selection,
    project: label(all.project, 'project'),
    branch: label(all.branch, 'branch'),
    release: matching(all.release, 'release', STATEMENT),
    sequence,
  }
}

/**
 * Read the bytes of one record, with no hash, so that a caller with a synchronous hash can use it. It refuses
 * bytes that are too large, that are not UTF-8 JSON, a missing, an extra or a wrong field, and bytes that are not
 * exactly `encodeReference` of the record. A closure ID of each known version is valid. Each refusal is a plain
 * `Error` with a short reason that shows no part of the bytes.
 */
export function parseReference(bytes: Uint8Array): Reference {
  if (bytes.byteLength > MAX_REFERENCE) throw Error('The record is larger than 16 KiB.')
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw Error('The record is not UTF-8 JSON.')
  }
  const reference = referenceOf(value)
  const exact = encodeReference(reference)
  if (exact.length !== bytes.length || exact.some((b, i) => bytes[i] !== b))
    throw Error('The record is not in its exact form: compact JSON, fields in the fixed order, no final newline.')
  return reference
}

/**
 * Check the name and the bytes of a credit file. The name must be `borrow-<hex>.json`, with the SHA-256 of the
 * bytes. A valid record still needs independent evidence of its source.
 */
export async function decodeReference(name: string, body: Bytes): Promise<Reference> {
  const match = REFERENCE_NAME.exec(name)
  if (!match) throw Error('The record name must be borrow-<64 hex digits>.json.')
  if (body.byteLength > MAX_REFERENCE) throw Error('The record is larger than 16 KiB.')
  if ((await digest(body)).slice('sha256:'.length) !== match[1])
    throw Error('The record name is not the SHA-256 of the bytes.')
  return parseReference(body)
}

/** The version of a saved or recorded closure ID. An ID of a version that this code does not know is refused. */
function versionOf(id: string) {
  const version = closureVersion(id)
  if (version === undefined) throw Error('The part ID has a version that this tool does not know.')
  return version
}

function paths(item: Package) {
  const files = new Map<string, string>()
  for (const path of item.files.keys()) {
    if (path.startsWith('content/')) files.set(path.slice('content/'.length, path.lastIndexOf('.')), path)
  }
  return files
}
async function select(item: Package, entry: string) {
  const filesByName = paths(item)
  if (!NAME.test(entry) || !filesByName.has(entry)) throw Error('Missing entry ' + entry)
  const view = playback(item)
  const { texts, media, language } = view.snapshot
  view.close()
  const names = Object.keys(media)
  const inventory = inspect(texts, {}, names, language)
  const needs = dependenciesOf(inventory, entry, names)
  if (needs.missing.length) throw Error('Missing dependencies for ' + entry + ': ' + needs.missing.join(', '))
  for (const name of [...needs.entries, ...needs.context]) {
    const fault = inventory.entries[name]?.fault
    if (fault) throw Error('Check ' + name + ': ' + fault)
  }
  const records: Record<string, ClosureFile> = Object.create(null)
  for (const name of needs.files) {
    const path = filesByName.get(name)!
    records[name] = { digest: await digest(item.files.get(path)!), extension: path.slice(path.lastIndexOf('.') + 1) }
  }
  // Both versions of the ID. `id` is the version that a new record holds.
  const input = { root: entry, closure: needs, texts, language: language ?? 1, files: records }
  const ids = await closureIds(input)
  const id = ids[WRITE_VERSION]
  const files = new Map<string, Bytes>()
  for (const name of [entry, ...related(inventory, entry, 'reads')]) {
    const path = filesByName.get(name)
    if (!path) throw Error('Missing file for ' + name)
    files.set(path, item.files.get(path)!)
  }
  return { id, ids, files, language, context: needs.context, signals: needs.signals }
}

/** No lookup happens on playback. An author must supply the candidate and the evidence for it. */
export async function borrow(data: Bytes, entry: string, from: Source) {
  let item: Package
  let link: Omit<DynamicReference, keyof Selection> | undefined
  let saved: DynamicReference | undefined
  if ('pin' in from) {
    if (!from.pin) throw Error('Give the expected manifest digest.')
    item = await unpack(data, from.pin)
  } else {
    const checked = await openRelease(data, from.proof, from.trust)
    item = checked.item
    const { project, branch, release } = checked
    link = { mode: '@dynamic', project, branch, release: release.id, sequence: release.sequence }
    saved = from.saved
    if (saved !== undefined) {
      if (
        !saved ||
        !Number.isSafeInteger(saved.sequence) ||
        saved.sequence < 0 ||
        typeof saved.release !== 'string' ||
        !STATEMENT.test(saved.release) ||
        typeof saved.manifest !== 'string' ||
        !MANIFEST.test(saved.manifest) ||
        closureVersion(saved.closure) === undefined
      )
        throw Error('Invalid saved reference.')
      if (saved.mode !== '@dynamic' || saved.project !== project || saved.branch !== branch || saved.entry !== entry)
        throw Error('Different project, branch or entry.')
      const same = saved.release === release.id && saved.sequence === release.sequence && saved.manifest === item.id
      if (!same && (release.previous !== saved.release || release.sequence !== saved.sequence + 1))
        throw Error('Expected a direct successor.')
    }
  }
  const part = await select(item, entry)
  // Compare the saved ID with the ID of the same version.
  const then = saved === undefined ? undefined : part.ids[versionOf(saved.closure)]
  // A record of the release that the saved record names keeps the version of the saved ID. So the same release
  // gives the same record bytes and the same file name, also after writers change to a newer version.
  const closure = saved !== undefined && link !== undefined && saved.release === link.release ? then! : part.id
  const reference: Reference = { ...(link ?? { mode: '@static' }), entry, manifest: item.id, closure }
  const update = saved === undefined ? 'selected' : saved.closure === then ? 'unchanged' : 'available'
  return { ...part, reference, update }
}

/** A part ID normalizes forms. `closure1:` omits file extensions. A credit also pins the original package.
 * Compare the actual paths and bytes of the borrowed files in the two selections. */
export async function compareReference(host: Bytes, pin: string, name: string, original: Bytes) {
  if (!pin) throw Error('Check the receiving package first.')
  const item = await unpack(host, pin)
  const body = item.files.get('statements/' + name)
  if (!body) throw Error('The source record is missing from this copy.')
  const record = await decodeReference(name, body)
  const version = versionOf(record.closure)
  const before = await select(await unpack(original, record.manifest), record.entry)
  if (before.ids[version] !== record.closure)
    throw Error('The source package does not contain the part in this record.')
  const after = await select(item, record.entry)
  const removed: string[] = [],
    changed: string[] = []
  for (const [path, prior] of before.files) {
    const current = after.files.get(path)
    if (!current) removed.push(path)
    else if (current.length !== prior.length || current.some((byte, i) => byte !== prior[i])) changed.push(path)
  }
  const added = Array.from(after.files.keys()).filter((path) => !before.files.has(path))
  return { sameId: before.ids[version] === after.ids[version], changed, added, removed }
}

/** Build an independent preview. Keep the receiving Scape's ambient settings and omit its programs and statements. */
export async function audition(host: Bytes, part: Awaited<ReturnType<typeof borrow>>) {
  const original = await unpack(host)
  const base = playback(original)
  const { language, texts, media } = base.snapshot
  base.close()
  const version = versionOf(part.reference.closure)
  if (part.language !== language) throw Error('Choose a Scape with the same language.')
  const files = new Map([...original.files].filter(([path]) => path === 'scape.pal' || path.startsWith('content/')))
  const existing = paths(original)
  const changed: string[] = []
  const added: string[] = []
  const inventory = inspect(texts, {}, Object.keys(media), language)
  const affected = new Set<string>()
  for (const [path, body] of part.files) {
    const name = path.slice('content/'.length, path.lastIndexOf('.'))
    const old = existing.get(name)
    if (!old) added.push(name)
    else {
      if (path === old && (await digest(body)) === (await digest(files.get(old)!))) continue
      changed.push(name)
      files.delete(old)
    }
    for (const other of related(inventory, name, 'usedBy')) affected.add(other)
    files.set(path, body)
  }
  const preview = await pack(files)
  const result = await select(await unpack(preview.data, preview.id), part.reference.entry)
  return {
    changed: changed.toSorted(),
    added: added.toSorted(),
    affected: [...affected].toSorted(),
    contextChanged: result.ids[version] !== part.reference.closure,
    closure: result.id,
    preview,
  }
}
