import { describe, expect, it } from 'vitest'
import type { LogState } from '@xpscapes/protocol/keylog'
import { HttpError } from '../../../lib/http.ts'
import {
  buildPendingGuardianRotation,
  DEFAULT_GUARDIAN_HOLD_HOURS,
  isGuardianHoldExpired,
  isGuardianRotationHead,
  MAX_GUARDIAN_HOLD_HOURS,
  MIN_GUARDIAN_HOLD_HOURS,
  validateGuardianHoldHours,
  withPendingGuardianRotation,
} from './guardian-hold.ts'
import type { StoredIdentity } from './identity.ts'

const PERSON = 'keylog1:' + '1'.repeat(64)
const HEAD = 'keylog1:' + '2'.repeat(64)

function sampleState(kind: 'inception' | 'rotation' | 'guardian-rotation'): LogState {
  return {
    person: PERSON,
    head: HEAD,
    entries: [
      {
        id: HEAD,
        entry: {
          v: 2,
          kind,
          seq: kind === 'inception' ? 0 : 1,
          previous: kind === 'inception' ? null : PERSON,
          devices: [],
          next: [],
          retain: [],
          suites: [],
        },
      },
    ],
  }
}

describe('node advisory guardian hold helper', () => {
  it('defaults to 48 hours and validates 48..72 hour bounds', () => {
    expect(DEFAULT_GUARDIAN_HOLD_HOURS).toBe(48)
    expect(MIN_GUARDIAN_HOLD_HOURS).toBe(48)
    expect(MAX_GUARDIAN_HOLD_HOURS).toBe(72)
    expect(validateGuardianHoldHours(undefined)).toBe(48)
    expect(validateGuardianHoldHours(48)).toBe(48)
    expect(validateGuardianHoldHours(60)).toBe(60)
    expect(validateGuardianHoldHours(72)).toBe(72)
    expect(() => validateGuardianHoldHours(47)).toThrow(HttpError)
    expect(() => validateGuardianHoldHours(73)).toThrow(HttpError)
    expect(() => validateGuardianHoldHours(Number.NaN)).toThrow(HttpError)
  })

  it('detects guardian-rotation heads and evaluates cooling-off expiration', () => {
    expect(isGuardianRotationHead(sampleState('inception'))).toBe(false)
    expect(isGuardianRotationHead(sampleState('rotation'))).toBe(false)
    expect(isGuardianRotationHead(sampleState('guardian-rotation'))).toBe(true)

    const startMs = Date.parse('2026-12-01T00:00:00.000Z')
    const pending = buildPendingGuardianRotation(sampleState('guardian-rotation'), [], {
      nowMs: startMs,
      holdHours: 48,
    })
    expect(pending.finalAt).toBe('2026-12-03T00:00:00.000Z')
    expect(isGuardianHoldExpired(pending, startMs + 48 * 3_600_000 - 1)).toBe(false)
    expect(isGuardianHoldExpired(pending, startMs + 48 * 3_600_000)).toBe(true)

    const identity: StoredIdentity = {
      person: PERSON,
      head: PERSON,
      seq: 0,
      updatedAt: '2026-12-01T00:00:00.000Z',
      devices: [],
      suites: [],
      log: [],
    }
    expect(withPendingGuardianRotation(identity, null)).toEqual(identity)
    expect(withPendingGuardianRotation(identity, pending).pendingGuardianRotation).toEqual(pending)
  })
})
