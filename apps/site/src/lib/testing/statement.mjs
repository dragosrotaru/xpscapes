import { testKey, inception, rotation } from '../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { recordId } from '../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
} from '../../../../../packages/protocol/src/modules/release/_domain/release.ts'
import { policyId } from '../../../../../packages/protocol/src/modules/release/_domain/policy.ts'
import { pack } from '../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

export const jsonFile = (value) => new File([JSON.stringify(value)], 'record.json')
const base64 = (bytes) => Buffer.from(bytes).toString('base64')
// Use the same project and branch as a passing plain proof. A reader that
// does not understand the root must stop before it compares that proof.
export async function underRoot(file) {
  const saved = JSON.parse(await file.text())
  const signer = await inception([testKey()], [testKey('sk-ed25519')])
  const id = await recordId('keylog1', signer.bytes)
  const content = {
    owners: saved.policy.owners,
    threshold: saved.policy.threshold,
    headSigners: { owners: [id], threshold: 1 },
  }
  const chain = await policyId(content)
  const trust = jsonFile({
    ...saved,
    policy: { ...content, id: chain },
    logs: [...saved.logs, [{ bytes: base64(signer.bytes), signatures: signer.signatures }]],
    root: { project: 'project1:publisher', branch: 'main', chain },
  })
  return { trust, pin: chain }
}

// Generate a new test owner and an actual signed package for each test. No saved secret or published identity.
export async function signedStatement(project, path, statement, branch = 'main', retire = false, sourceTree) {
  const device = testKey()
  const recovery = testKey('sk-ed25519')
  const first = await inception([device], [recovery])
  const person = await recordId('keylog1', first.bytes)
  const owners = { owners: [person], threshold: 1 }
  const trust = {
    project,
    branch,
    policy: { ...owners, id: await policyId(owners) },
    logs: [[{ bytes: base64(first.bytes), signatures: first.signatures }]],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  }
  const enc = new TextEncoder()
  const { data, id } = await pack(
    new Map([
      ['scape.pal', enc.encode('(scape "Statement" :language 2)\n')],
      [path, enc.encode(JSON.stringify(statement(person)))],
    ]),
  )
  const claim = {
    v: 1,
    kind: 'release',
    project: trust.project,
    branch: trust.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    ...(sourceTree === undefined ? {} : { sourceTree }),
    manifest: id,
    previous: null,
    sequence: 0,
    policy: trust.policy.id,
    signers: [{ person, keylog: person }],
  }
  function sign(body) {
    return jsonFile({
      bytes: base64(body),
      signatures: [{ person, key: device.publicKey, signature: device.sign(body, RELEASE_NAMESPACE) }],
    })
  }
  const body = encodeRelease(claim)
  const later = []
  if (retire) {
    // Ask for two later releases to test unordered browser selections and missing intermediate proofs.
    let previous = await recordId('stmt1', body)
    const count = retire === true ? 1 : retire
    for (let sequence = 1; sequence <= count; sequence++) {
      const next = encodeRelease({ ...claim, sequence, previous })
      later.push(sign(next))
      previous = await recordId('stmt1', next)
    }
    const removed = await rotation(first, 1, recovery, [testKey()], [testKey('sk-ed25519')], {
      retain: [previous],
    })
    trust.logs[0].push({ bytes: base64(removed.bytes), signatures: removed.signatures })
  }
  return {
    file: new File([data], 'description.scape'),
    trust: jsonFile(trust),
    proof: sign(body),
    ...(retire ? { later } : {}),
  }
}

export const iso = (offset) => new Date(Date.now() + offset).toISOString()

export async function directoryFiles(entries, overrides = {}, project = 'registry:xpscapes', retire = false) {
  return signedStatement(
    project,
    'statements/nodes.json',
    (person) => ({
      v: 1,
      kind: 'node-registry',
      sequence: 0,
      issued: iso(-60000),
      expires: iso(120000),
      nodes: entries.map((entry) => ({
        roles: ['mirror'],
        operator: person,
        operatorStatement: 'stmt1:' + 'a'.repeat(64),
        region: 'Test',
        since: iso(-50000),
        expires: iso(60000),
        ...entry,
      })),
      ...overrides,
    }),
    'main',
    retire,
  )
}
