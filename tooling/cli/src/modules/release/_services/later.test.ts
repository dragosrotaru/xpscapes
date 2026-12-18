import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { encodeRelease, recordId, type Release } from '../../../deps.ts'
import { toBase64 } from '../../shared/_domain/bytes.ts'
import { MAX_CHAINS, MAX_FOLDER_PROOFS, laterChains } from './later.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'later-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const base: Release = {
  v: 1,
  kind: 'release',
  project: 'project1:night-walk',
  branch: 'branch1:main',
  commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
  manifest: 'sha256:' + 'b'.repeat(64),
  previous: null,
  sequence: 0,
  policy: 'policy1:' + 'c'.repeat(64),
  signers: [{ person: 'keylog1:' + 'd'.repeat(64), keylog: 'keylog1:' + 'd'.repeat(64) }],
}

type Made = { id: string; bytes: Uint8Array; sequence: number }
/** A release after `before` (or the first one). `mark` makes the commit, and so the ID, unique. */
async function make(before: Made | undefined, fields: Partial<Release> = {}, mark = '1'): Promise<Made> {
  const release: Release = {
    ...base,
    previous: before?.id ?? null,
    sequence: before ? before.sequence + 1 : 0,
    commit: { algorithm: 'sha1', id: mark.repeat(40).slice(0, 40) },
    ...fields,
  }
  const bytes = encodeRelease(release)
  return { id: await recordId('stmt1', bytes), bytes, sequence: release.sequence }
}

const write = (name: string, made: Made, folder = dir) => {
  const file = join(folder, name)
  writeFileSync(file, JSON.stringify({ bytes: toBase64(made.bytes), signatures: [] }))
  return file
}
const ids = (chains: { id: string }[][]) => chains.map((chain) => chain.map((item) => item.id))

describe('the releases after a release in the folder of its proof', () => {
  it('follow the chain by the release before, the number, the project and the branch', async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const r2 = await make(r1)
    const r3 = await make(r2)
    const file = write('r0.proof.json', r0)
    write('r1.proof.json', r1)
    write('r2.proof.json', r2)
    write('r3.proof.json', r3)
    expect(ids(await laterChains(file, r0.bytes))).toEqual([[r1.id, r2.id, r3.id]])
    expect(ids(await laterChains(file, r2.bytes))).toEqual([[r3.id]])
    expect(await laterChains(file, r3.bytes)).toEqual([])
    // The text of each proof file goes to the reader of scape-core.
    const first = (await laterChains(file, r0.bytes))[0]![0]!
    expect(JSON.parse(first.text)).toMatchObject({ signatures: [] })
  })

  it('stop at another project or branch, a wrong number and a gap', async () => {
    const r0 = await make(undefined)
    const file = write('r0.proof.json', r0)
    write('other-project.proof.json', await make(r0, { project: 'project1:other' }, '2'))
    write('other-branch.proof.json', await make(r0, { branch: 'branch1:other' }, '3'))
    write('wrong-number.proof.json', await make(r0, { sequence: 2 }, '4'))
    const r1 = await make(r0)
    const r2 = await make(r1)
    // r1 is not in the folder: r2 alone does not follow r0.
    write('r2.proof.json', r2)
    expect(await laterChains(file, r0.bytes)).toEqual([])
  })

  it('skip a link, a folder, a file that is not a proof and a file that is not a release', async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const r2 = await make(r1)
    const file = write('r0.proof.json', r0)
    const outside = mkdtempSync(join(tmpdir(), 'later-outside-'))
    try {
      // r1 only through a link: the command does not follow it.
      symlinkSync(write('r1.proof.json', r1, outside), join(dir, 'r1.proof.json'))
      write('r2.proof.json', r2)
      expect(await laterChains(file, r0.bytes)).toEqual([])
      mkdirSync(join(dir, 'folder.proof.json'))
      writeFileSync(join(dir, 'junk.proof.json'), 'not json')
      writeFileSync(
        join(dir, 'empty.proof.json'),
        JSON.stringify({ bytes: toBase64(new Uint8Array([1])), signatures: [] }),
      )
      writeFileSync(join(dir, 'bytes.proof.json'), new Uint8Array([0xff, 0xfe, 0x00]))
      expect(await laterChains(file, r0.bytes)).toEqual([])
      // The plain file makes the chain whole.
      rmSync(join(dir, 'r1.proof.json'))
      write('r1.proof.json', r1)
      expect(ids(await laterChains(file, r0.bytes))).toEqual([[r1.id, r2.id]])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('give one chain for each way of a split, the longest one first', async () => {
    const r0 = await make(undefined)
    const a1 = await make(r0, {}, '5')
    const b1 = await make(r0, {}, '6')
    const b2 = await make(b1, {}, '7')
    const file = write('r0.proof.json', r0)
    write('a1.proof.json', a1)
    write('b1.proof.json', b1)
    write('b2.proof.json', b2)
    expect(ids(await laterChains(file, r0.bytes))).toEqual([[b1.id, b2.id], [a1.id]])
  })

  it(`give at most ${MAX_CHAINS} chains`, async () => {
    const r0 = await make(undefined)
    const file = write('r0.proof.json', r0)
    for (let i = 0; i < MAX_CHAINS + 4; i++)
      write(`s${i}.proof.json`, await make(r0, {}, i.toString(16).padStart(2, '0')))
    expect(await laterChains(file, r0.bytes)).toHaveLength(MAX_CHAINS)
  })

  it(`read at most ${MAX_FOLDER_PROOFS} proof files`, async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const file = write('zz-r0.proof.json', r0)
    // The files are read in the order of their names: r1 comes after the limit.
    for (let i = 0; i < MAX_FOLDER_PROOFS; i++)
      writeFileSync(join(dir, `a${String(i).padStart(5, '0')}.proof.json`), '{}')
    write('z-r1.proof.json', r1)
    expect(await laterChains(file, r0.bytes)).toEqual([])
    rmSync(join(dir, 'a00000.proof.json'))
    expect(ids(await laterChains(file, r0.bytes))).toEqual([[r1.id]])
  }, 120_000)

  it('give nothing for a proof that is not a release, and for a folder that is gone', async () => {
    expect(await laterChains(join(dir, 'x.proof.json'), new Uint8Array([1, 2, 3]))).toEqual([])
    const r0 = await make(undefined)
    expect(await laterChains(join(dir, 'gone', 'r0.proof.json'), r0.bytes)).toEqual([])
  })
})

