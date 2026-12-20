import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordId } from '../../release/_domain/record.ts'
import { verifyLog, type LogState, type Signed } from './keylog.ts'
import { MLDSA44_ED25519, SK_ED25519, WEBAUTHN_SK_P256 } from './sshsig.ts'
import {
  MAX_STATEMENT_SIGNATURES,
  MAX_STATEMENT_SIGNATURE_TEXT,
  MAX_STATEMENT_SIGNATURE_TEXT_TOTAL,
  requiredSuitesForSigner,
  verifyHumanStatementSignatures,
  type StatementSignature,
} from './statement.ts'
import { SUITE_ED25519, SUITE_MLDSA44_ED25519, SUITE_SK_ED25519, SUITE_SK_P256 } from './suites.ts'
import { hybridKey, inception, rotation, testKey, webAuthnKey, type TestKey } from './testing.ts'

const NAMESPACE = 'xpscapes-statement-test@1'
const MSG = new TextEncoder().encode('hello multi-suite human statement')

async function checkedLog(entries: readonly Signed[]) {
  const res = await verifyLog(entries)
  if (res.status !== 'valid') throw new Error(`Expected valid log, got ${res.status}: ${res.reason}`)
  return res.state
}

async function makeHybridTestKey(): Promise<TestKey & { signAsync: (msg: Uint8Array, ns: string) => Promise<string> }> {
  const hk = await hybridKey()
  if (!hk) throw new Error('Expected native ML-DSA-44 in Node 24 test runtime')
  return {
    publicKey: hk.publicKey,
    sign: () => {
      throw new Error('Use signAsync for hybrid key')
    },
    signAsync: hk.sign,
  }
}

