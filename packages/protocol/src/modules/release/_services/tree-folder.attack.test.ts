import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { TreeFault, treeId, type TreeEntry } from '../_domain/tree.ts'
import { CopyReadFault, readCopy, type CopyReadCode } from './tree-folder.ts'

// Attacks on the copy form (the guide docs/packages/protocol/tree1.md, 'The copy form'): a link, a FIFO, a file that
// changes while it is read, an extra file, an empty folder and a setting of `.gitattributes`. Each test builds a
// folder in the temp folder.

const base = mkdtempSync(join(tmpdir(), 'xpscapes-tree-folder-attack-'))
// The folders can hold 100 000 files: the removal can take more than the default 10 s on a loaded computer.
afterAll(() => {
  spawnSync('chmod', ['-R', 'u+rwx', base])
  rmSync(base, { recursive: true, force: true })
}, 600000)

const GiB = 1024 * 1024 * 1024
const root = process.getuid?.() === 0

let made = 0
function folder(name: string): string {
  const dir = join(base, String(++made) + '-' + name)
  mkdirSync(dir)
  return dir
}

async function outcome(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    (value) => value,
    (e: unknown) => e,
  )
}

async function refused(work: Promise<unknown>, code: CopyReadCode): Promise<CopyReadFault> {
  const error = await outcome(work)
  expect(error).toBeInstanceOf(CopyReadFault)
  expect((error as CopyReadFault).code).toBe(code)
  return error as CopyReadFault
}

async function faulted(work: Promise<unknown>, code: string): Promise<TreeFault> {
  const error = await outcome(work)
  expect(error).toBeInstanceOf(TreeFault)
  expect((error as TreeFault).code).toBe(code)
  return error as TreeFault
}

/** The ID that the copy must give: entries in byte order, each with the bytes that the copy holds for it. */
function expected(entries: readonly [path: string, mode: string, bytes: string][]): Promise<string> {
  const list: TreeEntry[] = entries.map(([path, mode, bytes]) => ({
    path: Buffer.from(path),
    mode,
    size: Buffer.byteLength(bytes),
    sha256: createHash('sha256').update(bytes).digest(),
  }))
  return treeId(list)
}

const shown = (fault: CopyReadFault) => Buffer.from(fault.path).toString()

