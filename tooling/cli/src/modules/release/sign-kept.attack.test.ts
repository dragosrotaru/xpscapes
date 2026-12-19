/**
 * `xpscapes sign --proof` and the proofs of later releases in the folder of the proof (the guide docs/tooling/cli.md,
 * 'What `sign --proof` refuses'). One device key counts for one person. A later release that a key log keeps can make
 * a second owner complete who holds the same device key, and then that key counts for none: the release that
 * verifies alone does not verify with the later releases, and the second owner must not approve it.
 */
import { mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, encodeRelease, recordId, type Release } from '../../deps.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { contact, snapshot, world, type Who } from '../owners/testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { proofFromJson, proofToJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 180_000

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

/** The path of the key `name` of `who`. */
const own = (who: Who, name: string) => join(who.t.dir, 'keys', name)

describe('sign --proof with the proofs of later releases', () => {
  it(
    'refuses a release that verifies alone and not with a later release of its folder',
    async () => {
      w = await world(['A', 'B', 'C'], ['A', 'B', 'C'], 2)
      const [A, B, C] = ['A', 'B', 'C'].map((label) => w!.who(label)) as [Who, Who, Who]
      // B adds the device key of A to its key log. The key signs that entry (the proof of possession).
      const shared = share(A, B)
      const spare = B.t.software('spare').path
      expect(
        await B.run(
          'rotate',
          '--with',
          B.paper,
          '--key',
          own(B, 'a'),
          '--backup',
          shared,
          '--recovery',
          spare + '.pub',
        ),
      ).toBe(0)
      B.err()
      B.out()
      await contact(A, B)

      // A signs release 0 with the shared key. It names B and C as signers.
      expect(await A.run('sign', '--with', B.id, '--with', C.id, '--json')).toBe(0)
      const signed = JSON.parse(A.out()) as { release: string; proof: string; package: string }
      A.err()
      // B gives the same signature of the shared key for its own name: the signature covers only the record.
      const proof = proofFromJson(JSON.parse(readFileSync(signed.proof, 'utf8')))
      const byA = proof.signatures.find((s) => s.person === A.id)!
      writeFileSync(
        signed.proof,
        jsonText(proofToJson({ bytes: proof.bytes, signatures: [...proof.signatures, { ...byA, person: B.id }] })),
      )

      // Release 1 follows release 0. B removes the shared key and keeps only release 1.
      const record = decodeRecord(proof.bytes) as unknown as Release
      const next = encodeRelease({
        ...record,
        previous: signed.release,
        sequence: 1,
        commit: { algorithm: 'sha1', id: 'e'.repeat(40) },
      })
      const nextId = await recordId('stmt1', next)
      const later = join(w.root, 'releases', 'release-1.proof.json')
      const spare2 = B.t.software('spare2').path
      expect(
        await B.run('rotate', '--with', spare, '--key', own(B, 'a'), '--recovery', spare2 + '.pub', '--keep', nextId),
      ).toBe(0)
      B.err()
      B.out()
      await contact(C, B)

      // Alone, release 0 verifies: the signature of B does not count, so the shared key counts for A.
      const alone = join(C.t.dir, 'alone')
      mkdirSync(alone)
      cpSync(signed.proof, join(alone, 'release-0.proof.json'))
      expect(await C.run('sign', '--proof', join(alone, 'release-0.proof.json'), '--package', signed.package)).toBe(0)
      C.err()
      C.out()
      C.touches()

      // With release 1 in its folder, B is complete, the shared key counts for none, and nobody approved it.
      writeFileSync(later, jsonText(proofToJson({ bytes: next, signatures: [] })))
      const before = snapshot(w.root, C.t.env.home)
      expect(await C.run('sign', '--proof', signed.proof, '--package', signed.package)).toBe(1)
      const err = C.err()
      expect(err).toContain('No owner that you know approved this release of this package:')
      expect(err).toContain('It counts for none.')
      expect(C.touches()).toEqual({})
      expect(snapshot(w.root, C.t.env.home)).toEqual(before)
    },
    SLOW,
  )
})
