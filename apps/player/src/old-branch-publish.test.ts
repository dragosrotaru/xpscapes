import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rawBlobId } from '@xpscapes/protocol/canonical'
import { pack } from '@xpscapes/scape-core/package'
import { computePolicyId, openRelease } from '@xpscapes/scape-core/proof'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { encodeRelease, RELEASE_NAMESPACE, verifyRelease, type Release } from '@xpscapes/protocol/release'
import { hasMlDsa } from '@xpscapes/protocol/sshsig'
import { hybridKey, inception, testKey } from '@xpscapes/protocol/testing'

const CORPUS_PATH = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'scape-core',
  'test-vectors',
  'pal-corpus-v1.json',
)
const HARDWARE = 'sk-ssh-ed25519@openssh.com'
const HYBRID = 'ssh-mldsa44-ed25519@openssh.com'

interface CorpusFixture {
  branches: Record<string, string>
  blobs: Record<string, string>
  entries: Array<{ branch: string; path: string; sha256: string; bytes: number }>
}

/** The untouched files of Aurora at its pinned tip, packed as the CLI packs them. */
async function aurora() {
  const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as CorpusFixture
  const commit = corpus.branches['scape/aurora']!
  const entries = corpus.entries
    .filter((e) => e.branch === 'scape/aurora')
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const entry of entries) {
    const body = new TextEncoder().encode(corpus.blobs[entry.sha256]!)
    expect(body.length).toBe(entry.bytes)
    expect(await rawBlobId(body)).toBe('sha256:' + entry.sha256)
    files.set(entry.path, body)
  }
  return { commit, entries, files, ...(await pack(files)) }
}

const postQuantum = await hasMlDsa()

describe('Slice 3 Old-Branch Publish Invariant (Test #11 — Aurora at pinned M1 tip)', () => {
  it.runIf(postQuantum)(
    'publishes the untouched Aurora package with a hardware and a post-quantum signature, and no commit to Aurora',
    async () => {
      const { commit, entries, files, data, id: manifest } = await aurora()
      expect(commit).toMatch(/^[0-9a-f]{40}$/)
      expect(entries.length).toBe(20)
      // The CLI packs this exact selection from the pinned branch.
      expect(manifest).toBe('sha256:dea22136b8c97506e87ca8a1cae3c39c6017789562b97ff81bb08911642167f5')

      // A tool of a later main signs. The person has a hardware key and a hybrid post-quantum key.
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
      const branch = 'branch1:aurora'
      const policyBody = {
        version: 1,
        owners: [person],
        threshold: 1,
        requiredSuites: [HYBRID],
      }
      const policy = {
        id: await computePolicyId(policyBody),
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
        policyVersion: 1,
        signers: [{ person, keylog: log.state.head }],
      }
      const bytes = encodeRelease(release)
      const signatures = [
        { person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE) },
        { person, key: pq.publicKey, signature: await pq.sign(bytes, RELEASE_NAMESPACE) },
      ]
      const logs = new Map([[person, log.state]])
      const expected = { manifest, commit: { algorithm: 'sha1' as const, id: commit } }
      expect(await verifyRelease(bytes, signatures, { logs, policy, expected })).toMatchObject({
        status: 'verified',
        manifest,
      })
      // Taking away the post-quantum signature leaves the release incomplete.
      expect((await verifyRelease(bytes, signatures.slice(0, 1), { logs, policy, expected })).status).toBe('invalid')
      // A release for another package or another source fails.
      expect(
        (await verifyRelease(bytes, signatures, { logs, policy, expected: { manifest: 'sha256:' + '0'.repeat(64) } }))
          .status,
      ).toBe('invalid')

      // The offline reader checks the same package with the same proof.
      const proof = JSON.stringify({ bytes: Buffer.from(bytes).toString('base64'), signatures })
      const trust = JSON.stringify({
        project,
        branch,
        policy,
        logs: [[{ bytes: Buffer.from(first.bytes).toString('base64'), signatures: first.signatures }]],
      })
      const opened = await openRelease(data, proof, trust, manifest)
      expect(opened.item.id).toBe(manifest)
      expect(opened.item.files.size).toBe(entries.length)
      files.delete('content/synth/veil.pal')
      await expect(openRelease((await pack(files)).data, proof, trust)).rejects.toThrow(/digest/)
    },
  )

  it('refuses a release from a hardware key that nobody touched, before it reads the record', async () => {
    const { commit, id: manifest } = await aurora()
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
      branch: 'branch1:aurora',
      commit: { algorithm: 'sha1', id: commit },
      manifest,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person, keylog: log.state.head }],
    })
    const logs = new Map([[person, log.state]])
    const silent = [{ person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE, 0) }]
    expect(await verifyRelease(bytes, silent, { logs, policy })).toMatchObject({
      status: 'invalid',
      freshness: 'unknown',
    })
    const touched = [{ person, key: hardware.publicKey, signature: hardware.sign(bytes, RELEASE_NAMESPACE) }]
    expect((await verifyRelease(bytes, touched, { logs, policy })).status).toBe('verified')
  })
})
