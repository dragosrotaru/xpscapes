#!/usr/bin/env node
/**
 * Empirical YubiKey / FIDO2 hardware attestation `clientDataHash` probe tool.
 *
 * Tests an OpenSSH `ssh-sk-attest-v01` attestation blob against both `clientDataHashMode: 'raw'`
 * and `clientDataHashMode: 'sha256'` using the pure offline `verifySkAttestation` verifier,
 * identifying which exact mode OpenSSH's `sk-usbhid.c` produces on a real hardware key.
 *
 * Usage:
 *   node packages/protocol/tools/probe-yubikey-attestation.mjs [--type ed25519-sk|ecdsa-sk] [--json]
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_ATTESTATION_ROOTS,
  SK_ATTEST_FORMAT,
  verifySkAttestation,
} from '../src/modules/identity/_domain/attestation.ts'
import { VENDOR_ATTESTATION_ROOTS } from '../src/modules/identity/_domain/attestation-roots.ts'
import { keyLine } from '../src/modules/identity/_domain/keylog.ts'
import { XPSCAPES_APPLICATION } from '../src/modules/identity/_domain/sshsig.ts'
import { attestationChallenge } from '../src/modules/identity/_domain/suites.ts'

function sameBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function toBase64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function didEnrollmentVerify(result) {
  return result.status === 'valid' || result.status === 'unrecognized-root'
}

/**
 * Pure testable probe helper: tests an `ssh-sk-attest-v01` attestation blob under both
 * `clientDataHashMode: 'raw'` and `clientDataHashMode: 'sha256'`.
 *
 * Note: Because `verifySkAttestation` checks the cryptographic enrollment signature before
 * returning `unrecognized-root`, this probe accurately identifies `'raw'` vs `'sha256'` even
 * when `roots` is empty (`DEFAULT_ATTESTATION_ROOTS`).
 */
export async function probeAttestationBlob({
  publicKeyLine,
  blobBytes,
  challengeBytes,
  previousEntryId = null,
  roots = DEFAULT_ATTESTATION_ROOTS,
  intermediatesDer,
  application = XPSCAPES_APPLICATION,
  strictRootPolicy = true,
}) {
  if (typeof publicKeyLine !== 'string' || !publicKeyLine.trim()) {
    throw new Error('publicKeyLine must be a non-empty OpenSSH public key line.')
  }
  if (!(blobBytes instanceof Uint8Array) || blobBytes.length === 0) {
    throw new Error('blobBytes must be a non-empty Uint8Array.')
  }
  const expectedChallenge = await attestationChallenge(previousEntryId)
  if (challengeBytes !== undefined) {
    if (!(challengeBytes instanceof Uint8Array) || challengeBytes.length !== 32) {
      throw new Error('challengeBytes must be a 32-byte Uint8Array.')
    }
    if (!sameBytes(challengeBytes, expectedChallenge)) {
      throw new Error('challengeBytes does not match the derived attestation challenge for previousEntryId.')
    }
  }

  const canonicalKey = keyLine(publicKeyLine)
  const item = {
    key: canonicalKey,
    format: SK_ATTEST_FORMAT,
    blobBase64: toBase64(blobBytes),
    ...(intermediatesDer && intermediatesDer.length > 0
      ? { intermediatesBase64: intermediatesDer.map((der) => toBase64(der)) }
      : {}),
  }

  const [rawResult, sha256Result] = await Promise.all([
    verifySkAttestation(item, {
      previousEntryId,
      clientDataHashMode: 'raw',
      roots,
      application,
      strictRootPolicy,
    }),
    verifySkAttestation(item, {
      previousEntryId,
      clientDataHashMode: 'sha256',
      roots,
      application,
      strictRootPolicy,
    }),
  ])

  const rawMatched = didEnrollmentVerify(rawResult)
  const sha256Matched = didEnrollmentVerify(sha256Result)
  const ambiguous = rawMatched && sha256Matched
  const verifiedMode = ambiguous ? 'ambiguous' : rawMatched ? 'raw' : sha256Matched ? 'sha256' : 'none'
  const winner = verifiedMode === 'raw' ? rawResult : verifiedMode === 'sha256' ? sha256Result : null

  return {
    verifiedMode,
    ambiguous,
    rootVerified: winner?.status === 'valid',
    rootName: winner?.status === 'valid' ? winner.rootName : null,
    aaguid: winner && 'aaguid' in winner ? winner.aaguid : null,
    format: winner?.status === 'valid' ? winner.format : null,
    raw: rawResult,
    sha256: sha256Result,
  }
}

