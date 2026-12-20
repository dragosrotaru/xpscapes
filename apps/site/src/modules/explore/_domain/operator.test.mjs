import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inception,
  testKey,
  rotation,
  webAuthnKey,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { ED25519, SK_ED25519 } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { encodeRecord, recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { verifyOperator, verifyTombstones } from './operator.ts'

const device = testKey('sk-ed25519')
const backup = testKey()
const initial = await inception([device], [backup], [SK_ED25519])
const person = await recordId('keylog1', initial.bytes)
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const wire = (entry) => ({ bytes: b64(entry.bytes), signatures: entry.signatures })
const identity = { person, head: person, log: [wire(initial)] }
const origin = 'https://example.org'
const nodeKey = 'nodekey1:' + '1'.repeat(64)
const base = { v: 1, operator: person, nodeKey, sequence: 0, previous: null }
const since = '2026-01-01T00:00:00Z'
const now = Date.parse(since) + 60_000
const operator = {
  ...base,
  kind: 'node-operator',
  roles: ['seed'],
  originHint: origin,
  region: 'CA',
  since,
  expires: '2026-04-01T00:00:00Z',
}
const notice = {
  ...base,
  kind: 'node-tombstone',
  issued: since,
  targetKind: 'repo',
  targetId: 'iris',
  reason: 'Removed',
}
async function sign(record, key = device, flags = 5) {
  const bytes = encodeRecord(record)
  return {
    id: await recordId('stmt1', bytes),
    record,
    statement: {
      recordBytesBase64: b64(bytes),
      signer: {
        key: key.publicKey,
        keylog: person,
        signature: key.sign(bytes, 'xpscapes-' + record.kind + '@1', flags),
      },
    },
  }
}
const stored = await sign(operator)
const read = async (path) => {
  assert.equal(path, '/api/v1/identities/' + encodeURIComponent(person))
  return identity
}
const check = (input, lookup = read) => verifyOperator(input, nodeKey, origin, lookup, now)
test('only the signed operator and removal fields reach the viewer', async () => {
  const op = await check({ ...stored, record: { ...operator, region: 'Fake' } })
  assert.equal(op.operator, person)
  assert.equal(op.region, 'CA')
  const first = await sign(notice)
  const second = await sign({ ...notice, sequence: 1, previous: first.id, targetId: 'sun' })
  const list = await verifyTombstones(
    { tombstones: [{ ...first, record: { ...notice, targetId: 'another' } }, second] },
    nodeKey,
    op,
    now,
  )
  assert.deepEqual(
    list.map((item) => item.targetId),
    ['iris', 'sun'],
  )
})
test('rejects invalid signatures, flags and mismatched statements before requesting a key log', async () => {
  let calls = 0
  const count = async () => {
    calls++
    return identity
  }
  const bad = { ...stored.statement, recordBytesBase64: b64(encodeRecord({ ...operator, roles: ['git'] })) }
  for (const row of [
    { ...stored, statement: bad },
    { ...stored, id: 'stmt1:' + '0'.repeat(64) },
    await sign(operator, device, 1),
    await sign({ ...operator, expires: since }),
    await sign({ ...operator, expires: '2027-01-01T00:00:00Z' }),
    await sign({ ...operator, originHint: 'https://example.net' }),
    await sign({ ...operator, nodeKey: 'nodekey1:' + '2'.repeat(64) }),
    await sign({ ...operator, roles: ['git', 'git'] }),
    await sign({ ...operator, extra: true }),
  ])
    await assert.rejects(check(row, count))
  assert.equal(calls, 0)
})
test('requires the signing device to be authorized by the verified log', async () => {
  const next = await rotation(initial, 1, backup, [testKey()], [testKey()])
  const head = await recordId('keylog1', next.bytes)
  await assert.rejects(check(stored, async () => ({ ...identity, head })))
  await assert.rejects(check(stored, async () => ({ ...identity, head, log: [wire(initial), wire(next)] })))
  await assert.rejects(check(await sign(operator, testKey('sk-ed25519'))))
})
test('refuses software downgrade after adding a hardware key and refuses WebAuthn passkeys', async () => {
  const soft = testKey()
  const rot1 = testKey()
  const hw = testKey('sk-ed25519')
  const firstSoft = await inception([soft], [rot1], [ED25519])
  const softPerson = await recordId('keylog1', firstSoft.bytes)
  const withHw = await rotation(firstSoft, 1, rot1, [soft, hw], [testKey('sk-ed25519')], { suites: [SK_ED25519] })
  const head = await recordId('keylog1', withHw.bytes)
  const upgraded = { person: softPerson, head, log: [wire(firstSoft), wire(withHw)] }
  const rec = { ...operator, operator: softPerson }
  const bytes = encodeRecord(rec)
  const softAtOldHead = {
    id: await recordId('stmt1', bytes),
    record: rec,
    statement: {
      recordBytesBase64: b64(bytes),
      signer: {
        key: soft.publicKey,
        keylog: softPerson,
        signature: soft.sign(bytes, 'xpscapes-node-operator@1', 5),
      },
    },
  }
  await assert.rejects(
    verifyOperator(softAtOldHead, nodeKey, origin, async () => upgraded, now),
    /security key/,
  )

  const passkey = webAuthnKey('localhost')
  const passkeyRow = {
    id: await recordId('stmt1', bytes),
    record: rec,
    statement: {
      recordBytesBase64: b64(bytes),
      signer: {
        key: passkey.publicKey,
        keylog: person,
        signature: passkey.sign(bytes, 'xpscapes-node-operator@1'),
      },
    },
  }
  await assert.rejects(check(passkeyRow))
})
test('a forged, missing, reordered or mismatched removal invalidates the result', async () => {
  const op = await check(stored)
  const first = await sign(notice)
  const second = await sign({ ...notice, sequence: 1, previous: first.id })
  for (const tombstones of [
    [second],
    [first, first],
    [second, first],
    [stored],
    [await sign(notice, device, 0)],
    [await sign({ ...notice, operator: 'keylog1:' + '2'.repeat(64) })],
    [await sign({ ...notice, targetId: '../outside' })],
    [await sign({ ...notice, nodeKey: 'nodekey1:' + '2'.repeat(64) })],
    [first, await sign({ ...notice, sequence: 1, previous: stored.id })],
  ])
    await assert.rejects(verifyTombstones({ tombstones }, nodeKey, op, now))
})
