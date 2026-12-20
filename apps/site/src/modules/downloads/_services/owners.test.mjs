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
import { scopedFiles } from '../../../lib/testing/scoped-statement.mjs'
import { ScopeRefusal } from '../_domain/scope-report.ts'
import { createCliOpener } from './check-cli.ts'
import { readDescription, verifySoftware } from './verify.ts'

const encode = (s) => new TextEncoder().encode(s)

test('a scoped software release follows an in-bounds delegate owner change from the built-in root pin', async () => {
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
  const baseFiles = {
    file: new File([item.data], 'software.scape'),
    trust: new File([trustToJson(input)], 'trust.json'),
    proof: new File([proof], 'proof.json'),
  }

  const scoped = await scopedFiles(baseFiles, {
    rotation: { minThreshold: 1, allowedOwners: [jane.id, ben.id].toSorted() },
    delegateTop: move.id,
  })
  const checked = await verifySoftware(
    archive,
    { file: scoped.file, proof: scoped.proof, evidence: scoped.evidence },
    (payload) => readDescription(payload, createCliOpener(scoped.bootstrapHex)),
  )
  assert.equal(checked.first, scoped.first)
  assert.equal(checked.policy, next.policy.id)
  assert.equal(checked.policyVersion, 2)
  assert.equal(checked.rotation, move.id)

  // A grant that does not allow delegate rotation rejects the rotated release with D-BOUNDS.
  const unbounded = await scopedFiles(baseFiles, { rotation: null, delegateTop: move.id })
  await assert.rejects(
    verifySoftware(archive, { file: unbounded.file, proof: unbounded.proof, evidence: unbounded.evidence }, (payload) =>
      readDescription(payload, createCliOpener(unbounded.bootstrapHex)),
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-BOUNDS',
  )

  // Evidence missing the delegate rotation record cannot verify the rotated release.
  const missingMove = JSON.parse(await scoped.evidence.text())
  missingMove.records = missingMove.records.slice(0, 1)
  await assert.rejects(
    verifySoftware(
      archive,
      { file: scoped.file, proof: scoped.proof, evidence: new File([JSON.stringify(missingMove)], 'evidence.json') },
      (payload) => readDescription(payload, createCliOpener(scoped.bootstrapHex)),
    ),
    ScopeRefusal,
  )

  // Another root bootstrap refuses the evidence and cannot verify.
  const other = await scopedFiles(baseFiles, { issuer: 'Other owner' })
  await assert.rejects(
    verifySoftware(archive, { file: scoped.file, proof: scoped.proof, evidence: scoped.evidence }, (payload) =>
      readDescription(payload, createCliOpener(other.bootstrapHex)),
    ),
    (error) =>
      error instanceof ScopeRefusal &&
      error.problem.code === 'D-NONE' &&
      /not for the root that you pinned/.test(error.evidenceRefusal ?? ''),
  )
})
