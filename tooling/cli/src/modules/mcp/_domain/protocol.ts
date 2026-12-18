/**
 * JSON-RPC and MCP answers for one stdio connection. It follows the checks of apps/site/tools/mcp.mjs in the same
 * order: the 2026-07-28 mode with the version in the metadata of each request, and the older mode with an
 * `initialize` handshake.
 */

export const MODERN = '2026-07-28'
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
export const VERSIONS: readonly string[] = [MODERN, ...LEGACY]
const PROTOCOL = 'io.modelcontextprotocol/protocolVersion'
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
const CAPABILITIES = { tools: {} }

/** The longest line that the server reads: 1 MiB. A text of 64 KiB can grow six times in JSON escapes. */
export const MAX_MESSAGE = 1024 * 1024

export type Id = string | number | null
export type Reply =
  | { jsonrpc: '2.0'; id: Id; result: Record<string, unknown> }
  | { jsonrpc: '2.0'; id: Id; error: { code: number; message: string; data?: unknown } }
export type ToolResult = { content: { type: 'text'; text: string }[]; isError: boolean }
export type Tool = { name: string; description: string; inputSchema: Record<string, unknown> }
export type Server = {
  info: { name: string; version: string }
  instructions: string
  tools: readonly Tool[]
  /** Runs one tool. A throw becomes the error -32603. */
  invoke: (name: string, args: Record<string, unknown>) => ToolResult
}

type Json = Record<string, unknown>

const object = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)

export function failure(id: Id, code: number, message: string, data?: unknown): Reply {
  return { jsonrpc: '2.0', id, error: { code, message, data } }
}

export function toolResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], isError }
}

export type Session = {
  /** The answer to one message, or nothing for a notification. */
  respond: (request: unknown) => Reply | undefined
  /** The `clientInfo.name` of a successful `initialize`. */
  client: () => string | undefined
}

/** The state of one connection. Only the older mode has state: the phase of the handshake. */
export function session(server: Server): Session {
  let phase: 'new' | 'starting' | 'ready' = 'new'
  let client: string | undefined

  function respond(request: unknown): Reply | undefined {
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string')
      return failure(null, -32600, 'Invalid request')
    const { id, method } = request
    const params = request.params === undefined ? {} : request.params
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'starting' && object(params)) phase = 'ready'
      return undefined
    }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return failure(null, -32600, 'Invalid request ID')
    const key = id as string | number
    const invalid = (reason: string) => failure(key, -32602, reason)
    if (!object(params)) return invalid('Invalid params')

    // MCP 2026-07-28 carries the version on each request. Older clients use a handshake.
    const meta = params['_meta']
    if (meta !== undefined && !object(meta)) return invalid('Invalid metadata')
    const version = meta?.[PROTOCOL]
    const current = version !== undefined
    const result = (value: Json): Reply => ({
      jsonrpc: '2.0',
      id: key,
      result: current ? { resultType: 'complete', ...value } : value,
    })
    if (current) {
      if (typeof version !== 'string' || !object(meta?.[CLIENT_CAPABILITIES])) return invalid('Invalid MCP metadata')
      if (version !== MODERN)
        return failure(key, -32022, 'Unsupported protocol version', { supported: VERSIONS, requested: version })
    } else if (method === 'initialize') {
      if (phase !== 'new') return invalid('Already initialized')
      const { protocolVersion, clientInfo } = params
      const info = object(clientInfo) ? clientInfo : undefined
      if (
        typeof protocolVersion !== 'string' ||
        !object(params.capabilities) ||
        typeof info?.name !== 'string' ||
        typeof info?.version !== 'string'
      )
        return invalid('Expected protocolVersion, capabilities and clientInfo')
      phase = 'starting'
      client = info.name
      return result({
        protocolVersion: (LEGACY as readonly string[]).includes(protocolVersion) ? protocolVersion : LEGACY[0],
        capabilities: CAPABILITIES,
        serverInfo: server.info,
        instructions: server.instructions,
      })
    } else if (
      method !== 'ping' &&
      (phase !== 'ready' || method === 'server/discover' || meta?.[CLIENT_CAPABILITIES] !== undefined)
    ) {
      return invalid('Initialize first or supply MCP request metadata')
    }

    const cache = current ? { ttlMs: 60000, cacheScope: 'private' } : {}
    switch (method) {
      case 'server/discover':
        return result({
          supportedVersions: VERSIONS,
          capabilities: CAPABILITIES,
          instructions: server.instructions,
          _meta: { 'io.modelcontextprotocol/serverInfo': server.info },
          ...cache,
        })
      case 'ping':
        return result({})
      case 'tools/list':
        if (params.cursor !== undefined) return invalid('Invalid cursor')
        return result({ tools: server.tools, ...cache })
      case 'tools/call': {
        const { name } = params
        const args = params.arguments === undefined ? {} : params.arguments
        if (!server.tools.some((tool) => tool.name === name)) return invalid('Unknown tool')
        if (!object(args)) return invalid('Expected a tool arguments object')
        try {
          return result(server.invoke(name as string, args))
        } catch {
          return failure(key, -32603, 'Could not change the Scape. Check the folder.')
        }
      }
      default:
        return failure(key, -32601, 'Method not found')
    }
  }

  return { respond, client: () => client }
}

const decoder = new TextDecoder('utf-8', { fatal: true })

/** The answer to one line. `bytes` is null for a line that was longer than `MAX_MESSAGE`. */
export function answer(current: Session, bytes: Uint8Array | null): Reply | undefined {
  if (!bytes) return failure(null, -32700, 'Message exceeds 1 MiB')
  let request: unknown
  try {
    request = JSON.parse(decoder.decode(bytes))
  } catch {
    return failure(null, -32700, 'Parse error')
  }
  return current.respond(request)
}
