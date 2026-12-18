import { test } from 'node:test'
import { deepEqual, throws } from 'node:assert/strict'
import { Sha256 } from './sha256.ts'

test('incremental file hashing agrees with WebCrypto at the padding boundaries, including unaligned byte views', async () => {
  const source = Uint8Array.from({ length: 4 * 1024 * 1024 + 107 }, (_, i) => (i * 37 + (i % 253)) & 255)
  for (const size of [0, 1, 54, 55, 56, 57, 63, 64, 65, 110, 119, 120, 127, 128, 129, 513, 3887, source.length - 11]) {
    const bytes = source.subarray(7, 7 + size)
    const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    for (const chunk of size > 4096 ? [131071, 262144, size] : [1, 3, 55, 64, 65, 99, 4096]) {
      const hash = new Sha256()
      for (let pos = 0; pos < size; pos += chunk) {
        hash.update(bytes.subarray(pos, pos + chunk))
        hash.update(new Uint8Array())
      }
      deepEqual(hash.digest(), expected, 'size ' + size + ' chunk ' + chunk)
      throws(() => hash.digest(), /complete/)
      throws(() => hash.update(bytes), /complete/)
    }
  }
})
test('the one million a example also works as one-byte writes', async () => {
  const bytes = new Uint8Array(1000000).fill(97)
  const hash = new Sha256()
  const a = bytes.subarray(0, 1)
  for (let i = 0; i < bytes.length; i++) hash.update(a)
  deepEqual(hash.digest(), new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
})
