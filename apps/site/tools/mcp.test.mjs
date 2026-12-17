import { deepEqual, equal, ok } from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { symlinkSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const server = fileURLToPath(new URL('mcp.mjs', import.meta.url))
const scene = {
  title: 'Rain',
  line: 'One bell rings. Another answers. #rain & sky',
  world: 'flood',
  tempo: 92,
  light: 0.72,
  space: 0.5,
  pulse: 0.1,
  melody: [0, -1, 2, -1, 4, -1, 7, -1, 11, -1, 7, -1, 4, -1, 2, -1],
}
const draft = { title: 'Échos', scenes: [scene] }
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args })
const init = rpc(0, 'initialize', {
  protocolVersion: '2025-11-25',
  clientInfo: { name: 'test', version: '1' },
  capabilities: {},
})
const ready = rpc(undefined, 'notifications/initialized')
const content = (r) => r.result.content[0].text

function run(messages, args = [], status = 0) {
  const input = Buffer.concat(messages.map((m) => (Buffer.isBuffer(m) ? m : Buffer.from(JSON.stringify(m) + '\n'))))
  const child = spawnSync(process.execPath, [server, ...args], { input, encoding: 'utf8', timeout: 10000 })
  if (child.error) throw child.error
  equal(child.status, status, child.stderr)
  if (!status) equal(child.stderr, '')
  if (!child.stdout) return []
  const replies = child.stdout
    .trimEnd()
    .split('\n')
    .map((s) => JSON.parse(s))
  for (const reply of replies) equal(reply.jsonrpc, '2.0')
  return replies
}

test('one local draft survives edits, a failed change and a link round trip', () => {
  const rows = run([
    init,
    ready,
    rpc(1, 'tools/list'),
    call(2, 'scape_read', {}),
    call(3, 'scape_create', draft),
    call(4, 'scape_edit', { index: 0, light: 0.3 }),
    call(5, 'scape_append', { ...scene, world: 'stone' }),
    call(6, 'scape_edit', { index: 1, tempo: -1 }),
    call(7, 'scape_read'),
    call(8, 'scape_link'),
  ])
  deepEqual(
    rows.map((r) => r.id),
    [0, 1, 2, 3, 4, 5, 6, 7, 8],
  )
  equal(rows[0].result.protocolVersion, init.params.protocolVersion)
  ok(rows[0].result.capabilities.tools)
  const names = rows[1].result.tools.map((t) => t.name)
  for (const name of [
    'scape_create',
    'scape_read',
    'scape_edit',
    'scape_append',
    'scape_move',
    'scape_remove',
    'scape_link',
  ])
    ok(names.includes(name))
  equal(rows[2].result.isError, true)
  deepEqual(JSON.parse(content(rows[3])), draft)
  equal(rows[6].result.isError, true)
  const expected = {
    ...draft,
    scenes: [
      { ...scene, light: 0.3 },
      { ...scene, world: 'stone' },
    ],
  }
  deepEqual(JSON.parse(content(rows[7])), expected)
  equal(
    content(rows[8]),
    'http://127.0.0.1:3492/#story=' + encodeURIComponent(JSON.stringify(JSON.parse(content(rows[7])))),
  )
})

test('a modern client can discover and call directly with per-request metadata', () => {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const rows = run([
    rpc(1, 'server/discover', { _meta: meta }),
    rpc(2, 'tools/list', { _meta: meta }),
    rpc(3, 'tools/call', { _meta: meta, name: 'scape_create', arguments: draft }),
    rpc(4, 'tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }),
    rpc(5, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }),
  ])
  ok(rows[0].result.supportedVersions.includes('2026-07-28'))
  equal(rows[1].result.resultType, 'complete')
  ok(rows[1].result.tools.length)
  deepEqual(JSON.parse(content(rows[2])), draft)
  equal(rows[3].error.code, -32022)
  equal(rows[4].error.code, -32602)
})

