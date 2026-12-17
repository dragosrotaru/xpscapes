import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  createReadStream,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { dirname, extname, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream'
import {
  CONTENT,
  EXTENSION,
  FILE_TYPES,
  NAME,
  readContent,
  contentPath,
  readScape,
} from '@xpscapes/scape-core/scape/content'
import type { Plugin, PreviewServer, UserConfig, ViteDevServer } from 'vite'
import type { Media } from '@xpscapes/scape-core/scape/media'
import type { Change, Snapshot } from '@xpscapes/scape-core/scape/source'
import { remoteAddresses } from './src/modules/studio/live/address.ts'

// Each browser follows the tracked files in this checkout. The URL stays stable for remote players.
const HERE = import.meta.dirname
const MAX_BYTES = 64 * 1024
const RESCAN_AFTER_MS = 25
const PING_EVERY_MS = 20_000
// The page sends the key in this header. A header never shows in an address, a history entry or a log line.
const KEY_HEADER = 'x-scape-key'
const NO_KEY = 'key needed'
// The label keeps the read token for this use only: a token for another purpose never equals it.
const READ_LABEL = 'xpscapes-live-read'
// Vite loads the config file again when it restarts. The key stays the same, so that open pages keep working.
const KEY_SLOT = Symbol.for('xpscapes.live.key')
// A key that a caller gives must be as hard to guess as 96 random bits.
const STRONG_KEY = /^[A-Za-z0-9_-]{16,}$/

/** One new key for a run. It stays in memory: no file, no log. */
function newKey(): string {
  return randomBytes(24).toString('base64url')
}

/**
 * The read token of a key. An event stream and a media element cannot send a header, so their address holds this
 * token. The token opens only reads of the event stream and of the media files.
 */
export function readToken(key: string): string {
  return createHash('sha256')
    .update(Buffer.from(READ_LABEL + '\0' + key, 'utf8'))
    .digest('base64url')
}

/** A server that listens for the network is open by the choice of the person. It has no key. */
function forNetwork(host: string | boolean | undefined): boolean {
  return host === true || host === '0.0.0.0' || host === '::'
}

/** Compares in constant time. A value of another length is refused before a comparison of content. */
function sameSecret(given: string | string[] | null | undefined, expected: Buffer): boolean {
  if (typeof given !== 'string') return false
  const bytes = Buffer.from(given, 'utf8')
  return bytes.length === expected.length && timingSafeEqual(bytes, expected)
}

function readAll(contentDir?: string, token?: string) {
  const root = contentDir ?? CONTENT
  const content = contentDir ? readContent(contentDir) : readContent()
  const texts = new Map(Object.entries(content.texts).map(([name, text]) => [name, text.trim()]))
  const media = new Map<string, Media>()
  for (const name of content.assets) {
    const path = content.files.get(name)!
    const file = relative(root, path).split(sep).join('/')
    // A media element cannot send the key. The read token in its address lets it read this file.
    const url = `/live/file/${file}?v=${Math.round(statSync(path).mtimeMs)}` + (token ? '&t=' + token : '')
    media.set(name, { ...content.media.get(name)!, url })
  }
  return { texts, media }
}

function body(request: IncomingMessage, limit = MAX_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      text += chunk
      if (text.length > limit) reject(new Error('too large'))
    })
    request.on('end', () => resolve(text))
    request.on('error', reject)
  })
}

