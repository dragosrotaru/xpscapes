import { test } from 'node:test'
import assert from 'node:assert/strict'
import vectors from '../../../packages/protocol/test-vectors/sshsig-v1.json' with { type: 'json' }
import {
  hasMlDsa,
  readPublicKey,
  verifySignature,
  XPSCAPES_APPLICATION,
} from '../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'

// This test file has its own reader. Only the worker entry can register a fallback.
test('Explorer checks both halves of an OpenSSH signature without native ML-DSA or a network', async (t) => {
  t.mock.method(crypto.subtle, 'generateKey', async () => {
    throw new DOMException('No native ML-DSA', 'NotSupportedError')
  })
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })
  const before = globalThis.self
  globalThis.self = { addEventListener() {} }
  t.after(() => {
    if (before === undefined) delete globalThis.self
    else globalThis.self = before
  })
  await import('../src/modules/explore/_services/inspect.worker.ts')
  assert.equal(await hasMlDsa(), false)
  const v = vectors.vectors.find((item) => item.name === 'mldsa44-ed25519: good')
  const policy = {
    namespace: v.namespace,
    key: readPublicKey(v.publicKey).blob,
    application: XPSCAPES_APPLICATION,
    verified: true,
  }
  const message = Buffer.from(v.message, 'base64')
  const check = async (signature) => (await verifySignature(signature, message, policy)).status
  assert.equal(await check(v.signature), 'valid')

  // The last 64 bytes are Ed25519. The 2,420 bytes immediately before them are ML-DSA-44.
  const parts = v.signature.trim().split('\n')
  const original = Buffer.from(parts.slice(1, -1).join(''), 'base64')
  const armor = (bytes) => [parts[0], ...bytes.toString('base64').match(/.{1,70}/g), parts.at(-1), ''].join('\n')
  // Keep OpenSSH's exact line breaks so a formatting error cannot explain a rejection.
  assert.ok(armor(original) === v.signature)
  for (const offset of [64 + 2420, 64]) {
    const bytes = Buffer.from(original)
    bytes[bytes.length - offset] ^= 1
    assert.equal(await check(armor(bytes)), 'invalid')
  }
  message[0] ^= 1
  assert.equal(await check(v.signature), 'invalid')
  assert.equal(network.mock.callCount(), 0)
})