test('reject malformed requests, skip notifications and resume at the next line', () => {
  const rows = run([
    Buffer.from('{\n'),
    null,
    rpc(1, 'tools/list'),
    init,
    rpc(2, 'tools/list'),
    ready,
    rpc(undefined, 'notifications/cancelled', { requestId: 3 }),
    rpc(3, 'missing'),
    call(4, 'unknown', {}),
    call(5, 'scape_create', []),
    Buffer.from('A'.repeat(150000) + '\n'),
    Buffer.from([34, 255, 34, 10]),
    rpc('alive', 'ping'),
  ])
  deepEqual(
    rows.map((r) => r.error?.code),
    [-32700, -32600, -32602, undefined, -32602, -32601, -32602, -32602, -32700, -32700, undefined],
  )
  deepEqual(rows.at(-1), { jsonrpc: '2.0', id: 'alive', result: {} })
})

test('only the startup option selects the private output, which cannot replace an existing file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, 'story.json')
  const other = join(dir, 'other.json')
  const args = ['--output', output]
  const rows = run(
    [
      init,
      ready,
      call(1, 'scape_create', draft),
      call(2, 'scape_edit', { index: 0, tempo: 120 }),
      call(3, 'scape_link', { output: other }),
      call(4, 'scape_read'),
    ],
    args,
  )
  equal(rows[3].result.isError, true)
  equal(existsSync(other), false)
  const saved = readFileSync(output, 'utf8')
  deepEqual(JSON.parse(saved), JSON.parse(content(rows[4])))
  equal(JSON.parse(saved).scenes[0].tempo, 120)
  equal(statSync(output).mode & 0o077, 0)
  deepEqual(run([init, ready, call(1, 'scape_create', draft)], args, 1), [])
  equal(readFileSync(output, 'utf8'), saved)
})