async function signedInception(
  devices: Array<{ publicKey: string; signMsg: (b: Uint8Array, ns: string) => Promise<string> | string }>,
  next: TestKey[],
  suites: string[],
): Promise<Signed> {
  const placeholder = devices.map((d) => ({
    publicKey: d.publicKey,
    sign: () => '',
  }))
  const base = await inception(placeholder, next, suites)
  const signatures = await Promise.all(devices.map((d) => d.signMsg(base.bytes, 'xpscapes-keylog@1')))
  return { bytes: base.bytes, signatures }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('statement module purity', () => {
  it('contains zero node:* imports so it stays pure WebCrypto for browsers and Node', () => {
    const source = readFileSync(join(import.meta.dirname, 'statement.ts'), 'utf8')
    expect(source).not.toMatch(/from\s+['"]node:/)
    expect(source).not.toMatch(/import\s+['"]node:/)
  })
})

describe('requiredSuitesForSigner', () => {
  it('returns deduplicated suites in canonical ascending ASCII order without mutating inputs', () => {
    const entrySuites = [SUITE_MLDSA44_ED25519, SUITE_SK_ED25519, SUITE_MLDSA44_ED25519]
    const policySuites = [SUITE_SK_P256, SUITE_SK_ED25519]
    const result = requiredSuitesForSigner(entrySuites, policySuites)
    expect(result).toEqual([SUITE_SK_P256, SUITE_SK_ED25519, SUITE_MLDSA44_ED25519])
    expect(entrySuites).toEqual([SUITE_MLDSA44_ED25519, SUITE_SK_ED25519, SUITE_MLDSA44_ED25519])
    expect(policySuites).toEqual([SUITE_SK_P256, SUITE_SK_ED25519])
  })

  it('works when policyRequiredSuites is omitted', () => {
    expect(requiredSuitesForSigner([SUITE_ED25519])).toEqual([SUITE_ED25519])
  })
})

describe('verifyHumanStatementSignatures', () => {
  it('verifies a multi-suite hardware + ML-DSA-44 statement and normalizes keys/suites', async () => {
    const hw = testKey('sk-ed25519')
    const pq = await makeHybridTestKey()
    const entry0 = await signedInception(
      [
        { publicKey: hw.publicKey, signMsg: (b, ns) => hw.sign(b, ns) },
        { publicKey: pq.publicKey, signMsg: (b, ns) => pq.signAsync(b, ns) },
      ],
      [testKey('sk-ed25519')],
      [SK_ED25519, MLDSA44_ED25519],
    )
    const log = await checkedLog([entry0])

    const sigs: StatementSignature[] = [
      { key: `${pq.publicKey} pq-device-comment`, signature: await pq.signAsync(MSG, NAMESPACE) },
      { key: `${hw.publicKey} yubikey-comment\n`, signature: hw.sign(MSG, NAMESPACE) },
    ]
    const res = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, sigs, log, { requireHead: true })
    expect(res).toEqual({
      status: 'valid',
      id: await recordId('stmt1', MSG),
      suites: [SK_ED25519, MLDSA44_ED25519],
      keys: [pq.publicKey, hw.publicKey],
    })
  })

  it('enforces policy requiredSuites in addition to keylog entry suites and blocks PQ stripping', async () => {
    const hw = testKey('sk-ed25519')
    const pq = await makeHybridTestKey()
    // Keylog declares only hardware suite, but policy also requires ML-DSA-44.
    const entry0 = await signedInception(
      [
        { publicKey: hw.publicKey, signMsg: (b, ns) => hw.sign(b, ns) },
        { publicKey: pq.publicKey, signMsg: (b, ns) => pq.signAsync(b, ns) },
      ],
      [testKey('sk-ed25519')],
      [SK_ED25519],
    )
    const log = await checkedLog([entry0])

    const hwSig: StatementSignature = { key: hw.publicKey, signature: hw.sign(MSG, NAMESPACE) }
    const pqSig: StatementSignature = { key: pq.publicKey, signature: await pq.signAsync(MSG, NAMESPACE) }

    // Stripping the PQ signature must be rejected when policy requires it.
    const stripped = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [hwSig], log, {
      requiredSuites: [MLDSA44_ED25519],
    })
    expect(stripped.status).toBe('invalid')
    if (stripped.status !== 'valid') {
      expect(stripped.reason).toBe(`The statement is missing a required signature for suite ${MLDSA44_ED25519}.`)
    }

    // Supplying both passes.
    const both = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [hwSig, pqSig], log, {
      requiredSuites: [MLDSA44_ED25519],
    })
    expect(both.status).toBe('valid')
  })

  it('refuses PQ stripping when keylog head requires both hardware and ML-DSA-44', async () => {
    const hw = testKey('sk-ed25519')
    const pq = await makeHybridTestKey()
    const entry0 = await signedInception(
      [
        { publicKey: hw.publicKey, signMsg: (b, ns) => hw.sign(b, ns) },
        { publicKey: pq.publicKey, signMsg: (b, ns) => pq.signAsync(b, ns) },
      ],
      [testKey('sk-ed25519')],
      [SK_ED25519, MLDSA44_ED25519],
    )
    const log = await checkedLog([entry0])

    const onlyHw = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [{ key: hw.publicKey, signature: hw.sign(MSG, NAMESPACE) }],
      log,
    )
    expect(onlyHw).toMatchObject({
      status: 'invalid',
      reason: `The statement is missing a required signature for suite ${MLDSA44_ED25519}.`,
    })

    const onlyPq = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [{ key: pq.publicKey, signature: await pq.signAsync(MSG, NAMESPACE) }],
      log,
    )
    expect(onlyPq).toMatchObject({
      status: 'invalid',
      reason: `The statement is missing a required signature for suite ${SK_ED25519}.`,
    })
  })

  it('rejects duplicate key and duplicate suite signatures', async () => {
    const hw1 = testKey('sk-ed25519')
    const hw2 = testKey('sk-ed25519')
    const entry0 = await inception([hw1, hw2], [testKey('sk-ed25519')], [SK_ED25519])
    const log = await checkedLog([entry0])

    const sig1 = hw1.sign(MSG, NAMESPACE)
    const dupKey = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [
        { key: hw1.publicKey, signature: sig1 },
        { key: `${hw1.publicKey} alias`, signature: sig1 },
      ],
      log,
    )
    expect(dupKey.status).toBe('invalid')
    if (dupKey.status !== 'valid') expect(dupKey.reason).toMatch(/duplicate signatures from the same key/i)

    const dupSuite = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [
        { key: hw1.publicKey, signature: hw1.sign(MSG, NAMESPACE) },
        { key: hw2.publicKey, signature: hw2.sign(MSG, NAMESPACE) },
      ],
      log,
    )
    expect(dupSuite.status).toBe('invalid')
    if (dupSuite.status !== 'valid') expect(dupSuite.reason).toMatch(/duplicate signatures for suite/i)
  })

  it('blocks pre-hardware-head downgrade attack when a software key remains held alongside a later hardware key', async () => {
    const sw = testKey('ed25519')
    const rot1 = testKey('ed25519')
    const hw = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')

    const entry0 = await inception([sw], [rot1], [SUITE_ED25519])
    // Rotate to add hardware key while retaining `sw` in devices.
    const entry1 = await rotation(entry0, 1, rot1, [sw, hw], [rot2], { suites: [SK_ED25519] })
    const log = await checkedLog([entry0, entry1])

    const oldHead = log.entries[0]!.id
    // Attacker picks pre-hardware head seq 0 and signs with `sw` alone.
    const downgraded = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      oldHead,
      [{ key: sw.publicKey, signature: sw.sign(MSG, NAMESPACE) }],
      log,
    )
    expect(downgraded).toMatchObject({
      status: 'invalid',
      reason: 'A human act needs a hardware key.',
    })
  })

  it('still accepts a historical retained pre-hardware statement after removing the software key during hardware upgrade', async () => {
    const sw = testKey('ed25519')
    const rot1 = testKey('ed25519')
    const hw = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')

    const stmtId = await recordId('stmt1', MSG)
    const entry0 = await inception([sw], [rot1], [SUITE_ED25519])
    // Remove `sw` when adding `hw`, explicitly retaining `stmtId`.
    const entry1 = await rotation(entry0, 1, rot1, [hw], [rot2], {
      retain: [stmtId],
      suites: [SK_ED25519],
    })
    const log = await checkedLog([entry0, entry1])

    const retained = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.entries[0]!.id,
      [{ key: sw.publicKey, signature: sw.sign(MSG, NAMESPACE) }],
      log,
    )
    expect(retained).toMatchObject({ status: 'valid', id: stmtId, suites: [SUITE_ED25519] })

    // Another message NOT in retain is rejected because `sw` was removed.
    const otherMsg = new TextEncoder().encode('unretained message')
    const unretained = await verifyHumanStatementSignatures(
      otherMsg,
      NAMESPACE,
      log.entries[0]!.id,
      [{ key: sw.publicKey, signature: sw.sign(otherMsg, NAMESPACE) }],
      log,
    )
    expect(unretained.status).toBe('invalid')
  })

  it('enforces requireHead, unknown head, missing log, hardware UP+UV flags, and custom statementId', async () => {
    const hw1 = testKey('sk-ed25519')
    const rot1 = testKey('sk-ed25519')
    const hw2 = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')
    const entry0 = await inception([hw1], [rot1], [SK_ED25519])
    const entry1 = await rotation(entry0, 1, rot1, [hw1, hw2], [rot2], { suites: [SK_ED25519] })
    const log = await checkedLog([entry0, entry1])

    const validSig: StatementSignature = { key: hw1.publicKey, signature: hw1.sign(MSG, NAMESPACE) }

    // Missing log -> cannot-verify
    const noLog = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [validSig], undefined)
    expect(noLog.status).toBe('cannot-verify')

    // requireHead: true rejects older head
    const staleHead = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.entries[0]!.id, [validSig], log, {
      requireHead: true,
    })
    expect(staleHead).toMatchObject({
      status: 'invalid',
      reason: 'The statement must be signed at the current head of the key log.',
    })

    // requireHead: false accepts older head when device still active
    const olderAllowed = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.entries[0]!.id, [validSig], log)
    expect(olderAllowed.status).toBe('valid')

    // Unknown head -> invalid
    const unknownHead = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      'keylog1:' + '0'.repeat(64),
      [validSig],
      log,
    )
    expect(unknownHead.status).toBe('invalid')

    // Hardware signature missing UV (flags = 0x01, present only) -> invalid
    const noUv = await verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [{ key: hw1.publicKey, signature: hw1.sign(MSG, NAMESPACE, 0x01) }],
      log,
    )
    expect(noUv.status).toBe('invalid')

    // Custom statementId is preserved
    const customId = 'stmt1:' + 'a'.repeat(64)
    const withCustomId = await verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [validSig], log, {
      statementId: customId,
    })
    expect(withCustomId).toMatchObject({ status: 'valid', id: customId })
  })

  it('returns cannot-verify for unsupported suite and guarantees invalid ALWAYS beats cannot-verify', async () => {
    const hw = testKey('sk-ed25519')
    const pq = await makeHybridTestKey()
    const entry0 = await signedInception(
      [
        { publicKey: hw.publicKey, signMsg: (b, ns) => hw.sign(b, ns) },
        { publicKey: pq.publicKey, signMsg: (b, ns) => pq.signAsync(b, ns) },
      ],
      [testKey('sk-ed25519')],
      [SK_ED25519, MLDSA44_ED25519],
    )
    const log = await checkedLog([entry0])

    const goodHwSig: StatementSignature = { key: hw.publicKey, signature: hw.sign(MSG, NAMESPACE) }
    const badHwSig: StatementSignature = {
      key: hw.publicKey,
      signature: hw.sign(new TextEncoder().encode('tampered'), NAMESPACE),
    }
    const pqSig: StatementSignature = { key: pq.publicKey, signature: await pq.signAsync(MSG, NAMESPACE) }

    // Simulate a runtime without native ML-DSA-44 and without a fallback verifier.
    vi.resetModules()
    const origGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'generateKey').mockImplementation((alg, extractable, usages) => {
      if (typeof alg === 'object' && alg !== null && 'name' in alg && alg.name === 'ML-DSA-44') {
        return Promise.reject(new Error('ML-DSA-44 unavailable'))
      }
      return origGenerateKey(alg as AlgorithmIdentifier, extractable, usages)
    })

    const fresh = await import('./statement.ts')

    // 1. Valid hardware + unsupported ML-DSA-44 -> cannot-verify
    const unsupportedRes = await fresh.verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [pqSig, goodHwSig], log)
    expect(unsupportedRes.status).toBe('cannot-verify')

    // 2. Unsupported ML-DSA-44 FIRST + invalid hardware SECOND -> invalid MUST beat cannot-verify!
    const invalidAfterUnsupported = await fresh.verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [pqSig, badHwSig],
      log,
    )
    expect(invalidAfterUnsupported.status).toBe('invalid')

    // 3. Invalid hardware FIRST + unsupported ML-DSA-44 SECOND -> invalid!
    const invalidBeforeUnsupported = await fresh.verifyHumanStatementSignatures(
      MSG,
      NAMESPACE,
      log.head,
      [badHwSig, pqSig],
      log,
    )
    expect(invalidBeforeUnsupported.status).toBe('invalid')

    // 4. Unsupported ML-DSA-44 alone (hardware signature stripped!) -> invalid (missing required suite), NOT cannot-verify!
    const strippedWithUnsupported = await fresh.verifyHumanStatementSignatures(MSG, NAMESPACE, log.head, [pqSig], log)
    expect(strippedWithUnsupported).toMatchObject({
      status: 'invalid',
      reason: `The statement is missing a required signature for suite ${SK_ED25519}.`,
    })
  })

  it('enforces DoS bounds (count, item shape, key size, per-signature size, total size) before any hashing', async () => {
    const digestSpy = vi.spyOn(crypto.subtle, 'digest')

    // Empty signatures -> invalid (before checking !log or hashing)
    expect(
      (await verifyHumanStatementSignatures(MSG, NAMESPACE, 'keylog1:' + '0'.repeat(64), [], undefined)).status,
    ).toBe('invalid')

    // Non-array -> invalid
    expect(
      (
        await verifyHumanStatementSignatures(
          MSG,
          NAMESPACE,
          'keylog1:' + '0'.repeat(64),
          null as unknown as StatementSignature[],
          undefined,
        )
      ).status,
    ).toBe('invalid')

    // Over MAX_STATEMENT_SIGNATURES (17) -> invalid
    const tooMany = Array.from({ length: MAX_STATEMENT_SIGNATURES + 1 }, () => ({ key: 'k', signature: 's' }))
    expect(
      (await verifyHumanStatementSignatures(MSG, NAMESPACE, 'keylog1:' + '0'.repeat(64), tooMany, undefined)).status,
    ).toBe('invalid')

    // Non-plain object item (class instance / array) -> invalid
    class NotPlain {
      key = 'k'
      signature = 's'
    }
    expect(
      (
        await verifyHumanStatementSignatures(
          MSG,
          NAMESPACE,
          'keylog1:' + '0'.repeat(64),
          [new NotPlain() as unknown as StatementSignature],
          undefined,
        )
      ).status,
    ).toBe('invalid')

    // Oversized key (> 16384) -> invalid
    expect(
      (
        await verifyHumanStatementSignatures(
          MSG,
          NAMESPACE,
          'keylog1:' + '0'.repeat(64),
          [{ key: 'a'.repeat(16_385), signature: 's' }],
          undefined,
        )
      ).status,
    ).toBe('invalid')

    // Single signature over MAX_STATEMENT_SIGNATURE_TEXT -> invalid
    expect(
      (
        await verifyHumanStatementSignatures(
          MSG,
          NAMESPACE,
          'keylog1:' + '0'.repeat(64),
          [{ key: 'k', signature: 'x'.repeat(MAX_STATEMENT_SIGNATURE_TEXT + 1) }],
          undefined,
        )
      ).status,
    ).toBe('invalid')

    // Cumulative signature chars over MAX_STATEMENT_SIGNATURE_TEXT_TOTAL (each individually <= 32768) -> invalid
    const perSig = 30_000
    const count = Math.floor(MAX_STATEMENT_SIGNATURE_TEXT_TOTAL / perSig) + 1 // 9 * 30000 = 270000 > 262144
    const totalOverCap = Array.from({ length: count }, () => ({ key: 'k', signature: 'x'.repeat(perSig) }))
    expect(
      (await verifyHumanStatementSignatures(MSG, NAMESPACE, 'keylog1:' + '0'.repeat(64), totalOverCap, undefined))
        .status,
    ).toBe('invalid')

    // Zero hashing occurred for any of the pre-decode DoS rejections!
    expect(digestSpy).not.toHaveBeenCalled()
  })

  it('forwards allowedWebAuthnRpIds and never lets a WebAuthn passkey satisfy the FIDO2 hardware custody floor', async () => {
    const passkey = webAuthnKey('localhost')
    const hw = testKey('sk-ed25519')
    const headId = 'keylog1:' + '1'.repeat(64)
    const passkeyOnlyLog: LogState = {
      person: headId,
      head: headId,
      entries: [
        {
          id: headId,
          entry: {
            v: 1,
            kind: 'inception',
            seq: 0,
            previous: null,
            devices: [passkey.publicKey],
            next: ['sha384:' + '2'.repeat(96)],
            reveal: null,
            retain: [],
            suites: [WEBAUTHN_SK_P256],
          },
        },
      ],
    }
    const sig: StatementSignature = { key: passkey.publicKey, signature: passkey.sign(MSG, NAMESPACE) }

    // Default (no allowedWebAuthnRpIds) refuses WebAuthn passkey.
    const refusedDefault = await verifyHumanStatementSignatures(MSG, NAMESPACE, headId, [sig], passkeyOnlyLog)
    expect(refusedDefault.status).toBe('invalid')

    // Explicit allowedWebAuthnRpIds accepts when no FIDO2 hardware key is enrolled.
    const allowedPasskey = await verifyHumanStatementSignatures(MSG, NAMESPACE, headId, [sig], passkeyOnlyLog, {
      allowedWebAuthnRpIds: ['localhost'],
    })
    expect(allowedPasskey).toMatchObject({ status: 'valid', suites: [WEBAUTHN_SK_P256] })

    // When a FIDO2 hardware key IS enrolled alongside the passkey, passkey alone fails the hardware custody floor.
    const mixedLog: LogState = {
      person: headId,
      head: headId,
      entries: [
        {
          id: headId,
          entry: {
            ...passkeyOnlyLog.entries[0]!.entry,
            devices: [passkey.publicKey, hw.publicKey],
            suites: [WEBAUTHN_SK_P256],
          },
        },
      ],
    }
    const refusedCustody = await verifyHumanStatementSignatures(MSG, NAMESPACE, headId, [sig], mixedLog, {
      allowedWebAuthnRpIds: ['localhost'],
    })
    expect(refusedCustody).toMatchObject({ status: 'invalid', reason: 'A human act needs a hardware key.' })
  })
})
