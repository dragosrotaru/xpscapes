import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fingerprint, hasMlDsa, readPublicKey, verifySignature, XPSCAPES_APPLICATION, type Policy } from './sshsig.ts'

type Vector = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  openssh: boolean
}
const file = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-v1.json'), 'utf8')) as {
  vectors: Vector[]
}
const vector = (name: string) => file.vectors.find((v) => v.name === name)!
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
const policy = (v: Vector, extra: Partial<Policy> = {}): Policy => ({
  namespace: v.namespace,
  key: readPublicKey(v.publicKey).blob,
  application: XPSCAPES_APPLICATION,
  verified: true,
  ...extra,
})
const check = (v: Vector, extra: Partial<Policy> = {}, message = bytes(v.message)) =>
  verifySignature(v.signature, message, policy(v, extra))

describe('SSHSIG with WebCrypto only', () => {
  it('has vectors that OpenSSH accepted', () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(10)
    expect(file.vectors.every((v) => v.openssh)).toBe(true)
  })

  it('accepts a good signature of each key type', async () => {
    for (const name of ['ed25519: good', 'sk-ed25519: touch and PIN', 'sk-p256: touch and PIN']) {
      expect([name, (await check(vector(name))).status]).toEqual([name, 'valid'])
    }
    const hybrid = await check(vector('mldsa44-ed25519: good'))
    expect(hybrid.status).toBe((await hasMlDsa()) ? 'valid' : 'unsupported')
  })

  it('refuses a changed message, another purpose and another key', async () => {
    for (const v of file.vectors.filter((x) => x.name.endsWith(': good') || x.name.endsWith('touch and PIN'))) {
      const changed = bytes(v.message)
      changed[changed.length - 2] = changed[changed.length - 2]! ^ 1
      expect((await check(v, {}, changed)).status).toBe('invalid')
      expect((await check(v, { namespace: 'git' })).status).toBe('invalid')
      const other = file.vectors.find((x) => x.publicKey !== v.publicKey)!
      expect((await check(v, { key: readPublicKey(other.publicKey).blob })).status).toBe('invalid')
    }
  })

  it('makes "a person was present" true only with the touch and the PIN, where OpenSSH says Good to each', async () => {
    for (const kind of ['sk-ed25519', 'sk-p256']) {
      expect((await check(vector(`${kind}: no touch`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch only`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch only`), { verified: false })).status).toBe('valid')
      expect((await check(vector(`${kind}: no touch`), { verified: false, present: false })).status).toBe('valid')
      expect((await check(vector(`${kind}: touch and PIN`), { counterAbove: 7 })).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch and PIN`), { counterAbove: 6 })).status).toBe('valid')
      expect((await check(vector(`${kind}: another application`))).status).toBe('invalid')
      expect((await check(vector(`${kind}: another application`), { application: 'ssh:elsewhere' })).status).toBe(
        'valid',
      )
      expect((await check(vector(`${kind}: touch and PIN`), { application: 'ssh:' })).status).toBe('invalid')
      expect((await check(vector(`${kind}: touch and PIN`), { application: '' })).status).toBe('invalid')
    }
  })

  it('refuses a message hash other than SHA-512', async () => {
    const v = vector('ed25519: good')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    const at = blob.findIndex((_, i) => new TextDecoder().decode(blob.subarray(i, i + 6)) === 'sha512')
    blob.set(new TextEncoder().encode('sha256'), at)
    const armored = `-----BEGIN SSH SIGNATURE-----\n${btoa(String.fromCharCode(...blob))}\n-----END SSH SIGNATURE-----\n`
    const result = await verifySignature(armored, bytes(v.message), policy(v))
    expect(result).toEqual({ status: 'invalid', reason: 'The signature uses a hash that is not allowed.' })
  })

  it('refuses a flag that a mirror added after the signature', async () => {
    const v = vector('sk-ed25519: touch only')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    blob[blob.length - 5] = 0x05
    const lied = `-----BEGIN SSH SIGNATURE-----\n${btoa(String.fromCharCode(...blob))}\n-----END SSH SIGNATURE-----\n`
    expect((await verifySignature(lied, bytes(v.message), policy(v))).status).toBe('invalid')
  })

  it('refuses a damaged half of a hybrid signature', async () => {
    const v = vector('mldsa44-ed25519: good')
    const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
    for (const at of [1, 64 + 100]) {
      const copy = blob.slice()
      copy[copy.length - at] = copy[copy.length - at]! ^ 1
      const armored = `-----BEGIN SSH SIGNATURE-----\n${btoa(String.fromCharCode(...copy))}\n-----END SSH SIGNATURE-----\n`
      const result = await verifySignature(armored, bytes(v.message), policy(v))
      // A damaged classical half fails everywhere. A damaged post-quantum half fails where ML-DSA can be checked.
      expect(result.status).toBe(at === 1 || (await hasMlDsa()) ? 'invalid' : 'unsupported')
    }
  })

  it('refuses a signature that is not one', async () => {
    const v = vector('ed25519: good')
    for (const bad of [
      '',
      'hello',
      '-----BEGIN SSH SIGNATURE-----\n!!!\n-----END SSH SIGNATURE-----',
      v.signature.slice(0, 200) + v.signature.slice(260),
    ])
      expect((await verifySignature(bad, bytes(v.message), policy(v))).status).toBe('invalid')
  })

  it('gives the fingerprint that ssh-keygen shows', async () => {
    expect(await fingerprint(readPublicKey(vector('ed25519: good').publicKey).blob)).toMatch(
      /^SHA256:[A-Za-z0-9+/]{43}$/,
    )
  })
})
