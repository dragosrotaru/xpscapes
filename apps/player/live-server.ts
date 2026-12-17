import { createHash } from 'node:crypto'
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
import type { Plugin } from 'vite'
import type { Media } from '@xpscapes/scape-core/scape/media'
import type { Change, Snapshot } from '@xpscapes/scape-core/scape/source'
import { remoteAddresses } from './src/modules/studio/live/address.ts'

// Each browser follows the tracked files in this checkout. The URL stays stable for remote players.
const HERE = import.meta.dirname
const MAX_BYTES = 64 * 1024
const RESCAN_AFTER_MS = 25
const PING_EVERY_MS = 20_000

function readAll(contentDir?: string) {
  const root = contentDir ?? CONTENT
  const content = contentDir ? readContent(contentDir) : readContent()
  const texts = new Map(Object.entries(content.texts).map(([name, text]) => [name, text.trim()]))
  const media = new Map<string, Media>()
  for (const name of content.assets) {
    const path = content.files.get(name)!
    const file = relative(root, path).split(sep).join('/')
    const url = `/live/file/${file}?v=${Math.round(statSync(path).mtimeMs)}`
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

/**
 * Says if the server takes a request. Each program on this computer can read and change the Scape, so that an AI
 * or another tool can work on it with a person in real time. A page of another site in a browser cannot.
 *
 * - The Host must be this computer and the port of the server. This stops a site that points its name here.
 * - A request with no Origin comes from a program or from a page of the player, so it can read and write. A
 *   browser names the origin of each write and of each CORS request. A GET that a page of another site sends
 *   with no Origin (an image, a script, a no-cors fetch) carries Sec-Fetch-Site: cross-site and is refused. An
 *   older browser sends no such header, and a current one sends none to a plain http address on the network:
 *   there the page cannot read the answer, and a GET changes nothing.
 * - So the Sec-Fetch-Site check is needed. Do not remove it. No write route takes GET or POST.
 * - A request with an Origin must have the origin of the server: it comes from the pages of the player.
 *
 * The check does not depend on the order of Vite's own handlers.
 */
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
  // A program that is no browser sends no Origin. A browser can also omit it on a GET of the same origin.
  if (headers.origin === undefined) return true
  return headers.origin === (secure ? 'https://' : 'http://') + authority
}

/** What `attach` needs of a server: a way to mount one handler. Vite gives it, and so does a plain HTTP server. */
export type Middlewares = {
  use(route: string, handler: (request: IncomingMessage, response: ServerResponse, next: () => void) => void): unknown
}

export function attach(middlewares: Middlewares, host: string | boolean | undefined, folder?: string): () => void {
  const contentDir = folder ? join(folder, 'content') : undefined
  const root = contentDir ?? CONTENT
  const workspaceRoot = folder ?? HERE
  const manifest = folder ? readScape(folder) : readScape()
  let known = readAll(contentDir)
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
      now = readAll(contentDir)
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
    const addresses = () =>
      host === true || host === '0.0.0.0' || host === '::'
        ? remoteAddresses(networkInterfaces(), request.socket.localPort ?? 0)
        : []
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
              const current = readAll(contentDir)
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

export function liveServer(): Plugin {
  return {
    name: 'scape-live',
    configureServer(server) {
      const close = attach(server.middlewares, server.config.server.host)
      server.httpServer?.once('close', close)
    },
    configurePreviewServer(server) {
      const close = attach(server.middlewares, server.config.preview.host)
      server.httpServer.once('close', close)
    },
  }
}
