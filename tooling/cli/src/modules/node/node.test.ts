import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import {
  DEFAULT_NODE_HOST,
  DEFAULT_NODE_PORT,
  validateNodeDataDir,
  validateNodeHost,
  validateNodePort,
  validateStatusUrl,
} from './_domain/options.ts'
import { findNodeServer } from './_services/launcher.ts'
import { exitCodeForStop, parseNodeStartArgs, startNodeCommand } from './node.ts'

let t: TestEnv
const servers: Server[] = []

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

beforeEach(() => {
  t = testEnv()
})

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  t.cleanup()
})

describe('xpscapes node help & subcommand dispatch', () => {
  it('prints node usage on --help and rejects unknown subcommands', async () => {
    expect(await start(['node', '--help'], t.env)).toBe(0)
    const help = t.takeOut()
    expect(help).toContain('xpscapes node <subcommand>')
    expect(help).toContain('start')
    expect(help).toContain('status')

    expect(await start(['node'], t.env)).toBe(2)
    expect(t.takeOut()).toContain('xpscapes node <subcommand>')

    expect(await start(['node', 'nope'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('no subcommand nope')
  })

  it('prints help for node start and node status', async () => {
    expect(await start(['node', 'start', '--help'], t.env)).toBe(0)
    const startHelp = t.takeOut()
    expect(startHelp).toContain('--host')
    expect(startHelp).toContain('--port')
    expect(startHelp).toContain('--data')
    expect(startHelp).toContain('127.0.0.1')

    expect(await start(['node', 'status', '--help'], t.env)).toBe(0)
    const statusHelp = t.takeOut()
    expect(statusHelp).toContain('--url')
    expect(statusHelp).toContain('https://ulysses.xpscapes.net')
    expect(statusHelp).toContain('https://odysseus.xpscapes.org')
  })
})

describe('xpscapes node start flag validation', () => {
  it('defaults strictly to loopback host 127.0.0.1, port 4192, and <home>/node-data', () => {
    const parsed = parseNodeStartArgs([], t.env)
    expect(parsed).toEqual({
      options: {
        host: DEFAULT_NODE_HOST,
        port: DEFAULT_NODE_PORT,
        dataDir: join(t.env.home, 'node-data'),
      },
      json: false,
    })
  })

  it('accepts valid port boundaries 0 and 65535 and valid loopback hosts', () => {
    expect(validateNodePort(undefined)).toBe(4192)
    expect(validateNodePort('0')).toBe(0)
    expect(validateNodePort('65535')).toBe(65535)
    expect(validateNodeHost('127.0.0.1')).toBe('127.0.0.1')
    expect(validateNodeHost('localhost')).toBe('localhost')
    expect(validateNodeHost('::1')).toBe('::1')
    expect(validateNodeDataDir('./my-node', t.dir, t.env.home)).toBe(join(t.dir, 'my-node'))
  })

  it('rejects out-of-range or non-numeric ports', async () => {
    for (const bad of ['-1', '65536', '99999', 'abc', '4192.5', '']) {
      expect(await start(['node', 'start', '--port', bad], t.env)).toBe(2)
      expect(t.takeErr()).toContain('--port')
    }
  })

  it('rejects unsafe host and data arguments', async () => {
    for (const badHost of ['', ' ', '127.0.0.1/evil', 'host name', '--injected', 'user@127.0.0.1']) {
      expect(await start(['node', 'start', '--host', badHost], t.env)).toBe(2)
      expect(t.takeErr().length).toBeGreaterThan(0)
    }

    expect(await start(['node', 'start', '--data', ''], t.env)).toBe(2)
    expect(t.takeErr()).toContain('--data')

    expect(await start(['node', 'start', '--data', 'bad\0path'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('--data')

    expect(await start(['node', 'start', 'extra-positional'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('xpscapes node start')
  })

  it('launches a local node process even when stdout splits mid-port across chunks, prints banner, and stops cleanly', async () => {
    const mockDir = join(t.dir, 'mock-node')
    mkdirSync(mockDir, { recursive: true })
    const mockServer = join(mockDir, 'server.ts')
    writeFileSync(
      mockServer,
      [
        'const host = process.env.XPS_NODE_HOST ?? "127.0.0.1"',
        'const port = process.env.XPS_NODE_PORT ?? "4192"',
        'process.stdout.write(`XP Scapes Node (xpscapes-node@1) listening on http://${host}:${port.slice(0, 2)}`)',
        'setTimeout(() => process.stdout.write(`${port.slice(2)} (origin: http://${host}:${port})\\n`), 30)',
        'const timer = setInterval(() => {}, 1000)',
        'process.once("SIGTERM", () => { clearInterval(timer); process.exit(0) })',
      ].join('\n'),
    )

    const dataDir = join(t.dir, 'local-data')
    const started = await startNodeCommand(['--port', '4198', '--data', dataDir], t.env, mockServer)
    expect(started).toBeDefined()
    try {
      expect(started!.url).toBe('http://127.0.0.1:4198')
      expect(started!.port).toBe(4198)
      expect(started!.healthUrl).toBe('http://127.0.0.1:4198/api/v1/health')
      expect(started!.dataDir).toBe(dataDir)
      const banner = t.takeOut()
      expect(banner).toContain('http://127.0.0.1:4198')
      expect(banner).toContain('http://127.0.0.1:4198/api/v1/health')
      expect(banner).toContain(dataDir)
    } finally {
      await started!.stop()
    }
  })

  it('requires a matching @xpscapes/node manifest in cwd and prefers moduleDir over cwd', () => {
    const untrusted = join(t.dir, 'untrusted')
    mkdirSync(join(untrusted, 'apps', 'node', 'src'), { recursive: true })
    writeFileSync(join(untrusted, 'apps', 'node', 'src', 'server.ts'), 'console.log("nope")\n')
    expect(findNodeServer(untrusted, untrusted)).toBeUndefined()

    writeFileSync(join(untrusted, 'apps', 'node', 'package.json'), JSON.stringify({ name: '@xpscapes/node' }))
    expect(findNodeServer(untrusted, untrusted)).toBe(join(untrusted, 'apps', 'node', 'src', 'server.ts'))

    const ownCheckout = join(t.dir, 'own')
    mkdirSync(join(ownCheckout, 'apps', 'node', 'src'), { recursive: true })
    writeFileSync(join(ownCheckout, 'apps', 'node', 'src', 'server.ts'), 'console.log("own")\n')
    writeFileSync(join(ownCheckout, 'apps', 'node', 'package.json'), JSON.stringify({ name: '@xpscapes/node' }))
    expect(findNodeServer(untrusted, ownCheckout)).toBe(join(ownCheckout, 'apps', 'node', 'src', 'server.ts'))
  })

  it('returns EXIT.failed on unexpected non-zero child exit and EXIT.ok on signal stop', () => {
    expect(exitCodeForStop({ signalled: true })).toBe(0)
    expect(exitCodeForStop({ signalled: false, code: 0 })).toBe(0)
    expect(exitCodeForStop({ signalled: false, code: 1 })).toBe(1)
    expect(exitCodeForStop({ signalled: false, code: null })).toBe(1)
  })
})

describe('xpscapes node status', () => {
  it('queries /api/v1/health, /api/v1/catalog, and /api/v1/venues and prints a plain-language summary', async () => {
    const mock = await startMockServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/v1/health') {
        res.end(
          JSON.stringify({
            ok: true,
            protocol: 'xpscapes-node@1',
            origin: 'http://127.0.0.1',
            nodeKey: 'nodekey1:' + 'a'.repeat(64),
            operator: 'keylog1:' + 'b'.repeat(64),
            capabilities: ['repos-meta', 'curated-venues', 'source-tree'],
            requireHardware: true,
            requireGrants: false,
          }),
        )
        return
      }
      if (req.url === '/api/v1/catalog') {
        res.end(
          JSON.stringify({
            protocol: 'xpscapes-node@1',
            identities: 4,
            expressions: 12,
            repos: [{ slug: 'first-light' }, { slug: 'horse-dream' }],
            releases: [{ id: 'rel-1' }, { id: 'rel-2' }, { id: 'rel-3' }],
          }),
        )
        return
      }
      if (req.url === '/api/v1/venues') {
        res.end(
          JSON.stringify({
            venues: [{ id: 'v1', venue: 'venue1:main', historyCount: 2 }],
            nextCursor: null,
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Not found' }))
    })

    const env = { ...t.env, fetch: globalThis.fetch }

    expect(await start(['node', 'status', '--url', mock.url], env)).toBe(0)
    const out = t.takeOut()
    expect(out).toContain('xpscapes-node@1')
    expect(out).toContain('2 repositories, 3 releases')
    expect(out).toContain('Curated Venues: 1 active')
    expect(out).toContain('4 identities, 12 shared expressions')
    expect(out).toContain('online')

    expect(await start(['node', 'status', '--url', mock.url, '--json'], env)).toBe(0)
    const json = JSON.parse(t.takeOut())
    expect(json).toMatchObject({
      url: mock.url,
      healthy: true,
      protocol: 'xpscapes-node@1',
      repoCount: 2,
      releaseCount: 3,
      venueCount: 1,
      identitiesCount: 4,
      expressionsCount: 12,
      capabilitiesCount: 3,
    })
  })

  it('rejects invalid node URLs strictly via @xpscapes/protocol/node/address', async () => {
    const invalidUrls = [
      'http://ulysses.xpscapes.net', // plain http on non-loopback
      'https://ulysses.xpscapes.net/api/v1/health', // path not allowed on origin
      'https://user:pass@ulysses.xpscapes.net', // credentials not allowed
      'https://ulysses.xpscapes.net?foo=bar', // query not allowed
      'not-a-url',
      'ftp://ulysses.xpscapes.net',
    ]
    for (const bad of invalidUrls) {
      expect(() => validateStatusUrl(bad)).toThrow()
      expect(await start(['node', 'status', '--url', bad], t.env)).toBe(2)
      expect(t.takeErr().length).toBeGreaterThan(0)
    }

    expect(validateStatusUrl('https://ulysses.xpscapes.net')).toBe('https://ulysses.xpscapes.net')
    expect(validateStatusUrl('https://odysseus.xpscapes.org/')).toBe('https://odysseus.xpscapes.org')
    expect(validateStatusUrl('http://127.0.0.1:4192')).toBe('http://127.0.0.1:4192')
  })

  it('reports a clean failure when the node returns an HTTP error or invalid JSON', async () => {
    const broken = await startMockServer((_req, res) => {
      res.statusCode = 503
      res.end('down')
    })
    const env = { ...t.env, fetch: globalThis.fetch }

    expect(await start(['node', 'status', '--url', broken.url], env)).toBe(1)
    expect(t.takeErr()).toContain('HTTP 503')
  })
})
