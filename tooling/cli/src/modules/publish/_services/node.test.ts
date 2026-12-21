import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_LOGS_LEFT_OUT, nodeClient } from './node.ts'

/** A server on 127.0.0.1 that sends a body in chunks with no Content-Length. */
let server: Server
let address: string
let asked: string[]
/** An answer that a test sets for the next requests. It comes before the fixed answers. */
let custom: ((req: IncomingMessage, res: ServerResponse) => void) | undefined

const MiB = 1024 * 1024
const ID = 'closure2:' + 'a'.repeat(64)
/** The first source of the expression: the fields that the client gives. */
const FIELDS = {
  entry: 'control/glow',
  manifest: 'sha256:' + 'b'.repeat(64),
  repo: 'dawn',
  release: 'stmt1:' + 'c'.repeat(64),
  sequence: 3,
  project: 'project1:dawn',
  branch: 'branch1:main',
}
/** The summary of the expression in the form of the node: the fields at the top level and in `sources`. */
const summary = (sources: unknown[] = [{ ...FIELDS, indexedAt: '2026-12-17T00:00:00.000Z' }]) => ({
  id: ID,
  kind: 'expression',
  language: 2,
  ...FIELDS,
  context: ['control/glow', 'words/swell'],
  signals: [],
  indexedAt: '2026-12-17T00:00:00.000Z',
  sources,
})

/** Answers each request with a JSON body. */
function answer(body: unknown, headers: Record<string, string> = {}) {
  custom = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', ...headers })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
}