// Check the listening address and port independently of Vite's middleware order.
export function localRequest(request: IncomingMessage, host: string | boolean | undefined): boolean {
  const { headers, socket } = request
  const secure = 'encrypted' in socket && socket.encrypted
  const port = socket.localPort
  const local = socket.localAddress?.replace(/^::ffff:/, '')
  if (!port || !local || !headers.host) return false
  const suffix = port === (secure ? 443 : 80) ? '' : ':' + port
  const names = ['localhost', local.includes(':') ? '[' + local + ']' : local]
  if (typeof host === 'string' && !['::', '0.0.0.0'].includes(host)) names.push(host)
  const authority = headers.host.toLowerCase()
  if (!names.some((name) => name.toLowerCase() + suffix === authority)) return false
  const site = headers['sec-fetch-site']
  if (site && site !== 'same-origin' && site !== 'none') return false
  // Browsers can omit Origin on a same-origin GET. Local workspace checks do too.
  if (headers.origin === undefined) return request.method === 'GET'
  return headers.origin === (secure ? 'https://' : 'http://') + authority
}

/** What `attach` needs of a server: a way to mount one handler. Vite gives it, and so does a plain HTTP server. */
export type Middlewares = {
  use(route: string, handler: (request: IncomingMessage, response: ServerResponse, next: () => void) => void): unknown
}

/**
 * Mounts /live. In the local mode each route needs the key, except the workspace probe. A program on this computer
 * that is not a browser can set the Host and Origin headers freely; the key stops it.
 */
