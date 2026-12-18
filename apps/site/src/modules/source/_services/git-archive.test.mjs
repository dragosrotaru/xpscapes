import { deepEqual, equal, rejects } from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { archiveEntries } from './git-archive.ts'

function header(name, { type = '0', mode = '0000664', prefix = '', target = '', data = Buffer.alloc(0) } = {}) {
  const bytes = Buffer.alloc(512)
  const body = Buffer.from(data)
  bytes.write(name, 0)
  bytes.write(mode, 100)
  bytes.write(body.length.toString(8).padStart(11, '0'), 124)
  bytes.fill(32, 148, 156)
  bytes.write(type, 156)
  bytes.write(target, 157)
  bytes.write('ustar\x0000', 257)
  bytes.write(prefix, 345)
  const sum = bytes.reduce((n, byte) => n + byte, 0)
  bytes.write(sum.toString(8).padStart(7, '0') + '\0', 148)
  return Buffer.concat([bytes, body, Buffer.alloc((512 - (body.length % 512)) % 512)])
}

function note(key, value) {
  const rest = ' ' + key + '=' + value + '\n'
  let count = Buffer.byteLength(rest)
  while (count !== Buffer.byteLength(count + rest)) count = Buffer.byteLength(count + rest)
  return count + rest
}

function archive(...items) {
  return new File([...items, Buffer.alloc(1024)], 'source.tar')
}

const settings = (data) => archive(header('.gitattributes', { data }), file)
const local = (data) => header('pax', { type: 'x', data })
const comment = header('pax_global_header', { type: 'g', data: note('comment', 'a'.repeat(40)) })
const file = header('example', { data: 'content' })
const bytes = (value) => new Uint8Array(Buffer.from(value))
const hash = (value) => new Uint8Array(createHash('sha256').update(value).digest())

test('reads ordinary Git names, exact-width fields, executable bytes and links without following them', async () => {
  const directory = 'd'.repeat(90)
  const name = 'f'.repeat(100)
  const target = 'z'.repeat(100)
  const binary = Buffer.from([255, 0, 2, 128])
  const { entries } = await archiveEntries(
    archive(
      comment,
      header(directory + '/', { type: '5', mode: '0000775' }),
      header(name, { prefix: directory, mode: '0000755', data: binary }),
      header('link', { type: '2', target }),
      header('\uFEFFempty'),
    ),
  )
  deepEqual(entries, [
    { path: bytes(directory + '/' + name), mode: '100755', size: 4, sha256: hash(binary) },
    { path: bytes('link'), mode: '120000', size: 100, sha256: hash(target) },
    { path: bytes('\uFEFFempty'), mode: '100644', size: 0, sha256: hash('') },
  ])
})

test('PAX records count bytes and apply to one member only, even across arbitrary stream boundaries', async () => {
  const name = '🌲'.repeat(30) + '=\nend'
  const target = 'ö'.repeat(92)
  const pax = header('placeholder', { type: 'x', data: note('path', name) + note('linkpath', target) })
  const data = new Uint8Array(
    await archive(
      comment,
      pax,
      header('b'.repeat(40) + '.data', { type: '2', target: 'see ' + 'b'.repeat(40) + '.paxheader' }),
      file,
    ).arrayBuffer(),
  )
  let index = 0
  const stream = () =>
    new ReadableStream({
      pull(controller) {
        if (index < data.length) {
          controller.enqueue(data.subarray(index, index + 97))
          index += 97
        } else controller.close()
      },
    })
  const { entries } = await archiveEntries({ size: data.length, stream })
  deepEqual(entries, [
    { path: bytes('example'), mode: '100644', size: 7, sha256: hash('content') },
    { path: bytes(name), mode: '120000', size: Buffer.byteLength(target), sha256: hash(target) },
  ])
})

test('refuses a bad checksum, malformed padding, short archives and hidden members after the end', async () => {
  const changed = Buffer.from(file)
  changed[4] ^= 1
  for (const item of [
    archive(changed),
    new Blob([file, Buffer.alloc(1024), Buffer.alloc(512, 1)]),
    new Blob([file, Buffer.alloc(512)]),
    new Blob([file, Buffer.alloc(1023)]),
    new Blob([file.subarray(0, 512)]),
    archive(file, Buffer.alloc(1024), file),
    archive(header('a', { type: '2', target: 'b', data: 'hidden' })),
    archive(file, file),
    archive(header('unrelated/', { type: '5' }), file),
    archive(header('other/', { type: '5' }), header('otherwise/item')),
    archive(header('a/', { type: '5' }), header('a/b/', { type: '5' }), header('a/file')),
    archive(file, comment),
    archive(header('.gitattributes', { type: '2', target: 'rules' })),
  ])
    await rejects(archiveEntries(item))
})

