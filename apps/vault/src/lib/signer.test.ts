import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { signatureForm, SIGNER_FORM_TEXT } from '@xpscapes/protocol/sshsig'
import { describe, expect, it } from 'vitest'
import { normalizeLocalSignature } from './signer.ts'

type SshsigVectors = {
  forms: {
    canonical: Array<{ name: string; from: string; input: string; output: string }>
    notCanonical: Array<{ name: string; input: string }>
  }
}

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../packages/protocol/test-vectors/sshsig-v1.json'), 'utf8'),
) as SshsigVectors

describe('Vault normalizeLocalSignature (canonicalSignature capture door)', () => {
  it('normalizes every shared canonical fixture (CRLF, line wrapping, P-256 high-S -> low-S) into exact one-form output', () => {
    expect(vectors.forms.canonical.length).toBeGreaterThanOrEqual(14)
    for (const item of vectors.forms.canonical) {
      const normalized = normalizeLocalSignature(item.input)
      expect(normalized, item.name).toBe(item.output)
      expect(signatureForm(normalized), item.name).toBe(true)
    }
  })

  it('refuses every shared notCanonical fixture (including negative mpint and P-256 s >= n) with SIGNER_FORM_TEXT', () => {
    expect(vectors.forms.notCanonical.length).toBeGreaterThanOrEqual(5)
    for (const item of vectors.forms.notCanonical) {
      expect(() => normalizeLocalSignature(item.input), item.name).toThrow(SIGNER_FORM_TEXT)
    }
  })
})