export function attach(
  middlewares: Middlewares,
  host: string | boolean | undefined,
  folder?: string,
  options?: { key?: string },
): () => void {
  const contentDir = folder ? join(folder, 'content') : undefined
  const root = contentDir ?? CONTENT
  const workspaceRoot = folder ?? HERE
  const manifest = folder ? readScape(folder) : readScape()
  const network = forNetwork(host)
  const liveKey = network ? undefined : (options?.key ?? newKey())
  // An empty key lets an empty header in, and each program can compute its read token. The page sends only base64url.
  if (liveKey !== undefined && !STRONG_KEY.test(liveKey))
    throw new Error('The key of the live server must have 16 or more base64url characters.')
  const keyBytes = liveKey === undefined ? undefined : Buffer.from(liveKey, 'utf8')
  const token = liveKey === undefined ? undefined : readToken(liveKey)
  const tokenBytes = token === undefined ? undefined : Buffer.from(token, 'utf8')
  const readAllNow = () => readAll(contentDir, token)
  let known = readAllNow()
  const listeners = new Set<ServerResponse>()
  const session = new Map<string, string>()

  const tell = (change: Change): void => {
    if (change.text !== undefined) session.delete(change.name)
    for (const listener of listeners) listener.write(`data: ${JSON.stringify(change)}\n\n`)
  }

  /** Reads the folder again and tells the browser each difference. `from` is the window that made it. */
  const rescan = (from: string | null = null): void => {
    let now
    try {
      now = readAllNow()
    } catch (error) {
      // Keep the last snapshot while a file is moving or two files share a name.
      process.stderr.write(String(error) + '\n')
      return
    }
    for (const [name, text] of now.texts) if (known.texts.get(name) !== text) tell({ name, text, from })
    for (const name of known.texts.keys()) if (!now.texts.has(name)) tell({ name, text: null, from })
    for (const [name, media] of now.media) if (known.media.get(name)?.url !== media.url) tell({ name, media, from })
    for (const name of known.media.keys()) if (!now.media.has(name)) tell({ name, media: null, from })
    known = now
  }

  let timer: NodeJS.Timeout | undefined
  // `unref`: the watcher must not keep a build or a test run alive.
  const watcher = watch(root, { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(rescan, RESCAN_AFTER_MS)
  })
  watcher.unref()
  const ping = setInterval(() => {
    for (const listener of listeners) listener.write(': ping\n\n')
  }, PING_EVERY_MS).unref()

  middlewares.use('/live', (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const send = (status: number, text = ''): void => {
      response.statusCode = status
      response.end(text)
    }

    if (url.pathname.startsWith('/file/')) {
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Content-Security-Policy', 'sandbox')
    }
    if (!localRequest(request, host)) return send(403, 'forbidden')
    if (keyBytes && tokenBytes && !(request.method === 'GET' && url.pathname === '/workspace')) {
      // The key comes only from the header. The read token opens only the event stream and the media files.
      const reading = request.method === 'GET' && (url.pathname === '/events' || url.pathname.startsWith('/file/'))
      const allowed =
        sameSecret(request.headers[KEY_HEADER], keyBytes) ||
        (reading && sameSecret(url.searchParams.get('t'), tokenBytes))
      if (!allowed) return send(401, NO_KEY)
    }
    const addresses = () => (network ? remoteAddresses(networkInterfaces(), request.socket.localPort ?? 0) : [])
    const snapshot = (): Snapshot => ({
      ...manifest,
      texts: Object.fromEntries(known.texts),
      media: Object.fromEntries(known.media),
      addresses: addresses(),
      session: Object.fromEntries(session),
    })
    if (request.method === 'GET' && url.pathname === '/all') {
      response.setHeader('Content-Type', 'application/json')
      return send(200, JSON.stringify(snapshot()))
    }
    if (request.method === 'GET' && url.pathname === '/workspace') {
      return send(200, createHash('sha256').update(realpathSync(workspaceRoot)).digest('hex'))
    }
    if (request.method === 'GET' && url.pathname === '/address') {
      // The control window shows these, so a person can open the remote page on a phone.
      response.setHeader('Content-Type', 'application/json')
      return send(200, JSON.stringify(addresses()))
    }
    if (request.method === 'GET' && url.pathname === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      // This is also the catch-up point for clients reconnecting after missed file events.
      response.write('event: snapshot\ndata: ' + JSON.stringify(snapshot()) + '\n\n')
      listeners.add(response)
      request.on('close', () => {
        listeners.delete(response)
        if (!listeners.size) session.clear()
      })
      return
    }
    if (request.method === 'GET' && url.pathname.startsWith('/file/')) {
      const file = decodeURIComponent(url.pathname.slice('/file/'.length))
      const extension = extname(file).toLowerCase()
      const type = FILE_TYPES[extension]
      // The name test keeps the path inside the content folder.
      if (!type || !NAME.test(file.slice(0, -extension.length))) return send(400, 'bad name')
      const path = contentPath(root, file)
      if (!path) return send(400, 'bad path')
      // Only a plain file. A folder with a media name is not one.
      const info = statSync(path, { throwIfNoEntry: false })
      if (!info?.isFile()) return send(404, 'not found')
      const size = info.size
      const headers = { 'Content-Type': type, 'Cache-Control': 'max-age=31536000, immutable', 'Accept-Ranges': 'bytes' }
      // A video player asks for a part of the file, to start in the middle and to play in a loop.
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '')
      if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
        if (start > end || start >= size) return send(416, 'bad range')
        response.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': end - start + 1,
        })
        // pipeline closes the file on a read fault and when the client stops the request.
        pipeline(createReadStream(path, { start, end }), response, () => {})
        return
      }
      response.writeHead(200, { ...headers, 'Content-Length': size })
      pipeline(createReadStream(path), response, () => {})
      return
    }
    // The TV and phone follow the current look. These three words never have a file path.
    if (request.method === 'PUT' && url.pathname.startsWith('/session/')) {
      const name = url.pathname.slice('/session/'.length)
      if (!['scene', 'look/palette', 'look/change'].includes(name)) return send(400, 'bad session name')
      body(request, 1024).then(
        (value) => {
          if (value && !NAME.test(value)) return send(400, 'bad session value')
          if (value) session.set(name, value)
          else session.delete(name)
          tell({ name, session: value || null, from: url.searchParams.get('from') })
          send(204)
        },
        () => send(413, 'too large'),
      )
      return
    }
    if (url.pathname.startsWith('/entry/')) {
      const name = decodeURIComponent(url.pathname.slice('/entry/'.length))
      if (!NAME.test(name)) return send(400, 'bad name')
      const path = contentPath(root, name + EXTENSION)
      if (!path) return send(400, 'bad path')
      const from = url.searchParams.get('from')
      if (request.method === 'PATCH') {
        // A browser may have missed a file watch event. Check disk again before accepting the edit.
        body(request, MAX_BYTES * 16).then(
          (data) => {
            try {
              const { before, after, expected } = JSON.parse(data)
              if (
                typeof before !== 'string' ||
                typeof after !== 'string' ||
                !expected ||
                typeof expected !== 'object' ||
                !after.trim() ||
                after.length > MAX_BYTES
              )
                return send(400, 'bad edit')
              const current = readAllNow()
              if (
                current.texts.get(name) !== before ||
                Object.entries(expected).some(([key, text]) => current.texts.get(key) !== text)
              ) {
                rescan()
                return send(409, 'source changed')
              }
              const raw = readFileSync(path, 'utf8')
              if (raw.trim() !== before) return send(409, 'source changed')
              writeFileSync(
                path,
                raw.slice(0, raw.length - raw.trimStart().length) + after.trim() + raw.slice(raw.trimEnd().length),
              )
              known.texts.set(name, after.trim())
              tell({ name, text: after.trim(), from })
              send(204)
            } catch {
              return send(400, 'bad edit')
            }
          },
          () => send(413, 'too large'),
        )
        return
      }
      if (request.method === 'PUT') {
        if (known.media.has(name)) return send(409, 'a media file uses this name')
        body(request).then(
          (text) => {
            try {
              mkdirSync(dirname(path), { recursive: true })
              writeFileSync(path, text.trim() + '\n', { flag: request.headers['if-none-match'] === '*' ? 'wx' : 'w' })
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'EEXIST') return send(412, 'already exists')
              return send(500, 'could not write entry')
            }
            known.texts.set(name, text.trim())
            tell({ name, text: text.trim(), from })
            send(204)
          },
          () => send(413, 'too large'),
        )
        return
      }
      if (request.method === 'DELETE') {
        rmSync(path, { force: true })
        if (known.texts.delete(name) || session.has(name)) tell({ name, text: null, from })
        return send(204)
      }
    }
    next()
  })
  return () => {
    clearTimeout(timer)
    clearInterval(ping)
    watcher.close()
    for (const listener of listeners) listener.end()
  }
}

