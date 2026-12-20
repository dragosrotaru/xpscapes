import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LogState } from '@xpscapes/protocol/keylog'
import {
  SUITE_ED25519,
  SUITE_MLDSA44_ED25519,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
} from '@xpscapes/protocol/suites'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignerAdapter } from '../../../lib/signer.ts'
import { encodeB64 } from '../../../lib/store.ts'
import { IdentityRepo } from '../_repo/identity-repo.ts'
import { IdentityService } from '../_services/identity-service.ts'
import { summarizeIdentity, type LocalIdentityConfig } from './identity.ts'

const HEAD = 'keylog1:' + 'c'.repeat(64)
const FAKE_SK_SUITE = 'sk-fake@openssh.com'
const CONFIG: LocalIdentityConfig = { version: 1 }

function syntheticKeyLine(suite: string): string {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(suite.length)
  return `${suite} ${Buffer.concat([len, Buffer.from(suite)]).toString('base64')}`
}

function makeLogState(suites: readonly string[]): LogState {
  return {
    person: HEAD,
    head: HEAD,
    entries: [
      {
        id: HEAD,
        entry: {
          v: 1,
          kind: 'inception',
          seq: 0,
          previous: null,
          reveal: null,
          devices: [],
          next: ['sha384:' + 'd'.repeat(96)],
          suites: [...suites],
          retain: [],
        },
      },
    ],
  }
}

const dirs: string[] = []
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xp-vault-id-suites-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('vault identity suite classification', () => {
  it('classifies hardware suites strictly via @xpscapes/protocol/suites', () => {
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([SUITE_SK_ED25519]))).toMatchObject({
      hasHardwareKey: true,
      hasPostQuantumSuite: false,
    })
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([SUITE_SK_P256]))).toMatchObject({
      hasHardwareKey: true,
      hasPostQuantumSuite: false,
    })

    // Passkeys and fake sk-* prefixes must never report hasHardwareKey: true.
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([SUITE_WEBAUTHN_SK_P256]))).toMatchObject({
      hasHardwareKey: false,
      hasPostQuantumSuite: false,
    })
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([FAKE_SK_SUITE]))).toMatchObject({
      hasHardwareKey: false,
      hasPostQuantumSuite: false,
    })
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([SUITE_ED25519]))).toMatchObject({
      hasHardwareKey: false,
      hasPostQuantumSuite: false,
    })
    expect(summarizeIdentity('/tmp/home', CONFIG, null)).toMatchObject({
      hasHardwareKey: false,
      hasPostQuantumSuite: false,
    })
  })

  it('recognizes all registered PQ suites including Category-3 ML-DSA-65 and SLH-DSA', () => {
    for (const pqSuite of [SUITE_MLDSA44_ED25519, SUITE_XPS_MLDSA65_ED25519, SUITE_XPS_SLHDSA_SHAKE_192S]) {
      expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState([pqSuite]))).toMatchObject({
        hasHardwareKey: false,
        hasPostQuantumSuite: true,
      })
    }

    expect(
      summarizeIdentity('/tmp/home', CONFIG, makeLogState([SUITE_SK_ED25519, SUITE_XPS_SLHDSA_SHAKE_192S])),
    ).toMatchObject({
      hasHardwareKey: true,
      hasPostQuantumSuite: true,
    })

    // Legacy non-canonical hybrid name must be rejected by the strict registry.
    expect(summarizeIdentity('/tmp/home', CONFIG, makeLogState(['ssh-mldsa44-ed25519@openssh.com']))).toMatchObject({
      hasHardwareKey: false,
      hasPostQuantumSuite: false,
    })
  })
})

describe('IdentityService.signAsSelf custody guards', () => {
  it('refuses passkey and fake sk-* keys both before and after invoking signer.sign()', async () => {
    const homeDir = tempHome()
    const hwKey = testKey('sk-ed25519', 'vault-id-guard-hw')
    const rotKey = testKey('sk-ed25519', 'vault-id-guard-rot')
    const entry = await inception([hwKey], [rotKey], [SUITE_SK_ED25519])
    const wireLog = [{ bytes: encodeB64(entry.bytes), signatures: entry.signatures }]
    const payload = new TextEncoder().encode('custody-check')

    for (const badSuite of [SUITE_WEBAUTHN_SK_P256, FAKE_SK_SUITE]) {
      // Pre-sign .pub guard: must reject 403 without calling signer.sign().
      const keyPathWithPub = join(homeDir, `pre-${badSuite.replace(/[^a-z0-9]/gi, '_')}`)
      writeFileSync(`${keyPathWithPub}.pub`, syntheticKeyLine(badSuite))
      const preSignSpy = vi.fn(async () => ({ key: syntheticKeyLine(badSuite), signature: 'unused' }))
      const preService = new IdentityService({
        repo: new IdentityRepo(homeDir),
        signer: { sign: preSignSpy } satisfies SignerAdapter,
      })
      await preService.saveIdentity({ log: wireLog, primaryKeyPath: keyPathWithPub })
      await expect(preService.signAsSelf(payload, 'xpscapes-test@1')).rejects.toMatchObject({ status: 403 })
      expect(preSignSpy).not.toHaveBeenCalled()

      // Post-sign guard (when no .pub file sits next to primaryKeyPath): must reject 403.
      const keyPathNoPub = join(homeDir, `post-${badSuite.replace(/[^a-z0-9]/gi, '_')}`)
      const postSignSpy = vi.fn(async () => ({ key: syntheticKeyLine(badSuite), signature: 'unused' }))
      const postService = new IdentityService({
        repo: new IdentityRepo(homeDir),
        signer: { sign: postSignSpy } satisfies SignerAdapter,
      })
      await postService.saveIdentity({ log: wireLog, primaryKeyPath: keyPathNoPub })
      let caught: unknown
      try {
        await postService.signAsSelf(payload, 'xpscapes-test@1')
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(VaultHttpError)
      expect((caught as VaultHttpError).status).toBe(403)
      expect(postSignSpy).toHaveBeenCalledTimes(1)
    }
  })
})
