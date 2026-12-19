import { test } from 'node:test'
import { deepEqual, equal, rejects } from 'node:assert/strict'
import { ownershipExample, vectors } from '../../../lib/ownership-example.mjs'
import { checkExample, checkHandover, introduction } from './evidence.ts'
import { signatureForm } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import sample from './sample.json' with { type: 'json' }

test('the public Iris downloads already use the shared signature format', () => {
  const history = sample.trust.logs.flatMap((entries) => entries.flatMap((entry) => entry.signatures))
  const release = sample.proof.signatures.map((item) => item.signature)
  for (const signatures of [history, release]) {
    equal(signatures.length > 0, true)
    for (const text of signatures) equal(signatureForm(text), true)
  }
})

test('the guide verifies the original Iris, detects changes and respects the reader checkpoint', async () => {
  equal(await checkExample('original'), 'unknown')
  equal(await checkExample('same'), 'same')
  equal(await checkExample('catalog'), 'different-selection')
  await rejects(checkExample('edit'), /digest/i)
  await rejects(checkExample('branch'), /another branch/i)
  await rejects(checkExample('rollback'), /rollback/i)
})

test('the same signed request needs Jane’s approval before Ben can take over', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected request')
  })
  const earlier = ownershipExample('a missing anchor')
  const updated = ownershipExample('replace an owner')
  const pending = await checkHandover(JSON.stringify(earlier))
  const accepted = await checkHandover(JSON.stringify(updated))
  equal(pending.from, 13)
  equal(pending.change, vectors.records['transfer X'].id)
  equal(pending.before, vectors.logs['transfer A'].person)
  equal(pending.after, undefined)
  equal(accepted.from, pending.from)
  equal(accepted.change, pending.change)
  equal(accepted.before, pending.before)
  equal(accepted.after, vectors.logs['transfer C'].person)
  updated.logs[0].pop()
  deepEqual(updated, earlier)
  equal(network.mock.callCount(), 0)
})

test('the handover example cannot announce a new owner after the evidence is damaged or disputed', async () => {
  const damaged = ownershipExample('replace an owner')
  damaged.logs[0][1].signatures = []
  await rejects(checkHandover(JSON.stringify(damaged)))
  await rejects(checkHandover(JSON.stringify(ownershipExample('two rivals (conflict)'))))
})

test('discovery needs both permissions and an in-person meeting, and respects the exclusion', async () => {
  for (const met of [true, false])
    for (const forward of [true, false])
      for (const back of [true, false])
        for (const exclude of [true, false])
          equal(await introduction({ met, forward, back, exclude }), met && forward && back && !exclude)
})
