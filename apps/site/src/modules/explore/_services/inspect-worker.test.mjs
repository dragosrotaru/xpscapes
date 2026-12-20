import { verificationMessage } from '../../../lib/verification-message.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }

test('the inspection worker omits excerpts of malformed verification files from messages', async (t) => {
  const previous = globalThis.self
  let receive
  const messages = []
  globalThis.self = {
    addEventListener(type, handler) {
      if (type === 'message') receive = handler
    },
    postMessage(message) {
      messages.push(message)
    },
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.self
    else globalThis.self = previous
  })
  await import('./inspect.worker.ts')
  const { data, id } = await archive(iris())
  const source = { file: new File([data], 'iris.scape'), pin: id }
  const files = {
    proof: new File([JSON.stringify(sample.proof)], 'proof.json'),
    trust: new File([JSON.stringify(sample.trust)], 'trust.json'),
  }
  const malformed = new File(['private-note-sentinel'], 'private-name.json')
  for (const field of ['proof', 'trust']) {
    await receive({ data: { op: 'open', source, evidence: { ...files, [field]: malformed } } })
    const answer = messages.pop()
    assert.equal(answer.ok, false)
    assert.equal(answer.message, `The ${field} file is not valid JSON.`)
    assert.doesNotMatch(JSON.stringify(answer), /private|sentinel/i)
  }
  await receive({ data: { op: 'open', source, evidence: { ...files, proof: new File(['{}'], 'proof.json') } } })
  const failure = messages.pop()
  assert.equal(failure.ok, false)
  assert.doesNotMatch(failure.message, /not valid JSON/)

  await receive({
    data: {
      op: 'registry',
      files: {
        file: new File(['pkg'], 'registry.scape'),
        proof: new File(['{}'], 'proof.json'),
        evidence: new File(['{"private":"sentinel"}'], 'evidence.json'),
      },
    },
  })
  const scoped = structuredClone(messages.pop())
  assert.equal(scoped.ok, false)
  assert.equal(scoped.problem.status, 'cannot-verify')
  assert.equal(scoped.problem.code, 'D-NO-ROOT')
  assert.match(scoped.evidenceRefusal ?? '', /evidence file must have the fields/)
  assert.doesNotMatch(JSON.stringify(scoped), /private|sentinel/i)
})

test('verification messages keep the two change IDs and give browser instructions', () => {
  const note = verificationMessage('This release is under the change X. You follow Y. Run xpscapes owners status.')
  assert.match(note, /change X.+follow Y/)
  assert.doesNotMatch(note, /xpscapes/)
  assert.match(
    verificationMessage('Run xpscapes verify --reset to go back to release 9.'),
    /Keep your current trust file/,
  )
  assert.match(verificationMessage('Choose one: xpscapes owners follow <id>.'), /Check the IDs/)
  const ids = ['1', '2', '3'].map((digit) => 'stmt1:' + digit.repeat(64))
  const conflict = verificationMessage(ids.join(', ') + '. Choose one: xpscapes owners follow <id>.')
  for (const id of ids) assert.ok(conflict.includes(id))
  assert.doesNotMatch(conflict, /xpscapes/)
  const gap = verificationMessage('Missing chain from the last accepted release.')
  assert.match(gap, /check each one in order/)
  assert.match(gap, /confirm the release ID with the owners/)
  assert.equal(verificationMessage('Wrong signature.'), 'Wrong signature.')
})
