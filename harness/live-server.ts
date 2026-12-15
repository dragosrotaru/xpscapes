import { createHash } from 'node:crypto'
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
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
import { fileURLToPath } from 'node:url'
import type { Connect, Plugin } from 'vite'
import { remoteAddresses } from './src/live/address.ts'

/**
 * The show folder as a web service, in the dev server and the preview server.
 * The folder `live/` is the show: each `.pal` file is one entry, and its path is its name (the model of Pal).
 * The browser reads all entries, writes one, and gets a message for each file that changes on disk.
 * So a person, an editor or an agent that changes a file changes the show that plays.
 * An image file, a 3D model file or a sound file is an entry too: the browser gets its address, and a new address when the
 * file changes.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const LIVE = join(HERE, 'live')
const STARTER = join(HERE, 'shows', 'thermae')
const EXTENSION = '.pal'
/** The image, 3D model, sound and video files that are entries, with the type that the browser needs. */
const FILE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}
/** Lower-case words with `/` between them. This also keeps a name inside the folder. */
const NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/
const MAX_BYTES = 64 * 1024
const RESCAN_AFTER_MS = 25
const PING_EVERY_MS = 20_000

/** `text` is set for a `.pal` entry. `image` is set for an image or a model: its address, or null when it is gone. */
type Change = { name: string; text?: string | null; image?: string | null; from: string | null }
type Show = { texts: Map<string, string>; images: Map<string, string> }

function readAll(): Show {
  const texts = new Map<string, string>()
  const images = new Map<string, string>()
  if (!existsSync(LIVE)) return { texts, images }
  for (const entry of readdirSync(LIVE, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const file = relative(LIVE, path).split(sep).join('/')
    const extension = extname(file).toLowerCase()
    const name = file.slice(0, -extension.length)
    if (!NAME.test(name)) continue
    if (extension === EXTENSION) texts.set(name, readFileSync(path, 'utf8').trim())
    // The time of the last change is in the address, so a changed file is a new address for the browser.
    else if (extension in FILE_TYPES) images.set(name, `/live/file/${file}?v=${Math.round(statSync(path).mtimeMs)}`)
  }
  return { texts, images }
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

function attach(middlewares: Connect.Server): void {
  if (!existsSync(LIVE)) cpSync(STARTER, LIVE, { recursive: true })
  let known = readAll()
  const listeners = new Set<ServerResponse>()

  const tell = (change: Change): void => {
    for (const listener of listeners) listener.write(`data: ${JSON.stringify(change)}\n\n`)
  }

  /** Reads the folder again and tells the browser each difference. `from` is the window that made it. */
  const rescan = (from: string | null = null): void => {
    const now = readAll()
    for (const [name, text] of now.texts) if (known.texts.get(name) !== text) tell({ name, text, from })
    for (const name of known.texts.keys()) if (!now.texts.has(name)) tell({ name, text: null, from })
    for (const [name, image] of now.images) if (known.images.get(name) !== image) tell({ name, image, from })
    for (const name of known.images.keys()) if (!now.images.has(name)) tell({ name, image: null, from })
    known = now
  }

  let timer: NodeJS.Timeout | undefined
  // `unref`: the watcher must not keep a build or a test run alive.
  watch(LIVE, { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(rescan, RESCAN_AFTER_MS)
  }).unref()
  setInterval(() => {
    for (const listener of listeners) listener.write(': ping\n\n')
  }, PING_EVERY_MS).unref()

  middlewares.use('/live', (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const send = (status: number, text = ''): void => {
      response.statusCode = status
      response.end(text)
    }

    if (request.method === 'GET' && url.pathname === '/all') {
      response.setHeader('Content-Type', 'application/json')
      return send(
        200,
        JSON.stringify({ texts: Object.fromEntries(known.texts), images: Object.fromEntries(known.images) }),
      )
    }
    if (request.method === 'GET' && url.pathname === '/workspace') {
      return send(200, createHash('sha256').update(realpathSync(HERE)).digest('hex'))
    }
    if (request.method === 'GET' && url.pathname === '/address') {
      // The control window shows these, so a person can open the remote page on a phone.
      response.setHeader('Content-Type', 'application/json')
      return send(200, JSON.stringify(remoteAddresses(networkInterfaces(), request.socket.localPort ?? 0)))
    }
    if (request.method === 'GET' && url.pathname === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      // This is also the catch-up point for clients reconnecting after missed file events.
      const snapshot = { texts: Object.fromEntries(known.texts), images: Object.fromEntries(known.images) }
      response.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n')
      listeners.add(response)
      request.on('close', () => listeners.delete(response))
      return
    }
    if (request.method === 'GET' && url.pathname.startsWith('/file/')) {
      const file = decodeURIComponent(url.pathname.slice('/file/'.length))
      const extension = extname(file).toLowerCase()
      const type = FILE_TYPES[extension]
      // The name test keeps the path inside the show folder.
      if (!type || !NAME.test(file.slice(0, -extension.length))) return send(400, 'bad name')
      const path = join(LIVE, ...file.split('/'))
      if (!existsSync(path)) return send(404, 'not found')
      const size = statSync(path).size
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
        createReadStream(path, { start, end }).pipe(response)
        return
      }
      response.writeHead(200, { ...headers, 'Content-Length': size })
      createReadStream(path).pipe(response)
      return
    }
    if (request.method === 'POST' && url.pathname === '/reset') {
      rmSync(LIVE, { recursive: true, force: true })
      cpSync(STARTER, LIVE, { recursive: true })
      rescan()
      return send(204)
    }
    if (url.pathname.startsWith('/entry/')) {
      const name = decodeURIComponent(url.pathname.slice('/entry/'.length))
      if (!NAME.test(name)) return send(400, 'bad name')
      const path = join(LIVE, ...name.split('/')) + EXTENSION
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
              const current = readAll()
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
        body(request).then(
          (text) => {
            mkdirSync(dirname(path), { recursive: true })
            try {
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
        if (known.texts.delete(name)) tell({ name, text: null, from })
        return send(204)
      }
    }
    next()
  })
}

export function liveServer(): Plugin {
  return {
    name: 'rave-live',
    configureServer: (server) => attach(server.middlewares),
    configurePreviewServer: (server) => attach(server.middlewares),
  }
}
