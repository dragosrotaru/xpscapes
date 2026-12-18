import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_LATER_PROOFS, encodeRelease, keptChains, recordId, type Release } from '../../../deps.ts'
import { toBase64 } from '../../shared/_domain/bytes.ts'
import { MAX_FOLDER_PROOFS, laterProofs } from './later.ts'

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
/** The IDs of the releases of a list of proof texts. */
const idsOf = async (texts: readonly string[]) => {
  const out: string[] = []
  for (const text of texts) {
    const bytes = Uint8Array.from(atob((JSON.parse(text) as { bytes: string }).bytes), (c) => c.charCodeAt(0))
    out.push(await recordId('stmt1', bytes))
  }
  return out
}

describe('the proofs of later releases in the folder of a proof (only a reader of files)', () => {
  it('gives the texts of the later releases of the same project and branch, the lowest number first', async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const r2 = await make(r1)
    const r3 = await make(r2)
    const file = write('r0.proof.json', r0)
    // The names do not give the order.
    write('z-r1.proof.json', r1)
    write('a-r2.proof.json', r2)
    write('m-r3.proof.json', r3)
    write('other-project.proof.json', await make(r0, { project: 'project1:other' }, '2'))
    write('other-branch.proof.json', await make(r0, { branch: 'branch1:other' }, '3'))
    expect(await idsOf(await laterProofs(file, r0.bytes))).toEqual([r1.id, r2.id, r3.id])
    expect(await idsOf(await laterProofs(file, r2.bytes))).toEqual([r3.id])
    expect(await laterProofs(file, r3.bytes)).toEqual([])
    // The text of each proof file goes to the one walk of scape-core as it is.
    expect(JSON.parse((await laterProofs(file, r2.bytes))[0]!)).toEqual({ bytes: toBase64(r3.bytes), signatures: [] })
    // The one walk of scape-core finds the chain to a kept release in these texts.
    const chains = await keptChains(r0.bytes, await laterProofs(file, r0.bytes), [r2.id])
    expect(chains.map((chain) => chain.map((item) => item.id))).toEqual([[r1.id, r2.id]])
  })

  it('skips a link, a folder, a file that is not a proof, a file that is not a release and a copy', async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const r2 = await make(r1)
    const file = write('r0.proof.json', r0)
    const outside = mkdtempSync(join(tmpdir(), 'later-outside-'))
    try {
      // r1 only through a link: the command does not follow it.
      symlinkSync(write('r1.proof.json', r1, outside), join(dir, 'r1.proof.json'))
      write('r2.proof.json', r2)
      write('r2-copy.proof.json', r2)
      mkdirSync(join(dir, 'folder.proof.json'))
      writeFileSync(join(dir, 'junk.proof.json'), 'not json')
      writeFileSync(
        join(dir, 'empty.proof.json'),
        JSON.stringify({ bytes: toBase64(new Uint8Array([1])), signatures: [] }),
      )
      writeFileSync(join(dir, 'bytes.proof.json'), new Uint8Array([0xff, 0xfe, 0x00]))
      expect(await idsOf(await laterProofs(file, r0.bytes))).toEqual([r2.id])
      // The plain file makes the list whole.
      rmSync(join(dir, 'r1.proof.json'))
      write('r1.proof.json', r1)
      expect(await idsOf(await laterProofs(file, r0.bytes))).toEqual([r1.id, r2.id])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('gives nothing for a proof that is not a release, and for a folder that is gone', async () => {
    expect(await laterProofs(join(dir, 'x.proof.json'), new Uint8Array([1, 2, 3]))).toEqual([])
    const r0 = await make(undefined)
    expect(await laterProofs(join(dir, 'gone', 'r0.proof.json'), r0.bytes)).toEqual([])
  })

  it(`gives at most ${MAX_LATER_PROOFS} texts: the releases right after this one`, async () => {
    const r0 = await make(undefined)
    const file = write('r0.proof.json', r0)
    let before = r0
    const made: Made[] = []
    for (let i = 0; i < MAX_LATER_PROOFS + 2; i++) {
      before = await make(before)
      made.push(before)
      // The names put the newest releases first.
      write(`r${String(MAX_LATER_PROOFS + 2 - i).padStart(5, '0')}.proof.json`, before)
    }
    const texts = await laterProofs(file, r0.bytes)
    expect(texts).toHaveLength(MAX_LATER_PROOFS)
    expect(await idsOf(texts)).toEqual(made.slice(0, MAX_LATER_PROOFS).map((one) => one.id))
  }, 120_000)

  it(`looks at most at ${MAX_FOLDER_PROOFS} proof files, and reads no FIFO and no huge file`, async () => {
    const r0 = await make(undefined)
    const r1 = await make(r0)
    const file = write('zz-r0.proof.json', r0)
    execFileSync('mkfifo', [join(dir, 'fifo.proof.json')])
    writeFileSync(join(dir, 'huge.proof.json'), '')
    truncateSync(join(dir, 'huge.proof.json'), 4 * 1024 * 1024 * 1024)
    // The files are looked at in the order of their names: r1 comes after the limit.
    for (let i = 0; i < MAX_FOLDER_PROOFS - 2; i++)
      writeFileSync(join(dir, `a${String(i).padStart(5, '0')}.proof.json`), '{}')
    write('z-r1.proof.json', r1)
    const began = Date.now()
    expect(await laterProofs(file, r0.bytes)).toEqual([])
    rmSync(join(dir, 'a00000.proof.json'))
    expect(await idsOf(await laterProofs(file, r0.bytes))).toEqual([r1.id])
    expect(Date.now() - began).toBeLessThan(60_000)
  }, 120_000)
})
