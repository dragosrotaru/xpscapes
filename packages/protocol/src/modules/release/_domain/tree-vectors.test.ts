import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { UNICODE_DATA_SHA256 } from '../_constants/unicode-16.ts'
import {
  caseItems,
  checkVectors,
  readUnicodeData,
  Tree1Reader,
  type CaseResult,
  type Fault,
  type TarCase,
  type TreeCase,
  type VectorFile,
} from '../../../../conformance/tree1/independent.ts'
import { encodeTree, foldKey, sortListing, TreeFault, treeId, treeListingFault, type TreeEntry } from './tree.ts'

const vectors = JSON.parse(
  readFileSync(new URL('../../../../test-vectors/tree1-v1.json', import.meta.url), 'utf8'),
) as VectorFile
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** The answer of tree.ts for a tree case. */
async function real(c: TreeCase): Promise<TreeCase['expect']> {
  const items = caseItems(c)
  if (c.form === 'listing') return treeListingFault(items) ?? { code: 'none', text: '' }
  try {
    const entries = items as TreeEntry[]
    const id = await treeId(entries)
    return 'record' in c.expect ? { id, record: hex(encodeTree(entries)) } : { id }
  } catch (error) {
    if (error instanceof TreeFault) return { code: error.code, text: error.text }
    throw error
  }
}

/** The fold keys of tree.ts of each path and folder of a case. */
function keysOf(c: TreeCase): Set<string> {
  const out = new Set<string>()
  for (const { path } of caseItems(c)) {
    const parts = new TextDecoder().decode(path).split('/')
    for (let i = 1; i <= parts.length; i++)
      out.add(hex(new TextEncoder().encode(parts.slice(0, i).map(foldKey).join('/'))))
  }
  return out
}

/** The answer of a tar case in one line: the ID, or the code and the text. */
const tarAnswerOf = (name: string) => {
  const c = vectors.tar.find((x) => x.name === name)
  if (!c) return 'missing'
  return 'code' in c.expect ? c.expect.code + ' ' + c.expect.text : c.expect.id
}
const names = (results: CaseResult[], status: CaseResult['status']) =>
  results.filter((r) => r.status === status).map((r) => r.name)
const failures = (results: CaseResult[]) =>
  results.filter((r) => r.status === 'failed').map((r) => r.name + ': ' + r.detail)

