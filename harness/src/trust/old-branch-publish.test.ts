import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rawBlobId } from '../layer0/canonical.ts'
import { pack } from '../viewer/package.ts'
import { openRelease } from '../viewer/proof.ts'
import { recordId } from './record.ts'
import { encodeRelease, RELEASE_NAMESPACE } from './release.ts'
import { inception, testKey } from './testing.ts'
import { NAMESPACES, envelopeSigningInput, packEnvelope, unwrapVerifiedEnvelope } from '../layer0/envelope.ts'
import { encodeReleaseRecord, evaluateRelease, type OwnershipPolicy } from '../layer0/release.ts'

const CORPUS_PATH = join(import.meta.dirname, '..', '..', 'test-vectors', 'pal-corpus-v1.json')

interface CorpusFixture {
  branches: Record<string, string>
  blobs: Record<string, string>
  entries: Array<{ branch: string; path: string; sha256: string; bytes: number }>
}

describe('Slice 3 Old-Branch Publish Invariant (Test #11 — Aurora at pinned M1 tip)', () => {
  it('checks the same untouched Aurora package with the outer envelope and the offline reader', async () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as CorpusFixture
    const auroraCommit = corpus.branches['scape/aurora']!
    expect(auroraCommit).toMatch(/^[0-9a-f]{40}$/)

    // Build deterministic manifest digest strictly from Aurora's frozen M1 .pal files
    const auroraEntries = corpus.entries
      .filter((e) => e.branch === 'scape/aurora')
      .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    expect(auroraEntries.length).toBe(20)
    const files = new Map<string, Uint8Array<ArrayBuffer>>()
    for (const entry of auroraEntries) {
      const body = new TextEncoder().encode(corpus.blobs[entry.sha256]!)
      expect(body.length).toBe(entry.bytes)
      expect(await rawBlobId(body)).toBe('sha256:' + entry.sha256)
      files.set(entry.path, body)
    }
    const { data, id: manifestDigest } = await pack(files)
    const device = testKey()
    const first = await inception([device], [testKey('sk-ed25519')])
    const person = await recordId('keylog1', first.bytes)
    const project = 'proj:xpscapes',
      branch = 'branch:aurora-genesis'
    const commit = { algorithm: 'sha1' as const, id: auroraCommit }
    // The CLI packs this exact selection from the pinned branch.
    expect(manifestDigest).toBe('sha256:dea22136b8c97506e87ca8a1cae3c39c6017789562b97ff81bb08911642167f5')

    // The envelope and the viewer use separate test keys.
    const edKey = generateKeyPairSync('ed25519')
    const pqKey = generateKeyPairSync('ml-dsa-87')
    const suites = ['ed25519@1', 'ml-dsa-87@1']
    const policy: OwnershipPolicy = {
      policyId: 'pol:aurora-owner-v1',
      policyVersion: 1n,
      owners: [person],
      threshold: 1,
      requiredSuites: suites,
    }

    const { bytes: releaseBytes, releaseId } = await encodeReleaseRecord({
      project,
      branchId: branch,
      commit,
      manifest: manifestDigest,
      previous: null,
      sequence: 1n,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      signers: [{ person, keylogHead: person }],
      suites,
    })

    const toSign = envelopeSigningInput(NAMESPACES.release, suites, releaseBytes)
    const edSig = new Uint8Array(sign(null, Buffer.from(toSign), edKey.privateKey))
    const pqSig = new Uint8Array(sign(null, Buffer.from(toSign), pqKey.privateKey))

    const outerEnvelope = packEnvelope({
      namespace: NAMESPACES.release,
      suites,
      payload: releaseBytes,
      signatures: [
        { signer: person, suite: 'ed25519@1', signature: edSig },
        { signer: person, suite: 'ml-dsa-87@1', signature: pqSig },
      ],
    })

    // Both suites must verify before evaluation.
    const unwrapped = await unwrapVerifiedEnvelope(outerEnvelope, {
      expectedNamespace: NAMESPACES.release,
      requiredSuites: suites,
      verify: ({ signer, suite, signedBytes, signature }) => {
        if (signer !== person) return 'invalid'
        if (suite === 'ed25519@1') {
          return verify(null, Buffer.from(signedBytes), edKey.publicKey, Buffer.from(signature))
            ? 'verified'
            : 'invalid'
        }
        if (suite === 'ml-dsa-87@1') {
          return verify(null, Buffer.from(signedBytes), pqKey.publicKey, Buffer.from(signature))
            ? 'verified'
            : 'invalid'
        }
        return 'cannot-verify'
      },
    })
    expect(unwrapped.status).toBe('verified')
    expect(unwrapped.verifiedSigners).toEqual([person])

    const evaluation = await evaluateRelease(unwrapped.payload!, {
      verifiedHumanApprovers: unwrapped.verifiedSigners,
      verifiedSuites: unwrapped.suites,
      acceptedPolicy: policy,
      checkpoint: null,
      expectedManifest: manifestDigest,
      expectedSourceCommit: { algorithm: 'sha1', id: auroraCommit },
    })
    expect(evaluation.status).toBe('verified')
    expect(evaluation.releaseId).toBe(releaseId)
    expect(evaluation.manifest).toBe(manifestDigest)
    // The offline reader uses a detached SSHSIG proof. Check the same package and source with its own keys.
    const bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch,
      commit,
      manifest: evaluation.manifest,
      sequence: 0,
      previous: null,
      policy: policy.policyId,
      signers: [{ person, keylog: person }],
    })
    const proof = JSON.stringify({
      bytes: Buffer.from(bytes).toString('base64'),
      signatures: [{ person, key: device.publicKey, signature: device.sign(bytes, RELEASE_NAMESPACE) }],
    })
    const trust = JSON.stringify({
      project,
      branch,
      policy: { id: policy.policyId, owners: [person], threshold: 1 },
      logs: [[{ bytes: Buffer.from(first.bytes).toString('base64'), signatures: first.signatures }]],
    })
    const opened = await openRelease(data, proof, trust, evaluation.manifest)
    expect(opened.item.id).toBe(manifestDigest)
    expect(opened.item.files.size).toBe(auroraEntries.length)
    files.delete('content/synth/veil.pal')
    await expect(openRelease((await pack(files)).data, proof, trust)).rejects.toThrow(/digest/)

    expect(evaluation.release?.commit).toEqual({ algorithm: 'sha1', id: auroraCommit })
  })
})
