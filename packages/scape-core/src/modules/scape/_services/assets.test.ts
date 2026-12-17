import fs, {
  chmodSync,
  statSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localStorageBackend, type StorageBackend } from './assets.ts'
import { transfer } from '../../../../../../apps/player/tools/assets.ts'
import { readContent } from './content.ts'

const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + sha256 + '\nsize 3\n'
const sample = '; keep the timing\n(sample assets/hooves :level 0.3)\n'

describe('content-addressed media', () => {
  let root: string, input: string, packed: string, store: string, output: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'scape-media-'))
    input = join(root, 'input')
    packed = join(root, 'packed')
    store = join(root, 'store')
    output = join(root, 'output')
    mkdirSync(join(input, 'assets'), { recursive: true })
    writeFileSync(join(input, 'assets/hooves.wav'), 'abc')
    writeFileSync(join(input, 'play.pal'), sample)
    writeFileSync(join(input, 'notes.md'), 'author notes')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('keeps recordings private in storage and when restored', async () => {
    const file = 'assets/hooves.wav'
    chmodSync(join(input, file), 0o600)
    await transfer('pack', input, packed, store)
    await transfer('restore', packed, output, store)
    for (const path of [join(store, sha256), join(packed, file), join(output, file)])
      expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('copies on a volume without hard links and never replaces a competing object', async () => {
    const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(Error('No links'), { code: 'ENOTSUP' })
    })
    try {
      await transfer('pack', input, packed, store)
      expect(readFileSync(join(store, sha256), 'utf8')).toBe('abc')
      link.mockImplementationOnce((_from, to) => {
        writeFileSync(to, 'other writer')
        throw Object.assign(Error('No links'), { code: 'EPERM' })
      })
      const second = join(root, 'other')
      await expect(transfer('pack', input, output, second)).rejects.toThrow(/verification/)
      expect(readFileSync(join(second, sha256), 'utf8')).toBe('other writer')
      expect(existsSync(output)).toBe(false)
    } finally {
      link.mockRestore()
    }
  })

  it('keeps two names for the same bytes and makes independent editable copies', async () => {
    writeFileSync(join(input, 'assets/gallop.wav'), 'abc')
    await expect(transfer('pack', input, packed, store)).resolves.toMatchObject({ media: 2, objects: 1, bytes: 6 })
    expect(readdirSync(store)).toEqual([sha256])
    expect(readFileSync(join(packed, 'assets/hooves.wav'), 'utf8')).toBe(pointer)
    expect(readFileSync(join(packed, 'assets/gallop.wav'), 'utf8')).toBe(pointer)
    await transfer('restore', packed, output, store)
    expect(readContent(output).texts.play).toBe(sample)
    expect(readFileSync(join(output, 'notes.md'), 'utf8')).toBe('author notes')
    writeFileSync(join(output, 'assets/hooves.wav'), 'xyz')
    for (const file of [join(output, 'assets/gallop.wav'), join(input, 'assets/hooves.wav'), join(store, sha256)])
      expect(readFileSync(file, 'utf8')).toBe('abc')
  })

  it('lets another backend supply the bytes and verifies them before use', async () => {
    await transfer('pack', input, packed, store)
    const backend: StorageBackend = {
      async get(id) {
        expect(id).toEqual({ sha256, bytes: 3 })
        return Readable.from([Buffer.from('a'), Buffer.from('bc')])
      },
      async add() {
        throw Error('Read only')
      },
    }
    await transfer('restore', packed, output, backend)
    expect(readFileSync(join(output, 'assets/hooves.wav'), 'utf8')).toBe('abc')
  })

  it('rejects missing or damaged objects and leaves no partial content folder', async () => {
    await transfer('pack', input, packed, store)
    await expect(transfer('restore', packed, output, join(root, 'other'))).rejects.toThrow(/hooves.*Missing/)
    writeFileSync(join(store, sha256), 'xyz')
    await expect(transfer('restore', packed, output, store)).rejects.toThrow(/verification/)
    await expect(transfer('pack', input, output, store)).rejects.toThrow(/verification/)
    expect(existsSync(output)).toBe(false)
  })

  it('does not accept a different size, a path as an ID or a link as an object', async () => {
    await transfer('pack', input, packed, store)
    const file = join(packed, 'assets/hooves.wav')
    writeFileSync(file, pointer.replace('size 3', 'size 4'))
    await expect(transfer('restore', packed, output, store)).rejects.toThrow(/verification/)
    writeFileSync(file, pointer.replace(sha256, '../play.pal'))
    await expect(transfer('restore', packed, output, store)).rejects.toThrow(/Invalid/)
    rmSync(join(store, sha256))
    symlinkSync(join(input, 'assets/hooves.wav'), join(store, sha256))
    await expect(localStorageBackend(store).get({ sha256, bytes: 3 })).rejects.toThrow(/regular file/)
  })

  it('never overwrites a folder, nests a store inside content or follows input links', async () => {
    await expect(transfer('pack', input, output, join(input, 'cache'))).rejects.toThrow(/separate/)
    mkdirSync(output)
    await expect(transfer('pack', input, output, store)).rejects.toThrow(/EEXIST/)
    expect(existsSync(output)).toBe(true)
    symlinkSync(output, join(input, 'alias'))
    await expect(transfer('pack', input, packed, store)).rejects.toThrow(/link/)
  })
})
