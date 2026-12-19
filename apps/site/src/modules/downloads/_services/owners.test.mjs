import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  change,
  firstPolicy,
  firstStep,
  Person,
  stepOf,
} from '../../../../../../packages/protocol/src/modules/release/_domain/rotation.testing.ts'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
} from '../../../../../../packages/protocol/src/modules/release/_domain/release.ts'
import { cliArtifact } from '../../../../../../packages/protocol/src/modules/release/_domain/software.ts'
import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { trustToJson } from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { verifySoftware } from './verify.ts'

const encode = (s) => new TextEncoder().encode(s)

test('the independent software pin is the first policy even when a new owner signs the archive', async () => {
  const project = 'software:xpscapes-cli'
  const branch = 'main'
  const jane = await Person.make('Jane'),
    ben = await Person.make('Ben')
  const first = await firstPolicy([jane], 1)
  const move = await change({ project, branch, before: firstStep(first), owners: [ben], threshold: 1, from: 0 })
  await jane.anchor(move)
  const next = await stepOf(move)
  const archive = new File(['archive bytes'], 'xpscapes-cli-0.3.0.tgz')
  const sha256 = createHash('sha256')
    .update(await archive.text())
    .digest('hex')
  const description = {
    v: 1,
    kind: 'software-release',
    product: 'xpscapes-cli',
    version: '0.3.0',
    issued: new Date().toISOString(),
    sequence: 0,
    artifacts: [
      cliArtifact({ name: 'xpscapes-cli', version: '0.3.0', file: archive.name, bytes: archive.size, sha256 }),
    ],
  }
  const item = await pack(
    new Map([
      ['scape.pal', encode('(scape "Statement" :language 2)\n')],
      ['statements/software.json', encode(JSON.stringify(description))],
    ]),
  )
  const claim = encodeRelease({
    v: 1,
    kind: 'release',
    project,
    branch,
    commit: { algorithm: 'sha1', id: 'e'.repeat(40) },
    manifest: item.id,
    previous: null,
    sequence: 0,
    policy: next.policy.id,
    policyVersion: 2,
    policyRotation: move.id,
    signers: [{ person: ben.id, keylog: await ben.head() }],
  })
  const device = ben.devices[0]
  const proof = JSON.stringify({
    bytes: Buffer.from(claim).toString('base64'),
    signatures: [{ person: ben.id, key: device.publicKey, signature: await device.sign(claim, RELEASE_NAMESPACE) }],
  })
  const input = {
    project,
    branch,
    policy: first,
    logs: [jane.snap(), ben.snap()],
    changes: [move.bytes],
    follow: [],
    root: null,
    heads: [],
  }
  const files = {
    file: new File([item.data], 'software.scape'),
    trust: new File([trustToJson(input)], 'trust.json'),
    proof: new File([proof], 'proof.json'),
    pin: first.id,
  }
  const checked = await verifySoftware(archive, files)
  assert.equal(checked.first, first.id)
  assert.equal(checked.policy, next.policy.id)
  assert.equal(checked.policyVersion, 2)
  assert.equal(checked.rotation, move.id)
  await assert.rejects(verifySoftware(archive, { ...files, pin: next.policy.id }), /different owner policy/)
  await assert.rejects(
    verifySoftware(archive, { ...files, trust: new File([trustToJson({ ...input, changes: [] })], 'trust.json') }),
  )
})
