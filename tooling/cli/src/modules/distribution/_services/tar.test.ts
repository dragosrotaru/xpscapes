import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { utf8 } from '../../shared/_domain/bytes.ts'
import { tarGzip, untarGzip, type TarEntry } from './tar.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

const deep = 'package/player/' + 'a'.repeat(90) + '/' + 'b'.repeat(60) + '/file.js'
const entries: TarEntry[] = [
  { path: 'package/package.json', data: utf8('{}\n'), mode: 0o644 },
  { path: 'package/bin/xpscapes.mjs', data: utf8('#!/usr/bin/env node\n'), mode: 0o755 },
  { path: 'package/README.md', data: new Uint8Array(0), mode: 0o644 },
  { path: deep, data: new Uint8Array(1025).fill(7), mode: 0o644 },
]
const paths = entries.map((entry) => entry.path).toSorted()

/** A function that packs one empty file at `path`. */
const one = (path: string) => () => tarGzip([{ path, data: new Uint8Array(0), mode: 0o644 }])
/** The tar bytes of the entries, before gzip. */
const raw = () => new Uint8Array(gunzipSync(tarGzip(entries)))
/** Compressed gzip with the header of the writer. The writer never compresses. */
function compressed(tar: Uint8Array): Uint8Array {
  const out = new Uint8Array(gzipSync(tar))
  out.fill(0, 4, 8)
  out[9] = 255
  return out
}

async function systemTar(...args: string[]): Promise<string | undefined> {
  try {
    return (await promisify(execFile)('tar', args, { encoding: 'utf8' })).stdout
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** The gzip form that the writer must give, made here by hand: stored deflate blocks of at most 65535 bytes. */
function storedGzip(data: Uint8Array): Uint8Array {
  const parts: number[] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]
  for (let at = 0; ; at += 65535) {
    const chunk = data.subarray(at, at + 65535)
    const last = at + 65535 >= data.length
    parts.push(last ? 1 : 0, chunk.length & 255, chunk.length >> 8, ~chunk.length & 255, (~chunk.length >> 8) & 255)
    parts.push(...chunk)
    if (last) break
  }
  const crc = crc32(data)
  const size = data.length
  parts.push(crc & 255, (crc >>> 8) & 255, (crc >>> 16) & 255, crc >>> 24)
  parts.push(size & 255, (size >>> 8) & 255, (size >>> 16) & 255, size >>> 24)
  return new Uint8Array(parts)
}

describe('tarGzip', () => {
  it('writes stored deflate blocks, so the bytes do not depend on the zlib of this Node', () => {
    // 1025 + 3 small files: one block. A large file needs more than one block.
    expect(Buffer.from(tarGzip(entries)).equals(Buffer.from(storedGzip(raw())))).toBe(true)
    const large: TarEntry[] = [{ path: 'package/big', data: new Uint8Array(150_000).fill(9), mode: 0o644 }]
    const zipped = tarGzip(large)
    const tarBytes = new Uint8Array(gunzipSync(zipped))
    expect(tarBytes.length).toBeGreaterThan(2 * 65535)
    expect(Buffer.from(zipped).equals(Buffer.from(storedGzip(tarBytes)))).toBe(true)
  })

  it('gives the same bytes for the same entries in another order', () => {
    const first = tarGzip(entries)
    const second = tarGzip(entries.toReversed())
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true)
    // No time and no system in the gzip header.
    expect([...first.subarray(4, 8)]).toEqual([0, 0, 0, 0])
    expect(first[9]).toBe(255)
  })

  it('gives an archive that the system tar lists with the expected paths', async () => {
    const file = join(t.dir, 'test.tgz')
    writeFileSync(file, tarGzip(entries))
    const listed = await systemTar('-tzf', file)
    if (listed === undefined) return // This computer has no tar.
    expect(listed.trim().split('\n').toSorted()).toEqual(paths)
    const long = await systemTar('-tvzf', file)
    expect(long).toMatch(/-rwxr-xr-x .*package\/bin\/xpscapes\.mjs/)
    expect(long).toMatch(/-rw-r--r-- .*package\/package\.json/)
  })

  it('round-trips through untarGzip with the paths, the data and the modes', () => {
    const back = untarGzip(tarGzip(entries))
    expect(back.map((entry) => entry.path)).toEqual(paths)
    for (const entry of entries) {
      const found = back.find((item) => item.path === entry.path)!
      expect(found.mode).toBe(entry.mode)
      expect(Buffer.from(found.data).equals(Buffer.from(entry.data))).toBe(true)
    }
  })

  it('refuses a path that can leave the folder, a path that does not fit and a path twice', () => {
    expect(one('package/../evil')).toThrow('".."')
    expect(one('..')).toThrow('".."')
    expect(one('/etc/passwd')).toThrow('starts with "/"')
    expect(one('package\\evil')).toThrow('backslash')
    expect(one('')).toThrow('empty')
    expect(one('package//x')).toThrow('empty part')
    expect(one('package/' + 'x'.repeat(101))).toThrow('too long')
    expect(one('p'.repeat(156) + '/x')).toThrow('too long')
    const twice = { path: 'package/a', data: new Uint8Array(0), mode: 0o644 } as const
    expect(() => tarGzip([twice, twice])).toThrow('twice')
    expect(() => tarGzip([{ ...twice, mode: 0o777 as 0o644 }])).toThrow('644 or 755')
  })
})

describe('untarGzip', () => {
  it('refuses an archive that the writer would not write', () => {
    // Another gzip header.
    const other = tarGzip(entries)
    other[9] = 3
    expect(() => untarGzip(other)).toThrow('gzip header')
    // The same tar in compressed gzip data.
    expect(() => untarGzip(compressed(raw()))).toThrow('gzip data that this tool does not write')
    // A changed byte in a header: the checksum or the field no longer agrees.
    const owner = raw()
    owner[108] = 0x31
    expect(() => untarGzip(storedGzip(owner))).toThrow()
    // A symbolic link in place of a file.
    const link = raw()
    link[156] = 0x32
    expect(() => untarGzip(storedGzip(link))).toThrow('does not write')
    // Bytes after the end.
    const longer = new Uint8Array(raw().length + 512).fill(1)
    longer.set(raw())
    expect(() => untarGzip(storedGzip(longer))).toThrow('does not write')
    // An archive that stops in the middle.
    expect(() => untarGzip(storedGzip(raw().subarray(0, 700)))).toThrow('ends')
    expect(() => untarGzip(utf8('not an archive'))).toThrow()
  })
})