describe('the chains to a kept release', () => {
  it('find the chain of a kept release behind many longer side chains', async () => {
    const r0 = await make(undefined)
    const file = write('r0.proof.json', r0)
    const r1 = await make(r0)
    const r2 = await make(r1)
    write('r1.proof.json', r1)
    write('r2.proof.json', r2)
    for (let side = 0; side < MAX_CHAINS + 4; side++) {
      let before = r0
      for (let step = 0; step < 4; step++) {
        before = await make(before, {}, side.toString(16).padStart(2, '0') + step)
        write(`s${side}-${step}.proof.json`, before)
      }
    }
    // Without the kept IDs the side chains fill the list.
    expect(ids(await laterChains(file, r0.bytes)).some((chain) => chain.includes(r2.id))).toBe(false)
    expect(ids(await laterChains(file, r0.bytes, new Set([r2.id])))).toEqual([[r1.id, r2.id]])
    // A kept ID in the middle gives the chain to it; a kept ID that is not in the folder gives nothing.
    expect(ids(await laterChains(file, r0.bytes, new Set([r1.id])))).toEqual([[r1.id]])
    expect(await laterChains(file, r0.bytes, new Set(['stmt1:' + 'f'.repeat(64)]))).toEqual([])
    // A kept release before this one, or this one, gives nothing.
    expect(await laterChains(join(dir, 'r2.proof.json'), r2.bytes, new Set([r0.id, r1.id, r2.id]))).toEqual([])
  })

  it('give nothing over a gap, another project or branch, or a wrong number', async () => {
    const r0 = await make(undefined)
    const file = write('r0.proof.json', r0)
    const r1 = await make(r0)
    const r2 = await make(r1)
    write('r2.proof.json', r2)
    expect(await laterChains(file, r0.bytes, new Set([r2.id]))).toEqual([])
    const p1 = await make(r0, { project: 'project1:other' }, '2')
    write('p1.proof.json', p1)
    const p2 = await make(p1, { project: 'project1:other' }, '2')
    write('p2.proof.json', p2)
    const w1 = await make(r0, { sequence: 5 }, '3')
    write('w1.proof.json', w1)
    expect(await laterChains(file, r0.bytes, new Set([p1.id, p2.id, w1.id]))).toEqual([])
  })

  it('read no FIFO, no huge file and no file twice, and stay quick with 10,001 files', async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const file = write('r0.proof.json', r0)
    execFileSync('mkfifo', [join(dir, 'fifo.proof.json')])
    writeFileSync(join(dir, 'huge.proof.json'), '')
    truncateSync(join(dir, 'huge.proof.json'), 4 * 1024 * 1024 * 1024)
    write('r1.proof.json', r1)
    write('r1-copy.proof.json', r1)
    for (let i = 0; i < 10_001 - 5; i++) writeFileSync(join(dir, `n${String(i).padStart(5, '0')}.proof.json`), '{}')
    const began = Date.now()
    expect(ids(await laterChains(file, r0.bytes, new Set([r1.id])))).toEqual([[r1.id]])
    expect(Date.now() - began).toBeLessThan(60_000)
  }, 120_000)
})
