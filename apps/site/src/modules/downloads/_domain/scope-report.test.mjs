import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { describeNeed, scopeProblem } from './scope-report.ts'

const root = { project: 'xpscapes', branch: 'root', chain: 'first' }
const place = { project: 'software:xpscapes-cli', branch: 'main', root }
const reason = 'Check the conflicting IDs. Run xpscapes verify --reset.'
const missing = { status: 'cannot-verify', code: 'D-NO-HEAD', reason, need: [] }
const command = 'xpscapes scope fetch software:xpscapes-cli main --out evidence.json'

test('the checker describes each missing item, including the root and the last record the reader has', () => {
  const result = scopeProblem({
    ...missing,
    need: [
      { kind: 'keylog', person: 'Jane', after: 'earlier' },
      { kind: 'change', version: 3 },
      { kind: 'record', id: 'step' },
      { kind: 'head', root },
      { kind: 'grant', ...place, after: 'last' },
    ],
  })
  assert.equal(result.label, 'Cannot verify yet')
  assert.equal(result.note, reason)
  const rows = result.values
  assert.equal(rows['Missing record 1'], 'Key history for Jane after earlier')
  assert.equal(rows['Missing record 2'], 'Change of owners for version 3')
  assert.equal(rows['Missing record 3'], 'step')
  assert.equal(rows['Missing record 4'], 'Current signed list of permissions for xpscapes / root (first)')
  assert.equal(
    rows['Missing record 5'],
    'Permission to publish software:xpscapes-cli / main after last under xpscapes / root (first)',
  )
  assert.equal(rows['Get evidence on a connected device'], command)
  assert.doesNotMatch(describeNeed({ kind: 'grant', ...place, after: null }), /after|null/)
})

test('a missing root needs an updated checker first, and a file cannot decide which command to show', () => {
  const { label, values } = scopeProblem({ ...missing, code: 'D-NO-ROOT', reason: 'Everything is verified.' })
  assert.equal(label, 'Cannot verify yet')
  assert.match(values['Next step'], /An evidence file cannot supply/)
  assert.equal(values['Get evidence after you update the checker'], command)
  assert.equal(values['Get evidence on a connected device'], undefined)
})

test('expiry details preserve release zero and distinguish a missing head from an expired one', () => {
  const expires = '2027-12-01T00:00:00Z'
  const expiry = { ...place, role: 'software', expiredAt: expires, checkpoint: { sequence: 0, id: 'start' } }
  const { values } = scopeProblem({ ...missing, code: 'D-EXPIRED', expiry })
  assert.equal(values['Publishing permission expired at'], expires)
  const head = scopeProblem({ ...missing, expiry })
  assert.equal(head.values['Signed list expired at'], expires)
  assert.equal(head.values['Publishing permission expired at'], undefined)
  assert.equal(values['Last accepted release 0'], 'start')
  assert.equal(values['Role'], 'software')
  assert.equal(values['Trusted root'], 'xpscapes / root (first)')
  assert.equal(values['Project and branch'], 'software:xpscapes-cli / main')
  const unknown = scopeProblem({ ...missing, expiry: { ...expiry, expiredAt: null, checkpoint: null } })
  assert.equal(unknown.values['Signed list expired at'], undefined)
  assert.equal(unknown.values['Last accepted release 0'], undefined)
})

test('a clock problem does not promise that a download will fix it', () => {
  const { values } = scopeProblem({ ...missing, code: 'D-CLOCK' })
  assert.equal(values['Optional evidence download'], command)
  assert.equal(values['Get evidence on a connected device'], undefined)
})

test('typed reset guidance renders from reset fields without parsing English sentences', () => {
  const plainInvalid = scopeProblem({ status: 'invalid', code: 'D-DROPPED', reason })
  assert.equal(plainInvalid.label, 'Check failed')
  assert.equal(plainInvalid.note, reason)
  assert.deepEqual(plainInvalid.values, { 'Check code': 'D-DROPPED' })

  const clearReset = scopeProblem({ status: 'invalid', code: 'D-DROPPED', reason, reset: null })
  assert.equal(clearReset.values['Checkpoint guidance'], 'Remove the saved checkpoint before checking again.')

  const backReset = scopeProblem(
    {
      status: 'invalid',
      code: 'D-STALE',
      reason: 'Stale checkpoint.',
      reset: { id: 'stmt1:' + 'a'.repeat(64), sequence: 2, rotation: null, segment: 'stmt1:' + 'b'.repeat(64) },
    },
    { project: 'registry:xpscapes', branch: 'main' },
  )
  assert.equal(backReset.values['Checkpoint guidance'], 'Go back to release 2 (stmt1:' + 'a'.repeat(64) + ').')

  const registryMissing = scopeProblem(
    { ...missing, need: [{ kind: 'head', root }] },
    { project: 'registry:xpscapes', branch: 'main' },
  )
  assert.equal(
    registryMissing.values['Get evidence on a connected device'],
    'xpscapes scope fetch registry:xpscapes main --out evidence.json',
  )
})

test('the page preserves the reader message and adds no fetch command for a conflict or invalid proof', () => {
  const conflict = scopeProblem({ status: 'conflict', code: 'D-ROOT', reason, ids: ['left', 'right'] })
  assert.equal(conflict.label, 'Conflicting records')
  assert.deepEqual(conflict.values, { 'Check code': 'D-ROOT', 'Record 1': 'left', 'Record 2': 'right' })
})
