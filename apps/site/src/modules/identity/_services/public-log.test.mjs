import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  testKey,
  inception,
  rotation,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { SK_ED25519 } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { checkPublicLog } from './public-log.ts'

const device = testKey('sk-ed25519'),
  backup = testKey('sk-ed25519')
const first = await inception([device], [backup], [SK_ED25519])
const wire = (entry) => ({ bytes: Buffer.from(entry.bytes).toString('base64'), signatures: entry.signatures })
const check = (entries) => checkPublicLog(JSON.stringify(entries))
test('a signed public log keeps its identity through a key change', async () => {
  const before = await check([wire(first)])
  assert.match(before.person, /^keylog1:[a-f0-9]{64}$/)
  const next = await rotation(first, 1, backup, [testKey('sk-ed25519')], [testKey('sk-ed25519')], {
    suites: [SK_ED25519],
  })
  const after = await check([wire(first), wire(next)])
  assert.equal(before.person, after.person)
  assert.notEqual(before.head, after.head)
})
test('checks a software-only log and keeps the ID after recovery', async () => {
  const recovery = testKey()
  const start = await inception([testKey()], [recovery])
  const before = await check([wire(start)])
  assert.equal(before.person, before.head)
  const next = await rotation(start, 1, recovery, [testKey()], [testKey()])
  const after = await check([wire(start), wire(next)])
  assert.equal(after.person, before.person)
  assert.notEqual(after.head, before.head)
  const forged = await rotation(start, 1, recovery, [testKey()], [testKey()], { signer: testKey() })
  await assert.rejects(check([wire(start), wire(forged)]), /could not be verified/)
  await assert.rejects(check([{ ...wire(start), signatures: first.signatures }]), /could not be verified/)
})
test('still checks the presence and verification flags of a hardware recovery key', async () => {
  for (const flags of [0, 1, 4]) {
    const next = await rotation(first, 1, backup, [testKey()], [testKey()], { flags })
    await assert.rejects(check([wire(first), wire(next)]), /could not be verified/)
  }
})
test('refuses missing signatures and unrelated local data', async () => {
  const bad = { ...wire(first), signatures: [] }
  for (const input of [[], [bad], { primaryKeyPath: 'private' }, [{ ...wire(first), unknown: 42 }]])
    await assert.rejects(check(input))
  await assert.rejects(checkPublicLog('X'.repeat(2100000)))
})
