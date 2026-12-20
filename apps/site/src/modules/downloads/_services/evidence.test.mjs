import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ROOT_BOOTSTRAP } from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { CLI_BOOTSTRAP } from './check-cli.ts'
import { readDescription, verifySoftware } from './verify.ts'
import { runWorkerCheck } from './verify.worker.ts'
import { ScopeRefusal } from '../_domain/scope-report.ts'

const file = (text) => new File([text], 'local')
const files = { file: file('package'), proof: file('proof') }
const archive = file('No archive read before approval')
const absent = { status: 'cannot-verify', code: 'D-NO-ROOT', reason: 'A first policy is missing.', need: [] }

test('a file cannot supply the first policy or a saved release to this offline checker', async () => {
  assert.equal(CLI_BOOTSTRAP, ROOT_BOOTSTRAP)
  const supplied = file(JSON.stringify({ root: 'file', checkpoint: 'file' }))
  for (const evidence of [undefined, supplied]) {
    await assert.rejects(
      verifySoftware(archive, { ...files, trust: supplied, pin: 'from-file', evidence }),
      (error) =>
        error instanceof ScopeRefusal && error.problem.status === 'cannot-verify' && error.problem.code === 'D-NO-ROOT',
    )
  }
})

test('the worker replies with plain postMessage-safe data and surfaces malformed evidence refusal alongside D-NO-ROOT', async () => {
  const reply = await runWorkerCheck({
    file: await files.file.arrayBuffer(),
    proof: 'proof',
    evidence: '{"root":"file"}',
  })
  const cloned = structuredClone(reply)
  assert.equal(cloned.ok, false)
  assert.equal(cloned.check.status, 'cannot-verify')
  assert.equal(cloned.check.code, 'D-NO-ROOT')
  assert.match(cloned.evidenceRefusal ?? '', /evidence file must have the fields/)
})

test('the worker gets a single evidence text and checks once without a caller-supplied policy or position', async () => {
  let received = 0
  let calls = 0
  const text = '{"checkpoint":"from-file","policy":"from-file"}'
  const evidence = file(text)
  const refusal = 'Check the evidence file.'
  const read = async (payload) => {
    received++
    assert.deepEqual(Object.keys(payload).toSorted(), ['evidence', 'file', 'later', 'proof'])
    assert.equal(payload.evidence, text)
    return readDescription(payload, async (data, proof, options) => {
      calls++
      assert.equal(new TextDecoder().decode(data), 'package')
      assert.equal(proof, 'proof')
      assert.equal(options.evidence, text)
      assert.ok(options.now instanceof Date)
      assert.deepEqual(Object.keys(options).toSorted(), ['evidence', 'later', 'now'])
      return { check: absent, evidence: { refused: refusal } }
    })
  }
  await assert.rejects(
    verifySoftware(archive, { ...files, evidence, trust: evidence, pin: 'ignore' }, read),
    (e) => e instanceof ScopeRefusal && e.problem === absent && e.evidenceRefusal === refusal,
  )
  assert.equal(calls, 1)
  assert.equal(received, 1)
})

test('skip oversized or unreadable evidence and still check the package once', async () => {
  const limit = 2 * 1024 * 1024
  let started = 0
  const tooBig = {
    size: limit + 1,
    arrayBuffer() {
      started++
      throw Error('read too soon')
    },
  }
  const unavailable = file('moved')
  unavailable.arrayBuffer = async () => {
    throw Error('File no longer available')
  }
  for (const evidence of [tooBig, file(new Uint8Array([0xff])), unavailable]) {
    const events = []
    await assert.rejects(
      verifySoftware(
        archive,
        { ...files, evidence },
        async (input) => {
          assert.equal('evidence' in input, false)
          events.push('check')
          throw new ScopeRefusal(absent)
        },
        Date.now,
        (reason) => events.push(reason),
      ),
      ScopeRefusal,
    )
    assert.equal(events.length, 2)
    assert.match(events[0], evidence === unavailable ? /Could not read the evidence file/ : /2 MiB|UTF-8/)
    assert.equal(events[1], 'check')
  }
  assert.equal(started, 0)
  const bytes = file('é'.repeat(limit / 2))
  await assert.rejects(
    verifySoftware(archive, { ...files, evidence: bytes }, async ({ evidence }) => {
      assert.equal(evidence.length, limit / 2)
      throw new ScopeRefusal(absent)
    }),
    ScopeRefusal,
  )
})

test('the worker refuses an approval without the exact package the reader opened', async () => {
  const answer = { check: { status: 'verified', usableUntil: null } }
  await assert.rejects(
    readDescription({ file: await files.file.arrayBuffer(), proof: 'proof' }, async () => answer),
    /signed package/,
  )
})
