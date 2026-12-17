import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { desktopRelease, cliRelease } from '../src/modules/downloads/_domain/downloads.ts'
const bytes = Buffer.from('local build')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const release = { name: 'xpscapes-cli', version: '1.1.0', file: 'xpscapes-cli-1.1.0.tgz', bytes: bytes.length, sha256 }
test('uses the exact local CLI artifact and checks both digests', () => {
  assert.equal(cliRelease(release, bytes, sha256 + '  ' + release.file + '\n').file, release.file)
  for (const invalid of [
    { file: '../private' },
    { file: 'xpscapes-cli-2.0.0.tgz' },
    { bytes: 0 },
    { sha256: '0'.repeat(64) },
    { version: '1.0.0;bad' },
  ])
    assert.throws(() => cliRelease({ ...release, ...invalid }, bytes, sha256 + '  ' + release.file))
  assert.throws(() => cliRelease(release, bytes, 'wrong'))
})
test('requires an explicit HTTPS desktop release with a SHA-256 hash', () => {
  assert.equal(desktopRelease({}), null)
  const ready = { XPSCAPES_DESKTOP_URL: 'https://downloads.example.org/desktop.dmg', XPSCAPES_DESKTOP_SHA256: sha256 }
  assert.equal(desktopRelease(ready).sha256, sha256)
  for (const bad of [
    'file:///x',
    'http://remote.example.org/test',
    'https://name:key@example.org/foo',
    'javascript:alert(1)',
  ])
    assert.throws(() => desktopRelease({ ...ready, XPSCAPES_DESKTOP_URL: bad }))
  assert.throws(() => desktopRelease({ ...ready, XPSCAPES_DESKTOP_SHA256: '' }))
})