describe('attacks on the copy form', { timeout: 300000 }, () => {
  it('reads links as their target bytes: a link out of the folder, a loop, a link to a folder and to a FIFO', async () => {
    const dir = folder('links')
    writeFileSync(join(dir, 'a.txt'), 'a\n')
    symlinkSync('/etc/passwd', join(dir, 'out'))
    symlinkSync('loop', join(dir, 'loop'))
    symlinkSync('/', join(dir, 'top'))
    symlinkSync('../../..', join(dir, 'up'))
    const outside = folder('outside-fifo')
    spawnSync('mkfifo', [join(outside, 'pipe')])
    symlinkSync(join(outside, 'pipe'), join(dir, 'pipe'))
    const read = await readCopy(dir)
    expect(read.tree).toBe(
      await expected([
        ['a.txt', '100644', 'a\n'],
        ['loop', '120000', 'loop'],
        ['out', '120000', '/etc/passwd'],
        ['pipe', '120000', join(outside, 'pipe')],
        ['top', '120000', '/'],
        ['up', '120000', '../../..'],
      ]),
    )
    expect(read.entries).toBe(6)
    // The top folder given as a link is resolved once.
    const alias = join(base, 'alias-' + made)
    symlinkSync(dir, alias)
    expect((await readCopy(alias)).tree).toBe(read.tree)
  })

  it('reads a hard link as a second file with the same bytes', async () => {
    const dir = folder('hard')
    writeFileSync(join(dir, 'a'), 'same\n')
    linkSync(join(dir, 'a'), join(dir, 'b'))
    expect((await readCopy(dir)).tree).toBe(
      await expected([
        ['a', '100644', 'same\n'],
        ['b', '100644', 'same\n'],
      ]),
    )
  })

  it('refuses a FIFO named .gitattributes, deep FIFOs and sockets without a wait (V11)', async () => {
    const dir = folder('fifo-attributes')
    writeFileSync(join(dir, 'a'), 'a')
    spawnSync('mkfifo', [join(dir, '.gitattributes')])
    const started = Date.now()
    const fault = await refused(readCopy(dir), 'special')
    expect([shown(fault), fault.detail]).toEqual(['.gitattributes', 'a FIFO'])
    const deep = folder('fifo-deep')
    mkdirSync(join(deep, 'a', 'b', 'c'), { recursive: true })
    writeFileSync(join(deep, 'a', 'b', 'c', 'f'), '')
    spawnSync('mkfifo', [join(deep, 'a', 'b', 'p')])
    expect(shown(await refused(readCopy(deep), 'special'))).toBe('a/b/p')
    expect(Date.now() - started).toBeLessThan(20000)
  })

  it.skipIf(!root)('refuses a device (V11; needs root for mknod)', async () => {
    const dir = folder('device')
    spawnSync('mknod', [join(dir, 'null'), 'c', '1', '3'])
    expect((await refused(readCopy(dir), 'special')).detail).toBe('a device')
  })

  it('carries a name that is not UTF-8 as bytes into F8 when the disk can hold it', async () => {
    const dir = folder('bytes')
    writeFileSync(join(dir, 'ok'), '')
    const name = Buffer.concat([Buffer.from(dir + '/caf'), Buffer.from([0xe9])])
    let held = true
    try {
      closeSync(openSync(name, 'w'))
    } catch {
      // APFS, HFS+ and FAT refuse a name that is not UTF-8 (EILSEQ): this disk cannot hold the case.
      held = false
    }
    if (held) expect((await faulted(readCopy(dir), 'utf8')).text).toBe('The path caf\\xE9 is not UTF-8.')
    else expect((await readCopy(dir)).entries).toBe(1)
  })

  it.skipIf(root)('refuses a folder that cannot be read, at the top and below (V14)', async () => {
    const dir = folder('locked')
    mkdirSync(join(dir, 'a'))
    writeFileSync(join(dir, 'a', 'f'), '')
    writeFileSync(join(dir, 'b'), '')
    chmodSync(join(dir, 'a'), 0o000)
    try {
      const fault = await refused(readCopy(dir), 'unstable')
      expect([shown(fault), fault.detail]).toEqual(['a', 'the folder cannot be read (EACCES)'])
    } finally {
      chmodSync(join(dir, 'a'), 0o755)
    }
    const top = folder('locked-top')
    writeFileSync(join(top, 'f'), '')
    chmodSync(top, 0o000)
    try {
      const fault = await refused(readCopy(top), 'unstable')
      expect([shown(fault), fault.detail]).toEqual(['', 'the folder cannot be read (EACCES)'])
    } finally {
      chmodSync(top, 0o755)
    }
  })

  it('refuses a file that is rewritten with the same size while it is read (V14)', async () => {
    const dir = folder('rewrite')
    const file = join(dir, 'f.bin')
    const fd = openSync(file, 'w')
    ftruncateSync(fd, 256 * 1024 * 1024)
    closeSync(fd)
    let writing = true
    const writer = openSync(file, 'r+')
    const step = () => {
      if (!writing) return
      writeSync(writer, Buffer.from('x'), 0, 1, 0)
      setImmediate(step)
    }
    setImmediate(step)
    try {
      const fault = await refused(readCopy(dir), 'unstable')
      expect(shown(fault)).toBe('f.bin')
    } finally {
      writing = false
      closeSync(writer)
    }
  })

  it('refuses empty folders at each depth (V12) and the empty top folder (F17)', async () => {
    const dir = folder('empties')
    writeFileSync(join(dir, 'f'), '')
    mkdirSync(join(dir, 'z', 'y'), { recursive: true })
    mkdirSync(join(dir, 'b'))
    // In byte order `b` comes first.
    expect(shown(await refused(readCopy(dir), 'empty-folder'))).toBe('b')
    rmSync(join(dir, 'b'), { recursive: true })
    expect(shown(await refused(readCopy(dir), 'empty-folder'))).toBe('z/y')
    const top = folder('empty-top')
    await faulted(readCopy(top), 'empty-folder')
  })

  it('checks every .gitattributes before any hash, in the order of their paths', async () => {
    const cases: [string, string | null][] = [
      ['* -export-ignore\n', 'export-ignore'],
      ['* !filter\n', 'filter'],
      ['* export-subst=x\n', 'export-subst'],
      ['[attr]safe filter=y\n', 'filter'],
      ['*.txt\r\n', null],
      ['*\ttext=auto\n', 'text'],
      ['* \t\r ident\n', 'ident'],
      ['   # export-ignore\n', null],
      ['#*.txt text\n*.txt -diff binary\n', null],
      ['"a b" eol=lf\n', 'eol'],
    ]
    for (const [text, attr] of cases) {
      const dir = folder('attributes')
      writeFileSync(join(dir, 'f'), '')
      writeFileSync(join(dir, '.gitattributes'), text)
      if (attr === null) expect((await readCopy(dir)).entries).toBe(2)
      else expect([text, (await refused(readCopy(dir), 'attributes')).detail]).toEqual([text, attr])
    }
    // Two files with different faults: the first in byte order of the path counts (`B/` before `a/`).
    const two = folder('attributes-two')
    const files: [string, string][] = [
      ['a', '* filter=x\n'],
      ['B', '* text\n'],
      ['c', '* ident\n'],
    ]
    for (const [sub, text] of files) {
      mkdirSync(join(two, sub))
      writeFileSync(join(two, sub, '.gitattributes'), text)
    }
    writeFileSync(join(two, '.gitattributes'), '*.png -diff\n')
    const first = await refused(readCopy(two), 'attributes')
    expect([shown(first), first.detail]).toEqual(['B/.gitattributes', 'text'])
    // 64 KiB exactly is read; a link named .gitattributes is refused even when its target is a folder or absent.
    const edge = folder('attributes-edge')
    writeFileSync(join(edge, '.gitattributes'), '#'.repeat(65535) + '\n')
    expect((await readCopy(edge)).entries).toBe(1)
    for (const target of ['/', 'nowhere', '.gitattributes']) {
      const linked = folder('attributes-link')
      writeFileSync(join(linked, 'f'), '')
      symlinkSync(target, join(linked, '.gitattributes'))
      expect((await refused(readCopy(linked), 'attributes')).detail).toBe('attributes through a link')
    }
    // A folder named .gitattributes is a folder.
    const named = folder('attributes-folder')
    mkdirSync(join(named, '.gitattributes'))
    writeFileSync(join(named, '.gitattributes', 'x'), '* text\n')
    expect((await readCopy(named)).entries).toBe(1)
  })

  it('refuses a sparse file of 2 GiB by its size without a read (time and RSS)', async () => {
    const dir = folder('two-gib')
    const fd = openSync(join(dir, 'big.bin'), 'w')
    ftruncateSync(fd, 2 * GiB)
    closeSync(fd)
    const before = process.memoryUsage().rss
    const started = Date.now()
    expect((await faulted(readCopy(dir), 'file-big')).text).toBe('The file big.bin is larger than 1 GiB.')
    expect(Date.now() - started).toBeLessThan(8000)
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024)
  })

  it('reads exactly 100 000 files', async () => {
    const dir = folder('many')
    for (let d = 0; d < 100; d++) {
      mkdirSync(join(dir, String(d).padStart(3, '0')))
      for (let i = 0; i < 999; i++) closeSync(openSync(join(dir, String(d).padStart(3, '0'), String(i)), 'w'))
    }
    // 100 folders + 99 900 files = 100 000 entries.
    const started = Date.now()
    const read = await readCopy(dir)
    expect(read.entries).toBe(99900)
    expect(Date.now() - started).toBeLessThan(480000)
    closeSync(openSync(join(dir, '000', 'one-more'), 'w'))
    await faulted(readCopy(dir), 'entries')
  })
})
