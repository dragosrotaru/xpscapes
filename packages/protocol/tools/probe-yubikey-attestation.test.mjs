import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { attestationChallenge } from '../src/modules/identity/_domain/suites.ts'
import { probeAttestationBlob } from './probe-yubikey-attestation.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const vectorFile = JSON.parse(readFileSync(join(here, '../test-vectors/attestation-v1.json'), 'utf8'))
const vectorRoots = vectorFile.roots.map((r) => ({
  name: r.name,
  der: Uint8Array.from(Buffer.from(r.derBase64, 'base64')),
}))

const fromB64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'))

describe('probe-yubikey-attestation (probeAttestationBlob)', () => {
  it('detects raw clientDataHashMode unambiguously with pinned roots and reports vendor root + AAGUID', async () => {
    const rawCase = vectorFile.cases.find((c) => c.expected.status === 'valid' && c.clientDataHashMode === 'raw')
    assert.ok(rawCase, 'expected a valid raw attestation vector')

    const challengeBytes = await attestationChallenge(rawCase.previousEntryId)
    const report = await probeAttestationBlob({
      publicKeyLine: rawCase.item.key,
      blobBytes: fromB64(rawCase.item.blobBase64),
      challengeBytes,
      previousEntryId: rawCase.previousEntryId,
      roots: vectorRoots,
      intermediatesDer: rawCase.item.intermediatesBase64?.map(fromB64),
      application: rawCase.application,
      strictRootPolicy: rawCase.strictRootPolicy,
    })

    assert.equal(report.verifiedMode, 'raw')
    assert.equal(report.ambiguous, false)
    assert.equal(report.rootVerified, true)
    assert.equal(report.rootName, rawCase.expected.rootName)
    assert.equal(report.aaguid, rawCase.expected.aaguid)
    assert.equal(report.raw.status, 'valid')
    assert.equal(report.sha256.status, 'invalid')
  })

  it('detects sha256 clientDataHashMode unambiguously with pinned roots', async () => {
    const shaCase = vectorFile.cases.find((c) => c.expected.status === 'valid' && c.clientDataHashMode === 'sha256')
    assert.ok(shaCase, 'expected a valid sha256 attestation vector')

    const challengeBytes = await attestationChallenge(shaCase.previousEntryId)
    const report = await probeAttestationBlob({
      publicKeyLine: shaCase.item.key,
      blobBytes: fromB64(shaCase.item.blobBase64),
      challengeBytes,
      previousEntryId: shaCase.previousEntryId,
      roots: vectorRoots,
      intermediatesDer: shaCase.item.intermediatesBase64?.map(fromB64),
      application: shaCase.application,
      strictRootPolicy: shaCase.strictRootPolicy,
    })

    assert.equal(report.verifiedMode, 'sha256')
    assert.equal(report.ambiguous, false)
    assert.equal(report.rootVerified, true)
    assert.equal(report.rootName, shaCase.expected.rootName)
    assert.equal(report.aaguid, shaCase.expected.aaguid)
    assert.equal(report.sha256.status, 'valid')
    assert.equal(report.raw.status, 'invalid')
  })

  it('still identifies clientDataHashMode and AAGUID when DEFAULT_ATTESTATION_ROOTS is empty (unrecognized-root)', async () => {
    const rawCase = vectorFile.cases.find((c) => c.expected.status === 'valid' && c.clientDataHashMode === 'raw')
    assert.ok(rawCase)
    const challengeBytes = await attestationChallenge(rawCase.previousEntryId)

    const report = await probeAttestationBlob({
      publicKeyLine: rawCase.item.key,
      blobBytes: fromB64(rawCase.item.blobBase64),
      challengeBytes,
      previousEntryId: rawCase.previousEntryId,
      roots: [],
      intermediatesDer: rawCase.item.intermediatesBase64?.map(fromB64),
      application: rawCase.application,
      strictRootPolicy: rawCase.strictRootPolicy,
    })

    assert.equal(report.verifiedMode, 'raw')
    assert.equal(report.ambiguous, false)
    assert.equal(report.rootVerified, false)
    assert.equal(report.rootName, null)
    assert.equal(report.aaguid, rawCase.expected.aaguid)
    assert.equal(report.raw.status, 'unrecognized-root')
    assert.equal(report.sha256.status, 'invalid')
  })

  it('returns verifiedMode "none" when attestation blob is tampered and fails both modes', async () => {
    const rawCase = vectorFile.cases.find((c) => c.expected.status === 'valid' && c.clientDataHashMode === 'raw')
    assert.ok(rawCase)
    const tampered = fromB64(rawCase.item.blobBase64)
    tampered[tampered.length - 10] ^= 0xff

    const report = await probeAttestationBlob({
      publicKeyLine: rawCase.item.key,
      blobBytes: tampered,
      previousEntryId: rawCase.previousEntryId,
      roots: vectorRoots,
      intermediatesDer: rawCase.item.intermediatesBase64?.map(fromB64),
    })

    assert.equal(report.verifiedMode, 'none')
    assert.equal(report.ambiguous, false)
    assert.equal(report.rootVerified, false)
    assert.equal(report.aaguid, null)
  })

  it('rejects a challengeBytes that does not match the derived challenge', async () => {
    const rawCase = vectorFile.cases.find((c) => c.expected.status === 'valid' && c.clientDataHashMode === 'raw')
    assert.ok(rawCase)
    await assert.rejects(
      () =>
        probeAttestationBlob({
          publicKeyLine: rawCase.item.key,
          blobBytes: fromB64(rawCase.item.blobBase64),
          challengeBytes: new Uint8Array(32),
          previousEntryId: rawCase.previousEntryId,
          roots: vectorRoots,
        }),
      /does not match/,
    )
  })
})
