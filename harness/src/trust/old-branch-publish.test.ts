import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cList, cRecord, cStr, encodeCanonical, rawBlobId } from '../layer0/canonical.ts'
import { NAMESPACES, envelopeSigningInput, packEnvelope, unwrapVerifiedEnvelope } from '../layer0/envelope.ts'
import { encodeReleaseRecord, evaluateRelease, type OwnershipPolicy } from '../layer0/release.ts'

const CORPUS_PATH = join(import.meta.dirname, '..', '..', 'test-vectors', 'pal-corpus-v1.json')

interface CorpusFixture {
  branches: Record<string, string>
  blobs: Record<string, string>
  entries: Array<{ branch: string; path: string; sha256: string; bytes: number }>
}

describe('Slice 3 Old-Branch Publish Invariant (Test #11 — Aurora at pinned M1 tip)', () => {
  it('publishes untouched Aurora M1 snapshot with modern dual classical+PQ signatures and zero commits to Aurora', async () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as CorpusFixture
    const auroraCommit = corpus.branches['scape/aurora']!
    expect(auroraCommit).toMatch(/^[0-9a-f]{40}$/)

    // Build deterministic manifest digest strictly from Aurora's frozen M1 .pal files
    const auroraEntries = corpus.entries
      .filter((e) => e.branch === 'scape/aurora')
      .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    expect(auroraEntries.length).toBe(20)
    const manifestBytes = encodeCanonical(
      cRecord('manifest@1', {
        files: cList(
          auroraEntries.map((e) => cRecord('file@1', { path: cStr(e.path), sha256: cStr('sha256:' + e.sha256) })),
        ),
      }),
    )
    const manifestDigest = await rawBlobId(manifestBytes)

    // Current host tool signs an outer Layer 0 release with BOTH classical Ed25519 AND PQ ML-DSA-87!
    const edKey = generateKeyPairSync('ed25519')
    const pqKey = generateKeyPairSync('ml-dsa-87')
    const suites = ['ed25519@1', 'ml-dsa-87@1']
    const policy: OwnershipPolicy = {
      policyId: 'pol:aurora-owner-v1',
      policyVersion: 1n,
      owners: ['person:owner'],
      threshold: 1,
      requiredSuites: suites,
    }

    const { bytes: releaseBytes, releaseId } = await encodeReleaseRecord({
      project: 'proj:xpscapes',
      branchId: 'branch:aurora-genesis',
      commit: { algorithm: 'sha1', id: auroraCommit },
      manifest: manifestDigest,
      previous: null,
      sequence: 1n,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      signers: [{ person: 'person:owner', keylogHead: 'keylog1:head-pq-v1' }],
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
        { signer: 'person:owner', suite: 'ed25519@1', signature: edSig },
        { signer: 'person:owner', suite: 'ml-dsa-87@1', signature: pqSig },
      ],
    })

    // Modern outer verifier authenticates BOTH halves BEFORE evaluating release authority!
    const unwrapped = await unwrapVerifiedEnvelope(outerEnvelope, {
      expectedNamespace: NAMESPACES.release,
      requiredSuites: suites,
      verify: ({ suite, signedBytes, signature }) => {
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
    expect(unwrapped.verifiedSigners).toEqual(['person:owner'])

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
    // Aurora's M1 commit SHA remained completely untouched!
    expect(evaluation.release?.commit).toEqual({ algorithm: 'sha1', id: auroraCommit })
  })
})
