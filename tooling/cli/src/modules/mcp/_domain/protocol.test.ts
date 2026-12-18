import { describe, expect, it } from 'vitest'
import { LEGACY, MODERN, VERSIONS, answer, session, toolResult, type Server } from './protocol.ts'

const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
}
const INFO = { name: 'xpscapes', version: '9.9.9' }
const TOOL = { name: 'echo', description: 'Echo.', inputSchema: { type: 'object' } }

function server(invoke: Server['invoke'] = (_name, args) => toolResult(JSON.stringify(args))): Server {
  return { info: INFO, instructions: 'Three sentences.', tools: [TOOL], invoke }
}

const request = (id: unknown, method: string, params?: unknown) => ({ jsonrpc: '2.0', id, method, params })
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value))

describe('the 2026-07-28 mode', () => {
  it('answers each request that carries the version, with no handshake', () => {
    const s = session(server())
    expect(s.respond(request(1, 'server/discover', { _meta: META }))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resultType: 'complete',
        supportedVersions: VERSIONS,
        capabilities: { tools: {} },
        instructions: 'Three sentences.',
        _meta: { 'io.modelcontextprotocol/serverInfo': INFO },
        ttlMs: 60000,
        cacheScope: 'private',
      },
    })
    expect(s.respond(request('a', 'tools/list', { _meta: META }))).toEqual({
      jsonrpc: '2.0',
      id: 'a',
      result: { resultType: 'complete', tools: [TOOL], ttlMs: 60000, cacheScope: 'private' },
    })
    expect(s.respond(request(2, 'ping', { _meta: META }))).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { resultType: 'complete' },
    })
    expect(s.respond(request(3, 'tools/call', { _meta: META, name: 'echo', arguments: { a: 1 } }))).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: { resultType: 'complete', content: [{ type: 'text', text: '{"a":1}' }], isError: false },
    })
    expect(s.client()).toBeUndefined()
  })

  it('refuses another version with the list of versions', () => {
    const s = session(server())
    const meta = { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-06-18' }
    expect(s.respond(request(1, 'tools/list', { _meta: meta }))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: [MODERN, ...LEGACY], requested: '2025-06-18' },
      },
    })
  })

  it('refuses metadata that is not complete', () => {
    const s = session(server())
    const error = (params: unknown) => (s.respond(request(1, 'ping', params)) as { error: unknown }).error
    expect(error({ _meta: [] })).toEqual({ code: -32602, message: 'Invalid metadata' })
    expect(error({ _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } })).toEqual({
      code: -32602,
      message: 'Invalid MCP metadata',
    })
    expect(error({ _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': 20260728 } })).toEqual({
      code: -32602,
      message: 'Invalid MCP metadata',
    })
  })

  it('has no initialize method and refuses a cursor', () => {
    const s = session(server())
    expect(s.respond(request(1, 'initialize', { _meta: META }))).toMatchObject({ error: { code: -32601 } })
    expect(s.respond(request(2, 'tools/list', { _meta: META, cursor: 'x' }))).toMatchObject({
      error: { code: -32602, message: 'Invalid cursor' },
    })
  })
})

