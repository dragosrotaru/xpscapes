import { describe, expect, it } from 'vitest'
import { MAX_ENTRY_SIGNATURES } from '../../../deps.ts'
import { signedFromJson } from './keylog.ts'

/** An entry in its JSON form with `n` signature texts. */
const withSignatures = (n: number) => ({
  bytes: 'AA==',
  signatures: Array.from({ length: n }, (_, i) => `signature ${i}`),
})

describe('the JSON form of a key log entry', () => {
  it('takes as many signatures as the protocol allows for one entry (a guardian recovery), and no more', () => {
    expect(signedFromJson(withSignatures(MAX_ENTRY_SIGNATURES)).signatures).toHaveLength(MAX_ENTRY_SIGNATURES)
    expect(() => signedFromJson(withSignatures(MAX_ENTRY_SIGNATURES + 1))).toThrow()
  })
})
