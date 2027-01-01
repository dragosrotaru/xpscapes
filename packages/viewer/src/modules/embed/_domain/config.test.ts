import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VIEWER_SANDBOX,
  DEFAULT_VIEWER_URL,
  validateManifestDigest,
  validateMountOptions,
  validateNodeOrigin,
  validateReleaseId,
  validateRemoteUrl,
  validateSandbox,
  validateSceneInput,
  validateSlug,
  validateTimeoutMs,
  validateTitle,
  validateViewerSource,
  validateViewerUrl,
} from './config.ts'

describe('embed config validation and sanitization', () => {
  it('validates node origins via protocol nodeOrigin and rejects unsafe schemes or paths', () => {
    expect(validateNodeOrigin('https://ulysses.xpscapes.net')).toBe('https://ulysses.xpscapes.net')
    expect(validateNodeOrigin('https://ULYSSES.XPSCAPES.NET/')).toBe('https://ulysses.xpscapes.net')
    expect(validateNodeOrigin('http://127.0.0.1:4190')).toBe('http://127.0.0.1:4190')
    expect(validateNodeOrigin('http://localhost:8787')).toBe('http://localhost:8787')
    expect(validateNodeOrigin('http://[::1]:8080')).toBe('http://[::1]:8080')

    const badOrigins = [
      '',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.example.com',
      'https://ulysses.xpscapes.net/api/v1/catalog',
      'https://ulysses.xpscapes.net?foo=bar',
      'https://ulysses.xpscapes.net#frag',
      'https://user:pass@ulysses.xpscapes.net',
      'https://@ulysses.xpscapes.net',
      'https://ulysses.xpscapes.net.',
      'http://127.1:4190',
      'http://010.1.1.1',
      'https://ulysses.xpscapes.net:0',
      'https://ulysses.xpscapes.net\n',
      'https://ulysses.xpscapes.net\u202e',
      'https://ulysses.xpscapes.net\\evil',
    ]
    for (const candidate of badOrigins) {
      expect(() => validateNodeOrigin(candidate), `should reject ${JSON.stringify(candidate)}`).toThrow()
    }
  })

  it('validates Scape slugs and rejects traversal, schemes, encoding, and control characters', () => {
    const validStmt = 'stmt1:' + 'a'.repeat(64)
    expect(validateSlug('first-light')).toBe('first-light')
    expect(validateSlug('first-light.git')).toBe('first-light.git')
    expect(validateSlug('my_scape.v2')).toBe('my_scape.v2')
    expect(validateSlug(validStmt)).toBe(validStmt)

    const badSlugs = [
      '',
      '.',
      '..',
      '../etc/passwd',
      'a/../b',
      'foo/bar',
      'foo\\bar',
      '%2e%2e',
      'first%2flight',
      'javascript:alert(1)',
      'data:text/plain,hi',
      'first-light?node=evil',
      'first-light#section',
      '.leading-dot',
      '-leading-dash',
      'first light',
      'first\x00light',
      'first\u202elight',
      'a'.repeat(257),
    ]
    for (const candidate of badSlugs) {
      expect(() => validateSlug(candidate), `should reject ${JSON.stringify(candidate)}`).toThrow()
    }
  })

  it('validates remote URLs strictly and rejects non-HTTPS, credentials, and traversal', () => {
    expect(validateRemoteUrl('https://ulysses.xpscapes.net/api/v1/repos/first-light.git/packages/abc.scape')).toBe(
      'https://ulysses.xpscapes.net/api/v1/repos/first-light.git/packages/abc.scape',
    )
    expect(validateRemoteUrl('http://127.0.0.1:4190/scape.scape')).toBe('http://127.0.0.1:4190/scape.scape')

    const badUrls = [
      '',
      'javascript:alert(1)',
      'data:application/octet-stream;base64,AA==',
      'blob:https://xpscapes.com/1234',
      'file:///etc/passwd',
      'http://example.com/demo.scape',
      'https://user:pass@example.com/demo.scape',
      'https://@example.com/demo.scape',
      'https://example.com:0/demo.scape',
      'https://example.com/a/../secret.scape',
      'https://example.com/%2e%2e/secret.scape',
      'https://example.com/%2f/secret.scape',
      'https://example.com/demo.scape\r\nX-Injected: 1',
      'https://127.1/demo.scape',
    ]
    for (const candidate of badUrls) {
      expect(() => validateRemoteUrl(candidate), `should reject ${JSON.stringify(candidate)}`).toThrow()
    }
  })

  it('validates viewerUrl for clean same-origin paths and trusted origins only', () => {
    expect(validateViewerUrl()).toBe(DEFAULT_VIEWER_URL)
    expect(validateViewerUrl('/viewer.html')).toBe('/viewer.html')
    expect(validateViewerUrl('/player.html')).toBe('/player.html')
    expect(validateViewerUrl('/embed/viewer.html?v=2')).toBe('/embed/viewer.html?v=2')
    expect(validateViewerUrl('https://xpscapes.com/viewer.html')).toBe('https://xpscapes.com/viewer.html')
    expect(validateViewerUrl('http://127.0.0.1:4191/viewer.html')).toBe('http://127.0.0.1:4191/viewer.html')

    const badViewerUrls = [
      '',
      '//evil.example.com/viewer.html',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.example.com/viewer.html',
      '/../secret.html',
      '/embed/../viewer.html',
      '/%2e%2e/viewer.html',
      'relative/viewer.html',
      '/\\evil.example.com/viewer.html',
      '/viewer.html\u0000',
    ]
    for (const candidate of badViewerUrls) {
      expect(() => validateViewerUrl(candidate), `should reject ${JSON.stringify(candidate)}`).toThrow()
    }
  })

  it('enforces strictly allow-scripts sandbox with zero allow-same-origin escape', () => {
    expect(validateSandbox()).toBe(DEFAULT_VIEWER_SANDBOX)
    expect(validateSandbox('allow-scripts')).toBe('allow-scripts')
    expect(() => validateSandbox('allow-scripts allow-same-origin')).toThrow(/allow-same-origin/)
    expect(() => validateSandbox('allow-same-origin')).toThrow()
    expect(() => validateSandbox('allow-scripts allow-top-navigation')).toThrow()
    expect(() => validateSandbox('allow-scripts allow-popups')).toThrow()
    expect(() => validateSandbox('allow-scripts allow-forms')).toThrow()
    expect(() => validateSandbox('')).toThrow()
  })

  it('validates digests, release IDs, scenes, titles, timeouts, and source configs', () => {
    const validSha = 'sha256:' + '0'.repeat(64)
    const validStmt = 'stmt1:' + 'f'.repeat(64)
    expect(validateManifestDigest(validSha)).toBe(validSha)
    expect(() => validateManifestDigest('sha256:short')).toThrow()
    expect(validateReleaseId(validStmt)).toBe(validStmt)
    expect(() => validateReleaseId('stmt1:nothex')).toThrow()

    expect(validateSceneInput(0)).toBe(0)
    expect(validateSceneInput('picture')).toBe('picture')
    expect(validateSceneInput('scene/dawn')).toBe('scene/dawn')
    expect(() => validateSceneInput(-1)).toThrow()
    expect(() => validateSceneInput(1.5)).toThrow()
    expect(() => validateSceneInput('scene/../picture')).toThrow()
    expect(() => validateSceneInput('scene/UPPER')).toThrow()

    expect(validateTitle('First Light')).toBe('First Light')
    expect(() => validateTitle('Bad\u0007Title')).toThrow()
    expect(validateTimeoutMs(5000)).toBe(5000)
    expect(() => validateTimeoutMs(100)).toThrow()
    expect(() => validateTimeoutMs(999_999)).toThrow()

    expect(() => validateViewerSource({ kind: 'bytes', bytes: new Uint8Array(0) })).toThrow(/empty/)
    expect(() => validateViewerSource({ kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), trust: '{}' })).toThrow(
      /proof/,
    )
    expect(() =>
      validateViewerSource({
        kind: 'url',
        scapeUrl: 'https://ulysses.xpscapes.net/a.scape',
        trustUrl: 'https://ulysses.xpscapes.net/a.trust.json',
      }),
    ).toThrow(/proofUrl/)

    const normalized = validateMountOptions({
      source: { kind: 'node', node: 'https://ULYSSES.XPSCAPES.NET/', slug: 'first-light' },
      autoplay: true,
      showBadge: false,
    })
    expect(normalized.viewerUrl).toBe('/viewer.html')
    expect(normalized.sandbox).toBe('allow-scripts')
    expect(normalized.autoplay).toBe(true)
    expect(normalized.showBadge).toBe(false)
    expect(normalized.source).toEqual({
      kind: 'node',
      node: 'https://ulysses.xpscapes.net',
      slug: 'first-light',
    })
  })
})
