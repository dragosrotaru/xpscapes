import { once } from 'node:events'
import { closeSync, ftruncateSync, lstatSync, openSync, writeSync } from 'node:fs'
import { callTool, tools, validate } from '../src/modules/author/_domain/tools.ts'

const serverInfo = { name: 'xp-scapes', version: '1.0.0' }
const capabilities = { tools: {} }
const mirageInstructions =
  'These tools edit Mirage, the XP Scapes homepage example. This process holds one Mirage draft. Start with scape_create. Share scape_link only with permission.'
const modern = '2026-07-28'
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const protocol = 'io.modelcontextprotocol/protocolVersion'
const clientCapabilities = 'io.modelcontextprotocol/clientCapabilities'
const mirageTools = [
  ...tools,
  {
    name: 'scape_link',
    description:
      'Return a local preview link for Mirage. The link contains the full story. Open it on the machine running the site on port 3492.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const [option, path] = process.argv.slice(2)
const output = option === '--output' ? path : undefined
let selected
if (option !== undefined) {
  if (
    process.argv.length !== 4 ||
    !((option === '--output' && path.endsWith('.json')) || (option === '--package' && path.endsWith('.scape')))
  ) {
    process.stderr.write('Usage: node apps/site/tools/mcp.mjs [--output new-story.json | --package local.scape]\n')
    process.exit(1)
  }
  if (output && lstatSync(output, { throwIfNoEntry: false })) {
    process.stderr.write('Choose a new output file. The selected path already exists.\n')
    process.exit(1)
  }
  if (option === '--package') {
    try {
      const { packageTools } = await import('./package-tools.mjs')
      selected = await packageTools(path)
    } catch {
      process.stderr.write('Could not open that package. Choose a regular, valid .scape file up to 256 MiB.\n')
      process.exit(1)
    }
  }
}

const instructions = selected?.instructions ?? mirageInstructions
const catalog = selected?.catalog ?? mirageTools
let draft = null
let descriptor
let phase = 'new'

function save(story) {
  if (output) {
    // Open once with exclusive creation. Never follow a replacement path on later edits.
    descriptor ??= openSync(output, 'wx', 0o600)
    const bytes = Buffer.from(JSON.stringify(story, null, 2) + '\n')
    let offset = 0
    while (offset < bytes.length) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset, offset)
      if (!written) throw Error('Incomplete write.')
      offset += written
    }
    ftruncateSync(descriptor, bytes.length)
  }
  draft = story
}

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const failure = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, data } })
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], isError })

function invoke(name, args) {
  if (selected) {
    try {
      return text(JSON.stringify(selected.invoke(name, args)))
    } catch (error) {
      return text(error.message, true)
    }
  }
  if (!draft && name !== 'scape_create') return text('Start a story with scape_create.', true)
  if (name === 'scape_link') {
    if (Object.keys(args).length) return text('scape_link takes no arguments.', true)
    return text('http://127.0.0.1:3492/#story=' + encodeURIComponent(JSON.stringify(draft)))
  }
  let next
  try {
    next = name === 'scape_create' ? validate(args) : callTool(draft, name, args)
  } catch (error) {
    return text(error.message, true)
  }
  if (name !== 'scape_read') save(next)
  return text(JSON.stringify(next))
}

function respond(request) {
  if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string')
    return failure(null, -32600, 'Invalid request')
  const { id, method, params = {} } = request
  if (id === undefined) {
    if (method === 'notifications/initialized' && phase === 'starting' && object(params)) phase = 'ready'
    return
  }
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return failure(null, -32600, 'Invalid request ID')
  const invalid = (reason) => failure(id, -32602, reason)
  if (!object(params)) return invalid('Invalid params')

  // MCP 2026-07-28 carries the version on each request. Older clients use a handshake.
  const { _meta: meta } = params
  if (meta !== undefined && !object(meta)) return invalid('Invalid metadata')
  const version = meta?.[protocol]
  const current = version !== undefined
  const result = (value) => ({ jsonrpc: '2.0', id, result: current ? { resultType: 'complete', ...value } : value })
  if (current) {
    if (typeof version !== 'string' || !object(meta[clientCapabilities])) return invalid('Invalid MCP metadata')
    if (version !== modern)
      return failure(id, -32022, 'Unsupported protocol version', { supported: [modern, ...legacy], requested: version })
  } else if (method === 'initialize') {
    if (phase !== 'new') return invalid('Already initialized')
    const { protocolVersion, clientInfo } = params
    if (
      typeof protocolVersion !== 'string' ||
      !object(params.capabilities) ||
      typeof clientInfo?.name !== 'string' ||
      typeof clientInfo?.version !== 'string'
    )
      return invalid('Expected protocolVersion, capabilities and clientInfo')
    phase = 'starting'
    return result({
      protocolVersion: legacy.includes(protocolVersion) ? protocolVersion : legacy[0],
      capabilities,
      serverInfo,
      instructions,
    })
  } else if (
    method !== 'ping' &&
    (phase !== 'ready' || method === 'server/discover' || meta?.[clientCapabilities] !== undefined)
  ) {
    return invalid('Initialize first or supply MCP request metadata')
  }

  const cache = current ? { ttlMs: 60000, cacheScope: 'private' } : {}
  switch (method) {
    case 'server/discover':
      return result({
        supportedVersions: [modern, ...legacy],
        capabilities,
        instructions,
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
        ...cache,
      })
    case 'ping':
      return result({})
    case 'tools/list':
      if (params.cursor !== undefined) return invalid('Invalid cursor')
      return result({ tools: catalog, ...cache })
    case 'tools/call': {
      const { name, arguments: args = {} } = params
      if (!catalog.some((t) => t.name === name)) return invalid('Unknown tool')
      if (!object(args)) return invalid('Expected a tool arguments object')
      try {
        return result(invoke(name, args))
      } catch {
        return failure(id, -32603, 'Could not save the story. Check the output file.')
      }
    }
    default:
      return failure(id, -32601, 'Method not found')
  }
}

// Buffer at most one 64 KiB message. Discard the rest of an oversized line through its newline.
async function* lines() {
  const buffer = Buffer.alloc(64 * 1024)
  let length = 0
  for await (const chunk of process.stdin) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const stop = end === -1 ? chunk.length : end
      if (length + stop - start <= buffer.length) chunk.copy(buffer, length, start, stop)
      length += stop - start
      if (end === -1) break
      yield length > buffer.length ? null : buffer.subarray(0, length)
      length = 0
      start = end + 1
    }
  }
  if (length) yield length > buffer.length ? null : buffer.subarray(0, length)
}

const decoder = new TextDecoder('utf-8', { fatal: true })
try {
  for await (const bytes of lines()) {
    let reply
    if (!bytes) reply = failure(null, -32700, 'Message exceeds 64 KiB')
    else {
      let request
      try {
        request = JSON.parse(decoder.decode(bytes))
      } catch {
        reply = failure(null, -32700, 'Parse error')
      }
      if (!reply) reply = respond(request)
    }
    if (reply && !process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain')
  }
} finally {
  if (descriptor !== undefined) closeSync(descriptor)
}