beforeEach(async () => {
  asked = []
  custom = undefined
  server = createServer((req, res) => {
    asked.push(req.url ?? '')
    if (custom) return custom(req, res)
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      for (let i = 0; i < 10; i++) res.write(Buffer.alloc(10, i))
      res.end()
      return
    }
    if (req.url?.startsWith('/api/v1/expressions/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(summary()))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not\u001b[2J found.' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
)

const client = () => nodeClient((input, init) => globalThis.fetch(input, init), address)

describe('the download of the node client', () => {
  it('gives the exact bytes within the limit', async () => {
    const bytes = await client().download('/big', 'the package', 100)
    expect(bytes.byteLength).toBe(100)
    expect(bytes[95]).toBe(9)
  })

  it('stops reading at the limit when the node sends no Content-Length', async () => {
    await expect(client().download('/big', 'the package', 99)).rejects.toThrow('The answer is too large')
  })

  it('stops a body that drips at the time limit, and a body that is longer than its Content-Length', async () => {
    custom = (req, res) => {
      if (req.url === '/long') {
        res.writeHead(200, { 'content-length': '10' })
        res.flushHeaders()
        // More bytes than the header says, past the HTTP layer of the server.
        res.socket?.write('x'.repeat(5000))
        return void res.end()
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const timer = setInterval(() => res.write('x'), 20)
      res.on('close', () => clearInterval(timer))
    }
    const began = Date.now()
    const drip = await client()
      .download('/drip', 'the package', 1000, 300)
      .catch((caught: unknown) => caught)
    expect(String(drip)).toContain('timeout')
    expect(Date.now() - began).toBeLessThan(5000)
    // The client takes the bytes that the header says, and no more.
    expect((await client().download('/long', 'the package', 100)).byteLength).toBe(10)
  })

  it('refuses a path that leaves the node, before any request', async () => {
    await expect(client().download('//example.com/x', 'the package', 10)).rejects.toThrow('is not an address')
    expect(asked).toEqual([])
  })

  it('gives the error text of the node in plain form', async () => {
    const error = await client()
      .download('/nothing', 'the package', 10)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('The node does not serve the package: Not [2J found.')
  })
})

/** A body of exactly `size` bytes, with or without a Content-Length, for each request. */
const bodyOfSize = (status: number, size: number, declared: boolean) => {
  const head = '{"error":"Disk full.","pad":"'
  const text = head + 'x'.repeat(size - head.length - 2) + '"}'
  custom = (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...(declared ? { 'content-length': size } : {}) })
    if (declared) return void res.end(text)
    for (let i = 0; i < text.length; i += 65_536) res.write(text.slice(i, i + 65_536))
    res.end()
  }
}

/** The text of a request that gives no usable answer. */
const noAnswer = (path: string, why: string) =>
  `The node at ${address} gives no usable answer to GET ${path}: ${why}. Check the address and the network, then ` +
  'try again.'

describe('the limits of each answer of the node client', () => {
  it('reads a good answer of 1 MiB and refuses 1 MiB + 1 byte, with and without a Content-Length', async () => {
    for (const declared of [false, true]) {
      bodyOfSize(200, MiB, declared)
      // The body is read and checked: it is not a repository.
      expect(
        String(
          await client()
            .repo('dawn')
            .catch((caught: unknown) => caught),
        ),
      ).toContain('The node gives the repository dawn in a form that this tool cannot read')
      bodyOfSize(200, MiB + 1, declared)
      const error = await client()
        .repo('dawn')
        .catch((caught: unknown) => caught)
      expect((error as Error).message).toBe(noAnswer('/api/v1/repos/dawn/meta', 'The answer is too large'))
    }
  })

  it('reads an error body of 1 MiB, and refuses an error body of 2 MiB with the network text', async () => {
    for (const declared of [false, true]) {
      bodyOfSize(500, MiB, declared)
      expect(
        String(
          await client()
            .repo('dawn')
            .catch((caught: unknown) => caught),
        ),
      ).toContain('The node does not show the repository dawn: Disk full.')
      bodyOfSize(500, 2 * MiB, declared)
      // The limit of a download is larger, but an error body gets 1 MiB.
      const error = await client()
        .download('/api/v1/x', 'the package', 4 * MiB)
        .catch((caught: unknown) => caught)
      expect((error as Error).message).toBe(noAnswer('/api/v1/x', 'The answer is too large'))
    }
  })

  it('reads a download of its limit and refuses one byte more, also with a Content-Length', async () => {
    custom = (req, res) => {
      const size = Number(req.url?.slice(1))
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size })
      res.end(Buffer.alloc(size, 3))
    }
    expect((await client().download('/5000', 'the package', 5000)).byteLength).toBe(5000)
    const error = await client()
      .download('/5001', 'the package', 5000)
      .catch((caught: unknown) => caught)
    expect((error as Error).message).toBe(noAnswer('/5001', 'The answer is too large'))
  })

  it('gives each answer in a buffer of its own', async () => {
    // The shared reader grows its buffer in steps of at least 4 KiB.
    const bytes = await client().download('/big', 'the package', 10_000)
    expect(bytes.byteLength).toBe(100)
    expect(bytes.buffer.byteLength).toBe(100)
  })

  it('follows no redirect', async () => {
    custom = (req, res) => {
      if (req.url === '/moved') {
        res.writeHead(302, { location: '/big' })
        return void res.end()
      }
      res.writeHead(200)
      res.end('{}')
    }
    const error = await client()
      .download('/moved', 'the package', 100)
      .catch((caught: unknown) => caught)
    expect((error as Error).message).toMatch(/^The node at .* gives no usable answer to GET \/moved: /)
    expect(asked).toEqual(['/moved'])
  })

  it('stops an error body that drips at the time limit', async () => {
    custom = (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      const timer = setInterval(() => res.write(' '), 20)
      res.on('close', () => clearInterval(timer))
    }
    const began = Date.now()
    const error = await client()
      .download('/drip', 'the package', 1000, 300)
      .catch((caught: unknown) => caught)
    expect((error as Error).message).toMatch(/^The node at .* gives no usable answer to GET \/drip: .*timeout/)
    expect(Date.now() - began).toBeLessThan(5000)
  })

  it('refuses a declared length over the limit also for an answer with no body', async () => {
    // A status 204 has no body, but its header declares 2 MiB.
    custom = (req) => void req.socket.end(`HTTP/1.1 204 No Content\r\ncontent-length: ${2 * MiB}\r\n\r\n`)
    const error = await client()
      .download('/empty', 'the package', 100)
      .catch((caught: unknown) => caught)
    expect((error as Error).message).toBe(noAnswer('/empty', 'The answer is too large'))
  })

  it('leaves no connection open after 50 refused or broken answers of each kind', async () => {
    const kinds: Record<string, (res: ServerResponse) => void> = {
      // A declared length of 4 GiB, and no byte of the body.
      '/declared': (res) => {
        res.writeHead(200, { 'content-length': String(4096 * MiB) })
        res.flushHeaders()
      },
      // A body with no declared length that never ends.
      '/endless': (res) => {
        res.writeHead(500)
        const pump = () => {
          while (!res.destroyed && res.write(Buffer.alloc(16_384, 32)));
          if (!res.destroyed) res.once('drain', pump)
        }
        pump()
      },
      // A connection that breaks in the middle of the body.
      '/broken': (res) => {
        res.writeHead(200)
        res.write('x'.repeat(1000))
        setTimeout(() => res.socket?.destroy(), 5)
      },
    }
    custom = (req, res) => kinds[req.url ?? '']!(res)
    for (const path of Object.keys(kinds)) {
      for (let i = 0; i < 50; i++) await expect(client().download(path, 'the package', 100)).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await new Promise<number>((resolve) => server.getConnections((_e, n) => resolve(n)))).toBe(0)
    }
  })
})