async function runCli(argv) {
  let keyType = 'ed25519-sk'
  let asJson = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') {
      asJson = true
    } else if (arg === '--type' && i + 1 < argv.length) {
      keyType = argv[++i]
      if (keyType !== 'ed25519-sk' && keyType !== 'ecdsa-sk') {
        throw new Error(`Unsupported --type "${keyType}". Use ed25519-sk or ecdsa-sk.`)
      }
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node packages/protocol/tools/probe-yubikey-attestation.mjs [--type ed25519-sk|ecdsa-sk] [--json]\n',
      )
      return 0
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'xps-yubikey-probe-'))
  chmodSync(workDir, 0o700)
  try {
    const challengeBytes = await attestationChallenge(null)
    const challengePath = join(workDir, 'challenge.bin')
    const attestationPath = join(workDir, 'attestation.bin')
    const keyPath = join(workDir, 'key')
    writeFileSync(challengePath, challengeBytes, { mode: 0o600 })

    const sshKeygen = process.env.XPSCAPES_SSH_KEYGEN || 'ssh-keygen'
    if (!asJson) {
      process.stderr.write(
        `Generating temporary ${keyType} key with application=${XPSCAPES_APPLICATION}. Enter your FIDO2 PIN and touch your hardware key...\n`,
      )
    }
    const keygenOut = execFileSync(
      sshKeygen,
      [
        '-t',
        keyType,
        '-O',
        `application=${XPSCAPES_APPLICATION}`,
        '-O',
        'verify-required',
        '-O',
        `challenge=${challengePath}`,
        '-O',
        `write-attestation=${attestationPath}`,
        '-N',
        '',
        '-f',
        keyPath,
      ],
      { stdio: asJson ? ['inherit', 'pipe', 'inherit'] : 'inherit' },
    )
    if (asJson && keygenOut && keygenOut.length > 0) {
      process.stderr.write(keygenOut)
    }

    const publicKeyLine = keyLine(readFileSync(`${keyPath}.pub`, 'utf8'))
    const blobBytes = new Uint8Array(readFileSync(attestationPath))
    const report = await probeAttestationBlob({
      publicKeyLine,
      blobBytes,
      challengeBytes,
      roots: VENDOR_ATTESTATION_ROOTS,
    })

    if (asJson) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    } else {
      process.stdout.write(
        [
          `Verified clientDataHashMode : ${report.verifiedMode}`,
          `Ambiguous                   : ${report.ambiguous}`,
          `AAGUID                      : ${report.aaguid ?? '(none)'}`,
          `Attestation format          : ${report.format ?? '(none)'}`,
          `Vendor root matched         : ${report.rootName ?? (report.verifiedMode === 'raw' || report.verifiedMode === 'sha256' ? '(unrecognized-root)' : '(none)')}`,
          `Raw mode status             : ${report.raw.status}${report.raw.status === 'invalid' ? ` (${report.raw.reason})` : ''}`,
          `SHA-256 mode status         : ${report.sha256.status}${report.sha256.status === 'invalid' ? ` (${report.sha256.reason})` : ''}`,
        ].join('\n') + '\n',
      )
    }
    return report.verifiedMode === 'raw' || report.verifiedMode === 'sha256' ? 0 : 1
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`Probe failed: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    },
  )
}