test('refuses unsupported types, ambiguous PAX metadata and Git exports that can change the contents', async () => {
  for (const type of ['1', '3', '4', '6', 'L', 'K', 'S', '7'])
    await rejects(archiveEntries(archive(header('bad', { type }))))
  const change = note('path', 'other')
  for (const candidate of [
    archive(local(change)),
    archive(local(change), local(change), file),
    archive(local(change + change), file),
    archive(local('1 path=x\n'), file),
    archive(local('01 path=x\n'), file),
    archive(local(note('size', '1')), file),
    archive(local(note('linkpath', 'target')), file),
    archive(local(note('GNU.sparse.name', 'name')), file),
    archive(local(note('path', 'example')), header('a'), file),
    archive(header('bad', { type: 'g', data: change }), file),
    archive(header('.gitattributes', { data: '*.html export-ignore' })),
    archive(header('a/.gitattributes', { data: 'src export-subst' })),
  ])
    await rejects(archiveEntries(candidate))
})

test('stops reading on size limits, cancellation or an interrupted stream', async () => {
  await rejects(archiveEntries({ size: 5 * 1024 ** 3 + 512 }), /5 GiB/)
  const owner = new AbortController()
  let cancelled = false
  const stream = new ReadableStream({
    cancel() {
      cancelled = true
    },
  })
  const pending = archiveEntries({ size: 2048, stream: () => stream }, owner.signal)
  owner.abort()
  await rejects(pending, { name: 'AbortError' })
  equal(cancelled, true)
  equal(stream.locked, false)
  await rejects(archiveEntries(archive(file), owner.signal), { name: 'AbortError' })
  await rejects(archiveEntries({ size: 2048, stream: () => new Blob([file]).stream() }))
})

test('a substituted archive or a missing signed ID cannot give a source match', async (t) => {
  const { compareArchive } = await import('./compare.ts')
  const { treeId } = await import('../../../../../../packages/protocol/src/modules/release/_domain/tree.ts')
  const signed = await treeId([{ path: bytes('example'), mode: '100644', sha256: hash('content'), size: 7 }])
  const selected = archive(comment, file)
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })

  const commit = '1'.repeat(40)
  const progress = []
  const result = await compareArchive(selected, signed, commit, undefined, (n) => progress.push(n))
  equal(result.matches, true)
  equal(result.message.includes(signed), true)
  equal(result.message.includes('Only the files count'), true)
  equal(progress.at(-1), 100)
  deepEqual(
    progress,
    Array.from(new Set(progress)).toSorted((a, b) => a - b),
  )
  await rejects(compareArchive(selected, undefined, commit), /signed source tree ID/)
  for (const item of [
    header('example', { data: 'changed' }),
    header('example', { mode: '0000775', data: 'content' }),
    header('renamed', { data: 'content' }),
    header('example', { type: '2', target: 'content' }),
    header('wrapper/example', { data: 'content' }),
  ]) {
    const different = await compareArchive(archive(comment, item), signed, commit)
    equal(different.matches, false)
    equal(different.message.includes('verify <package> --proof <proof> --source <clone>'), true)
  }
  equal(globalThis.fetch.mock.callCount(), 0)
})

test('a future commit timestamp is just information and ordinary paths sort by bytes', async () => {
  const global = header('pax_global_header', {
    type: 'g',
    data: note('comment', 'c'.repeat(64)) + note('mtime', '9999999999'),
  })
  const result = await archiveEntries(
    archive(global, header('z'), header('folder/a'), header('folder/', { type: '5' }), header('a')),
  )
  equal(result.comment, 'c'.repeat(64))
  deepEqual(
    result.entries.map((e) => Buffer.from(e.path).toString()),
    ['a', 'folder/a', 'z'],
  )
})

