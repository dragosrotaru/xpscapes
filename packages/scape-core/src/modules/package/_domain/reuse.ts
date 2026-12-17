import { closure as dependenciesOf, inspect, related } from '../../scape/_domain/inspect.ts'
import { closureText } from '../../scape/_domain/resolve.ts'
import { NAME } from '../../scape/_domain/media.ts'
import { digest, pack, playback, unpack } from './package.ts'
import { openRelease } from './proof.ts'

type Package = Awaited<ReturnType<typeof unpack>>
type Bytes = Uint8Array<ArrayBuffer>
type Selection = { entry: string; manifest: string; closure: string }
type Follow = Selection & { mode: '@dynamic'; project: string; branch: string; release: string; sequence: number }
export type Reference = Follow | (Selection & { mode: '@static' })
type Source = { pin: string } | { proof: string; trust: string; saved?: Follow }
const text = new TextEncoder()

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

export const MAX_REFERENCE = 16 * 1024
const label = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\p{Cc}\p{Bidi_Control}]/u.test(value)

/** Check the credit file's identity and spelling. A valid record still needs independent evidence of its source. */
export async function decodeReference(name: string, body: Bytes): Promise<Reference> {
  if (!/^borrow-[0-9a-f]{64}\.json$/.test(name) || body.length > MAX_REFERENCE)
    throw Error('Invalid source record name or size.')
  if (name !== 'borrow-' + (await digest(body)).slice(7) + '.json')
    throw Error('The source record does not match its file name.')
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    throw Error('The source record needs UTF-8 JSON.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Expected a source record.')
  const { borrowed, mode, entry, manifest, closure, project, branch, release, sequence } = raw as Record<
    string,
    unknown
  >
  if (
    borrowed !== true ||
    !label(entry) ||
    !NAME.test(entry) ||
    !label(manifest) ||
    !/^sha256:[0-9a-f]{64}$/.test(manifest) ||
    !label(closure) ||
    !/^closure1:[0-9a-f]{64}$/.test(closure)
  )
    throw Error('Invalid source entry or ID.')
  let reference: Reference
  if (mode === '@static') reference = { mode, entry, manifest, closure }
  else if (
    mode === '@dynamic' &&
    label(project) &&
    label(branch) &&
    label(release) &&
    /^stmt1:[0-9a-f]{64}$/.test(release) &&
    typeof sequence === 'number' &&
    Number.isSafeInteger(sequence) &&
    sequence >= 0
  )
    reference = { mode, entry, manifest, closure, project, branch, release, sequence }
  else throw Error('Invalid source release.')
  const canonical = encodeReference(reference)
  if (body.length !== canonical.length || canonical.some((b, i) => body[i] !== b))
    throw Error('The source record does not use the exact file format.')
  return reference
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
  const fileIds: Record<string, string> = Object.create(null)
  for (const name of needs.files) fileIds[name] = await digest(item.files.get(filesByName.get(name)!)!)
  const value = closureText(needs, texts, { language, fileIds })
  const id = 'closure1:' + (await digest(text.encode(value))).slice(7)
  const files = new Map<string, Bytes>()
  for (const name of [entry, ...related(inventory, entry, 'reads')]) {
    const path = filesByName.get(name)
    if (!path) throw Error('Missing file for ' + name)
    files.set(path, item.files.get(path)!)
  }
  return { id, files, language, context: needs.context, signals: needs.signals }
}

/** No lookup happens on playback. An author must supply the candidate and the evidence for it. */
export async function borrow(data: Bytes, entry: string, from: Source) {
  let item: Package
  let link: Omit<Follow, keyof Selection> | undefined
  let saved: Follow | undefined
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
        !/^stmt1:[0-9a-f]{64}$/.test(saved.release) ||
        typeof saved.manifest !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(saved.manifest) ||
        typeof saved.closure !== 'string' ||
        !/^closure1:[0-9a-f]{64}$/.test(saved.closure)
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
  const reference: Reference = { ...(link ?? { mode: '@static' }), entry, manifest: item.id, closure: part.id }
  const update = saved === undefined ? 'selected' : saved.closure === part.id ? 'unchanged' : 'available'
  return { ...part, reference, update }
}

/** A part ID normalizes forms and omits file extensions. A credit also pins the original package.
 * Compare the actual paths and bytes of the borrowed files in the two selections. */
export async function compareReference(host: Bytes, pin: string, name: string, original: Bytes) {
  if (!pin) throw Error('Check the receiving package first.')
  const item = await unpack(host, pin)
  const body = item.files.get('statements/' + name)
  if (!body) throw Error('The source record is missing from this copy.')
  const record = await decodeReference(name, body)
  const before = await select(await unpack(original, record.manifest), record.entry)
  if (before.id !== record.closure) throw Error('The source package does not contain the part in this record.')
  const after = await select(item, record.entry)
  const removed: string[] = [],
    changed: string[] = []
  for (const [path, prior] of before.files) {
    const current = after.files.get(path)
    if (!current) removed.push(path)
    else if (current.length !== prior.length || current.some((byte, i) => byte !== prior[i])) changed.push(path)
  }
  const added = Array.from(after.files.keys()).filter((path) => !before.files.has(path))
  return { sameId: before.id === after.id, changed, added, removed }
}

/** Build an independent preview. Keep the receiving Scape's ambient settings and omit its programs and statements. */
export async function audition(host: Bytes, part: Awaited<ReturnType<typeof borrow>>) {
  const original = await unpack(host)
  const base = playback(original)
  const { language, texts, media } = base.snapshot
  base.close()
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
    contextChanged: result.id !== part.reference.closure,
    closure: result.id,
    preview,
  }
}
