import { expect, it } from 'vitest'
import { recordId } from '../../release/_domain/record.ts'
import { localGuardianReader, verifyLog } from './keylog.ts'
import { guardianRotation, inception, rotation, testKey } from './testing.ts'

async function guardian() {
  const key = testKey()
  const recovery = testKey()
  const entry = await inception([key], [recovery])
  const person = await recordId('keylog1', entry.bytes)
  return { keylog: person, person, keys: [key], entry, recovery }
}

async function twoApprovals() {
  const jane = await guardian()
  const ben = await guardian()
  const group = { guardians: { threshold: 2, members: [jane.person, ben.person].toSorted() } }
  const first = await inception([testKey()], [testKey()], undefined, group)
  const approval = await guardianRotation(first, 1, [jane, ben], [testKey()], [testKey()], group)
  const key = testKey()
  const change = await rotation(jane.entry, 1, jane.recovery, [key], [testKey()])
  const newer = { person: jane.person, keylog: await recordId('keylog1', change.bytes), keys: [key] }
  const second = await guardianRotation(approval, 2, [newer, ben], [testKey()], [testKey()])
  return { jane, ben, change, log: [first, approval, second] }
}

it.each(['missing', 'bad signature'])('keeps an earlier pin when a later one has %s', async (kind) => {
  const { jane, ben, change, log } = await twoApprovals()
  const history = kind === 'missing' ? [jane.entry] : [jane.entry, { ...change, signatures: [] }]
  const read = localGuardianReader((id) => (id === jane.person ? history : [ben.entry]))
  const checked = await read(log)
  expect(checked).toMatchObject({ status: 'cannot-verify', at: 2, missingGuardians: [jane.person] })
})

it('uses a single local snapshot per read, with no lookups for plain logs or changed verifier defaults', async () => {
  const { jane, ben, change, log } = await twoApprovals()
  let count = 0
  const read = localGuardianReader((id) => {
    count++
    return id === jane.person ? [jane.entry, change] : [ben.entry]
  })
  expect((await read(log.slice(0, 1))).status).toBe('valid')
  expect(count).toBe(0)
  expect((await read(log.slice(0, 2))).status).toBe('valid')
  expect((await read(log)).status).toBe('valid')
  expect(count).toBe(2)
  expect((await verifyLog(log)).status).toBe('cannot-verify')
})

it('does not trust an unrelated signed history under a requested name', async () => {
  const { jane, ben, log } = await twoApprovals()
  const read = localGuardianReader(() => [ben.entry])
  expect(await read(log)).toMatchObject({ status: 'cannot-verify', at: 1, missingGuardians: [jane.person] })
})
