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
import { MAX_PROOF, openRelease } from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import {
  audition,
  borrow,
  encodeReference,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse.ts'
import { publicIdea, readIdeas } from '../../../../../../packages/scape-core/src/modules/package/_domain/ideas.ts'

type Source = { file: File; pin?: string }
type Evidence = {
  proof: File
  trust: File
  listing?: { project: string; branch: string; id: string; sequence: number }
}
type Item = Awaited<ReturnType<typeof unpack>>
type Bytes = Uint8Array<ArrayBuffer>
export type Edit =
  | { kind: 'control'; id: string; value: number; mode: 'local' | 'shared' }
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

async function check(data: Bytes, pin: string | undefined, evidence: Evidence) {
  if (evidence.proof.size > MAX_PROOF || evidence.trust.size > MAX_PROOF)
    throw Error('Each verification file must be 2 MiB or smaller.')
  const [proof, trust] = await Promise.all([evidence.proof.text(), evidence.trust.text()])
  const { project, branch, release, item } = await openRelease(data, proof, trust, pin)
  const listed = evidence.listing
  if (
    listed &&
    (listed.project !== project ||
      listed.branch !== branch ||
      listed.id !== release.id ||
      listed.sequence !== release.sequence)
  )
    throw Error('The signed release does not match the one you selected in the catalog.')
  return {
    item,
    approval: { project, branch, id: release.id, sequence: release.sequence, freshness: release.freshness },
  }
}

function inventoryOf(item: Item) {
  const view = playback(item)
  const { title, language, texts, media, requires } = view.snapshot
  view.close()
  const inventory = inspect(texts, {}, Object.keys(media), language)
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
    const checked = await borrow(data, part.entry, { pin: source.pin })
    if (checked.id !== part.id || checked.language !== part.language)
      throw Error('The files do not match the part ID or language in the node listing.')
  }
  const ideas = await readIdeas(item.files)
  const files = Array.from(item.files, ([path, body]) => ({ path, role: fileRole(path), size: body.length }))
  const content = item.book === undefined ? contentOf(item) : undefined
  return {
    file: source.file,
    id: item.id,
    files,
    book: item.book,
    ideas,
    approval,
    content,
    programs: item.programs.size,
    screens: screenList(content?.entries ?? [], item.programs),
  }
}

export type Inspection = Awaited<ReturnType<typeof examine>>
export type Entry = NonNullable<Inspection['content']>['entries'][number]
export type Field = Entry['controls'][number]

// Each proposal starts from the exact file the person reviewed. A new package has no owner's proof.
export async function change(source: Source, edit: Edit) {
  const item = await unpack(await bytes(source.file), source.pin)
  const files = new Map(item.files)
  let detail: { path: string; before: string; after: string; affected: string[]; differences: string[] }
  if (edit.kind === 'control') {
    const { texts, language, inventory } = inventoryOf(item)
    const update = propose(texts, edit.id, edit.value, edit.mode, {}, language)
    if (update.before === update.after) throw Error('Choose a different value.')
    const name = update.name
    const path = 'content/' + name + '.pal'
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
  return { detail, next }
}

async function credit(part: Awaited<ReturnType<typeof borrow>>) {
  const body = encodeReference(part.reference)
  return { body, name: 'borrow-' + (await digest(body)).slice(7) + '.json' }
}

export async function selection(source: Source, entry: string) {
  if (!source.pin) throw Error('Check the source package first.')
  const part = await borrow(await bytes(source.file), entry, { pin: source.pin })
  return {
    reference: part.reference,
    record: await credit(part),
    context: part.context,
    signals: part.signals,
    paths: [...part.files.keys()],
    language: part.language,
  }
}

export async function combine(source: Source, entry: string, host: File) {
  if (!source.pin) throw Error('Check the source package first.')
  const part = await borrow(await bytes(source.file), entry, { pin: source.pin })
  const hostData = await bytes(host)
  const { preview, added, changed, affected, contextChanged } = await audition(hostData, part)
  const base = await unpack(hostData)
  const clean = await unpack(preview.data, preview.id)
  const files = new Map(clean.files)
  const record = await credit(part)
  const path = 'statements/' + record.name
  // Keep the receiving work's provenance. Never import the donor's programs or unrelated statements.
  for (const [p, body] of base.files) if (p.startsWith('statements/')) files.set(p, body)
  if (files.has(path) && (await digest(files.get(path)!)) !== (await digest(record.body)))
    throw Error('The receiving package has a conflicting record for this part.')
  files.set(path, record.body)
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

export type Request =
  | { op: 'open'; source: Source; evidence?: Evidence; part?: ListedPart }
  | { op: 'edit'; source: Source; edit: Edit }
  | { op: 'part'; source: Source; entry: string }
  | { op: 'combine'; source: Source; entry: string; host: File }
export function run(request: Request) {
  switch (request.op) {
    case 'open':
      return examine(request.source, request.evidence, request.part)
    case 'edit':
      return change(request.source, request.edit)
    case 'part':
      return selection(request.source, request.entry)
    case 'combine':
      return combine(request.source, request.entry, request.host)
  }
}
