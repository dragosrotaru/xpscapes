import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readLaterProofs } from '../../../lib/later-proofs.ts'
import { signedStatement } from '../../../lib/testing/statement.mjs'
import { scopedFiles } from '../../../lib/testing/scoped-statement.mjs'
import { cliArtifact } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { ROOT_BOOTSTRAP } from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { ScopeRefusal } from '../_domain/scope-report.ts'
import { CLI_BOOTSTRAP, createCliOpener } from './check-cli.ts'
import { checkDigest, readDescription, verifySoftware } from './verify.ts'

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

async function scopedSoftware(fields = {}, options = {}) {
  const { project = 'software:xpscapes-cli', branch = 'main', retire = false, sourceTree, ...scope } = options
  const plain = await signedStatement(
    project,
    'statements/software.json',
    () => ({ ...statement, ...fields }),
    branch,
    retire,
    sourceTree,
  )
  return scopedFiles(plain, scope)
}

const readerFor =
  (bootstrapHex, clock = Date.now) =>
  (payload) =>
    readDescription(payload, createCliOpener(bootstrapHex), clock)

test('compare local bytes with a separate checksum without opening the archive', async () => {
  assert.equal(await checkDigest(archive, sha256), artifact.sha256)
  assert.equal(await checkDigest(archive, artifact.sha256), artifact.sha256)
  await assert.rejects(checkDigest(archive, 'a'.repeat(64)), /Different bytes/)
  await assert.rejects(checkDigest(archive, ''), /expected SHA/)
  await assert.rejects(checkDigest(new File([], name), sha256), /nonempty/)
})

test('default site pin equals ROOT_BOOTSTRAP and refuses synthetic or null root without a plain fallback', async () => {
  assert.equal(CLI_BOOTSTRAP, ROOT_BOOTSTRAP)
  assert.equal(typeof ROOT_BOOTSTRAP, 'string')
  const trusted = await scopedSoftware()
  await assert.rejects(
    verifySoftware(archive, { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence }, readerFor(null)),
    (error) =>
      error instanceof ScopeRefusal && error.problem.status === 'cannot-verify' && error.problem.code === 'D-NO-ROOT',
  )
  await assert.rejects(
    verifySoftware(archive, { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence }),
    (error) => error instanceof ScopeRefusal && error.problem.status !== 'verified',
  )
})

test('verifies a signed scoped CLI release offline with evidence and exposes usableUntil', async (t) => {
  const trusted = await scopedSoftware()
  const noNetwork = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })
  const checked = await verifySoftware(
    archive,
    { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence },
    readerFor(trusted.bootstrapHex),
  )
  assert.equal(checked.id, artifact.sha256)
  assert.equal(checked.commit, 'a'.repeat(40))
  assert.equal(checked.sourceTree, undefined)
  assert.equal(checked.first, trusted.first)
  assert.equal(checked.policy, trusted.delegatePolicy)
  assert.equal(checked.filename, name)
  assert.equal(checked.freshness, 'unknown')
  assert.equal(checked.usableUntil, trusted.expires)
  assert.equal(checked.deadline, Date.parse(trusted.expires))
  assert.equal(noNetwork.mock.callCount(), 0)
})

test('a refused evidence file for another root surfaces its refusal and still checks what is held', async () => {
  const trusted = await scopedSoftware()
  const other = await scopedSoftware({}, { issuer: 'Another test owner' })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence },
      readerFor(other.bootstrapHex),
    ),
    (error) =>
      error instanceof ScopeRefusal &&
      error.problem.status === 'cannot-verify' &&
      error.problem.code === 'D-NONE' &&
      /not for the root that you pinned/.test(error.evidenceRefusal ?? ''),
  )
})

