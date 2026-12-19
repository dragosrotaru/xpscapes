import { relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { CONTENT, SCAPE_ROOT, readContent } from '@xpscapes/scape-core/scape/content'
import { readSelection } from '@xpscapes/scape-core/selection'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRelease, firstSteps, RELEASE_NAMESPACE, verifyRelease, type Release } from '@xpscapes/protocol/release'
import { hasMlDsa } from '@xpscapes/protocol/sshsig'
import { hybridKey, inception, testKey } from '@xpscapes/protocol/testing'

const HARDWARE = 'sk-ssh-ed25519@openssh.com'
const HYBRID = 'ssh-mldsa44-ed25519'
/** The source commit that the release names. The release does not prove it against the package. */
const COMMIT = 'c'.repeat(40)

/** The untouched files of the starter of this checkout, packed as the CLI packs them. */
async function starter() {
  const paths = [
    'scape.pal',
    ...[...readContent(CONTENT).files.values()].map((path) => relative(SCAPE_ROOT, path).split(sep).join('/')),
  ]
  const files = readSelection(SCAPE_ROOT, paths.toSorted())
  return { commit: COMMIT, files, ...(await pack(files)) }
}

const postQuantum = await hasMlDsa()

describe('a release of an untouched Scape', () => {
  it.runIf(postQuantum)('publishes the untouched starter with a hardware and a post-quantum signature', async () => {
    const { commit, files, data, id: manifest } = await starter()
    expect(files.has('scape.pal')).toBe(true)
    expect(files.size).toBeGreaterThan(1)

    // A tool signs the package with no change to its files. The person has a hardware key and a hybrid post-quantum key.
    const hardware = testKey('sk-ed25519')
    const pq = (await hybridKey())!
    const first = await inception(
      [hardware, { publicKey: pq.publicKey, sign: () => '' }],
      [testKey('sk-ed25519')],
      [HARDWARE, HYBRID],
    )
    // The hybrid key proves that the person holds it, as each first device does.
    first.signatures[1] = await pq.sign(first.bytes, 'xpscapes-keylog@1')
    const log = await verifyLog([first])
    if (log.status !== 'valid') throw new Error(log.reason)
    const person = log.state.person
    const project = 'project1:xpscapes'
    const branch = 'branch1:starter'
    const policyBody = {
      owners: [person],
      threshold: 1,
      requiredSuites: [HYBRID],
    }
    const policy = {
      id: await policyId(policyBody),
      ...policyBody,
    }
    const release: Release = {
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: { algorithm: 'sha1', id: commit },
      manifest,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person, keylog: log.state.head }],
    }
    const bytes = encodeRelease(release)
    const signatures = [
      { person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE) },
      { person, key: pq.publicKey, signature: await pq.sign(bytes, RELEASE_NAMESPACE) },
    ]
    const logs = new Map([[person, log.state]])
    const expected = { manifest, commit: { algorithm: 'sha1' as const, id: commit } }
    expect(await verifyRelease(bytes, signatures, { logs, steps: firstSteps(policy), expected })).toMatchObject({
      status: 'verified',
      manifest,
    })
    // Taking away the post-quantum signature leaves the release incomplete.
    expect(
      (await verifyRelease(bytes, signatures.slice(0, 1), { logs, steps: firstSteps(policy), expected })).status,
    ).toBe('invalid')
    // A release for another package or another source fails.
    expect(
      (
        await verifyRelease(bytes, signatures, {
          logs,
          steps: firstSteps(policy),
          expected: { manifest: 'sha256:' + '0'.repeat(64) },
        })
      ).status,
    ).toBe('invalid')

    // The offline reader checks the same package with the same proof.
    const proof = JSON.stringify({ bytes: Buffer.from(bytes).toString('base64'), signatures })
    const trust = JSON.stringify({
      project,
      branch,
      policy,
      logs: [[{ bytes: Buffer.from(first.bytes).toString('base64'), signatures: first.signatures }]],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    const opened = await openRelease(data, proof, trust, manifest)
    expect(opened.item.id).toBe(manifest)
    expect(opened.item.files.size).toBe(files.size)
    const entry = [...files.keys()].find((path) => path.startsWith('content/'))!
    files.delete(entry)
    await expect(openRelease((await pack(files)).data, proof, trust)).rejects.toThrow(/digest/)
  })

  it('refuses a release from a hardware key that nobody touched, before it reads the record', async () => {
    const { commit, id: manifest } = await starter()
    const hardware = testKey('sk-ed25519')
    const first = await inception([hardware], [testKey('sk-ed25519')], [HARDWARE])
    const log = await verifyLog([first])
    if (log.status !== 'valid') throw new Error(log.reason)
    const person = log.state.person
    const policy = { id: 'policy1:solo', owners: [person], threshold: 1 }
    const bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: 'project1:xpscapes',
      branch: 'branch1:starter',
      commit: { algorithm: 'sha1', id: commit },
      manifest,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person, keylog: log.state.head }],
    })
    const logs = new Map([[person, log.state]])
    const silent = [{ person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE, 0) }]
    expect(await verifyRelease(bytes, silent, { logs, steps: firstSteps(policy) })).toMatchObject({
      status: 'invalid',
      freshness: 'unknown',
    })
    const touched = [{ person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE) }]
    expect((await verifyRelease(bytes, touched, { logs, steps: firstSteps(policy) })).status).toBe('verified')
  })
})
