import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { TreeFault, treeId } from '../_domain/tree.ts'
import { CopyReadFault, readCopy, type CopyReadCode } from './tree-folder.ts'

const base = mkdtempSync(join(tmpdir(), 'xpscapes-tree-folder-'))
// The folders can hold 100 000 files: the removal can take more than the default 10 s on a loaded computer.
afterAll(() => rmSync(base, { recursive: true, force: true }), 600000)

const EXAMPLE_ID = 'tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38'
const GiB = 1024 * 1024 * 1024

let made = 0
function folder(name: string): string {
  const dir = join(base, String(++made) + '-' + name)
  mkdirSync(dir)
  return dir
}

/** The files of the example of the guide (docs/packages/protocol/tree1.md, 'The record'). */
function example(name: string): string {
  const dir = folder(name)
  writeFileSync(join(dir, 'README.md'), 'hi\n')
  symlinkSync('README.md', join(dir, 'link'))
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n')
  chmodSync(join(dir, 'run.sh'), 0o755)
  writeFileSync(join(dir, 'same.txt'), 'README.md')
  return dir
}

async function refused(work: Promise<unknown>, code: CopyReadCode): Promise<CopyReadFault> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CopyReadFault)
  expect((error as CopyReadFault).code).toBe(code)
  return error as CopyReadFault
}

async function faulted(work: Promise<unknown>, code: string): Promise<TreeFault> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(TreeFault)
  expect((error as TreeFault).code).toBe(code)
  return error as TreeFault
}

const sha256 = (text: string) => createHash('sha256').update(text).digest()
const bytes = (text: string) => Buffer.from(text)

