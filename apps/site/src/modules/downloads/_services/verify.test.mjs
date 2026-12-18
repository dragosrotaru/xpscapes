import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { signedStatement, jsonFile } from '../../../lib/testing/statement.mjs'
import { cliArtifact } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { checkDigest, verifySoftware } from './verify.ts'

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
  assert.equal(checked.policy, trusted.pin)
  assert.equal(checked.filename, name)
  assert.equal(checked.freshness, 'unknown')
  const trust = JSON.parse(await trusted.trust.text())
  const withCheckpoint = (id, sequence) => ({ ...trusted, trust: jsonFile({ ...trust, checkpoint: { id, sequence } }) })
  assert.equal((await verifySoftware(archive, withCheckpoint(checked.release, 0))).freshness, 'same')
  await assert.rejects(verifySoftware(archive, withCheckpoint('stmt1:' + '1'.repeat(64), 0)), /conflict/i)
  await assert.rejects(verifySoftware(archive, withCheckpoint('stmt1:' + '2'.repeat(64), 2)), /rollback/i)
  assert.equal(noNetwork.mock.callCount(), 0)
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
