/**
 * Each command that checks a release with the proofs of the later releases in the folder of its proof gives the
 * answer of `openRelease` (through `xpscapes verify`) for the same folder: `sign --proof`, `publish`, and
 * `verify --accept`. A refusal signs nothing and writes nothing. One device key counts for one person, and a later
 * release that a key log keeps can add or take away an approval (docs/tooling/cli.md, 'What `sign --proof`
 * refuses').
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, encodeRelease, recordId, type Release } from '../../deps.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { contact, snapshot, world, type Who } from '../owners/testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { proofFromJson, proofToJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 300_000

let w: Awaited<ReturnType<typeof world>> | undefined
afterEach(() => {
  w?.cleanup()
  w = undefined
})

/** Gives `to` the device key `a` of `from`: the signer of `to` signs through the signer of `from`. */
function share(from: Who, to: Who): string {
  const key = readKeyFile(join(from.t.dir, 'keys', 'a'))
  const [type, data] = readFileSync(key.path + '.pub', 'utf8').split(' ')
  return to.t.addKey('shared', `${type} ${data}`, (bytes, namespace) => from.t.env.signer.sign(key, namespace, bytes))
    .path
}

const own = (who: Who, name: string) => join(who.t.dir, 'keys', name)

/** The later releases that a world can hold: `previous` names a label, '0' or a release that does not exist. */
const LATER = {
  r1: { sequence: 1, previous: '0', commit: 'e' },
  r2: { sequence: 2, previous: 'r1', commit: 'e' },
  r3: { sequence: 3, previous: 'r2', commit: 'e' },
  f1: { sequence: 1, previous: '0', commit: 'f' },
  f2: { sequence: 2, previous: 'f1', commit: 'f' },
  x1: { sequence: 1, previous: 'none', commit: 'd' },
  x2: { sequence: 2, previous: 'x1', commit: 'd' },
} as const
type Label = keyof typeof LATER

type Spec = {
  name: string
  threshold: 1 | 2
  /** B holds the device key of A, and the proof holds the signature of that key for B too. */
  shared: boolean
  /** B removes the shared key and keeps these releases (`[]`: --keep-nothing). Absent: B keeps the key. */
  b?: Label[]
  /** A removes its key `a` and keeps these releases (`[]`: --keep-nothing). Absent: A keeps the key. */
  a?: Label[]
  /** The later proofs in the folder: label and file name (the name gives the order of the folder). */
  files: [Label, string][]
  /** C holds the device key of A too and approves with it. */
  c?: boolean
}