test('typed refusals distinguish damaged archives, export settings and incompatible tree entries', async () => {
  const NUL = String.fromCharCode(0)
  const marker = '0'.repeat(40)
  const laterLink = header('link', { type: '2', target: 'see ' + marker + '.paxheader' })
  const changed = Buffer.from(file)
  changed[5] ^= 1
  for (const [code, subject] of [
    ['tar-compressed', new Blob([Uint8Array.of(31, 139)])],
    ['tar-length', new Blob([file, Buffer.alloc(2)])],
    ['tar-zero', archive(Buffer.alloc(512), file)],
    ['tar-after-end', archive(Buffer.alloc(1024), file)],
    ['tar-cut', new Blob([file])],
    ['tar-magic', archive(Buffer.alloc(512, 1))],
    ['tar-checksum', archive(changed)],
    ['tar-number', archive(header('bad', { mode: '0000x02' }))],
    ['pax-global', archive(file, comment)],
    ['pax-key', archive(local(note('mtime', '99')), file)],
    ['pax-big', archive(local('x'.repeat(8193)), file)],
    ['pax-record', archive(local('0 path=oops'), file)],
    ['pax-alone', archive(local(note('path', 'a')))],
    ['pax-name', archive(local(note('path', 'a')), file)],
    ['tar-size', archive(header('link', { type: '2', target: 'a', data: 'x' }))],
    ['tar-type', archive(header('a', { type: '1' }))],
    ['tar-folder', archive(header('unrelated/', { type: '5' }), file)],
    ['tar-twice', archive(file, file)],
    ['tar-attributes', archive(header('.gitattributes', { data: 'x export-ignore' }))],
    ['tar-big', { size: 5 * 1024 ** 3 + 512 }],
    ['file-big', archive(local(note('size', '8589934593')), file)],
    ['link-nul', archive(local(note('linkpath', 'a' + NUL + 'b')), laterLink)],
    ['path-long', archive(local(note('path', 'b'.repeat(1025))), header(marker + '.data'))],
  ])
    await rejects(archiveEntries(subject), { code })
})

test('even a single buffered file yields to the Stop button before consuming all of its bytes', async () => {
  const owner = new AbortController()
  const body = Buffer.concat([header('data', { data: Buffer.alloc(8 * 1024 * 1024) }), Buffer.alloc(1024)])
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(body)
      c.close()
    },
  })
  const updates = []
  const stop = setTimeout(() => owner.abort(), 0)
  try {
    await rejects(
      archiveEntries({ size: body.length, stream: () => stream }, owner.signal, (n) => updates.push(n)),
      { name: 'AbortError' },
    )
    equal(stream.locked, false)
    equal(updates.includes(100), false)
  } finally {
    clearTimeout(stop)
  }
})

test('the archive reader reports an unsupported link even if its name looks like an owner command', async (t) => {
  const old = globalThis.self
  let handle
  let reply
  globalThis.self = {
    addEventListener(type, fn) {
      if (type === 'message') handle = fn
    },
    postMessage(data) {
      if (data.ok !== undefined) reply = data
    },
  }
  t.after(() => {
    if (!old) delete globalThis.self
    else globalThis.self = old
  })
  await import('../../explore/_services/inspect.worker.ts')
  const chosen = archive(header('xpscapes owners follow', { type: '1' }))
  await handle({
    data: { op: 'sourceArchive', file: chosen, expected: 'tree1:' + '1'.repeat(64), commit: 'a'.repeat(40) },
  })
  equal(reply.ok, false)
  equal(reply.message.includes('a hard link'), true)
  equal(reply.message.includes('Ownership records disagree'), false)
})

test(
  '50,000 directory records can each find their own file without scanning every path',
  { timeout: 30000 },
  async () => {
    const count = 50_000
    let index = 0
    const stream = () =>
      new ReadableStream({
        pull(controller) {
          if (index === count) {
            controller.enqueue(new Uint8Array(1024))
            controller.close()
            return
          }
          // Omit the sort order supplied by Git. Both tables fit the signed 100,000-entry limit.
          const rows = []
          for (let n = 0; n < 200 && index < count; n++, index++) {
            const folder = String(count - index) + '/'
            rows.push(header(folder, { type: '5' }), header(folder + 'x'))
          }
          controller.enqueue(Buffer.concat(rows))
        },
      })
    const { entries } = await archiveEntries({ size: 1024 * (count + 1), stream })
    equal(entries.length, count)
    equal(Buffer.from(entries[0].path).toString(), '1/x')
  },
)

