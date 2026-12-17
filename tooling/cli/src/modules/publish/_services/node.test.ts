import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nodeClient } from './node.ts'

/** A server on 127.0.0.1 that sends a body in chunks with no Content-Length. */
let server: Server
let address: string
let asked: string[]
/** An answer that a test sets for the next requests. It comes before the fixed answers. */
let custom: ((req: IncomingMessage, res: ServerResponse) => void) | undefined

const MiB = 1024 * 1024
const ID = 'closure1:' + 'a'.repeat(64)
const FIELDS = {
  entry: 'control/glow',
  manifest: 'sha256:' + 'b'.repeat(64),
  release: 'stmt1:' + 'c'.repeat(64),
  sequence: 3,
  repo: 'dawn',
  project: 'project1:dawn',
  branch: 'branch1:main',
}

/**
 * Sends `head`, then `size` bytes of `fill`, then `tail`, with no Content-Length. It stops when the client
 * closes the connection. `sent` tells how many bytes went out.
 */
function stream(head: string, size: number, fill: number, tail: string) {
  const state = { sent: 0 }
  custom = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write(head)
    const chunk = Buffer.alloc(MiB, fill)
    let left = size
    const pump = () => {
      while (left > 0 && !res.destroyed) {
        const part = left >= MiB ? chunk : chunk.subarray(0, left)
        left -= part.byteLength
        state.sent += part.byteLength
        if (!res.write(part)) return void res.once('drain', pump)
      }
      if (!res.destroyed) res.end(tail)
    }
    res.on('close', () => (left = 0))
    pump()
  }
  return state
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
      res.end(
        JSON.stringify({
          id: 'closure1:' + 'a'.repeat(64),
          entry: 'control/glow',
          language: 1,
          manifest: 'sha256:' + 'b'.repeat(64),
          release: 'stmt1:' + 'c'.repeat(64),
          sequence: 3,
          repo: 'dawn',
          project: 'project1:dawn',
          branch: 'branch1:main',
          files: { 'content/control/glow.pal': 'KHN3ZWxsKQo=' },
        }),
      )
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

describe('the expression record of the node client', () => {
  it('gives only the checked fields, never the files', async () => {
    const id = 'closure1:' + 'a'.repeat(64)
    expect(await client().expression(id)).toEqual({
      entry: 'control/glow',
      manifest: 'sha256:' + 'b'.repeat(64),
      repo: 'dawn',
      release: 'stmt1:' + 'c'.repeat(64),
      sequence: 3,
      project: 'project1:dawn',
      branch: 'branch1:main',
    })
    expect(asked).toEqual([`/api/v1/expressions/${encodeURIComponent(id)}`])
  })

  it('stops reading when it has the fields, before the files of a large record', async () => {
    // The node writes the files last. Here they are 300 MiB of base64.
    const head = JSON.stringify({ id: ID, ...FIELDS, files: { 'content/a.wav': '' } }).slice(0, -3)
    const sent = stream(head, 300 * MiB, 0x41, '"}}')
    expect(await client().expression(ID)).toEqual(FIELDS)
    expect(sent.sent).toBeLessThan(64 * MiB)
  })

  it('skips a large field before the fields and keeps none of it', async () => {
    // Text, nested values, escaped quotes and brackets in a field that the tool does not use.
    const before = '{"files":{"a":["x\\"}]",{"b":[1,2,{"c":null}]},true,-1.5e3],"big":"'
    const after = `"},"id":"${ID}",` + JSON.stringify(FIELDS).slice(1)
    stream(before, 8 * MiB, 0x41, after)
    expect(await client().expression(ID)).toEqual(FIELDS)
  })

  it('refuses an answer that is not JSON at its first bytes, and reads no more', async () => {
    const sent = stream('', 300 * MiB, 0, '')
    const error = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('in a form that this tool cannot read')
    expect(sent.sent).toBeLessThan(64 * MiB)
  })

  it('refuses a Content-Length over the limit before it reads the record', async () => {
    custom = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(2 ** 31) })
      res.flushHeaders()
    }
    const error = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(error)).toContain('The answer is too large')
  })

  it('refuses a field that is there twice, and a field value that is too long', async () => {
    stream(`{"entry":"control/glow",` + JSON.stringify(FIELDS).slice(1), 0, 0, '')
    const twice = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(twice)).toContain('in a form that this tool cannot read')
    stream(JSON.stringify({ ...FIELDS, project: 'p'.repeat(100_000) }), 0, 0, '')
    const long = await client()
      .expression(ID)
      .catch((caught: unknown) => caught)
    expect(String(long)).toContain('The field project')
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

/** A node with /meta and the route for one release. `single` answers for one release. */
const modern = (single: (res: ServerResponse) => void) => {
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

  it('asks an older node the old routes after a 404', async () => {
    const node = client()
    expect(await node.repo('dawn')).toBeUndefined()
    expect(asked).toEqual(['/api/v1/repos/dawn/meta', '/api/v1/repos/dawn'])
    asked.length = 0
    const error = await node.release('dawn', RELEASE).catch((caught: unknown) => caught)
    expect(String(error)).toContain('The node does not list the releases of dawn: Not [2J found.')
    expect(asked).toEqual([`/api/v1/repos/dawn/releases/${'c'.repeat(64)}`, '/api/v1/repos/dawn/releases'])
  })

  it('gives the record of /meta with no list, and a 404 for one release as no release', async () => {
    modern((res) => {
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
    modern((res) => {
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
})