describe('tree1 vectors', () => {
  it('name the Unicode data of tree.ts', () => {
    expect(vectors.unicodeData).toBe(UNICODE_DATA_SHA256)
    expect(vectors.valid.length).toBeGreaterThan(10)
    expect(vectors.refused.length).toBeGreaterThan(100)
    expect(vectors.tar.length).toBeGreaterThan(60)
  })

  it('have a second reader that imports nothing of tree.ts or its constants', () => {
    const source = readFileSync(new URL('../../../../conformance/tree1/independent.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])
    expect(imports).toEqual(['node:crypto', 'node:fs', 'node:url'])
  })

  it('give the ID of the example of the guide', () => {
    expect(vectors.valid[0]!.expect).toMatchObject({
      id: 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38',
    })
  })

  it('hold for tree.ts: each valid and refused case', { timeout: 60000 }, async () => {
    const wrong: string[] = []
    for (const c of [...vectors.valid, ...vectors.refused]) {
      const got = await real(c)
      const want = { ...c.expect }
      if ('keys' in want) {
        const known = keysOf(c)
        const keys = (want as Fault).keys!
        if (keys.length !== 2 || keys[0] !== keys[1] || !known.has(keys[0]!)) wrong.push(c.name + ': keys')
        delete (want as Fault).keys
      }
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(c.name + ': ' + JSON.stringify(got))
    }
    expect(wrong).toEqual([])
  })

  it('hold for tree.ts after the tar listing of the second reader', { timeout: 60000 }, async () => {
    // The tar reader of the page is in the site. Here tree.ts checks each archive that reaches step 9 of the
    // mapping (docs/packages/protocol/tree1.md, 'The mapping').
    const reader = new Tree1Reader()
    const wrong: string[] = []
    let checked = 0
    for (const c of vectors.tar) {
      const listing = reader.tarListing(new Uint8Array(Buffer.from(c.tar.base64, 'base64')), c.tar.length)
      if (!('entries' in listing)) continue
      checked++
      let got: TarCase['expect']
      try {
        const entries = sortListing(listing.entries)
        got = { entries: entries.length, id: await treeId(entries) }
      } catch (error) {
        if (!(error instanceof TreeFault)) throw error
        got = { code: error.code, text: error.text }
      }
      const want = 'code' in c.expect ? { code: c.expect.code, text: c.expect.text } : c.expect
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(c.name + ': ' + JSON.stringify(got))
    }
    expect(wrong).toEqual([])
    expect(checked).toBeGreaterThan(15)
  })

  it('hold for the second reader, with nothing skipped', { timeout: 60000 }, () => {
    const results = checkVectors(vectors)
    expect(failures(results)).toEqual([])
    expect(names(results, 'skipped')).toEqual([])
    expect(results.length).toBe(1 + vectors.valid.length + vectors.refused.length + vectors.tar.length)
  })

  it('are skipped by name, never passed, by a reader that lacks the folding', { timeout: 60000 }, () => {
    const results = checkVectors(vectors, { lacks: ['fold'] })
    const all = [...vectors.valid, ...vectors.refused, ...vectors.tar]
    expect(failures(results)).toEqual([])
    expect(names(results, 'skipped')).toEqual(all.filter((c) => c.needs.includes('fold')).map((c) => c.name))
    expect(names(results, 'skipped').length).toBeGreaterThan(20)
  })

  it('are skipped by name, never passed, by a reader that lacks normalization', { timeout: 60000 }, () => {
    const results = checkVectors(vectors, { lacks: ['normalize'] })
    const all = [...vectors.valid, ...vectors.refused, ...vectors.tar]
    expect(failures(results)).toEqual([])
    expect(names(results, 'skipped')).toEqual(all.filter((c) => c.needs.includes('normalize')).map((c) => c.name))
  })

  it('pin each tar detail that the mapping fixes for the reader of the site', () => {
    const example = 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38'
    // 1. The limits in the order F1, F4, F5, F6, F7: F4 before F5, and F5 before F6.
    expect(tarAnswerOf('tar-limits-path-before-size')).toMatch(/^path-long The path p\/q+ is longer than 1024 bytes\.$/)
    expect(tarAnswerOf('tar-pax-size-8g')).toBe('file-big The file big is larger than 1 GiB.')
    // 2. A number ends at its first NUL or space.
    expect(tarAnswerOf('tar-numbers-end')).toBe(example)
    // 3. The .gitattributes files in the order of their paths, not of the archive.
    expect(tarAnswerOf('tar-attributes-path-order')).toMatch(/^tar-attributes a\/\.gitattributes sets ident\. /)
    // 4. An x header with a body of zero length changes nothing. 5. A g header with an empty body is T9.
    expect(tarAnswerOf('tar-pax-empty')).toBe(example)
    expect(tarAnswerOf('tar-global-empty')).toMatch(/^pax-global /)
    // 6. T20 from the length that is known before the read.
    expect(tarAnswerOf('tar-big')).toMatch(/^tar-big /)
  })

  it('fail in the second reader when the Unicode data changes', () => {
    const changed = structuredClone(readUnicodeData())
    // The fold row of the long s: U+017F folds to s. Another target breaks the two collisions with a long s.
    const row = changed.fold.find(([c]) => c === '017F')!
    row[2] = '0074'
    const results = checkVectors(vectors, { data: changed })
    expect(names(results, 'failed')).toEqual(['unicode data', 'F16: s and long s', 'F16: plugins/ and pluginſ/'])
  })
})
