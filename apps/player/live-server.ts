import { createHash } from 'node:crypto'
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import type { FSWatcher } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { extname, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream'
import {
  CONTENT,
  EXTENSION,
  FILE_TYPES,
  LIVE,
  NAME,
  readContent,
  contentPath,
  readScape,
} from '@xpscapes/scape-core/scape/content'
import {
  SESSION_NAMES,
  isSessionName,
  readLabel,
  type SessionName,
  type Writer,
} from '@xpscapes/scape-core/live/history'
import { LIVE_FOLDER, openLive } from '@xpscapes/scape-core/live/store'
import type { Plugin } from 'vite'
import type { Media } from '@xpscapes/scape-core/scape/media'
import type { Change, Snapshot } from '@xpscapes/scape-core/scape/source'
import { remoteAddresses } from './src/modules/studio/live/address.ts'
import { DmxBridge } from './src/modules/dmx/_server/bridge.ts'

// Each browser follows the tracked files in this checkout. The URL stays stable for remote players.
const HERE = import.meta.dirname
const MAX_BYTES = 64 * 1024
const DMX_CONFIG_MAX_BYTES = 16 * 1024
const DMX_FRAMES_MAX_BYTES = 32 * 1024
const RESCAN_AFTER_MS = 25
/**
 * The server also reads the folders again at this pace. The watcher of the operating system can lose a change
 * when the computer is very busy, and Node does not report that loss. So a file that a program wrote still
 * reaches the pages and the history, a little later.
 */
const SWEEP_EVERY_MS = 2000
const PING_EVERY_MS = 20_000
const NOT_PLAIN = 'the live folder is not a plain folder'
/** A whole number of 1 or more that is a safe integer. */
const COUNT = /^[1-9]\d{0,15}$/
const strictUtf8 = new TextDecoder('utf-8', { fatal: true })

function readAll(contentDir?: string) {
  const root = contentDir ?? CONTENT
  const content = contentDir ? readContent(contentDir) : readContent()
  const texts = new Map(Object.entries(content.texts).map(([name, text]) => [name, text.trim()]))
  // The reader puts U+FFFD in place of bytes that are not UTF-8. The history must not hold that text as the file.
  const broken = new Set<string>()
  for (const [name, text] of texts) {
    if (!text.includes('�')) continue
    try {
      strictUtf8.decode(readFileSync(content.files.get(name)!))
    } catch {
      broken.add(name)
    }
  }
  const media = new Map<string, Media>()
  const sizes = new Map<string, number>()
  for (const name of content.assets) {
    const path = content.files.get(name)!
    const file = relative(root, path).split(sep).join('/')
    const info = statSync(path)
    const url = `/live/file/${file}?v=${Math.round(info.mtimeMs)}`
    media.set(name, { ...content.media.get(name)!, url })
    sizes.set(name, info.size)
  }
  return { texts, media, sizes, broken }
}

function body(request: IncomingMessage, limit = MAX_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    let over = false
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      // After the limit the server reads the rest and keeps none of it.
      if (over) return
      text += chunk
      if (text.length > limit) {
        over = true
        text = ''
        reject(new Error('too large'))
      }
    })
    request.on('end', () => resolve(text))
    request.on('error', reject)
  })
}

function binaryBody(request: IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let over = false
    request.on('data', (chunk: Buffer | string) => {
      if (over) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buf.byteLength
      if (total > limit) {
        over = true
        chunks.length = 0
        reject(new Error('too large'))
        return
      }
      chunks.push(buf)
    })
    request.on('end', () => {
      if (over) return
      const combined = Buffer.concat(chunks, total)
      resolve(new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength))
    })
    request.on('error', reject)
  })
}

/** The text of a path part, or undefined when its percent codes are not valid. */
function decoded(part: string): string | undefined {
  try {
    return decodeURIComponent(part)
  } catch {
    return undefined
  }
}