describe('the older mode', () => {
  const init = {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'Claude Code', version: '1.0' },
  }

  it('needs the handshake before a tool and keeps the name of the client', () => {
    const s = session(server())
    expect(s.respond(request(1, 'tools/list'))).toMatchObject({
      error: { code: -32602, message: 'Initialize first or supply MCP request metadata' },
    })
    expect(s.respond(request(2, 'ping'))).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
    expect(s.respond(request(3, 'initialize', init))).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: INFO,
        instructions: 'Three sentences.',
      },
    })
    expect(s.client()).toBe('Claude Code')
    // Before the notification the client is not ready.
    expect(s.respond(request(4, 'tools/list'))).toMatchObject({ error: { code: -32602 } })
    expect(s.respond({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()
    expect(s.respond(request(5, 'tools/list'))).toEqual({ jsonrpc: '2.0', id: 5, result: { tools: [TOOL] } })
    expect(s.respond(request(6, 'initialize', init))).toMatchObject({
      error: { code: -32602, message: 'Already initialized' },
    })
    // server/discover belongs to the newer mode only.
    expect(s.respond(request(7, 'server/discover'))).toMatchObject({ error: { code: -32602 } })
    // Client capabilities in the metadata with no version are a mix of the two modes.
    expect(
      s.respond(request(8, 'tools/list', { _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } })),
    ).toMatchObject({ error: { code: -32602 } })
    expect(s.respond(request(9, 'nothing/here'))).toMatchObject({
      error: { code: -32601, message: 'Method not found' },
    })
  })

  it('answers an unknown version with the newest older version', () => {
    const s = session(server())
    const reply = s.respond(request(1, 'initialize', { ...init, protocolVersion: '1999-01-01' }))
    expect(reply).toMatchObject({ result: { protocolVersion: LEGACY[0] } })
  })

  it('refuses a handshake with missing fields and stays new', () => {
    const s = session(server())
    for (const params of [
      { ...init, protocolVersion: 1 },
      { ...init, capabilities: null },
      { ...init, clientInfo: 'Claude' },
      { ...init, clientInfo: { name: 'Claude' } },
    ])
      expect(s.respond(request(1, 'initialize', params))).toMatchObject({
        error: { code: -32602, message: 'Expected protocolVersion, capabilities and clientInfo' },
      })
    expect(s.client()).toBeUndefined()
    expect(s.respond(request(2, 'initialize', init))).toMatchObject({ result: {} })
  })

  it('ignores the initialized notification before the handshake', () => {
    const s = session(server())
    expect(s.respond({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()
    expect(s.respond(request(1, 'tools/list'))).toMatchObject({ error: { code: -32602 } })
  })
})

describe('JSON-RPC checks', () => {
  it('refuses a message that is not a request', () => {
    const s = session(server())
    for (const message of [null, [], 'x', { id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 7 }])
      expect(s.respond(message)).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid request' },
      })
    for (const id of [null, 1.5, true, {}])
      expect(s.respond(request(id, 'ping'))).toMatchObject({
        id: null,
        error: { code: -32600, message: 'Invalid request ID' },
      })
    expect(s.respond(request(1, 'ping', []))).toMatchObject({
      id: 1,
      error: { code: -32602, message: 'Invalid params' },
    })
    expect(s.respond(request(1, 'ping', null))).toMatchObject({ error: { message: 'Invalid params' } })
  })

  it('checks the tool and its arguments object', () => {
    const s = session(server())
    expect(s.respond(request(1, 'tools/call', { _meta: META, name: 'other' }))).toMatchObject({
      error: { code: -32602, message: 'Unknown tool' },
    })
    expect(s.respond(request(2, 'tools/call', { _meta: META, name: 'echo', arguments: [] }))).toMatchObject({
      error: { code: -32602, message: 'Expected a tool arguments object' },
    })
    expect(s.respond(request(3, 'tools/call', { _meta: META, name: 'echo' }))).toMatchObject({
      result: { content: [{ text: '{}' }] },
    })
  })

  it('gives -32603 when a tool throws', () => {
    const s = session(
      server(() => {
        throw Error('disk')
      }),
    )
    expect(s.respond(request(1, 'tools/call', { _meta: META, name: 'echo' }))).toMatchObject({
      id: 1,
      error: { code: -32603 },
    })
  })

  it('reads one line: a parse error, a long line, bytes that are not UTF-8', () => {
    const s = session(server())
    expect(answer(s, null)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Message exceeds 1 MiB' },
    })
    expect(answer(s, bytes('{nope'))).toMatchObject({ error: { code: -32700, message: 'Parse error' } })
    expect(answer(s, new Uint8Array([0x7b, 0xff, 0x7d]))).toMatchObject({ error: { code: -32700 } })
    expect(answer(s, bytes(request(1, 'ping')))).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
  })
})