const worlds: Spec[] = [
  {
    name: 'no removal, no later proof',
    threshold: 1,
    shared: false,
    files: [],
  },
  {
    name: 'no removal, a chain of later proofs',
    threshold: 1,
    shared: false,
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'A removed its key, keeps nothing',
    threshold: 1,
    shared: false,
    a: [],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'A removed its key, keeps r1, r1 held',
    threshold: 1,
    shared: false,
    a: ['r1'],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'A removed its key, keeps r1, nothing held',
    threshold: 1,
    shared: false,
    a: ['r1'],
    files: [],
  },
  {
    name: 'A removed its key, keeps r2, chain held in order',
    threshold: 1,
    shared: false,
    a: ['r2'],
    files: [
      ['r1', 'a.proof.json'],
      ['r2', 'b.proof.json'],
    ],
  },
  {
    name: 'A removed its key, keeps r2, chain held in reverse order',
    threshold: 1,
    shared: false,
    a: ['r2'],
    files: [
      ['r2', 'a.proof.json'],
      ['r1', 'b.proof.json'],
    ],
  },
  {
    name: 'A removed its key, keeps r2, r1 missing',
    threshold: 1,
    shared: false,
    a: ['r2'],
    files: [['r2', 'r2.proof.json']],
  },
  {
    name: 'A removed its key, keeps a release that does not belong',
    threshold: 1,
    shared: false,
    a: ['x2'],
    files: [
      ['x1', 'x1.proof.json'],
      ['x2', 'x2.proof.json'],
    ],
  },
  {
    name: 'A removed its key, keeps a fork and the main chain',
    threshold: 1,
    shared: false,
    a: ['r2', 'f1'],
    files: [
      ['f1', 'a.proof.json'],
      ['r1', 'b.proof.json'],
      ['r2', 'c.proof.json'],
    ],
  },
  {
    name: 'shared key, no removal',
    threshold: 1,
    shared: true,
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, B removed it, keeps nothing',
    threshold: 1,
    shared: true,
    b: [],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, B removed it, keeps r1, r1 held',
    threshold: 1,
    shared: true,
    b: ['r1'],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, B removed it, keeps r1, nothing held',
    threshold: 1,
    shared: true,
    b: ['r1'],
    files: [],
  },
  {
    name: 'shared key, B keeps r1, threshold 2',
    threshold: 2,
    shared: true,
    b: ['r1'],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, B keeps nothing, threshold 2',
    threshold: 2,
    shared: true,
    b: [],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, B keeps r3, chain in order',
    threshold: 1,
    shared: true,
    b: ['r3'],
    files: [
      ['r1', '1.proof.json'],
      ['r2', '2.proof.json'],
      ['r3', '3.proof.json'],
    ],
  },
  {
    name: 'shared key, B keeps r3, chain in reverse order',
    threshold: 1,
    shared: true,
    b: ['r3'],
    files: [
      ['r3', '1.proof.json'],
      ['r2', '2.proof.json'],
      ['r1', '3.proof.json'],
    ],
  },
  {
    name: 'shared key, B keeps r3, r2 missing',
    threshold: 1,
    shared: true,
    b: ['r3'],
    files: [
      ['r1', '1.proof.json'],
      ['r3', '3.proof.json'],
    ],
  },
  {
    name: 'shared key, B keeps a release that does not belong',
    threshold: 1,
    shared: true,
    b: ['x2'],
    files: [
      ['x1', 'x1.proof.json'],
      ['x2', 'x2.proof.json'],
    ],
  },
  {
    name: 'shared key, A and B removed it, keep r1',
    threshold: 1,
    shared: true,
    a: ['r1'],
    b: ['r1'],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, A keeps r1, B keeps nothing',
    threshold: 1,
    shared: true,
    a: ['r1'],
    b: [],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'shared key, two chains: the first fails, the second verifies',
    threshold: 1,
    shared: true,
    a: ['r2', 'f1'],
    b: ['r2'],
    files: [
      ['r1', 'a.proof.json'],
      ['r2', 'b.proof.json'],
      ['f1', 'c.proof.json'],
    ],
  },
  {
    name: 'shared key, two chains: the first fails, the second verifies, other order',
    threshold: 1,
    shared: true,
    a: ['r2', 'f1'],
    b: ['r2'],
    files: [
      ['f1', 'a.proof.json'],
      ['r2', 'b.proof.json'],
      ['r1', 'c.proof.json'],
    ],
  },
  {
    name: 'shared key, two chains: the first verifies, the second fails',
    threshold: 1,
    shared: true,
    a: ['r2', 'f1'],
    b: ['f1'],
    files: [
      ['r1', 'a.proof.json'],
      ['r2', 'b.proof.json'],
      ['f1', 'c.proof.json'],
    ],
  },
  {
    name: 'shared key, two chains that both fail',
    threshold: 1,
    shared: true,
    a: ['r2', 'f2'],
    b: ['r2', 'f2'],
    files: [
      ['r1', 'a.proof.json'],
      ['r2', 'b.proof.json'],
      ['f1', 'c.proof.json'],
      ['f2', 'd.proof.json'],
    ],
  },
  {
    name: 'shared key, B keeps a fork, the main chain is held too',
    threshold: 1,
    shared: true,
    b: ['f1'],
    files: [
      ['r1', 'a.proof.json'],
      ['f1', 'b.proof.json'],
    ],
  },
  {
    name: 'shared key, B keeps r1 and a release that does not belong',
    threshold: 1,
    shared: true,
    b: ['r1', 'x2'],
    files: [
      ['x1', 'a.proof.json'],
      ['x2', 'b.proof.json'],
      ['r1', 'c.proof.json'],
    ],
  },
  {
    name: 'shared key, A keeps r1 alone, B keeps the key',
    threshold: 1,
    shared: true,
    a: ['r1'],
    files: [['r1', 'r1.proof.json']],
  },
  {
    name: 'A removed its key, keeps f2 and r1, threshold 2',
    threshold: 2,
    shared: false,
    a: ['f2', 'r1'],
    files: [
      ['f2', 'a.proof.json'],
      ['f1', 'b.proof.json'],
      ['r1', 'c.proof.json'],
    ],
  },
  {
    name: 'C approves with the key of A, threshold 1',
    threshold: 1,
    shared: false,
    c: true,
    files: [],
  },
  {
    name: 'C approves with the key of A, threshold 2',
    threshold: 2,
    shared: false,
    c: true,
    files: [],
  },
]

