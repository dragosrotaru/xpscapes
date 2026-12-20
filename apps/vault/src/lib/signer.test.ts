import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePqKeyFile } from '@xpscapes/protocol/pq-signer'
import {
  readPublicKey,
  signatureForm,
  SIGNER_FORM_TEXT,
  verifySignature,
  XPS_MLDSA65_ED25519,
  XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
} from '@xpscapes/protocol/sshsig'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeLocalSignature, opensshSigner } from './signer.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xps-vault-signer-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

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

describe('Vault opensshSigner PQ delegation and non-interactive software OpenSSH signing', () => {
  it('refuses unencrypted PQ key files and encrypted PQ key files without passphrase, and signs with passphrase for both suites', async () => {
    const dir = tempDir()
    const payload = new TextEncoder().encode('vault signer pq delegation test')
    const namespace = 'xpscapes-release@1'
    const passphrase = 'vault-pq-key-passphrase!'

    for (const suite of [XPS_MLDSA65_ED25519, XPS_SLHDSA_SHAKE_192S] as const) {
      // Unencrypted (cipher: 'none') PQ key file MUST be refused by Vault signer.
      const plainPath = join(dir, `plain-${suite}`)
      await generatePqKeyFile({ suite, filePath: plainPath, allowUnencrypted: true })
      await expect(opensshSigner.sign({ keyPath: plainPath, bytes: payload, namespace })).rejects.toThrow(
        /Unencrypted PQ key files/,
      )

      // Encrypted PQ key file without passphrase MUST be refused.
      const encPath = join(dir, `enc-${suite}`)
      const generated = await generatePqKeyFile({ suite, filePath: encPath, passphrase })
      await expect(opensshSigner.sign({ keyPath: encPath, bytes: payload, namespace })).rejects.toThrow(/passphrase/i)

      // Encrypted PQ key file with wrong passphrase MUST be refused.
      await expect(
        opensshSigner.sign({ keyPath: encPath, bytes: payload, namespace, passphrase: 'wrong-passphrase' }),
      ).rejects.toThrow(/decrypt|passphrase|tampered/i)

      // Encrypted PQ key file with correct passphrase succeeds cleanly.
      const signed = await opensshSigner.sign({ keyPath: encPath, bytes: payload, namespace, passphrase })
      expect(signed.key).toBe(generated.publicKey)
      expect(signatureForm(signed.signature)).toBe(true)
      const check = await verifySignature(signed.signature, payload, {
        namespace,
        key: readPublicKey(signed.key).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      expect(check).toEqual({ status: 'valid', type: suite })
    }
  })

  it('signs an OpenSSH software key without hanging on non-interactive stdio', async () => {
    const dir = tempDir()
    const keyPath = join(dir, 'id_ed25519')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath])
    const payload = new TextEncoder().encode('non-interactive openssh software signing test')
    const namespace = 'xpscapes-release@1'
    const signed = await opensshSigner.sign({ keyPath, bytes: payload, namespace })
    expect(signatureForm(signed.signature)).toBe(true)
    const check = await verifySignature(signed.signature, payload, {
      namespace,
      key: readPublicKey(signed.key).blob,
      application: XPSCAPES_APPLICATION,
    })
    expect(check).toEqual({ status: 'valid', type: 'ssh-ed25519' })
  })
})