test('the entry count takes precedence over a long path on member 100,001', async () => {
  // Compact input for a limit case that would require over 50 MB of fixtures.
  const folder = header('a/', { type: '5' })
  const group = Buffer.concat(Array(100).fill(folder))
  const last = Buffer.concat([
    local(note('path', 'p'.repeat(1025))),
    header('0'.repeat(40) + '.data'),
    Buffer.alloc(1024),
  ])
  let groups = 1000
  const stream = () =>
    new ReadableStream({
      pull(controller) {
        if (groups-- > 0) controller.enqueue(group)
        else {
          controller.enqueue(last)
          controller.close()
        }
      },
    })
  await rejects(archiveEntries({ size: group.length * groups + last.length, stream }), { code: 'entries' })
})

test('attributes can follow a quoted pattern without a space, and pattern words are not settings', async () => {
  const { entries } = await archiveEntries(settings('\uFEFF# text\n"a text b" -diff\n'))
  equal(entries.length, 2)
  await rejects(archiveEntries(settings('\uFEFF"*.txt"eol=crlf\n')), { code: 'tar-attributes', message: /sets eol/ })
})

test('compare a verified Scape with matching source only and report differences in both directions', async () => {
  const { examine, run } = await import('../../explore/_services/inspect.ts')
  const { signedStatement } = await import('../../../lib/testing/statement.mjs')
  const { treeId } = await import('../../../../../../packages/protocol/src/modules/release/_domain/tree.ts')
  const contents = '(scape "Statement" :language 2)\n'
  const tempo = 'content/tempo.pal'
  const original = archive(
    header('scape.pal', { data: contents }),
    header(tempo, { mode: '0000755', data: '120' }),
    header('README.md'),
  )
  const samples = [
    [original, null],
    [archive(header('scape.pal', { data: contents })), 'absent'],
    [archive(header('scape.pal', { data: contents }), header(tempo, { data: '144' })), 'differs'],
    [archive(header('scape.pal', { data: contents }), header(tempo, { type: '2', target: '120' })), 'link'],
  ]
  for (const [tar, group] of samples) {
    const expected = await treeId((await archiveEntries(tar)).entries)
    const {
      file: pack,
      proof,
      trust,
    } = await signedStatement('project1:iris', tempo, () => 120, 'main', false, expected)
    const before = await examine({ file: pack })
    equal(before.sourceRows, undefined)
    const view = await examine({ file: pack }, { proof, trust })
    const request = {
      op: 'sourceArchive',
      file: tar,
      expected: view.approval.sourceTree,
      commit: view.approval.commit.id,
      rows: view.sourceRows,
    }
    const same = await run(request)
    equal(same.matches, true)
    equal(same.packageCheck.files, 2)
    equal(same.packageCheck.same, group ? 1 : 2)
    for (const reason of ['absent', 'differs', 'link', 'omitted'])
      deepEqual(same.packageCheck[reason], { paths: group === reason ? [tempo] : [], more: 0 })
    const other = await run({ ...request, file: archive(header('other')) })
    equal(other.matches, false)
    equal(other.packageCheck, null)
    await rejects(run({ ...request, file: new File(['cut'], 'invalid.tar') }), /cannot be checked/)
  }
})

test('the list of omitted package files is bounded and the source match remains separate', async () => {
  const { compareArchive } = await import('./compare.ts')
  const { treeId } = await import('../../../../../../packages/protocol/src/modules/release/_domain/tree.ts')
  const { pack, unpack } = await import('../../../../../../packages/scape-core/src/modules/package/_domain/package.ts')
  const paths = Array.from({ length: 23 }, (_, i) => 'content/example' + String(i).padStart(2, '0') + '.pal')
  const source = archive(header('scape.pal'), ...paths.map((p) => header(p)), header('extra.md'))
  const expected = await treeId((await archiveEntries(source)).entries)
  const { rows } = await unpack((await pack(new Map([['scape.pal', bytes('')]]))).data)
  const result = await compareArchive(source, expected, '1'.repeat(40), undefined, undefined, rows)
  equal(result.matches, true)
  equal(result.packageCheck.same, 1)
  deepEqual(result.packageCheck.omitted, { paths: paths.slice(0, 20), more: 3 })
  const book = await unpack((await pack(new Map([['book.txt', bytes('example')]]))).data)
  equal((await compareArchive(source, expected, '1'.repeat(40), undefined, undefined, book.rows)).packageCheck, null)
})