/** Builds a world: A signs release 0 and names B and C; the later proofs go into releases/. */
async function build(spec: Spec) {
  w = await world(['A', 'B', 'C'], ['A', 'B', 'C'], spec.threshold)
  const [A, B, C] = ['A', 'B', 'C'].map((label) => w!.who(label)) as [Who, Who, Who]
  let bRecovery = B.paper
  if (spec.shared) {
    const key = share(A, B)
    const next = B.t.software('spare').path
    expect(
      await B.run('rotate', '--with', B.paper, '--key', own(B, 'a'), '--backup', key, '--recovery', next + '.pub'),
    ).toBe(0)
    bRecovery = next
    B.err()
    B.out()
    await contact(A, B)
  }
  let cKey: string | undefined
  if (spec.c) {
    cKey = share(A, C)
    const next = C.t.software('spare').path
    expect(
      await C.run('rotate', '--with', C.paper, '--key', own(C, 'a'), '--backup', cKey, '--recovery', next + '.pub'),
    ).toBe(0)
    C.err()
    C.out()
    await contact(A, C)
  }
  expect(await A.run('sign', '--with', B.id, '--with', C.id, '--json')).toBe(0)
  const signed = JSON.parse(A.out()) as {
    release: string
    proof: string
    package: string
  }
  A.err()
  const proof = proofFromJson(JSON.parse(readFileSync(signed.proof, 'utf8')))
  if (spec.shared) {
    const byA = proof.signatures.find((s) => s.person === A.id)!
    writeFileSync(
      signed.proof,
      jsonText(
        proofToJson({
          bytes: proof.bytes,
          signatures: [...proof.signatures, { ...byA, person: B.id }],
        }),
      ),
    )
  }
  const record = decodeRecord(proof.bytes) as unknown as Release
  const ids = new Map<string, string>([
    ['0', signed.release],
    ['none', 'stmt1:' + '0'.repeat(64)],
  ])
  const bytes = new Map<string, Uint8Array>()
  for (const label of Object.keys(LATER) as Label[]) {
    const later = LATER[label]
    const made = encodeRelease({
      ...record,
      previous: ids.get(later.previous)!,
      sequence: later.sequence,
      commit: { algorithm: 'sha1', id: later.commit.repeat(40) },
    })
    bytes.set(label, made)
    ids.set(label, await recordId('stmt1', made))
  }
  const keep = (labels: Label[]) =>
    labels.length ? labels.flatMap((label) => ['--keep', ids.get(label)!]) : ['--keep-nothing']
  if (spec.b) {
    const next = B.t.software('spare2').path
    const argv = ['rotate', '--with', bRecovery, '--key', own(B, 'a'), '--recovery', next + '.pub', ...keep(spec.b)]
    expect(await B.run(...argv)).toBe(0)
    B.err()
    B.out()
  }
  if (spec.a) {
    const device = A.t.hardware('a2').path
    const next = A.t.software('spare2').path
    const argv = ['rotate', '--with', A.paper, '--key', device, '--recovery', next + '.pub', ...keep(spec.a)]
    expect(await A.run(...argv)).toBe(0)
    A.err()
    A.out()
  }
  await contact(C, A)
  await contact(C, B)
  for (const [label, name] of spec.files)
    writeFileSync(join(w.root, 'releases', name), jsonText(proofToJson({ bytes: bytes.get(label)!, signatures: [] })))
  C.touches()
  return { C, signed, cKey }
}