function count(value: string): number | undefined {
  const number = Number(value)
  return COUNT.test(value) && Number.isSafeInteger(number) ? number : undefined
}

/**
 * Makes the live folder, its `.gitignore` and the session folders, so that the watch of the session can start.
 * Gives the reason when the folder is refused. A checkout can come from another person: a link or a file at a
 * part of the folder is refused, and nothing is made through it.
 */
function prepareLive(live: string): string | undefined {
  try {
    for (const path of [live, join(live, 'session'), join(live, 'session', 'look')]) {
      if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
      if (!lstatSync(path).isDirectory()) return NOT_PLAIN
      if (path !== live) continue
      try {
        writeFileSync(join(live, '.gitignore'), '*\n', { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return undefined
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

/**
 * The player keeps no state of its own in memory. The texts and media are the files of the content folder. The
 * session words and the history of edits are the files of the live folder (`.scape-live`), which each program
 * on this computer can also read and change. The values in memory are a cache of those files.
 */
export function attach(middlewares: Middlewares, host: string | boolean | undefined, folder?: string): () => void {
  const contentDir = folder ? join(folder, 'content') : undefined
  const root = contentDir ?? CONTENT
  const liveDir = folder ? join(folder, LIVE_FOLDER) : LIVE
  const workspaceRoot = folder ?? HERE
  const manifest = folder ? readScape(folder) : readScape()
  const live = openLive({ live: liveDir, content: root })
  let known = readAll(contentDir)
  const listeners = new Set<ServerResponse>()
  const refused = prepareLive(liveDir)
  if (refused) process.stderr.write(`The player plays with no session files. ${liveDir}: ${refused}\n`)
  const dmxBridge = new DmxBridge({ liveDir: refused ? undefined : liveDir })
  /** A cache of the session files. */
  let words = live.session()

  const forget = (name: string): void => {
    words = Object.fromEntries(Object.entries(words).filter(([key]) => key !== name))
  }

  /** A text change of an entry clears the session word of the same name. */
  const clearWord = (name: SessionName): void => {
    if (!Object.hasOwn(words, name) && !Object.hasOwn(live.session(), name)) return
    forget(name)
    try {
      live.setSession(name, null)
    } catch (error) {
      process.stderr.write(`Could not clear the session word ${name}: ${String(error)}\n`)
    }
  }

  const tell = (change: Change): void => {
    if (change.text !== undefined && isSessionName(change.name)) clearWord(change.name)
    for (const listener of listeners) listener.write(`data: ${JSON.stringify(change)}\n\n`)
  }

  /** Reads the session files again and tells the browser each difference. A program can write those files. */
  const rescanSession = (): void => {
    const now = live.session()
    const old = words
    words = now
    for (const name of SESSION_NAMES) {
      const value = now[name] ?? null
      if ((old[name] ?? null) !== value) tell({ name, session: value, from: null })
    }
  }

  /** The last fault of a read of the content folder. */
  let fault = ''
  /** Reads the folder again and tells the browser each difference. `from` is the window that made it. */
  const rescan = (from: string | null = null): void => {
    let now
    try {
      now = readAll(contentDir)
      fault = ''
    } catch (error) {
      // Keep the last snapshot while a file is moving or two files share a name. Say a fault once, not at
      // each sweep.
      if (String(error) !== fault) process.stderr.write(String(error) + '\n')
      fault = String(error)
      return
    }
    // The history gets each change that the server did not make itself, before the pages see it. The store
    // reads the file again inside its lock: the text of this scan can be an older one by then.
    // A text that was not UTF-8 counts as no text before: the store cannot hold it.
    const previous = (name: string) => (known.broken.has(name) ? null : known.texts.get(name))
    for (const [name, text] of now.texts) {
      if (known.texts.get(name) === text) continue
      live.observeEntry(name, previous(name))
      tell({ name, text, from })
    }
    for (const name of known.texts.keys()) {
      if (now.texts.has(name)) continue
      live.observeEntry(name, previous(name))
      tell({ name, text: null, from })
    }
    for (const [name, media] of now.media) {
      if (known.media.get(name)?.url === media.url) continue
      live.observeMedia(name, now.sizes.get(name) ?? null)
      tell({ name, media, from })
    }
    for (const name of known.media.keys()) {
      if (now.media.has(name)) continue
      live.observeMedia(name, null)
      tell({ name, media: null, from })
    }
    known = now
  }

  let timer: NodeJS.Timeout | undefined
  // `unref`: the watcher must not keep a build or a test run alive.
  const watcher = watch(root, { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(rescan, RESCAN_AFTER_MS)
  })
  watcher.unref()

  let sessionTimer: NodeJS.Timeout | undefined
  let sessionWatcher: FSWatcher | undefined
  if (!refused) {
    try {
      sessionWatcher = watch(join(liveDir, 'session'), { recursive: true }, () => {
        clearTimeout(sessionTimer)
        sessionTimer = setTimeout(rescanSession, RESCAN_AFTER_MS)
      })
      sessionWatcher.on('error', (error) => process.stderr.write(`The session watch stopped: ${String(error)}\n`))
      sessionWatcher.unref()
    } catch (error) {
      process.stderr.write(`The player does not follow the session files: ${String(error)}\n`)
    }
  }
  const ping = setInterval(() => {
    for (const listener of listeners) listener.write(': ping\n\n')
  }, PING_EVERY_MS).unref()
  // `unref`: the sweep must not keep a build or a test run alive.
  const sweep = setInterval(() => {
    rescan()
    if (!refused) rescanSession()
  }, SWEEP_EVERY_MS).unref()

  middlewares.use('/live', (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const send = (status: number, text = ''): void => {
      response.statusCode = status
      response.end(text)
    }
    /** The answer to an error of the live store. */
    const fail = (error: unknown, fallback: string): void => {
      const message = error instanceof Error ? error.message : ''
      if (message === 'busy') return send(503, 'busy')
      if (message === 'bad path' || message === 'bad name') return send(400, message)
      // The file of the entry is not UTF-8 or is too long. The history could not keep it, so it stays.
      if (message === 'cannot hold') return send(409, 'the history cannot keep the text of this file')
      if (message === NOT_PLAIN) return send(500, NOT_PLAIN)
      process.stderr.write(String(error) + '\n')
      send(500, fallback)
    }

    if (url.pathname.startsWith('/file/') || url.pathname.startsWith('/history/text/')) {
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Content-Security-Policy', 'sandbox')
    }
    if (!localRequest(request, host)) return send(403, 'forbidden')
    const addresses = () =>
      host === true || host === '0.0.0.0' || host === '::'
        ? remoteAddresses(networkInterfaces(), request.socket.localPort ?? 0)
        : []
    const snapshot = (): Snapshot => {
      // A watch event can come late. The snapshot reads the session files now.
      rescanSession()
      return {
        ...manifest,
        texts: Object.fromEntries(known.texts),
        media: Object.fromEntries(known.media),
        addresses: addresses(),
        session: { ...words },
      }
    }
    /** The writer of a write route. undefined: the label is bad, and the answer is sent. */
    const writer = (): Writer | undefined => {
      try {
        return { via: 'live', by: readLabel(url.searchParams.get('by')) }
      } catch {
        send(400, 'bad label')
        return undefined
      }
    }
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
    if (request.method === 'GET' && (url.pathname === '/dmx/status' || url.pathname === '/dmx/config')) {
      response.setHeader('Content-Type', 'application/json')
      return send(200, JSON.stringify(dmxBridge.getStatus()))
    }
    if (request.method === 'PUT' && url.pathname === '/dmx/config') {
      binaryBody(request, DMX_CONFIG_MAX_BYTES).then(
        (bytes) => {
          let parsed: unknown
          try {
            parsed = JSON.parse(strictUtf8.decode(bytes))
          } catch {
            return send(400, 'bad json')
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return send(400, 'DMX config must be an object.')
          }
          try {
            const status = dmxBridge.updateConfig(parsed)
            response.setHeader('Content-Type', 'application/json')
            send(200, JSON.stringify(status))
          } catch (error) {
            const message = error instanceof Error ? error.message : 'bad dmx config'
            send(message === 'DMX bridge is closed.' ? 503 : 400, message)
          }
        },
        () => send(413, 'too large'),
      )
      return
    }
    if (request.method === 'PUT' && url.pathname === '/dmx/frames') {
      binaryBody(request, DMX_FRAMES_MAX_BYTES).then(
        (bytes) => {
          try {
            const result = dmxBridge.sendFrameBatch(bytes)
            response.setHeader('Content-Type', 'application/json')
            send(200, JSON.stringify(result))
          } catch (error) {
            const message = error instanceof Error ? error.message : 'bad dmx frame batch'
            send(message === 'DMX bridge is closed.' ? 503 : 400, message)
          }
        },
        () => send(413, 'too large'),
      )
      return
    }
    if (request.method === 'PUT' && url.pathname === '/dmx/blackout') {
      request.resume()
      void dmxBridge.blackout().then(
        (sent) => {
          response.setHeader('Content-Type', 'application/json')
          send(200, JSON.stringify({ ok: true, sent }))
        },
        (error) => {
          send(500, error instanceof Error ? error.message : 'blackout failed')
        },
      )
      return
    }
    if (request.method === 'GET' && url.pathname === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      // This is also the catch-up point for clients reconnecting after missed file events.
      response.write('event: snapshot\ndata: ' + JSON.stringify(snapshot()) + '\n\n')
      listeners.add(response)
      // The session words are files. They stay when the last window closes.
      request.on('close', () => listeners.delete(response))
      return
    }
    if (request.method === 'GET' && url.pathname === '/history') {
      const options: { limit?: number; before?: number } = {}
      for (const key of ['limit', 'before'] as const) {
        const value = url.searchParams.get(key)
        if (value === null) continue
        const number = count(value)
        if (number === undefined) return send(400, 'bad ' + key)
        options[key] = number
      }
      response.setHeader('Content-Type', 'application/json')
      return send(200, JSON.stringify(live.history(options)))
    }
    if (request.method === 'GET' && url.pathname.startsWith('/history/text/')) {
      const hex = url.pathname.slice('/history/text/'.length)
      if (!/^[0-9a-f]{64}$/.test(hex)) return send(400, 'bad hash')
      const text = live.text('sha256:' + hex)
      if (text === undefined) return send(404, 'not found')
      response.setHeader('Content-Type', 'text/plain; charset=utf-8')
      return send(200, text)
    }
    if (request.method === 'GET' && url.pathname.startsWith('/file/')) {
      const file = decoded(url.pathname.slice('/file/'.length))
      if (file === undefined) return send(400, 'bad name')
      // An extension is lower case: `horn.WAV` is not a media file.
      const extension = extname(file)
      const type = Object.hasOwn(FILE_TYPES, extension) ? FILE_TYPES[extension] : undefined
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
    const from = url.searchParams.get('from')
    // The TV and phone follow the current look. These three words never have a file path in the content.
    if (request.method === 'PUT' && url.pathname.startsWith('/session/')) {
      const name = url.pathname.slice('/session/'.length)
      if (!isSessionName(name)) return send(400, 'bad session name')
      // The store keeps no label for a session word. A bad label is refused as on each write route.
      if (!writer()) return
      body(request, 1024).then(
        (value) => {
          if (value && !NAME.test(value)) return send(400, 'bad session value')
          try {
            live.setSession(name, value || null)
          } catch (error) {
            return fail(error, 'could not write session')
          }
          forget(name)
          if (value) words = { ...words, [name]: value }
          tell({ name, session: value || null, from })
          send(204)
        },
        () => send(413, 'too large'),
      )
      return
    }
    if (request.method === 'PUT' && url.pathname.startsWith('/undo/')) {
      const n = count(url.pathname.slice('/undo/'.length))
      if (n === undefined) return send(400, 'bad record')
      const by = writer()
      if (!by) return
      request.resume()
      let result
      try {
        result = live.undo(n, by)
      } catch (error) {
        return fail(error, 'could not write entry')
      }
      if (result.status !== 'done') {
        const answers = {
          'no-record': [404, 'no record'],
          changed: [409, 'changed'],
          'not-an-edit': [400, 'not an edit'],
          'no-text': [410, 'no text'],
        } as const
        const [status, text] = answers[result.status]
        return send(status, text)
      }
      const { name } = result.record
      if (result.text === null) known.texts.delete(name)
      else known.texts.set(name, result.text)
      tell({ name, text: result.text, from })
      return send(204)
    }
    if (url.pathname.startsWith('/entry/')) {
      const name = decoded(url.pathname.slice('/entry/'.length))
      if (name === undefined || !NAME.test(name)) return send(400, 'bad name')
      const path = contentPath(root, name + EXTENSION)
      if (!path) return send(400, 'bad path')
      if (request.method !== 'PATCH' && request.method !== 'PUT' && request.method !== 'DELETE') return next()
      const by = writer()
      if (!by) return
      if (request.method === 'PATCH') {
        // A browser may have missed a file watch event. Check disk again before accepting the edit.
        body(request, MAX_BYTES * 16).then(
          (data) => {
            let edit: { before: string; after: string; others: [string, unknown][] }
            let current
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
              edit = { before, after, others: Object.entries(expected) }
              current = readAll(contentDir)
            } catch {
              return send(400, 'bad edit')
            }
            const { before, after, others } = edit
            if (current.texts.get(name) !== before || others.some(([key, text]) => current.texts.get(key) !== text)) {
              rescan()
              return send(409, 'source changed')
            }
            let result
            try {
              // The store checks the texts again inside its lock.
              // After the check above, each expected value is a string.
              result = live.editEntry(name, before, after, Object.fromEntries(others) as Record<string, string>, by)
            } catch (error) {
              const message = error instanceof Error ? error.message : ''
              if (message === 'bad text' || message === 'bad name') return send(400, 'bad edit')
              return fail(error, 'could not write entry')
            }
            if (result.status === 'conflict') {
              rescan()
              return send(409, 'source changed')
            }
            known.texts.set(name, result.text)
            tell({ name, text: result.text, from })
            send(204)
          },
          () => send(413, 'too large'),
        )
        return
      }
      if (request.method === 'PUT') {
        if (known.media.has(name)) return send(409, 'a media file uses this name')
        body(request).then(
          (text) => {
            let result
            try {
              result = live.writeEntry(name, text, by, { create: request.headers['if-none-match'] === '*' })
            } catch (error) {
              if (error instanceof Error && error.message === 'bad text') return send(400, 'bad text')
              return fail(error, 'could not write entry')
            }
            if (result.status === 'exists') return send(412, 'already exists')
            if (result.status === 'media') return send(409, 'a media file uses this name')
            const written = result.text ?? text.trim()
            known.texts.set(name, written)
            tell({ name, text: written, from })
            send(204)
          },
          () => send(413, 'too large'),
        )
        return
      }
      let result
      try {
        result = live.removeEntry(name, by)
      } catch (error) {
        return fail(error, 'could not write entry')
      }
      if (known.texts.delete(name) || result.removed || Object.hasOwn(words, name)) tell({ name, text: null, from })
      return send(204)
    }
    next()
  })
  return () => {
    clearTimeout(timer)
    clearTimeout(sessionTimer)
    clearInterval(ping)
    clearInterval(sweep)
    watcher.close()
    sessionWatcher?.close()
    void dmxBridge.close()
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