/** Adds one line after the addresses of Vite: the local address with the key. Vite keeps its own lines. */
function announce(server: ViteDevServer | PreviewServer, key: string): void {
  const print = server.printUrls.bind(server)
  server.printUrls = () => {
    print()
    const local = server.resolvedUrls?.local[0]
    if (local) server.config.logger.info('  Open the player: ' + new URL('#k=' + key, local).href)
  }
}

/** The Vite plugin. `api.key` is the key of this plugin object, so that a test can read it. */
export function liveServer(): Plugin & { api: { key: string } } {
  const slot = globalThis as { [KEY_SLOT]?: string }
  const key = (slot[KEY_SLOT] ??= newKey())
  const open = '/#k=' + key
  return {
    name: 'scape-live',
    api: { key },
    config(config) {
      // The browser that Vite opens gets the key in the fragment. The fragment never goes to the server.
      const change: UserConfig = {}
      if (config.server?.open === true && !forNetwork(config.server.host)) change.server = { open }
      const previewHost = config.preview?.host ?? config.server?.host
      if (config.preview?.open === true && !forNetwork(previewHost)) change.preview = { open }
      return change.server || change.preview ? change : undefined
    },
    configureServer(server) {
      const host = server.config.server.host
      const close = attach(server.middlewares, host, undefined, { key })
      if (!forNetwork(host)) announce(server, key)
      server.httpServer?.once('close', close)
    },
    configurePreviewServer(server) {
      const host = server.config.preview.host
      const close = attach(server.middlewares, host, undefined, { key })
      if (!forNetwork(host)) announce(server, key)
      server.httpServer.once('close', close)
    },
  }
}