test('a later proof links a scoped software release after a signing device is retired', async () => {
  const retired = await scopedSoftware({}, { retire: true })
  const reader = readerFor(retired.bootstrapHex)
  await assert.rejects(
    verifySoftware(
      archive,
      { file: retired.file, proof: retired.proof, evidence: retired.evidence, later: [] },
      reader,
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-RELEASE',
  )
  const unrelated = await scopedSoftware()
  await assert.rejects(
    verifySoftware(
      archive,
      { file: retired.file, proof: retired.proof, evidence: retired.evidence, later: [unrelated.proof] },
      reader,
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-RELEASE',
  )
  const checked = await verifySoftware(
    archive,
    { file: retired.file, proof: retired.proof, evidence: retired.evidence, later: retired.later },
    reader,
  )
  assert.equal(checked.id, artifact.sha256)
  assert.equal(checked.sequence, 0)
})

test('later proof reads are optional, ordered and bounded before the first read', async () => {
  assert.equal(await readLaterProofs([]), undefined)
  assert.deepEqual(await readLaterProofs([part('first'), part('second')]), ['first', 'second'])
  const full = {
    size: 2 * 1024 * 1024,
    text() {
      throw Error('started reading too soon')
    },
    arrayBuffer() {
      throw Error('started reading too soon')
    },
  }
  await assert.rejects(readLaterProofs(Array.from({ length: 1025 }, () => part('a'))), /1,024/)
  await assert.rejects(readLaterProofs([full, part('')]), /nonempty/)
  await assert.rejects(readLaterProofs([full, { size: full.size + 1 }]), /2 MiB/)
  await assert.rejects(readLaterProofs(Array.from({ length: 17 }, () => ({ ...full }))), /32 MiB/)
})

test('rejects wrong proof, revoked grant, expired head, changed bytes, and wrong product, branch, or sequence', async () => {
  const now = Date.now()
  const trusted = await scopedSoftware({}, { now })
  const other = await scopedSoftware({}, { now })
  const reader = readerFor(trusted.bootstrapHex, () => now)

  await assert.rejects(
    verifySoftware(archive, { file: trusted.file, proof: other.proof, evidence: trusted.evidence }, reader),
    ScopeRefusal,
  )
  await assert.rejects(
    verifySoftware(
      new File(['A' + bytes.slice(1)], name),
      { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence },
      reader,
    ),
    /Different bytes/,
  )
  await assert.rejects(
    verifySoftware(
      new File([bytes], 'wrong.tgz'),
      { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence },
      reader,
    ),
    /name or size/,
  )
  await assert.rejects(
    verifySoftware(
      new File([bytes + '!'], name),
      { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence },
      reader,
    ),
    /name or size/,
  )

  const badSeq = await scopedSoftware({ sequence: 1 }, { now })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: badSeq.file, proof: badSeq.proof, evidence: badSeq.evidence },
      readerFor(badSeq.bootstrapHex, () => now),
    ),
    /sequence/,
  )

  const wrongProduct = await scopedSoftware({}, { now, project: 'software:other-cli' })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: wrongProduct.file, proof: wrongProduct.proof, evidence: wrongProduct.evidence },
      readerFor(wrongProduct.bootstrapHex, () => now),
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-PLACE',
  )

  const wrongBranch = await scopedSoftware({}, { now, branch: 'next' })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: wrongBranch.file, proof: wrongBranch.proof, evidence: wrongBranch.evidence },
      readerFor(wrongBranch.bootstrapHex, () => now),
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-PLACE',
  )

  const revoked = await scopedSoftware({}, { now, withdrawn: true })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: revoked.file, proof: revoked.proof, evidence: revoked.evidence },
      readerFor(revoked.bootstrapHex, () => now),
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-NOT-COVERED',
  )

  const shortHead = await scopedSoftware({}, { now, listEnd: now + 5000 })
  await assert.rejects(
    verifySoftware(
      archive,
      { file: shortHead.file, proof: shortHead.proof, evidence: shortHead.evidence },
      readerFor(shortHead.bootstrapHex, () => Date.parse(shortHead.expires)),
      () => Date.parse(shortHead.expires),
    ),
    (error) =>
      error instanceof ScopeRefusal &&
      error.problem.code === 'D-NO-HEAD' &&
      error.problem.expiry?.expiredAt === shortHead.expires,
  )
})

test('the signed source ID and commit come only from a verified scoped software release', async () => {
  const expected = 'tree1:' + '6'.repeat(64)
  const files = await scopedSoftware({}, { sourceTree: expected })
  const checked = await verifySoftware(
    archive,
    { file: files.file, proof: files.proof, evidence: files.evidence, sourceTree: 'tree1:' + '0'.repeat(64) },
    readerFor(files.bootstrapHex),
  )
  assert.equal(checked.commit, 'a'.repeat(40))
  assert.equal(checked.sourceTree, expected)
})

test('transfer proof bytes to the worker and hash the archive only after approval', async () => {
  const trusted = await scopedSoftware()
  const calls = []
  const local = new File([bytes], name)
  const original = local.arrayBuffer.bind(local)
  local.arrayBuffer = () => {
    calls.push('archive')
    return original()
  }
  async function transfer(payload) {
    calls.push('description')
    assert.deepEqual(Object.keys(payload).toSorted(), ['evidence', 'file', 'later', 'proof'])
    assert.ok(payload.file instanceof ArrayBuffer)
    assert.equal(typeof payload.proof, 'string')
    const copy = structuredClone(payload, { transfer: [payload.file] })
    assert.equal(payload.file.byteLength, 0)
    return structuredClone(await readerFor(trusted.bootstrapHex)(copy))
  }
  const files = { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence }
  await assert.rejects(verifySoftware(local, { ...files, proof: part('invalid') }, transfer))
  assert.deepEqual(calls, ['description'])
  const verified = await verifySoftware(local, files, transfer)
  assert.equal(verified.id, artifact.sha256)
  assert.equal(verified.deadline, Date.parse(trusted.expires))
  assert.deepEqual(calls, ['description', 'description', 'archive'])
  await assert.rejects(verifySoftware(new File(['X' + bytes.slice(1)], name), files, transfer), /Different bytes/)
})

test('a late reply and a slow archive read cannot show an expired approval', async () => {
  const at = Date.UTC(2028, 2, 1, 0, 0, 0)
  const trusted = await scopedSoftware({ issued: new Date(at - 10_000).toISOString() }, { now: at - 5000, listEnd: at })
  const end = trusted.expires
  const deadline = Date.parse(end)
  const local = new File([bytes], name)
  const read = local.arrayBuffer.bind(local)
  let calls = 0
  let clock = deadline
  local.arrayBuffer = () => {
    calls++
    clock++
    return read()
  }
  const files = { file: trusted.file, proof: trusted.proof, evidence: trusted.evidence }
  const check = (until) =>
    verifySoftware(
      local,
      files,
      async (payload) => {
        const result = await readerFor(trusted.bootstrapHex, () => at - 5000)(payload)
        return {
          ...result,
          usableUntil: until,
          check: { ...result.check, usableUntil: until },
        }
      },
      () => clock,
    )
  await assert.rejects(check(end), { code: 'D-USABLE' })
  await assert.rejects(check('2028-02-31T00:00:00Z'))
  await assert.rejects(check(undefined))
  assert.equal(calls, 0)
  clock = deadline - 1
  await assert.rejects(check(end), { code: 'D-USABLE' })
  assert.equal(calls, 1)
  clock = deadline - 2
  const result = await check(end)
  assert.equal(result.deadline, deadline)
  assert.equal(result.id, artifact.sha256)
  assert.equal(calls, 2)
})