describe('readCopy', { timeout: 120000 }, () => {
  it('gives the ID of the example of the guide for a copy, and for the extract of git archive', async () => {
    const read = await readCopy(example('example'))
    expect(read).toMatchObject({ tree: EXAMPLE_ID, entries: 4, fileBytes: 31 })
    // The entries that it computed, in the order of the record: the ID of the guide comes from them.
    expect(
      read.files.map((e) => [Buffer.from(e.path).toString(), e.mode, e.size, Buffer.from(e.sha256).toString('hex')]),
    ).toEqual([
      ['README.md', '100644', 3, sha256('hi\n').toString('hex')],
      ['link', '120000', 9, sha256('README.md').toString('hex')],
      ['run.sh', '100755', 10, sha256('#!/bin/sh\n').toString('hex')],
      ['same.txt', '100644', 9, sha256('README.md').toString('hex')],
    ])
    expect(await treeId(read.files)).toBe(EXAMPLE_ID)

    const repo = folder('repo')
    const env = { PATH: process.env.PATH ?? '', HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args: string[]) => spawnSync('git', args, { cwd: repo, env, encoding: 'buffer' })
    git(['init', '-q'])
    const src = example('archive-source')
    for (const name of ['README.md', 'link', 'run.sh', 'same.txt'])
      spawnSync('cp', ['-P', '-p', join(src, name), join(repo, name)])
    git(['add', '-A'])
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'x'])
    const archive = git(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--end-of-options', 'HEAD'])
    const out = folder('extract')
    spawnSync('tar', ['-x', '-C', out], { input: archive.stdout })
    expect((await readCopy(out)).tree).toBe(EXAMPLE_ID)
  })

  it('reads a link as its target bytes and never follows it', async () => {
    const dir = folder('links')
    symlinkSync('/etc/passwd', join(dir, 'passwd'))
    symlinkSync('.', join(dir, 'self'))
    symlinkSync('missing/target', join(dir, 'dangling'))
    const expected = await treeId(
      [
        ['dangling', 'missing/target'],
        ['passwd', '/etc/passwd'],
        ['self', '.'],
      ].map(([path, target]) => ({
        path: bytes(path!),
        mode: '120000',
        size: target!.length,
        sha256: sha256(target!),
      })),
    )
    expect((await readCopy(dir)).tree).toBe(expected)
  })

  it('takes kind x from the owner x bit only, and counts every extra file', async () => {
    const dir = folder('modes')
    writeFileSync(join(dir, 'a'), 'a')
    writeFileSync(join(dir, 'b'), 'b')
    chmodSync(join(dir, 'a'), 0o744)
    chmodSync(join(dir, 'b'), 0o654)
    const expected = await treeId([
      { path: bytes('a'), mode: '100755', size: 1, sha256: sha256('a') },
      { path: bytes('b'), mode: '100644', size: 1, sha256: sha256('b') },
    ])
    expect((await readCopy(dir)).tree).toBe(expected)

    const extra = example('extra')
    writeFileSync(join(extra, '.DS_Store'), '')
    expect((await readCopy(extra)).tree).not.toBe(EXAMPLE_ID)
    const apple = example('apple-double')
    writeFileSync(join(apple, '._README.md'), '')
    expect((await readCopy(apple)).tree).not.toBe(EXAMPLE_ID)
  })

  it('refuses a FIFO and a socket (V11) without a read that waits', async () => {
    const dir = example('fifo')
    spawnSync('mkfifo', [join(dir, 'pipe')])
    const fifo = await refused(readCopy(dir), 'special')
    expect(fifo.detail).toBe('a FIFO')
    expect(Buffer.from(fifo.path).toString()).toBe('pipe')

    const sockets = example('socket')
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(join(sockets, 's'), resolve))
    try {
      expect((await refused(readCopy(sockets), 'special')).detail).toBe('a socket')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('refuses an empty folder (V12), and an empty top folder is the empty tree (F17)', async () => {
    const dir = example('empty-folder')
    mkdirSync(join(dir, 'a', 'b'), { recursive: true })
    const fault = await refused(readCopy(dir), 'empty-folder')
    expect(Buffer.from(fault.path).toString()).toBe('a/b')
    expect((await faulted(readCopy(folder('empty-top')), 'empty-folder')).text).toBe(
      'The tree of the commit is empty. A release must hold files.',
    )
  })

  it('refuses a .gitattributes that changes bytes (V13) before any hash', async () => {
    const cases: [string, string | null][] = [
      ['drop.txt export-ignore\n', 'export-ignore'],
      ['*.txt export-subst\n', 'export-subst'],
      ['*.txt\teol=crlf\n', 'eol'],
      ['*.txt\reol=crlf\n', 'eol'],
      ['*.md\rexport-ignore\n', 'export-ignore'],
      ['* text\n', 'text'],
      ['* -text\n', 'text'],
      ['* !ident\n', 'ident'],
      ['* filter=lfs\n', 'filter'],
      ['* crlf\n', 'crlf'],
      ['* working-tree-encoding=UTF-16\n', 'working-tree-encoding'],
      ['[attr]binary -diff -merge -text\n', 'text'],
      ['ident -diff\n', null],
      ['# export-ignore\n*.png binary\n', null],
    ]
    for (const [text, attr] of cases) {
      const dir = example('attributes')
      mkdirSync(join(dir, 'sub'))
      writeFileSync(join(dir, 'sub', '.gitattributes'), text)
      if (attr === null) {
        expect((await readCopy(dir)).entries).toBe(5)
        continue
      }
      const fault = await refused(readCopy(dir), 'attributes')
      expect(fault.detail).toBe(attr)
      expect(Buffer.from(fault.path).toString()).toBe('sub/.gitattributes')
    }

    const big = example('attributes-big')
    writeFileSync(join(big, '.gitattributes'), '#'.repeat(65537))
    expect((await refused(readCopy(big), 'attributes')).detail).toBe('a file over 64 KiB')

    const linked = example('attributes-link')
    writeFileSync(join(linked, 'rules'), 'drop.txt export-ignore\n')
    symlinkSync('rules', join(linked, '.gitattributes'))
    expect((await refused(readCopy(linked), 'attributes')).detail).toBe('attributes through a link')

    // Before any hash: a file that cannot be read and comes first in byte order is never opened.
    const first = example('attributes-first')
    writeFileSync(join(first, '.gitattributes'), '* text\n')
    writeFileSync(join(first, '-locked'), 'x')
    chmodSync(join(first, '-locked'), 0o000)
    expect((await refused(readCopy(first), 'attributes')).detail).toBe('text')
    rmSync(join(first, '.gitattributes'))
    expect((await refused(readCopy(first), 'unstable')).detail).toBe('it cannot be opened (EACCES)')
    chmodSync(join(first, '-locked'), 0o644)
  })

  it('refuses a file that changes while it is read (V14)', async () => {
    const dir = folder('changing')
    const file = join(dir, 'grows.bin')
    const fd = openSync(file, 'w')
    ftruncateSync(fd, 64 * 1024 * 1024)
    closeSync(fd)
    let writing = true
    const writer = () => {
      if (!writing) return
      appendFileSync(file, 'x')
      setImmediate(writer)
    }
    setImmediate(writer)
    try {
      const fault = await refused(readCopy(dir), 'unstable')
      expect(Buffer.from(fault.path).toString()).toBe('grows.bin')
    } finally {
      writing = false
    }

    const swapped = folder('swapped')
    const target = join(swapped, 'a.bin')
    const handle = openSync(target, 'w')
    ftruncateSync(handle, 64 * 1024 * 1024)
    closeSync(handle)
    let swapping = true
    let turn = 0
    const swapper = () => {
      if (!swapping) return
      writeFileSync(join(swapped, 'next'), String(turn++))
      spawnSync('mv', ['-f', join(swapped, 'next'), target])
      setImmediate(swapper)
    }
    setImmediate(swapper)
    try {
      await refused(readCopy(swapped), 'unstable')
    } finally {
      swapping = false
    }
  })

  it('refuses the faults of the rules of the paths in the copy (the CLI shows them as V17)', async () => {
    const nfd = example('nfd')
    writeFileSync(join(nfd, 'café.txt'), '')
    expect((await faulted(readCopy(nfd), 'nfc')).text).toBe('The path café.txt is not in the Unicode form NFC.')
    const windows = example('windows')
    writeFileSync(join(windows, 'con.txt'), '')
    await faulted(readCopy(windows), 'windows-name')
    const git = example('git-name')
    mkdirSync(join(git, '.Git'))
    writeFileSync(join(git, '.Git', 'config'), '')
    await faulted(readCopy(git), 'git-name')
    const newline = example('newline')
    writeFileSync(join(newline, 'a\nb'), '')
    expect((await faulted(readCopy(newline), 'control')).text).toBe('The path a\\u{A}b holds a control character.')
  })

  it('checks the limits while it walks: a path over 1024 bytes, a file over 1 GiB, 4 GiB together', async () => {
    // The path over 1 024 bytes is refused before lstat. Its parent has a short absolute path; the file is made
    // with a relative name (macOS refuses an absolute path over 1 024 bytes).
    const long = folder('path-long')
    let parent = long
    let relative = ''
    for (const name of ['a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250), 'd'.repeat(149)]) {
      spawnSync('mkdir', [name], { cwd: parent })
      parent = join(parent, name)
      relative += (relative === '' ? '' : '/') + name
    }
    const leaf = 'e'.repeat(1025 - relative.length - 1)
    expect(spawnSync('touch', [leaf], { cwd: parent }).status).toBe(0)
    expect((await faulted(readCopy(long), 'path-long')).text).toBe(
      'The path ' + relative + '/' + leaf + ' is longer than 1024 bytes.',
    )

    const big = example('file-big')
    const fd = openSync(join(big, 'big.bin'), 'w')
    ftruncateSync(fd, GiB + 1)
    closeSync(fd)
    expect((await faulted(readCopy(big), 'file-big')).text).toBe('The file big.bin is larger than 1 GiB.')

    const many = example('files-big')
    for (let i = 0; i < 5; i++) {
      const handle = openSync(join(many, 'part' + i), 'w')
      ftruncateSync(handle, GiB)
      closeSync(handle)
    }
    await faulted(readCopy(many), 'files-big')
  })

  it('refuses more than 100 000 entries while it reads the names', { timeout: 300000 }, async () => {
    const dir = folder('entries')
    for (let i = 0; i <= 100000; i++) closeSync(openSync(join(dir, String(i)), 'w'))
    const started = Date.now()
    expect((await faulted(readCopy(dir), 'entries')).text).toBe(
      'The tree has more than 100000 entries (files and folders).',
    )
    expect(Date.now() - started).toBeLessThan(120000)
  })
})
