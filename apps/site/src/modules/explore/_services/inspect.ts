import { compareArchive } from '../../source/_services/compare.ts'
import { mediaEntry } from '../_domain/media.ts'
import { NAME } from '../../../../../../packages/scape-core/src/modules/scape/_domain/media.ts'
import type { ListedPart } from './catalog.ts'
import { inspect, related } from '../../../../../../packages/scape-core/src/modules/scape/_domain/inspect.ts'
import { propose, sharedInput } from '../../../../../../packages/scape-core/src/modules/scape/_domain/edit.ts'
import {
  MAX_BYTES,
  digest,
  fileRole,
  pack,
  playback,
  unpack,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { LANGUAGE } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { CLOSURE_ID } from '../../../../../../packages/scape-core/src/modules/package/_domain/closure.ts'
import {
  matchesSelection,
  type CatalogSelection,
} from '../../../../../../packages/protocol/src/modules/node/_domain/catalog.ts'
import { readLaterProofs } from '../../../lib/later-proofs.ts'
import {
  appliedOwners,
  reviewOwners,
  chooseRival,
  trustFile,
  type ReviewInput,
  type OfferNotes,
} from './owner-review.ts'
import {
  MAX_PROOF,
  openRelease,
  acceptedTrust,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import {
  audition,
  borrow,
  encodeReference,
  decodeReference,
  compareReference,
  MAX_REFERENCE,
  type Reference,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse.ts'
import { publicIdea, readIdeas } from '../../../../../../packages/scape-core/src/modules/package/_domain/ideas.ts'

type Source = { file: File; pin?: string }
type Evidence = {
  proof: File
  trust: File
  later?: readonly File[]
  notes?: OfferNotes
  listing?: CatalogSelection
}
type Item = Awaited<ReturnType<typeof unpack>>
type Bytes = Uint8Array<ArrayBuffer>
export type Edit =
  | { kind: 'control'; id: string; value: number; mode: 'local' | 'shared' }
  | { kind: 'media'; name: string; file: File }
  | { kind: 'expression'; name: string; text: string; create: boolean }
  | { kind: 'page'; text: string }
  | { kind: 'idea'; text: string; parent?: string }

const encode = (text: string) => new TextEncoder().encode(text)
async function bytes(file: File) {
  if (file.size > MAX_BYTES) throw Error('Choose a package no larger than 256 MiB.')
  return new Uint8Array(await file.arrayBuffer())
}

export function packageFile(data: Bytes, name = 'copy.scape') {
  return new File([data], name, { type: 'application/octet-stream' })
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function readVerificationText(file: File, label: string) {
  if (file.size > MAX_PROOF) throw Error('Each verification file must be 2 MiB or smaller.')
  const raw = new Uint8Array(await file.arrayBuffer())
  if (raw.byteLength > MAX_PROOF) throw Error('Each verification file must be 2 MiB or smaller.')
  try {
    return UTF8.decode(raw)
  } catch {
    throw Error(`Choose a readable UTF-8 file for the ${label}.`)
  }
}

async function check(data: Bytes, pin: string | undefined, evidence: Evidence) {
  const [proof, trust] = await Promise.all([
    readVerificationText(evidence.proof, 'proof'),
    readVerificationText(evidence.trust, 'trust file'),
  ])
  const opened = await openRelease(data, proof, trust, pin, {
    later: await readLaterProofs(evidence.later),
    now: new Date(),
  })
  const { project, branch, release, item } = opened
  if (evidence.listing && !matchesSelection(evidence.listing, opened))
    throw Error('The signed release does not match the one you selected in the catalog.')
  return {
    item,
    approval: {
      project,
      branch,
      ...release,
      owners: appliedOwners(opened, evidence.notes),
      next: trustFile(await acceptedTrust(trust, opened, new Date()), 'trust-next.json'),
    },
  }
}

// A package digest alone cannot distinguish two signed releases containing the same files.
// Return no private material to the page. The isolated viewer still verifies the files it receives.
export async function checkPlayback(source: Source, evidence: Evidence & { listing: CatalogSelection }) {
  if (!evidence.listing) throw Error('Select a release in the catalog.')
  await check(await bytes(source.file), source.pin, evidence)
}

function inventoryOf(item: Item) {
  const view = playback(item)
  const { title, language, texts, media, requires } = view.snapshot
  view.close()
  const inventory = inspect(texts, {}, Object.keys(media))
  return { title, language, texts, media, requires, inventory }
}

// Keep large media and executable files out of the message sent to the UI.
// Names, references and control IDs all come from the same inspection as the live board.
function contentOf(item: Item) {
  const { title, language, texts, media, requires, inventory } = inventoryOf(item)
  const entries = Object.values(inventory.entries).map((entry) => ({
    name: entry.name,
    source: texts[entry.name]!,
    fault: entry.fault,
    missing: entry.missing,
    reads: entry.reads,
    usedBy: entry.usedBy,
    context: entry.context,
    signals: entry.signals,
    controls: entry.controls.map((field) => {
      const { id, key, group, unit, min, max, step, current, timing } = field
      const shared = sharedInput(inventory, field)
      return { entry: field.entry, id, key, group, unit, min, max, step, current, timing, shared }
    }),
  }))
  const assets = Object.entries(media).map(([name, info]) => ({
    name,
    kind: info.kind,
    usedBy: entries.filter((e) => e.reads.includes(name)).map((e) => e.name),
  }))
  return { title, language, requires: requires ?? [], entries, assets }
}

// A screen entry names a page. The page files travel separately and may be absent.
function screenList(entries: readonly { name: string }[], programs: Item['programs']) {
  const names = new Set<string>()
  for (const { name } of entries) if (/^screen\/[a-z0-9_-]+$/.test(name)) names.add(name.slice(7))
  const counts = new Map<string, number>()
  for (const path of programs.keys()) {
    const name = path.split('/')[2]!
    names.add(name)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...names].toSorted().map((name) => ({
    name,
    count: counts.get(name) ?? 0,
    hasPage: programs.has('public/screens/' + name + '/index.html'),
  }))
}

export async function examine(source: Source, evidence?: Evidence, part?: ListedPart) {
  const data = await bytes(source.file)
  const { item, approval } = evidence
    ? await check(data, source.pin, evidence)
    : { item: await unpack(data, source.pin), approval: undefined }
  if (part) {
    if (!source.pin) throw Error('Check the source package first.')
    if (!CLOSURE_ID.test(part.id)) throw Error('The files do not match the part ID or language in the node listing.')
    const checked = await borrow(data, part.entry, { pin: source.pin })
    if (checked.id !== part.id || checked.language !== part.language)
      throw Error('The files do not match the part ID or language in the node listing.')
  }
  const ideas = await readIdeas(item.files)
  const files = Array.from(item.files, ([path, body]) => ({ path, role: fileRole(path), size: body.length }))
  const content = item.book === undefined ? contentOf(item) : undefined
  return {
    file: source.file,
    // These are the rows unpack verified against the approved manifest.
    // Keep the original snapshot even if the selected file later changes.
    sourceRows: approval?.sourceTree ? item.rows : undefined,
    id: item.id,
    files,
    book: item.book,
    ideas,
    approval,
    content,
    sources: await creditsIn(item.files),
    programs: item.programs.size,
    screens: screenList(content?.entries ?? [], item.programs),
  }
}

export type Inspection = Awaited<ReturnType<typeof examine>>
export type Entry = NonNullable<Inspection['content']>['entries'][number]
export type Field = Entry['controls'][number]

export type Draft = { type: 'page'; text: string } | { type: 'pal'; title: string }

export async function createDraft(draft: Draft) {
  const files = new Map<string, Bytes>()
  if (draft.type === 'page') {
    if (!draft.text.trim()) throw Error('Write something on the page.')
    files.set('book.txt', encode(draft.text))
  } else {
    const title = draft.title.trim()
    // The client writes the title literally into a quoted Pal string.
    if (!title || title.length > 120 || /["\\\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(title))
      throw Error('Use a title on one line up to 120 characters, without double quotes or backslashes.')
    files.set('scape.pal', encode('(scape "' + title + '" :language ' + LANGUAGE + ')\n'))
  }
  const { data, id } = await pack(files)
  return examine({ file: packageFile(data, draft.type === 'page' ? 'page.scape' : 'draft.scape'), pin: id })
}

function pathFor(files: Item['files'], name: string) {
  const path = 'content/' + name + '.pal'
  return files.has(path) ? path : undefined
}

// Check the new or changed form and the entries that now depend on it. The package header stays intact.
function editExpression(item: Item, edit: Extract<Edit, { kind: 'expression' }>) {
  const { name, text, create } = edit
  if (item.book !== undefined) throw Error('Use the page editor for this package.')
  if (!NAME.test(name) || name.length > 500)
    throw Error('Use a name like synth/prism with lower-case letters, numbers, dashes or underscores.')
  if (!text.trim() || encode(text).length > 65536) throw Error('Enter one expression up to 64 KiB.')
  const { texts, media } = inventoryOf(item)
  const oldPath = pathFor(item.files, name)
  if (create && (oldPath || Object.hasOwn(media, name)))
    throw Error('This name is already in use. Change the name or edit the existing part.')
  if (!create && !oldPath) throw Error('The expression is no longer in this package.')
  if (texts[name] === text.trim()) throw Error('The expression has not changed.')
  const path = oldPath ?? 'content/' + name + '.pal'
  const inventory = inspect({ ...texts, [name]: text }, {}, Object.keys(media))
  const affected = related(inventory, name, 'usedBy')
  const dependencies = new Set(related(inventory, name, 'reads'))
  for (const key of new Set([name, ...affected, ...dependencies])) {
    const entry = inventory.entries[key]
    if (!entry) continue
    if (entry.fault) throw Error(key + ' · ' + entry.fault)
    if (entry.missing.length) throw Error(key + ' needs ' + entry.missing.join(', ') + '. Add the missing parts first.')
    if (entry.reads.includes(name) && (key === name || dependencies.has(key)))
      throw Error('This change makes ' + name + ' depend on itself.')
  }
  return { path, before: texts[name] ?? '', after: text, affected, differences: [] }
}

// Each proposal starts from the exact file the person reviewed. A new package has no owner's proof.
export async function change(source: Source, edit: Edit) {
  const item = await unpack(await bytes(source.file), source.pin)
  const files = new Map(item.files)
  let detail: { path: string; before: string; after: string; affected: string[]; differences: string[] }
  if (edit.kind === 'control') {
    const { texts, inventory } = inventoryOf(item)
    const update = propose(texts, edit.id, edit.value, edit.mode, {})
    if (update.before === update.after) throw Error('Choose a different value.')
    const name = update.name
    const path = pathFor(files, name)
    if (!path) throw Error('The control source file is missing.')
    const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(files.get(path)!)
    // playback trims the source for the reader. Keep the original leading and trailing space on disk.
    files.set(path, encode(original.replace(update.before, () => update.after)))
    detail = {
      path,
      before: update.before,
      after: update.after,
      affected: related(inventory, name, 'usedBy'),
      differences: update.differences.map(({ control, next }) => {
        const label =
          control.key === 'value' ? control.entry : control.entry + ' · ' + control.group + ' / ' + control.key
        return (
          label +
          '   ' +
          Number(control.current!.toPrecision(7)) +
          ' → ' +
          Number(next.toPrecision(7)) +
          ' ' +
          control.unit
        )
      }),
    }
  } else if (edit.kind === 'media') {
    if (item.book !== undefined) throw Error('Start with Pal expressions to add media.')
    const { file, name } = edit
    const { path, kind } = mediaEntry(file.name, name)
    if (!file.size) throw Error('Choose a file that is not empty.')
    let size = file.size
    for (const [entry, body] of files) {
      size += body.byteLength
      if (entry.startsWith('content/') && entry.slice('content/'.length, entry.lastIndexOf('.')) === name)
        throw Error('This name is already in use. Choose a new media name.')
    }
    if (size > MAX_BYTES) throw Error('The package would exceed 256 MiB. Choose a smaller file.')
    const data = await bytes(file)
    files.set(path, data)
    detail = {
      path,
      before: '',
      after: kind + ' · ' + file.size.toLocaleString('en-US') + ' bytes\n' + (await digest(data)),
      affected: [],
      differences: [],
    }
  } else if (edit.kind === 'expression') {
    detail = editExpression(item, edit)
    files.set(detail.path, encode(detail.after))
  } else if (edit.kind === 'page') {
    if (item.book === undefined || !edit.text.trim()) throw Error('Write something on the page.')
    if (item.book === edit.text) throw Error('The page has not changed.')
    files.set('book.txt', encode(edit.text))
    detail = { path: 'book.txt', before: item.book, after: edit.text, affected: [], differences: [] }
  } else {
    const parents = edit.parent ? [edit.parent] : []
    const idea = await publicIdea({ text: edit.text, parents, work: item.id })
    files.set(idea.path, idea.bytes)
    detail = { path: idea.path, before: '', after: edit.text, affected: [], differences: [] }
  }
  const { id, data } = await pack(files)
  const next = await examine({ file: packageFile(data), pin: id })
  if (edit.kind === 'media') detail.affected = next.content?.assets.find((a) => a.name === edit.name)?.usedBy ?? []
  return { detail, next, focus: edit.kind === 'expression' || edit.kind === 'media' ? edit.name : undefined }
}

async function creditsIn(files: Item['files']) {
  const credits: { name: string; reference: Reference }[] = []
  const invalid: string[] = []
  for (const [path, body] of files) {
    if (!/^statements\/borrow-.*\.json$/.test(path)) continue
    const name = path.slice('statements/'.length)
    try {
      credits.push({ name, reference: await decodeReference(name, body) })
    } catch {
      invalid.push(name)
    }
  }
  return { credits, invalid }
}

export type Origin = Source & { signed?: { proof: File; trust: File; release: string; later?: readonly File[] } }

async function sourcePart(source: Origin, entry: string, saved?: File) {
  if (!source.pin) throw Error('Check the source package first.')
  if (!source.signed) {
    if (saved) throw Error('Check owner approval before you compare releases.')
    return borrow(await bytes(source.file), entry, { pin: source.pin })
  }
  const { proof, trust, release } = source.signed
  if (proof.size > MAX_PROOF || trust.size > MAX_PROOF) throw Error('Each verification file must be 2 MiB or smaller.')
  if (saved && saved.size > MAX_REFERENCE) throw Error('Choose a source record up to 16 KiB.')
  const previous = saved ? await decodeReference(saved.name, new Uint8Array(await saved.arrayBuffer())) : undefined
  if (previous && previous.mode !== '@dynamic') throw Error('Choose a reference saved after checking owner approval.')
  const part = await borrow(await bytes(source.file), entry, {
    proof: await proof.text(),
    trust: await trust.text(),
    later: await readLaterProofs(source.signed.later),
    saved: previous,
  })
  const reference = part.reference
  if (reference.mode !== '@dynamic' || reference.release !== release || reference.manifest !== source.pin)
    throw Error('The release changed. Open the package and check its approval again.')
  if (
    previous &&
    previous.release === reference.release &&
    (previous.closure !== reference.closure ||
      previous.manifest !== reference.manifest ||
      previous.sequence !== reference.sequence)
  )
    throw Error('The earlier record disagrees with this release.')
  return part
}

type BorrowedPart = Awaited<ReturnType<typeof borrow>>

async function credit(part: BorrowedPart) {
  const body = encodeReference(part.reference)
  return { body, name: 'borrow-' + (await digest(body)).slice(7) + '.json' }
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

export async function selection(source: Origin, entry: string, saved?: File) {
  const part = await sourcePart(source, entry, saved)
  return {
    update: part.update,
    reference: part.reference,
    record: await credit(part),
    context: part.context,
    signals: part.signals,
    paths: [...part.files.keys()],
    language: part.language,
  }
}

export async function combinePart(part: BorrowedPart, host: File) {
  const hostData = await bytes(host)
  const { preview, added, changed, affected, contextChanged } = await audition(hostData, part)
  const base = await unpack(hostData)
  const clean = await unpack(preview.data, preview.id)
  const files = new Map(clean.files)
  const record = await credit(part)
  // Keep the receiving work's provenance. Never import the donor's programs or unrelated statements.
  for (const [p, body] of base.files) if (p.startsWith('statements/')) files.set(p, body)
  const path = 'statements/' + record.name
  const existing = files.get(path)
  if (existing && !sameBytes(existing, record.body))
    throw Error('The receiving package has a conflicting record for this part.')
  if ((await creditsIn(files)).invalid.length)
    throw Error('The receiving package has an unreadable source record. Check it before you make a remix.')
  if (!existing) files.set(path, record.body)
  await readIdeas(files)
  const result = await pack(files)
  return {
    file: packageFile(result.data, 'remix.scape'),
    pin: result.id,
    added,
    changed,
    affected,
    contextChanged,
    omitted: base.programs.size,
    record: path,
  }
}

export async function combine(source: Origin, entry: string, host: File) {
  return combinePart(await sourcePart(source, entry), host)
}

export async function compareSource(source: Source, name: string, original: File) {
  if (!source.pin) throw Error('Check this package first.')
  return compareReference(await bytes(source.file), source.pin, name, await bytes(original))
}

export type Request =
  | { op: 'sourceArchive'; file: File; expected: string; commit: string; rows?: Item['rows'] }
  | { op: 'owners'; input: ReviewInput }
  | { op: 'choose'; input: ReviewInput; id: string }
  | { op: 'create'; draft: Draft }
  | { op: 'compare'; source: Source; name: string; original: File }
  | { op: 'open'; source: Source; evidence?: Evidence; part?: ListedPart }
  | { op: 'play'; source: Source; evidence: Evidence & { listing: CatalogSelection } }
  | { op: 'edit'; source: Source; edit: Edit }
  | { op: 'part'; source: Origin; entry: string; saved?: File }
  | { op: 'combine'; source: Origin; entry: string; host: File }
export function run(request: Request, progress?: (percent: number) => void) {
  switch (request.op) {
    case 'sourceArchive':
      return compareArchive(request.file, request.expected, request.commit, undefined, progress, request.rows)
    case 'owners':
      return reviewOwners(request.input)
    case 'choose':
      return chooseRival(request.input, request.id)
    case 'create':
      return createDraft(request.draft)
    case 'compare':
      return compareSource(request.source, request.name, request.original)
    case 'play':
      return checkPlayback(request.source, request.evidence)
    case 'open':
      return examine(request.source, request.evidence, request.part)
    case 'edit':
      return change(request.source, request.edit)
    case 'part':
      return selection(request.source, request.entry, request.saved)
    case 'combine':
      return combine(request.source, request.entry, request.host)
  }
}