/** The exit code of `verify` (the answer of `openRelease`) for the proof in its folder. */
async function opened(C: Who, signed: { proof: string; package: string }, ...more: string[]) {
  const code = await C.run('verify', signed.package, '--proof', signed.proof, ...more)
  const text = C.err() + C.out()
  return { code, text }
}

describe('each command gives the answer of openRelease with the later proofs of the folder', () => {
  it.each(worlds.map((spec) => [spec.name, spec] as const))(
    '%s',
    async (_, spec) => {
      const { C, signed, cKey } = await build(spec)
      const truth = await opened(C, signed)

      // publish: the local check refuses exactly what openRelease refuses. With no node, a release that passes
      // the local check stops at the step "node".
      const before = snapshot(w!.root, C.t.env.home)
      const published = await C.run('publish', signed.package, '--proof', signed.proof, '--no-git')
      const said = C.err()
      C.out()
      expect(published, said).not.toBe(0)
      expect({
        local: said.includes('The step "local check" failed.'),
        text: said,
      }).toMatchObject({
        local: truth.code !== 0,
      })
      expect(C.touches()).toEqual({})
      expect(snapshot(w!.root, C.t.env.home)).toEqual(before)

      // sign --proof: with threshold 1, C approves exactly when openRelease verifies the release (with threshold 2
      // the check before the approval asks for one owner). Its answer about the whole approval is the answer of
      // openRelease on the new proof. A refusal signs nothing and writes nothing.
      const keys = cKey ? ['--key', cKey] : []
      const signedCode = await C.run('sign', '--proof', signed.proof, '--package', signed.package, '--json', ...keys)
      const signText = C.err()
      const result = C.out()
      if (spec.c) {
        // C's key is a device key of A too, and A approved with it: with C's approval it counts for none, and the
        // new proof would approve less than before. The refusal comes before the key signs: no touch, no file.
        expect({ code: signedCode, text: signText }).toMatchObject({ code: 1 })
        expect(signText).toContain(`The approval of ${w!.who('A').id} in the proof uses your device key SHA256:`)
        expect(signText).toContain('Nothing was signed.')
        expect(C.touches()).toEqual({})
        expect(snapshot(w!.root, C.t.env.home)).toEqual(before)
      } else if (spec.threshold === 2 ? signedCode === 0 : truth.code === 0) {
        expect(signedCode, signText).toBe(0)
        // The answer of sign --proof about the whole approval is the answer of openRelease on the new proof.
        const after = await opened(C, signed)
        const { complete } = JSON.parse(result) as { complete: boolean }
        expect({ complete, text: after.text }).toMatchObject({
          complete: after.code === 0,
        })
      } else {
        if (spec.threshold === 1)
          expect({ code: signedCode, text: signText }).toMatchObject({
            code: truth.code,
          })
        expect(C.touches()).toEqual({})
        expect(snapshot(w!.root, C.t.env.home)).toEqual(before)
      }

      // verify --accept gives the answer of verify on the same proof.
      const now = await opened(C, signed)
      const accepted = await opened(C, signed, '--accept')
      expect({ code: accepted.code, text: accepted.text }).toMatchObject({
        code: now.code,
      })
    },
    SLOW,
  )
})