describe('the expression summary of the node client', () => {
  it('asks for the summary and gives the checked fields of the first source', async () => {
    expect(await client().expression(ID)).toEqual(FIELDS)
    expect(asked).toEqual([`/api/v1/expressions/${encodeURIComponent(ID)}?summary=1`])
  })

  it('reads only the first source, never the fields at the top level', async () => {
    const first = { ...FIELDS, repo: 'first', release: 'stmt1:' + 'd'.repeat(64), indexedAt: 'x' }
    const second = { ...FIELDS, repo: 'second', indexedAt: 'y' }
    answer({ ...summary([first, second]), repo: 'top', release: 'stmt1:' + 'e'.repeat(64) })
    expect(await client().expression(ID)).toEqual({ ...FIELDS, repo: 'first', release: 'stmt1:' + 'd'.repeat(64) })
  })

  it('refuses a summary with no sources, even with the fields at the top level', async () => {
    for (const sources of [undefined, [], [null], 'dawn']) {
      answer({ ...summary(), sources })
      const error = await client()
        .expression(ID)
        .catch((caught: unknown) => caught)
      expect(String(error), JSON.stringify(sources)).toContain('in a form that this tool cannot read')
    }
  })

  it('refuses an answer that is not JSON', async () => {
    answer('<html>hello</html>')
    const error = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('in a form that this tool cannot read')
  })

  it('refuses an answer over 1 MiB', async () => {
    answer({ ...summary(), context: ['x'.repeat(MiB)] })
    const error = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('The answer is too large')
  })

  it('refuses a field value that is too long', async () => {
    answer(summary([{ ...FIELDS, project: 'p'.repeat(100_000) }]))
    const error = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('The field project')
  })
})

const RELEASE = 'stmt1:' + 'c'.repeat(64)
const record = () => ({
  name: 'dawn',
  repoFile: 'dawn.git',
  owner: 'keylog1:' + 'd'.repeat(64),
  branch: 'main',
  project: 'project1:dawn',
  releaseBranch: 'branch1:main',
  policy: { id: 'policy1:' + 'e'.repeat(64), owners: ['keylog1:' + 'd'.repeat(64)], threshold: 1 },
  gitUrl: `${address}/git/dawn.git`,
  mirrorUrl: `${address}/mirrors/dawn.git`,
})
const entry = (id: string) => ({
  id,
  manifest: 'sha256:' + 'b'.repeat(64),
  scapeUrl: '/api/v1/repos/dawn/scapes/x.scape',
  proofUrl: '/api/v1/repos/dawn/proofs/x.proof.json',
  trustUrl: '/api/v1/repos/dawn/trust/x.trust.json',
})

