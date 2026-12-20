import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readPublicKey,
  signatureForm,
  verifySignature,
  XPS_MLDSA65_ED25519,
  XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
} from '../_domain/sshsig.ts'
import {
  generatePqKeyFile,
  isPqKeyFile,
  PQ_KEY_FILE_FORMAT,
  readPqKeyHeader,
  readPqKeyPublic,
  signWithPqKeyFile,
  type PqKeySuite,
} from './pq-signer.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xps-pq-signer-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NAMESPACE = 'xpscapes-release@1'
const PAYLOAD = new TextEncoder().encode('post-quantum native Node 24 SSHSIG payload')

describe('Node 24 native PQ key & SSHSIG signer', () => {
  it('refuses to generate an unencrypted PQ key file unless allowUnencrypted: true is explicitly set', async () => {
    const dir = tempDir()
    await expect(generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: join(dir, 'no-pass') })).rejects.toThrow(
      /allowUnencrypted/,
    )
    await expect(
      generatePqKeyFile({ suite: XPS_SLHDSA_SHAKE_192S, filePath: join(dir, 'empty-pass'), passphrase: '' }),
    ).rejects.toThrow(/allowUnencrypted/)
  })

  for (const suite of [XPS_MLDSA65_ED25519, XPS_SLHDSA_SHAKE_192S] as readonly PqKeySuite[]) {
    it(`round-trips plain ${suite} key generation (with allowUnencrypted: true), file permissions, canonical signing, and requireEncrypted refusal`, async () => {
      const dir = tempDir()
      const filePath = join(dir, `key-${suite}`)
      const generated = await generatePqKeyFile({ suite, filePath, allowUnencrypted: true })

      expect(generated.privatePath).toBe(filePath)
      expect(generated.publicPath).toBe(`${filePath}.pub`)
      expect(generated.publicKey.startsWith(`${suite} `)).toBe(true)
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
      expect(statSync(`${filePath}.pub`).mode & 0o777).toBe(0o644)
      expect(readFileSync(`${filePath}.pub`, 'utf8')).toBe(`${generated.publicKey}\n`)

      expect(isPqKeyFile(filePath)).toBe(true)
      expect(readPqKeyPublic(filePath)).toBe(generated.publicKey)
      expect(readPqKeyHeader(filePath)).toEqual({
        suite,
        publicKey: generated.publicKey,
        cipher: 'none',
      })

      // requireEncrypted: true refuses cipher: 'none'
      await expect(
        signWithPqKeyFile({ keyPath: filePath, bytes: PAYLOAD, namespace: NAMESPACE, requireEncrypted: true }),
      ).rejects.toThrow(/Unencrypted PQ key files/)

      const rawJson = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      expect(rawJson.format).toBe(PQ_KEY_FILE_FORMAT)
      expect(rawJson.suite).toBe(suite)
      expect(rawJson.cipher).toBe('none')

      const signed = await signWithPqKeyFile({ keyPath: filePath, bytes: PAYLOAD, namespace: NAMESPACE })
      expect(signed.key).toBe(generated.publicKey)
      expect(signatureForm(signed.signature)).toBe(true)

      const verified = await verifySignature(signed.signature, PAYLOAD, {
        namespace: NAMESPACE,
        key: readPublicKey(signed.key).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      expect(verified).toEqual({ status: 'valid', type: suite })

      // Wrong namespace or altered message fails verification.
      const wrongNs = await verifySignature(signed.signature, PAYLOAD, {
        namespace: 'xpscapes-other@1',
        key: readPublicKey(signed.key).blob,
        application: XPSCAPES_APPLICATION,
      })
      expect(wrongNs.status).toBe('invalid')

      const mutated = PAYLOAD.slice()
      mutated[0] = (mutated[0] ?? 0) ^ 0xff
      const wrongMsg = await verifySignature(signed.signature, mutated, {
        namespace: NAMESPACE,
        key: readPublicKey(signed.key).blob,
        application: XPSCAPES_APPLICATION,
      })
      expect(wrongMsg.status).toBe('invalid')
    })

    it(`round-trips passphrase-encrypted ${suite} key file and refuses missing or wrong passphrase`, async () => {
      const dir = tempDir()
      const filePath = join(dir, `enc-${suite}`)
      const passphrase = 'correct horse battery staple pq!'
      const generated = await generatePqKeyFile({ suite, filePath, passphrase })

      expect(statSync(filePath).mode & 0o777).toBe(0o600)
      expect(isPqKeyFile(filePath)).toBe(true)
      expect(readPqKeyPublic(filePath)).toBe(generated.publicKey)
      expect(readPqKeyHeader(filePath)).toEqual({
        suite,
        publicKey: generated.publicKey,
        cipher: 'aes-256-gcm',
      })

      const rawJson = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      expect(rawJson.cipher).toBe('aes-256-gcm')
      expect(rawJson.keys).toBeUndefined()
      expect(rawJson.kdf).toMatchObject({ name: 'scrypt', N: 131_072, r: 8, p: 1 })

      // Missing passphrase -> refused
      await expect(signWithPqKeyFile({ keyPath: filePath, bytes: PAYLOAD, namespace: NAMESPACE })).rejects.toThrow(
        /passphrase/i,
      )

      // Wrong passphrase -> refused
      await expect(
        signWithPqKeyFile({ keyPath: filePath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase: 'wrong-password' }),
      ).rejects.toThrow(/decrypt|passphrase|tampered/i)

      // Correct passphrase with requireEncrypted: true -> valid canonical signature
      const signed = await signWithPqKeyFile({
        keyPath: filePath,
        bytes: PAYLOAD,
        namespace: NAMESPACE,
        passphrase,
        requireEncrypted: true,
      })
      expect(signatureForm(signed.signature)).toBe(true)
      const verified = await verifySignature(signed.signature, PAYLOAD, {
        namespace: NAMESPACE,
        key: readPublicKey(signed.key).blob,
        application: XPSCAPES_APPLICATION,
      })
      expect(verified).toEqual({ status: 'valid', type: suite })
    })
  }

  it('refuses tampered AAD (publicKey, suite, kdf) and tampered tag/ciphertext on encrypted keys', async () => {
    const dir = tempDir()
    const passphrase = 'aad-integrity-passphrase'
    const fileA = join(dir, 'key-a')
    const fileB = join(dir, 'key-b')
    await generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: fileA, passphrase })
    const keyB = await generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: fileB, allowUnencrypted: true })
    const original = JSON.parse(readFileSync(fileA, 'utf8')) as Record<string, unknown>

    // 1. Tamper publicKey (swap in another valid key of the same suite, updating .pub too) -> AAD fails!
    const badPubPath = join(dir, 'tampered-pub')
    writeFileSync(badPubPath, JSON.stringify({ ...original, publicKey: keyB.publicKey }))
    writeFileSync(`${badPubPath}.pub`, `${keyB.publicKey}\n`)
    await expect(
      signWithPqKeyFile({ keyPath: badPubPath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
    ).rejects.toThrow(/decrypt|tampered/i)

    // 2. Tamper tag -> GCM fails!
    const badTagPath = join(dir, 'tampered-tag')
    const tagBuf = Buffer.from(original.tagBase64 as string, 'base64')
    tagBuf[0] = (tagBuf[0] ?? 0) ^ 0x01
    writeFileSync(badTagPath, JSON.stringify({ ...original, tagBase64: tagBuf.toString('base64') }))
    await expect(
      signWithPqKeyFile({ keyPath: badTagPath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
    ).rejects.toThrow(/decrypt|tampered/i)

    // 2b. Tamper ciphertext -> GCM fails!
    const badCtPath = join(dir, 'tampered-ct')
    const ctBuf = Buffer.from(original.ciphertextBase64 as string, 'base64')
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0x80
    writeFileSync(badCtPath, JSON.stringify({ ...original, ciphertextBase64: ctBuf.toString('base64') }))
    await expect(
      signWithPqKeyFile({ keyPath: badCtPath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
    ).rejects.toThrow(/decrypt|tampered/i)

    // 2c. Tamper suite -> rejected by header/publicKey mismatch!
    const badSuitePath = join(dir, 'tampered-suite')
    writeFileSync(badSuitePath, JSON.stringify({ ...original, suite: XPS_SLHDSA_SHAKE_192S }))
    await expect(
      signWithPqKeyFile({ keyPath: badSuitePath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
    ).rejects.toThrow(/does not match suite/i)

    // 3. Tamper kdf.p -> AAD + KDF fail!
    const badKdfPath = join(dir, 'tampered-kdf')
    const kdf = original.kdf as Record<string, unknown>
    writeFileSync(badKdfPath, JSON.stringify({ ...original, kdf: { ...kdf, p: 2 } }))
    await expect(
      signWithPqKeyFile({ keyPath: badKdfPath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
    ).rejects.toThrow(/decrypt|tampered/i)

    // 4. Plain key file with mismatched publicKey header -> refused!
    const plainOrig = JSON.parse(readFileSync(fileB, 'utf8')) as Record<string, unknown>
    const keyC = await generatePqKeyFile({
      suite: XPS_MLDSA65_ED25519,
      filePath: join(dir, 'key-c'),
      allowUnencrypted: true,
    })
    const badPlainPath = join(dir, 'tampered-plain')
    writeFileSync(badPlainPath, JSON.stringify({ ...plainOrig, publicKey: keyC.publicKey }))
    await expect(signWithPqKeyFile({ keyPath: badPlainPath, bytes: PAYLOAD, namespace: NAMESPACE })).rejects.toThrow(
      /do not match/i,
    )
  })

  it('refuses hostile scrypt DoS parameters before invoking scryptSync', async () => {
    const dir = tempDir()
    const passphrase = 'dos-test-passphrase'
    const baseFile = join(dir, 'enc-base')
    await generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: baseFile, passphrase })
    const original = JSON.parse(readFileSync(baseFile, 'utf8')) as Record<string, unknown>
    const baseKdf = original.kdf as Record<string, unknown>

    const hostileKdfs: Array<{ name: string; kdf: Record<string, unknown> }> = [
      { name: 'N below 16384', kdf: { ...baseKdf, N: 8192 } },
      { name: 'N not power of 2', kdf: { ...baseKdf, N: 24_576 } },
      { name: 'r above 32', kdf: { ...baseKdf, r: 33 } },
      { name: 'r zero', kdf: { ...baseKdf, r: 0 } },
      { name: 'p above 8', kdf: { ...baseKdf, p: 9 } },
      { name: 'p zero', kdf: { ...baseKdf, p: 0 } },
      // OpenSSL memory formula: 128 * 16 * (131072 + 2) + 128 * 16 * 1 = 268,441,600 > 268,435,456 (256 MiB)!
      { name: 'exceeds 256 MiB formula boundary', kdf: { ...baseKdf, N: 131_072, r: 16, p: 1 } },
      { name: 'huge OOM attempt', kdf: { ...baseKdf, N: 1_048_576, r: 32, p: 8 } },
    ]

    for (const tc of hostileKdfs) {
      const hostilePath = join(dir, `hostile-${tc.name.replace(/[^a-z0-9]/gi, '_')}`)
      writeFileSync(hostilePath, JSON.stringify({ ...original, kdf: tc.kdf }))
      await expect(
        signWithPqKeyFile({ keyPath: hostilePath, bytes: PAYLOAD, namespace: NAMESPACE, passphrase }),
        tc.name,
      ).rejects.toThrow(/scrypt/i)
    }
  })

  it('refuses mismatched or corrupted .pub sidecar and still signs when .pub sidecar is absent', async () => {
    const dir = tempDir()
    const pathA = join(dir, 'sidecar-a')
    const pathB = join(dir, 'sidecar-b')
    await generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: pathA, allowUnencrypted: true })
    const keyB = await generatePqKeyFile({ suite: XPS_MLDSA65_ED25519, filePath: pathB, allowUnencrypted: true })

    // Overwrite sidecar A with key B's public key -> must refuse!
    writeFileSync(`${pathA}.pub`, `${keyB.publicKey}\n`)
    await expect(signWithPqKeyFile({ keyPath: pathA, bytes: PAYLOAD, namespace: NAMESPACE })).rejects.toThrow(
      /sidecar/i,
    )

    // Corrupt sidecar -> must refuse!
    writeFileSync(`${pathA}.pub`, 'not-a-valid-key\n')
    await expect(signWithPqKeyFile({ keyPath: pathA, bytes: PAYLOAD, namespace: NAMESPACE })).rejects.toThrow(
      /sidecar/i,
    )

    // Remove sidecar -> signs cleanly using embedded canonical publicKey
    rmSync(`${pathA}.pub`)
    const signed = await signWithPqKeyFile({ keyPath: pathA, bytes: PAYLOAD, namespace: NAMESPACE })
    expect(signatureForm(signed.signature)).toBe(true)
  })

  it('isPqKeyFile safely returns false for missing, OpenSSH, directory, and oversized files without throwing', () => {
    const dir = tempDir()
    expect(isPqKeyFile(join(dir, 'does-not-exist'))).toBe(false)
    expect(isPqKeyFile(dir)).toBe(false)

    const sshPath = join(dir, 'openssh_ed25519')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', sshPath])
    expect(isPqKeyFile(sshPath)).toBe(false)

    const bigPath = join(dir, 'huge.json')
    writeFileSync(bigPath, `{"format":"${PQ_KEY_FILE_FORMAT}","pad":"${'a'.repeat(70_000)}"}`)
    expect(isPqKeyFile(bigPath)).toBe(false)
  })
})
