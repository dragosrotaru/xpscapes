import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLimited } from './files.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-files-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the reader of a file with a limit', () => {
  it('reads a plain file of each size up to the limit', () => {
    for (const size of [0, 1, 99, 100]) {
      const path = join(dir, 'f' + size)
      writeFileSync(path, 'x'.repeat(size))
      expect(readLimited(path, 100, 'file')).toEqual(new Uint8Array(Buffer.from('x'.repeat(size))))
    }
    // A large file comes back whole: the read does not stop at one step.
    const large = Buffer.alloc(3 * 1024 * 1024 + 7, 7)
    writeFileSync(join(dir, 'large'), large)
    expect(Buffer.from(readLimited(join(dir, 'large'), 4 * 1024 * 1024, 'file')).equals(large)).toBe(true)
  })

  it('refuses a missing file, a file over the limit, a folder, a link and a pipe', () => {
    writeFileSync(join(dir, 'big'), 'x'.repeat(101))
    writeFileSync(join(dir, 'real'), 'ok')
    symlinkSync(join(dir, 'real'), join(dir, 'link'))
    symlinkSync('/dev/zero', join(dir, 'endless'))
    execFileSync('mkfifo', [join(dir, 'pipe')])
    expect(() => readLimited(join(dir, 'none'), 100, 'proof')).toThrow(`There is no proof at ${join(dir, 'none')}.`)
    expect(() => readLimited(join(dir, 'big'), 100, 'proof')).toThrow('is too large')
    for (const name of ['link', 'endless', 'pipe'])
      expect(() => readLimited(join(dir, name), 100, 'proof'), name).toThrow('is not a plain file')
    expect(() => readLimited(dir, 100, 'proof')).toThrow('is not a plain file')
  })
})
