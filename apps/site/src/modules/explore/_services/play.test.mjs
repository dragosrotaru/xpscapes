import { test } from 'node:test'
import { equal, rejects } from 'node:assert/strict'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }
import { run, packageFile } from './inspect.ts'

const json = (body) => new File([JSON.stringify(body)], 'record.json')

test('direct playback requires the selected release even when another release uses exactly the same files', async () => {
  const { data, id } = await archive(iris())
  const source = { file: packageFile(data), pin: id }
  const listing = {
    project: sample.trust.project,
    branch: sample.trust.branch,
    sequence: 0,
    id: sample.id,
    manifest: id,
  }
  const evidence = { trust: json(sample.trust), proof: json(sample.proof), listing }
  const play = (changed = {}) =>
    run({ op: 'play', source, evidence: { ...evidence, listing: { ...listing, ...changed } } })
  equal(await play(), undefined)
  for (const delta of [
    { project: 'other' },
    { branch: 'other' },
    { sequence: 1 },
    { id: 'stmt1:' + '1'.repeat(64) },
    { manifest: 'sha256:' + '2'.repeat(64) },
  ]) {
    await rejects(play(delta), /selected in the catalog/)
  }
  await rejects(run({ op: 'play', source, evidence: { ...evidence, listing: undefined } }), /catalog/)
  await rejects(run({ op: 'play', source, evidence: { ...evidence, trust: json({ ...sample.trust, logs: [] }) } }))
})