/** A node with the repository dawn. `single` answers for one release. */
const withRepo = (single: (res: ServerResponse) => void) => {
  custom = (req, res) => {
    if (req.url === '/api/v1/repos/dawn/meta') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end(JSON.stringify({ ...record(), latest: null, releaseCount: 0 }))
    }
    if (req.url?.startsWith('/api/v1/repos/dawn/releases/')) return single(res)
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found.' }))
  }
}

describe('the repository and one release, with the node client', () => {
  it('refuses an ID that is not the ID of a release, before any request', async () => {
    const error = await client()
      .release('dawn', 'stmt1:../../health')
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('is not the ID of a release')
    expect(asked).toEqual([])
  })

  it('reads a 404 as no repository and as no release, and asks nothing else', async () => {
    const node = client()
    expect(await node.repo('dawn')).toBeUndefined()
    expect(await node.release('dawn', RELEASE)).toBeUndefined()
    expect(asked).toEqual(['/api/v1/repos/dawn/meta', `/api/v1/repos/dawn/releases/${'c'.repeat(64)}`])
  })

  it('gives the error text of the node for another status', async () => {
    custom = (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Disk\u001b[2J full.' }))
    }
    const node = client()
    expect(String(await node.repo('dawn').catch((caught: unknown) => caught))).toContain(
      'The node does not show the repository dawn: Disk [2J full.',
    )
    expect(String(await node.release('dawn', RELEASE).catch((caught: unknown) => caught))).toContain(
      `The node does not show the release ${RELEASE} of dawn: Disk [2J full.`,
    )
  })

  it('gives the record of /meta with no list, and a 404 for one release as no release', async () => {
    withRepo((res) => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Release not found.' }))
    })
    const node = client()
    const repo = await node.repo('dawn')
    expect(repo).toEqual({
      owner: 'keylog1:' + 'd'.repeat(64),
      branch: 'main',
      project: 'project1:dawn',
      releaseBranch: 'branch1:main',
      policyId: 'policy1:' + 'e'.repeat(64),
      gitUrl: `${address}/git/dawn.git`,
      mirrorUrl: `${address}/mirrors/dawn.git`,
    })
    expect(await node.release('dawn', RELEASE)).toBeUndefined()
    expect(asked).toEqual(['/api/v1/repos/dawn/meta', `/api/v1/repos/dawn/releases/${'c'.repeat(64)}`])
  })

  it('gives one release, and refuses a release with another ID', async () => {
    let id = RELEASE
    withRepo((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...entry(id), sequence: 4, title: 'Dawn' }))
    })
    const node = client()
    expect(await node.release('dawn', RELEASE)).toEqual(entry(RELEASE))
    id = 'stmt1:' + 'f'.repeat(64)
    const error = await node.release('dawn', RELEASE).catch((caught: unknown) => caught)
    expect(String(error)).toContain(`The node sends another release than ${RELEASE}: ${id}.`)
    expect(asked.every((path) => path === `/api/v1/repos/dawn/releases/${'c'.repeat(64)}`)).toBe(true)
  })

  it('reads optional health capabilities and repo objectFormat, and refuses invalid values', async () => {
    answer({
      protocol: 'xpscapes-node@1',
      origin: address,
      maxPackageBytes: 1024,
      requireHardware: false,
      capabilities: ['repos-meta', 'git-sha256'],
    })
    expect(await client().health()).toEqual({
      origin: address,
      maxPackageBytes: 1024,
      requireHardware: false,
      capabilities: ['repos-meta', 'git-sha256'],
    })

    answer({
      protocol: 'xpscapes-node@1',
      origin: address,
      maxPackageBytes: 1024,
      requireHardware: false,
    })
    expect(await client().health()).toEqual({
      origin: address,
      maxPackageBytes: 1024,
      requireHardware: false,
    })

    for (const bad of ['git-sha256', [42], ['']]) {
      answer({
        protocol: 'xpscapes-node@1',
        origin: address,
        maxPackageBytes: 1024,
        requireHardware: false,
        capabilities: bad,
      })
      await expect(client().health()).rejects.toThrow('capabilities')
    }

    for (const format of ['sha1', 'sha256'] as const) {
      answer({ ...record(), objectFormat: format, latest: null, releaseCount: 0 })
      expect((await client().repo('dawn'))?.objectFormat).toBe(format)
    }

    for (const bad of ['md5', 'SHA256', '', null, 123]) {
      answer({ ...record(), objectFormat: bad, latest: null, releaseCount: 0 })
      await expect(client().repo('dawn')).rejects.toThrow('The field objectFormat is not sha1 or sha256.')
    }
  })
})

