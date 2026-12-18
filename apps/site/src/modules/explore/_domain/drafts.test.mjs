import test from 'node:test'
import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict'
import { draftCopy, draftInfo, reopenDraft } from './drafts.ts'
import { storageMessage } from '../_repo/drafts.ts'
import { createDraft, examine, packageFile } from '../_services/inspect.ts'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }

const json = (value) => new File([JSON.stringify(value)], 'record.json')
test('a saved signed Scape reopens with the same bytes and no retained approval or filename', async () => {
  const { data, id } = await archive(iris())
  const file = packageFile(data, 'selected-original.scape')
  const proof = json(sample.proof),
    trust = json(sample.trust)
  const verified = await examine({ file, pin: id }, { proof, trust })
  ok(verified.approval)
  const { info, body } = draftCopy(verified.id, '  Iris  ', verified.file, 1234)
  deepEqual(info, { id, name: 'Iris', savedAt: 1234, size: file.size })
  equal(body instanceof File, false)
  const reopened = reopenDraft(info, body)
  deepEqual(Object.keys(reopened).toSorted(), ['file', 'pin', 'restored'])
  equal(reopened.file.name, 'draft.scape')
  deepEqual(await reopened.file.bytes(), data)
  equal((await examine(reopened)).approval, undefined)
  equal((await examine(reopened, { proof, trust })).approval.id, verified.approval.id)
})

test('a changed page has its own ID, and a saved listing cannot substitute another package', async () => {
  const first = await createDraft({ type: 'page', text: 'One' })
  const second = await createDraft({ type: 'page', text: 'Two' })
  const { info, body } = draftCopy(first.id, 'Page', first.file, 123)
  ok(first.id !== second.id)
  equal(first.file.size, second.file.size)
  equal((await examine(reopenDraft(info, body))).book, 'One')
  await rejects(examine(reopenDraft(info, second.file)), /mismatch/i)
  const damaged = await body.bytes()
  damaged[damaged.length - 1] ^= 1
  await rejects(examine(reopenDraft(info, new Blob([damaged]))), /mismatch/i)
  for (const bad of [undefined, {}, new Blob([])]) throws(() => reopenDraft(info, bad))
  for (const name of ['', 'a'.repeat(121), 'a\nb', 'x\u202ey']) throws(() => draftInfo(first.id, name, 10, 10))
  throws(() => draftInfo('bad', 'Iris', 10, 10))
  ok(storageMessage(new DOMException('Storage', 'QuotaExceededError')).includes('Download'))
})
