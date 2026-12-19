import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readLaterProofs } from '../../../lib/later-proofs.ts'
import { signedStatement, jsonFile, underRoot } from '../../../lib/testing/statement.mjs'
import { cliArtifact } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { checkDigest, verifySoftware } from './verify.ts'

const part = (text) => new File([text], 'proof.json')
const bytes = 'archive test bytes'
const name = 'xpscapes-cli-0.3.0.tgz'
const sha256 = createHash('sha256').update(bytes).digest('hex')
const archive = new File([bytes], name)
const artifact = cliArtifact({ name: 'xpscapes-cli', version: '0.3.0', file: name, bytes: archive.size, sha256 })
const statement = {
  v: 1,
  kind: 'software-release',
  product: 'xpscapes-cli',
  version: '0.3.0',
  issued: new Date().toISOString(),
  sequence: 0,
  artifacts: [artifact],
}
async function evidence(fields = {}, project = 'software:xpscapes-cli', branch = 'main') {
  const files = await signedStatement(project, 'statements/software.json', () => ({ ...statement, ...fields }), branch)
  const trust = JSON.parse(await files.trust.text())
  return { ...files, pin: trust.policy.id }
}

test('compare local bytes with a separate checksum without opening the archive', async () => {
  assert.equal(await checkDigest(archive, sha256), artifact.sha256)
  assert.equal(await checkDigest(archive, artifact.sha256), artifact.sha256)
  await assert.rejects(checkDigest(archive, 'a'.repeat(64)), /Different bytes/)
  await assert.rejects(checkDigest(archive, ''), /expected SHA/)
  await assert.rejects(checkDigest(new File([], name), sha256), /nonempty/)
})

test('checks the signed statement with an independent policy ID and reports freshness', async (t) => {
  const trusted = await evidence()
  const noNetwork = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })
  const checked = await verifySoftware(archive, trusted)
  assert.equal(checked.id, artifact.sha256)
  assert.equal(checked.commit, 'a'.repeat(40))
  assert.equal(checked.sourceTree, undefined)
  assert.equal(checked.policy, trusted.pin)
  assert.equal(checked.filename, name)
  assert.equal(checked.freshness, 'unknown')
  const trust = JSON.parse(await trusted.trust.text())
  const withCheckpoint = (id, sequence) => ({
    ...trusted,
    trust: jsonFile({ ...trust, checkpoint: { id, sequence, rotation: null, segment: null } }),
  })
  assert.equal((await verifySoftware(archive, withCheckpoint(checked.release, 0))).freshness, 'same')
  await assert.rejects(verifySoftware(archive, withCheckpoint('stmt1:' + '1'.repeat(64), 0)), /conflict/i)
  await assert.rejects(verifySoftware(archive, withCheckpoint('stmt1:' + '2'.repeat(64), 2)), /rollback/i)
  assert.equal(noNetwork.mock.callCount(), 0)
})

test('the software checker stops at a root it cannot verify', async () => {
  const files = await evidence()
  const scoped = await underRoot(files.trust)
  await assert.rejects(verifySoftware(archive, { ...files, ...scoped }), {
    message: 'This place is under a root. This version of the program cannot check it yet.',
  })
})

test('a later proof links the software to a retained release without bypassing the reader’s checkpoint', async () => {
  const retired = await signedStatement(
    'software:xpscapes-cli',
    'statements/software.json',
    () => statement,
    'main',
    true,
  )
  const trust = JSON.parse(await retired.trust.text())
  const selected = { ...retired, pin: trust.policy.id }
  await assert.rejects(verifySoftware(archive, { ...selected, later: [] }))
  const unrelated = await evidence()
  await assert.rejects(verifySoftware(archive, { ...selected, later: [unrelated.proof] }))
  const checked = await verifySoftware(archive, selected)
  assert.equal(checked.id, artifact.sha256)
  assert.equal(checked.sequence, 0)
  const saved = jsonFile({
    ...trust,
    checkpoint: { id: 'stmt1:' + 'b'.repeat(64), sequence: 2, rotation: null, segment: null },
  })
  await assert.rejects(verifySoftware(archive, { ...selected, trust: saved }), /rollback/i)
})

test('later proof reads are optional, ordered and bounded before the first read', async () => {
  assert.equal(await readLaterProofs([]), undefined)
  assert.deepEqual(await readLaterProofs([part('first'), part('second')]), ['first', 'second'])
  const full = {
    size: 2 * 1024 * 1024,
    text() {
      throw Error('started reading too soon')
    },
  }
  await assert.rejects(readLaterProofs(Array.from({ length: 1025 }, () => part('a'))), /1,024/)
  await assert.rejects(readLaterProofs([full, part('')]), /nonempty/)
  await assert.rejects(readLaterProofs([full, { size: full.size + 1 }]), /2 MiB/)
  await assert.rejects(readLaterProofs(Array.from({ length: 17 }, () => ({ ...full }))), /32 MiB/)
})

test('rejects a different owner, policy edit, changed bytes and a different product, branch or sequence', async () => {
  const trusted = await evidence()
  const other = await evidence()
  const trust = JSON.parse(await trusted.trust.text())
  await assert.rejects(verifySoftware(archive, { ...trusted, pin: other.pin }), /different owner policy/)
  await assert.rejects(verifySoftware(archive, { ...trusted, proof: other.proof }))
  await assert.rejects(
    verifySoftware(archive, {
      ...trusted,
      trust: jsonFile({ ...trust, policy: { ...trust.policy, requireSourceTree: true } }),
    }),
    /Policy ID/,
  )
  await assert.rejects(verifySoftware(new File(['A' + bytes.slice(1)], name), trusted), /Different bytes/)
  await assert.rejects(verifySoftware(new File([bytes], 'wrong.tgz'), trusted), /name or size/)
  await assert.rejects(verifySoftware(new File([bytes + '!'], name), trusted), /name or size/)
  await assert.rejects(verifySoftware(archive, await evidence({ sequence: 1 })), /sequence/)
  await assert.rejects(verifySoftware(archive, await evidence({}, 'ordinary')), /different product/)
  await assert.rejects(verifySoftware(archive, await evidence({}, undefined, 'next')), /different product/)
})

test('the signed source ID and commit come only from a verified software release', async () => {
  const expected = 'tree1:' + '6'.repeat(64)
  const files = await signedStatement(
    'software:xpscapes-cli',
    'statements/software.json',
    () => statement,
    'main',
    false,
    expected,
  )
  const pin = JSON.parse(await files.trust.text()).policy.id
  const checked = await verifySoftware(archive, { ...files, pin, sourceTree: 'tree1:' + '0'.repeat(64) })
  assert.equal(checked.commit, 'a'.repeat(40))
  assert.equal(checked.sourceTree, expected)
})
