import { testKey, inception } from '../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { recordId } from '../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
} from '../../../../../packages/protocol/src/modules/release/_domain/release.ts'
import { policyId } from '../../../../../packages/protocol/src/modules/release/_domain/policy.ts'
import { pack } from '../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

export const jsonFile = (value) => new File([JSON.stringify(value)], 'record.json')
const base64 = (bytes) => Buffer.from(bytes).toString('base64')
// Generate a new test owner and an actual signed package for each test. No saved secret or published identity.
export async function signedStatement(project, path, statement, branch = 'main') {
  const device = testKey()
  const first = await inception([device], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const owners = { owners: [person], threshold: 1 }
  const trust = {
    project,
    branch,
    policy: { ...owners, id: await policyId(owners) },
    logs: [[{ bytes: base64(first.bytes), signatures: first.signatures }]],
  }
  const enc = new TextEncoder()
  const { data, id } = await pack(
    new Map([
      ['scape.pal', enc.encode('(scape "Statement" :language 2)\n')],
      [path, enc.encode(JSON.stringify(statement(person)))],
    ]),
  )
  const body = encodeRelease({
    v: 1,
    kind: 'release',
    project: trust.project,
    branch: trust.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: id,
    previous: null,
    sequence: 0,
    policy: trust.policy.id,
    signers: [{ person, keylog: person }],
  })
  const proof = {
    bytes: base64(body),
    signatures: [{ person, key: device.publicKey, signature: device.sign(body, RELEASE_NAMESPACE) }],
  }
  return { file: new File([data], 'description.scape'), trust: jsonFile(trust), proof: jsonFile(proof) }
}

export const iso = (offset) => new Date(Date.now() + offset).toISOString()

export async function directoryFiles(entries, overrides = {}, project = 'registry:nodes') {
  return signedStatement(project, 'statements/nodes.json', (person) => ({
    v: 1,
    kind: 'node-registry',
    sequence: 0,
    issued: iso(-60000),
    expires: iso(120000),
    nodes: entries.map((entry) => ({
      roles: ['mirror'],
      operator: person,
      region: 'Test',
      since: iso(-50000),
      expires: iso(60000),
      ...entry,
    })),
    ...overrides,
  }))
}
