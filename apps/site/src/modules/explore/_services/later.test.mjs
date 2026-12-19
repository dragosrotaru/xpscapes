import { test } from 'node:test'
import { deepEqual, equal, rejects, ok } from 'node:assert/strict'
import { generateNodeKeyPair } from '../../../../../node/src/modules/operator/_domain/node-identity.ts'
import { directoryFiles, jsonFile, signedStatement, underRoot } from '../../../lib/testing/statement.mjs'
import { examine, selection } from './inspect.ts'
import { recover, verifyRegistry } from './recovery.ts'
import { reviewOwners } from './owner-review.ts'

test('a removed device needs the kept proof for both inspection and signed reuse', async () => {
  const { file, proof, trust, later } = await signedStatement('project1:iris', 'content/glow.pal', () => 0.5, 'main', 2)
  later.reverse()
  await rejects(examine({ file }, { proof, trust, later: [later[0]] }))
  await rejects(examine({ file }, { proof, trust, later: [later[1]] }))
  await rejects(examine({ file }, { proof, trust }))
  await rejects(examine({ file }, { proof, trust, later: [proof] }))
  const view = await examine({ file }, { proof, trust, later })
  ok(view.approval)
  equal(view.approval.owners.version, 1)
  const next = JSON.parse(await view.approval.next.text())
  equal(next.root, null)
  deepEqual(next.heads, [])
  deepEqual(next.checkpoint, { id: view.approval.id, sequence: 0, rotation: null, segment: null })
  const reopened = await examine({ file }, { proof, trust: view.approval.next, later })
  equal(reopened.approval.freshness, 'same')
  const signed = { proof, trust, release: view.approval.id }
  const source = { file, pin: view.id }
  await rejects(selection({ ...source, signed }, 'glow'))
  const checked = await selection({ ...source, signed: { ...signed, later } }, 'glow')
  equal(checked.reference.mode, '@dynamic')
  equal(checked.reference.release, view.approval.id)
  const record = JSON.stringify(checked.reference)
  ok(!record.includes('logs') && !record.includes('signatures'))
})

test('Explorer refuses an incomplete trust file and a checkpoint from another delegation', async () => {
  const { file, proof, trust } = await signedStatement('project1:iris', 'content/glow.pal', () => 0.5)
  const view = await examine({ file }, { proof, trust })
  const next = JSON.parse(await view.approval.next.text())
  for (const field of ['root', 'heads', 'segment']) {
    const copy = structuredClone(next)
    if (field === 'segment') delete copy.checkpoint.segment
    else delete copy[field]
    await rejects(examine({ file }, { proof, trust: jsonFile(copy) }))
  }
  next.checkpoint.segment = 'stmt1:' + '1'.repeat(64)
  await rejects(examine({ file }, { proof, trust: jsonFile(next) }))
})

test('recovery refuses an oversized set of Scape proofs before reading the registry or contacting servers', async () => {
  const input = {
    releaseId: 'stmt1:' + '7'.repeat(64),
    trust: new File(['{}'], 'my-trust.json'),
    keys: ['one'],
    later: Array.from({ length: 17 }, () => ({ size: 2 * 1024 * 1024 })),
  }
  let contacts = 0
  await rejects(
    recover(input, () => contacts++),
    /32 MiB/,
  )
  equal(contacts, 0)
})

test('an unsupported root blocks owner review, playback and registry use before any request', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })
  const { material } = generateNodeKeyPair()
  const files = await directoryFiles([{ nodeKey: material.nodeKey, originHint: 'https://example.org' }])
  const { trust } = await underRoot(files.trust)
  const stop = { message: 'This place is under a root. This version of the program cannot check it yet.' }
  await rejects(reviewOwners({ file: trust }), stop)
  await rejects(examine({ file: files.file }, { proof: files.proof, trust }), stop)
  await rejects(verifyRegistry({ ...files, trust }), stop)
  equal(calls.mock.callCount(), 0)
})

test('the registry checkpoint is distinct from the checkpoint for a Scape', async () => {
  const { material } = generateNodeKeyPair()
  const files = await directoryFiles([{ nodeKey: material.nodeKey, originHint: 'https://example.org' }])
  const report = await verifyRegistry(files)
  const next = JSON.parse(await report.next.text())
  equal(next.checkpoint.id, report.id)
  equal(next.project, 'registry:nodes')
  equal(next.checkpoint.rotation, null)
  equal(next.checkpoint.segment, null)
  equal(next.policy.id, report.owners.applied)
  equal((await verifyRegistry({ ...files, trust: report.next })).id, report.id)
  const scape = await signedStatement('project1:iris', 'content/glow.pal', () => 0.5)
  await rejects(examine({ file: scape.file }, { proof: scape.proof, trust: report.next }))
})
