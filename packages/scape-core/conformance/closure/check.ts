/** Run with Node 24 from the project root. It reads only vectors.json and needs no network. */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { decodeCanonical, domainSha256, readCanonicalRecord } from '@xpscapes/protocol/canonical'
import { pack } from '../../src/modules/package/_domain/package.ts'
import { borrow } from '../../src/modules/package/_domain/reuse.ts'
import { independentFaults } from './independent.ts'

type File = { text: string } | { base64: string }
type Vector = {
  name: string
  entry: string
  files: Record<string, File>
  closure1: string
  closure2: string
  bytes: string
}
type Relation = { a: string; b: string; closure1: 'equal' | 'different'; closure2: 'equal' | 'different' }

const { vectors, relations } = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')) as {
  vectors: Vector[]
  relations: Relation[]
}

function body(file: File): Uint8Array<ArrayBuffer> {
  return 'text' in file ? new TextEncoder().encode(file.text) : new Uint8Array(Buffer.from(file.base64, 'base64'))
}

for (const vector of vectors) {
  const item = await pack(new Map(Object.entries(vector.files).map(([path, file]) => [path, body(file)])))
  const part = await borrow(item.data, vector.entry, { pin: item.id })
  assert.equal(part.ids[1], vector.closure1, vector.name + ': closure1')
  assert.equal(part.ids[2], vector.closure2, vector.name + ': closure2')
  // The closure2 ID is the hash of these bytes, so the code gave the same bytes.
  const bytes = new Uint8Array(Buffer.from(vector.bytes, 'hex'))
  assert.equal('closure2:' + (await domainSha256('xpscapes:closure2', bytes)), vector.closure2, vector.name + ': bytes')
  const { fields } = readCanonicalRecord(decodeCanonical(bytes), 'closure')
  assert.deepEqual(fields.get('v'), { kind: 'int', value: 2n }, vector.name + ': v')
  assert.deepEqual(fields.get('root'), { kind: 'str', value: vector.entry }, vector.name + ': root')
  // A second reading with its own csexp1 code and node:crypto: it shares nothing with the code above.
  assert.deepEqual(independentFaults(vector), [], vector.name + ': independent check')
}

const byName = new Map(vectors.map((vector) => [vector.name, vector]))
for (const relation of relations) {
  const a = byName.get(relation.a)
  const b = byName.get(relation.b)
  assert(a && b, relation.a + ' ' + relation.b)
  for (const version of ['closure1', 'closure2'] as const)
    assert.equal(a[version] === b[version], relation[version] === 'equal', `${a.name}, ${b.name}: ${version}`)
}

process.stdout.write(`PASS ${vectors.length} closure vectors and ${relations.length} relations\n`)
