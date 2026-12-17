import { describe, expect, it } from 'vitest'
import * as trust from '../trust/release.ts'
import { encodeRelease, pinManifest, verifyRelease } from './release.ts'

describe('Layer 0 release names', () => {
  it('are the one release format of the trust module', () => {
    expect(encodeRelease).toBe(trust.encodeRelease)
    expect(verifyRelease).toBe(trust.verifyRelease)
  })

  it('keep an external pin apart from a verified release', () => {
    const manifest = 'sha256:' + '1'.repeat(64)
    expect(pinManifest(manifest, ' copied in person on USB ')).toEqual({
      state: 'pinned',
      manifest,
      how: 'copied in person on USB',
    })
    expect(() => pinManifest('sha256:short', 'x')).toThrow()
    expect(() => pinManifest(manifest, '  ')).toThrow()
  })
})
