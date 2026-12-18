/**
 * Writes vectors.json again from the code. It keeps the name, the entry and the files of each vector and each
 * relation as they are, and it computes `closure2` and `bytes`. A relation states the intent: when a relation does
 * not hold for the new IDs, the tool stops and writes nothing.
 * Run from the root: node packages/scape-core/conformance/closure/generate.ts, then format the file with oxfmt.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { closureBytes, closureId, type ClosureFile } from '../../src/modules/package/_domain/closure.ts'
import { digest, pack, playback, unpack } from '../../src/modules/package/_domain/package.ts'
import { borrow } from '../../src/modules/package/_domain/reuse.ts'
import { closure, inspect } from '../../src/modules/scape/_domain/inspect.ts'

type File = { text: string } | { base64: string }
type Vector = {
  name: string
  entry: string
  files: Record<string, File>
  closure2: string
  bytes: string
}
type Relation = { a: string; b: string; closure2: 'equal' | 'different' }
type Vectors = { about: string; closure2: string; vectors: Vector[]; relations: Relation[] }

const path = new URL('./vectors.json', import.meta.url)
const before = JSON.parse(readFileSync(path, 'utf8')) as Vectors

function body(file: File): Uint8Array<ArrayBuffer> {
  return 'text' in file ? new TextEncoder().encode(file.text) : new Uint8Array(Buffer.from(file.base64, 'base64'))
}

const vectors: Vector[] = []
for (const vector of before.vectors) {
  const item = await pack(new Map(Object.entries(vector.files).map(([name, file]) => [name, body(file)])))
  const part = await borrow(item.data, vector.entry, { pin: item.id })
  // The input of the ID, built as `select` in reuse.ts builds it.
  const pkg = await unpack(item.data, item.id)
  const view = playback(pkg)
  const { texts, media } = view.snapshot
  view.close()
  const names = Object.keys(media)
  const needs = closure(inspect(texts, {}, names), vector.entry, names)
  const pathOf = new Map<string, string>()
  for (const p of pkg.files.keys())
    if (p.startsWith('content/')) pathOf.set(p.slice('content/'.length, p.lastIndexOf('.')), p)
  const files: Record<string, ClosureFile> = {}
  for (const name of needs.files) {
    const p = pathOf.get(name)
    const bytes = p === undefined ? undefined : pkg.files.get(p)
    if (p === undefined || bytes === undefined) throw Error(vector.name + ': no file for ' + name)
    files[name] = { digest: await digest(bytes), extension: p.slice(p.lastIndexOf('.') + 1) }
  }
  const input = { root: vector.entry, closure: needs, texts, files }
  const id = await closureId(input)
  if (id !== part.id) throw Error(vector.name + ': the input here is not the input of borrow.')
  vectors.push({
    name: vector.name,
    entry: vector.entry,
    files: vector.files,
    closure2: id,
    bytes: Buffer.from(closureBytes(input)).toString('hex'),
  })
}

const byName = new Map(vectors.map((vector) => [vector.name, vector]))
for (const relation of before.relations) {
  const a = byName.get(relation.a)
  const b = byName.get(relation.b)
  if (!a || !b) throw Error(`The relation of ${relation.a} and ${relation.b} names no vector.`)
  const now = a.closure2 === b.closure2 ? 'equal' : 'different'
  if (now !== relation.closure2)
    throw Error(`The relation says that ${a.name} and ${b.name} are ${relation.closure2}, but their IDs are ${now}.`)
}

writeFileSync(path, JSON.stringify({ ...before, vectors }, null, 2) + '\n')
const changed = before.vectors
  .filter((v) => {
    const now = byName.get(v.name)
    return now && (now.closure2 !== v.closure2 || now.bytes !== v.bytes)
  })
  .map((v) => v.name)
process.stdout.write(`${vectors.length} vectors written. Changed ID or bytes: ${changed.join(', ') || 'none'}.\n`)