test('the server replies before EOF and refuses an output path claimed after launch', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-mcp-'))
  const output = join(dir, 'claimed.json')
  const child = spawn(process.execPath, [server, '--output', output])
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(() => {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const next = async () => JSON.parse((await replies.next()).value)
  child.stdin.write(JSON.stringify(init) + '\n')
  equal((await next()).id, 0)
  equal(existsSync(output), false)
  writeFileSync(output, 'claimed', { flag: 'wx' })
  child.stdin.write(JSON.stringify(ready) + '\n' + JSON.stringify(call(1, 'scape_create', draft)) + '\n')
  equal((await next()).error.code, -32603)
  child.stdin.write(JSON.stringify(call(2, 'scape_read')) + '\n')
  equal((await next()).result.isError, true)
  equal(readFileSync(output, 'utf8'), 'claimed')
  child.stdin.end()
})

test('package mode reads one snapshot and produces a proposal that Explorer can review', async (t) => {
  const { archive, iris } = await import('../src/modules/docs/_domain/iris.ts')
  const { examine, change, packageFile } = await import('../src/modules/explore/_services/inspect.ts')
  const { parseProposal } = await import('../src/modules/explore/_domain/proposal.ts')
  const dir = mkdtempSync(join(tmpdir(), 'xp-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'iris.scape')
  const { data, id: packageId } = await archive(iris())
  const source = { file: packageFile(data), pin: packageId }
  writeFileSync(path, data)
  const { content: view } = await examine(source)
  const cutoff = view.entries.find((e) => e.name === 'synth/prism').controls.find((c) => c.key === 'cutoff')
  const args = { packageId, id: cutoff.id, value: 1740, mode: 'shared' }
  const [hello, list, fields, response, wrong, write, pathRead, extra, first, last, invalid] = run(
    [
      init,
      ready,
      rpc(1, 'tools/list'),
      call(2, 'scape_controls', { query: 'Prism' }),
      call(3, 'scape_propose', args),
      call(4, 'scape_propose', { ...args, packageId: 'stale' }),
      call(5, 'scape_edit', {}),
      call(6, 'scape_controls', { path: 'other.scape' }),
      call(7, 'scape_propose', { ...args, output: 'other.scape' }),
      call(8, 'scape_controls'),
      call(9, 'scape_controls', { offset: 24 }),
      call(10, 'scape_controls', { offset: -1 }),
    ],
    ['--package', path],
  )
  ok(hello.result.instructions.includes('scape_controls'))
  deepEqual(
    list.result.tools.map((tool) => tool.name),
    ['scape_controls', 'scape_propose', 'scape_suggest_expression'],
  )
  const controls = JSON.parse(content(fields))
  equal(controls.packageId, packageId)
  equal(JSON.parse(content(first)).next, 24)
  equal(JSON.parse(content(last)).next, null)
  equal(invalid.result.isError, true)
  ok(controls.controls.every((c) => c.entry === 'synth/prism'))
  ok(controls.controls.some((c) => c.id === cutoff.id && c.shared.name === 'control/glow'))
  equal(content(fields).includes('(osc triangle'), false)
  ok(controls.controls.every((c) => !('source' in c)))
  deepEqual(JSON.parse(content(response)), args)
  const result = await change(source, parseProposal(content(response), packageId, cutoff))
  equal(result.detail.path, 'content/control/glow.pal')
  equal(result.detail.after, '0.8')
  equal(wrong.result.isError, true)
  equal(write.error.code, -32602)
  equal(pathRead.result.isError, true)
  equal(extra.result.isError, true)
  deepEqual(readFileSync(path), Buffer.from(data))
})

test('no package tool can choose paths, follow a link or enable a writer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { archive, iris } = await import('../src/modules/docs/_domain/iris.ts')
  const path = join(dir, 'ok.scape'),
    link = join(dir, 'link.scape'),
    bad = join(dir, 'bad.scape'),
    out = join(dir, 'new.json')
  writeFileSync(path, (await archive(iris())).data)
  writeFileSync(bad, 'damaged')
  symlinkSync(path, link)
  for (const args of [['--package', link], ['--package', bad], ['--package', path, '--output', out], ['--package']])
    deepEqual(run([init, ready, call(1, 'scape_controls')], args, 1), [])
  equal(existsSync(out), false)
})

test('a blank package can receive a first expression from MCP without giving the model the title or a writer', async (t) => {
  const { createDraft, change } = await import('../src/modules/explore/_services/inspect.ts')
  const { parseExpression } = await import('../src/modules/explore/_domain/proposal.ts')
  const dir = mkdtempSync(join(tmpdir(), 'xp-blank-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'first.scape')
  const blank = await createDraft({ type: 'pal', title: 'Private title' })
  const bytes = Buffer.from(await blank.file.arrayBuffer())
  writeFileSync(path, bytes)
  const propose = (id, fields = {}) => call(id, 'scape_suggest_expression', { ...args, ...fields })
  const args = { packageId: blank.id, entry: 'band/echo', expression: '(pluck :notes (0 . 4 . 7 . 2 .) :level 0.35)' }
  const [hello, listing, response, ...invalid] = run(
    [
      init,
      ready,
      call(1, 'scape_controls'),
      propose(2),
      propose(3, { entry: '../other' }),
      propose(4, { expression: '(a) (b)' }),
      propose(5, { packageId: 'old' }),
      propose(6, { output: path }),
      propose(7, { expression: '(' }),
    ],
    ['--package', path],
  )
  equal(hello.result.instructions.includes('Private title'), false)
  deepEqual(JSON.parse(content(listing)), { packageId: blank.id, language: 2, controls: [], next: null })
  deepEqual(JSON.parse(content(response)), args)
  equal(invalid.length, 5)
  ok(invalid.every((r) => r.result.isError))
  const result = await change({ file: blank.file, pin: blank.id }, parseExpression(content(response), blank.id))
  equal(result.detail.path, 'content/band/echo.pal')
  ok(result.next.content.entries[0].controls.some((c) => c.key === 'level'))
  deepEqual(readFileSync(path), bytes)
  const page = await createDraft({ type: 'page', text: 'A page' })
  const other = join(dir, 'page.scape')
  writeFileSync(other, Buffer.from(await page.file.arrayBuffer()))
  const [, list, unavailable] = run([init, ready, rpc(1, 'tools/list'), propose(2)], ['--package', other])
  equal(
    list.result.tools.some((tool) => tool.name === 'scape_suggest_expression'),
    false,
  )
  equal(unavailable.error.code, -32602)
})
