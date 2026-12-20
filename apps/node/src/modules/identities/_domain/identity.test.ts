import { describe, expect, it } from 'vitest'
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
import { HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, hasHardwareSuite } from './identity.ts'

const HEAD = 'keylog1:' + 'a'.repeat(64)
const FAKE_SK_SUITE = 'sk-fake@openssh.com'

function syntheticKeyLine(suite: string): string {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(suite.length)
  return `${suite} ${Buffer.concat([len, Buffer.from(suite)]).toString('base64')}`
}

function makeLogState(options: { readonly suites: readonly string[]; readonly devices: readonly string[] }): LogState {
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
          devices: [...options.devices],
          next: ['sha384:' + 'b'.repeat(96)],
          suites: [...options.suites],
          retain: [],
        },
      },
    ],
  }
}

describe('node identity suite classification and human custody guards', () => {
  it('accepts only FIDO2 CTAP hardware suites in hasHardwareSuite', () => {
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_SK_ED25519], devices: [] }))).toBe(true)
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_SK_P256], devices: [] }))).toBe(true)
    expect(
      hasHardwareSuite(makeLogState({ suites: [SUITE_SK_ED25519, SUITE_XPS_SLHDSA_SHAKE_192S], devices: [] })),
    ).toBe(true)

    // Passkeys and fake sk-* prefixes must never be classified as hardware.
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_WEBAUTHN_SK_P256], devices: [] }))).toBe(false)
    expect(hasHardwareSuite(makeLogState({ suites: [FAKE_SK_SUITE], devices: [] }))).toBe(false)
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_ED25519], devices: [] }))).toBe(false)
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_MLDSA44_ED25519], devices: [] }))).toBe(false)
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_XPS_MLDSA65_ED25519], devices: [] }))).toBe(false)
    expect(hasHardwareSuite(makeLogState({ suites: [SUITE_XPS_SLHDSA_SHAKE_192S], devices: [] }))).toBe(false)
    expect(hasHardwareSuite({ person: HEAD, head: HEAD, entries: [] })).toBe(false)
  })

  it('refuses passkeys, software keys, and fake sk-* prefixes when head holds a hardware device', () => {
    const hwEd = syntheticKeyLine(SUITE_SK_ED25519)
    const hwP256 = syntheticKeyLine(SUITE_SK_P256)
    const passkey = syntheticKeyLine(SUITE_WEBAUTHN_SK_P256)
    const fakeSk = syntheticKeyLine(FAKE_SK_SUITE)
    const plainEd = syntheticKeyLine(SUITE_ED25519)

    const hwState = makeLogState({
      suites: [SUITE_SK_ED25519],
      devices: [hwEd, passkey, fakeSk, plainEd],
    })

    expect(() => assertHumanHardwareDevice(hwState, HEAD, hwEd)).not.toThrow()
    expect(() => assertHumanHardwareDevice(hwState, HEAD, hwP256)).not.toThrow()

    for (const rejected of [passkey, fakeSk, plainEd]) {
      let caught: unknown
      try {
        assertHumanHardwareDevice(hwState, HEAD, rejected)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HttpError)
      expect((caught as HttpError).status).toBe(403)
    }
  })

  it('never treats passkey-only or fake-sk-only heads as hardware, and always rejects unknown signer suites', () => {
    const passkey = syntheticKeyLine(SUITE_WEBAUTHN_SK_P256)
    const fakeSk = syntheticKeyLine(FAKE_SK_SUITE)
    const plainEd = syntheticKeyLine(SUITE_ED25519)

    const passkeyOnlyState = makeLogState({ suites: [SUITE_WEBAUTHN_SK_P256], devices: [passkey, plainEd] })
    expect(() => assertHumanHardwareDevice(passkeyOnlyState, HEAD, plainEd)).not.toThrow()

    const fakeSkOnlyState = makeLogState({ suites: [FAKE_SK_SUITE], devices: [fakeSk, plainEd] })
    expect(() => assertHumanHardwareDevice(fakeSkOnlyState, HEAD, plainEd)).not.toThrow()
    expect(() => assertHumanHardwareDevice(fakeSkOnlyState, HEAD, fakeSk)).toThrow(HttpError)
  })
})
