/**
 * `xpscapes sign --proof` in a folder with two chains of later releases (the guide docs/tooling/cli.md, 'What
 * `sign --proof` refuses'). An approval can move the answer of the check to another chain. An approval never makes
 * a proof that verifies into a proof that does not verify.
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

/** Runs a command that must succeed, and clears its output. */
async function ok(who: Who, ...argv: string[]): Promise<void> {
  const code = await who.run(...argv)
  const text = who.err() + who.out()
  expect(code, text).toBe(0)
}

describe('sign --proof with two chains of later releases', () => {
  it(
    'writes nothing when the approval moves the answer to a chain where the proof does not verify',
    async () => {
      w = await world(['A', 'B', 'C'], ['A', 'B', 'C'], 2)
      const [A, B, C] = ['A', 'B', 'C'].map((label) => w!.who(label)) as [Who, Who, Who]
      // C adds the device key of A to its key log. The key signs that entry (the proof of possession).
      const cKey = share(A, C)
      await ok(
        C,
        'rotate',
        '--with',
        C.paper,
        '--key',
        own(C, 'a'),
        '--backup',
        cKey,
        '--recovery',
        C.t.software('spare').path + '.pub',
      )
      await contact(A, C)
      await contact(B, C)

      // A signs release 0 and names B and C. B approves with its own key: 2 of 2.
      expect(await A.run('sign', '--with', B.id, '--with', C.id, '--json')).toBe(0)
      const signed = JSON.parse(A.out()) as { release: string; proof: string; package: string }
      A.err()
      await ok(B, 'sign', '--proof', signed.proof, '--package', signed.package)

      // The later releases: r1 and r2 after release 0, and the fork f1.
      const record = decodeRecord(
        proofFromJson(JSON.parse(readFileSync(signed.proof, 'utf8'))).bytes,
      ) as unknown as Release
      const later = async (previous: string, sequence: number, commit: string) => {
        const bytes = encodeRelease({
          ...record,
          previous,
          sequence,
          commit: { algorithm: 'sha1', id: commit.repeat(40) },
        })
        return { bytes, id: await recordId('stmt1', bytes) }
      }
      const r1 = await later(signed.release, 1, 'e')
      const r2 = await later(r1.id, 2, 'd')
      const f1 = await later(signed.release, 1, 'f')
      for (const [name, item] of [
        ['r1', r1],
        ['r2', r2],
        ['f1', f1],
      ] as const)
        writeFileSync(
          join(w.root, 'releases', `${name}.proof.json`),
          jsonText(proofToJson({ bytes: item.bytes, signatures: [] })),
        )

      // A and B remove the keys that approved release 0 and keep only f1. A removes a second device later and keeps
      // r2, so the chain (r1, r2) is a kept chain too, and it comes first. It keeps no key of release 0.
      const a2 = A.t.hardware('a2').path
      const aNext = A.t.software('spare').path
      const a3 = A.t.hardware('a3').path
      await ok(
        A,
        'rotate',
        '--with',
        A.paper,
        '--key',
        a2,
        '--backup',
        a3,
        '--recovery',
        aNext + '.pub',
        '--keep',
        f1.id,
      )
      await ok(
        A,
        'rotate',
        '--with',
        aNext,
        '--key',
        a2,
        '--recovery',
        A.t.software('spare2').path + '.pub',
        '--keep',
        r2.id,
      )
      await ok(
        B,
        'rotate',
        '--with',
        B.paper,
        '--key',
        B.t.hardware('b2').path,
        '--recovery',
        B.t.software('spare').path + '.pub',
        '--keep',
        f1.id,
      )
      await contact(C, A)
      await contact(C, B)

      // The chain (r1, r2) counts nobody; the chain f1 counts A and B. The release verifies.
      const verify = async () => {
        const code = await C.run('verify', signed.package, '--proof', signed.proof)
        const text = C.err() + C.out()
        return { code, text }
      }
      expect((await verify()).code).toBe(0)
      const before = snapshot(w.root, C.t.env.home)
      C.touches()

      // C approves with the key of A. Under (r1, r2) only C counts: 1 of 2. Under f1 the key counts for none of A
      // and C: 1 of 2. So the proof with the approval does not verify, and the command writes nothing.
      expect(await C.run('sign', '--proof', signed.proof, '--package', signed.package, '--key', cKey)).toBe(1)
      const text = C.err()
      C.out()
      expect(text).toContain('Your approval does not pass its own check:')
      expect(text).toContain('Nothing was written.')
      expect(C.touches()).toEqual({ shared: 1 })
      expect(snapshot(w.root, C.t.env.home)).toEqual(before)
      expect((await verify()).code).toBe(0)
    },
    SLOW,
  )
})