/** An owners answer of exactly `size` bytes: no changes, no logs, and padding in a field that the client skips. */
const ownersOfSize = (size: number, chunked: boolean) => {
  const head = '{"changes":[],"logs":[],"pad":"'
  const text = head + 'x'.repeat(size - head.length - 2) + '"}'
  expect(Buffer.byteLength(text)).toBe(size)
  custom = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (!chunked) return void res.end(text)
    // No Content-Length: the client counts the bytes as they come.
    for (let i = 0; i < text.length; i += 65_536) res.write(text.slice(i, i + 65_536))
    res.end()
  }
}

describe('the answer of GET /owners', () => {
  it('reads an answer of 2 MiB and refuses 2 MiB + 1 byte with a plain text', async () => {
    for (const chunked of [false, true]) {
      ownersOfSize(2 * MiB, chunked)
      expect(await client().owners('dawn', 'main')).toEqual({ changes: [], logs: [], logsLeftOut: [] })
      ownersOfSize(2 * MiB + 1, chunked)
      const error = await client()
        .owners('dawn', 'main')
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe(
        `The node at ${address} gives more than 2 MiB of changes of owners for the branch main of dawn. A trust ` +
          'file cannot hold them. Ask the operator of the node.',
      )
    }
  })

  it('gives the network text, not the text of a full trust file, for an error body over 1 MiB', async () => {
    custom = (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'x'.repeat(2 * MiB) }))
    }
    const error = await client()
      .owners('dawn', 'main')
      .catch((caught: unknown) => caught)
    expect((error as Error).message).toBe(
      `The node at ${address} gives no usable answer to GET /api/v1/repos/dawn/owners?branch=main: The answer is ` +
        'too large. Check the address and the network, then try again.',
    )
  })

  it('reads the list logsLeftOut of a node that left key logs out, and refuses a list in a bad form', async () => {
    const ids = ['1', '2', '3'].map((d) => 'keylog1:' + d.repeat(64))
    answer({ changes: [], logs: [], forked: [], logsLeftOut: ids })
    expect(await client().owners('dawn', 'main')).toEqual({ changes: [], logs: [], logsLeftOut: ids })
    const bad: [unknown, string][] = [
      [[ids[1], ids[0]], 'The list logsLeftOut is not sorted, or it holds an ID two times.'],
      [[ids[0], ids[0]], 'The list logsLeftOut is not sorted, or it holds an ID two times.'],
      [[ids[0], 'keylog1:junk\u001b[2J'], 'An item of the list logsLeftOut is not the ID of a key log.'],
      [[42], 'An item of the list logsLeftOut is not the ID of a key log.'],
      [
        Array.from({ length: 1041 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0')),
        'The field logsLeftOut is not a list of at most 1040 key log IDs.',
      ],
      ['keylog1:' + '1'.repeat(64), 'The field logsLeftOut is not a list of at most 1040 key log IDs.'],
    ]
    for (const [logsLeftOut, text] of bad) {
      answer({ changes: [], logs: [], logsLeftOut })
      const error = await client()
        .owners('dawn', 'main')
        .catch((caught: unknown) => caught)
      expect((error as Error).message).toBe(
        `The node gives the changes of owners in a form that this tool cannot read: ${text}`,
      )
    }
    // 1,040 items (65 x 16) is the limit.
    expect(MAX_LOGS_LEFT_OUT).toBe(1040)
    const full = Array.from({ length: 1040 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0'))
    answer({ changes: [], logs: [], logsLeftOut: full })
    expect((await client().owners('dawn', 'main'))!.logsLeftOut).toEqual(full)
  })
})
