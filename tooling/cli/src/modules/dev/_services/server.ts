import { randomBytes } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, sep } from 'node:path'
import { pipeline } from 'node:stream'
import { attachLive, localRequest } from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'

/**
 * The server of `xpscapes dev`: the built player pages from one folder, and /live for one Scape folder. It uses
 * the same /live routes and the same request guard as the player in the checkout.
 */

export type Host = '127.0.0.1' | '0.0.0.0'
export type Dev = { url: string; port: number; close: () => Promise<void> }
type Handler = (request: IncomingMessage, response: ServerResponse, next: () => void) => void

/** The ports that the server tries in turn when the person gives no port. */
export const FIRST_PORT = 5181
export const LAST_PORT = 5230

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

function answer(response: ServerResponse, status: number, text: string): void {
  response.statusCode = status
  response.setHeader('Content-Type', 'text/plain; charset=utf-8')
  response.end(text)
}

/** The path of a file in the player folder, or the status of a refusal. */
export function staticPath(playerReal: string, pathname: string): string | number {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return 400
  }
  if (decoded === '/') decoded = '/index.html'
  const parts = decoded.slice(1).split('/')
  if (
    !decoded.startsWith('/') ||
    parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))
  )
    return 400
  let real: string
  try {
    real = realpathSync(join(playerReal, ...parts))
  } catch {
    return 404
  }
  // A link may point anywhere. Only a plain file inside the player folder is served.
  if (!real.startsWith(playerReal + sep)) return 404
  if (!statSync(real, { throwIfNoEntry: false })?.isFile()) return 404
  return real
}

function serveStatic(playerReal: string, request: IncomingMessage, response: ServerResponse, pathname: string): void {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD')
    return answer(response, 405, 'method not allowed')
  }
  const path = staticPath(playerReal, pathname)
  if (typeof path === 'number') return answer(response, path, path === 400 ? 'bad path' : 'not found')
  const extension = extname(path).toLowerCase()
  response.statusCode = 200
  response.setHeader('Content-Type', TYPES[extension] ?? 'application/octet-stream')
  response.setHeader('Content-Length', statSync(path).size)
  response.setHeader(
    'Cache-Control',
    extension === '.html'
      ? 'no-store'
      : pathname.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
  )
  if (request.method === 'HEAD') return void response.end()
  // pipeline closes the file on a read fault and when the client stops the request.
  pipeline(createReadStream(path), response, () => {})
}

/** Listens on one port. An address in use gives `false`; another fault is thrown. */
function listen(server: Server, port: number, host: Host): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      if (error.code === 'EADDRINUSE') resolve(false)
      else reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(true)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

async function listenOnFreePort(server: Server, host: Host, port: number | undefined): Promise<number> {
  try {
    if (port !== undefined) {
      if (!(await listen(server, port, host)))
        throw new Failure(`Port ${port} is in use. Choose another port with --port, or leave out --port.`)
    } else {
      let free = false
      for (let next = FIRST_PORT; next <= LAST_PORT && !free; next++) free = await listen(server, next, host)
      if (!free) throw new Failure(`Ports ${FIRST_PORT} to ${LAST_PORT} are in use. Choose a free port with --port.`)
    }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The server cannot listen on ${host}: ${reason(error)}. Choose another port with --port.`)
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Failure('The server has no port. Run the command again.')
  return address.port
}

/**
 * Starts the server. `port` 0 lets the system choose a port. On this computer only, /live needs a key for this run:
 * the server makes it, or takes `key` (for a test). The address holds the key after "#", so the browser never sends
 * it in a request line. With the host for the network there is no key.
 */
export async function startDev(options: {
  root: string
  player: string
  host: Host
  port?: number
  key?: string
}): Promise<Dev> {
  const { root, host } = options
  const key = host === '0.0.0.0' ? undefined : (options.key ?? randomBytes(24).toString('base64url'))
  const playerReal = realpathSync(options.player)
  let live: Handler | undefined
  let stop: () => void
  try {
    stop = attachLive(
      {
        use(route, handler) {
          if (route === '/live') live = handler
        },
      },
      host,
      root,
      { key },
    )
  } catch (error) {
    throw new Failure(`Check scape.pal and content/: ${reason(error)}`)
  }
  const handler = live
  if (!handler) {
    stop()
    throw new Failure('The live server gave no routes. Install the tool again.')
  }

  const server = createServer((request, response) => {
    try {
      if (!localRequest(request, host)) return answer(response, 403, 'forbidden')
      const target = request.url ?? '/'
      if (!target.startsWith('/')) return answer(response, 400, 'bad path')
      const at = target.indexOf('?')
      const pathname = at < 0 ? target : target.slice(0, at)
      if (pathname === '/live' || pathname.startsWith('/live/')) {
        // As Connect does: the handler sees the path after its route.
        request.url = target.slice('/live'.length) || '/'
        if (request.url.startsWith('?')) request.url = '/' + request.url
        return handler(request, response, () => answer(response, 404, 'not found'))
      }
      serveStatic(playerReal, request, response, pathname)
    } catch (error) {
      if (response.headersSent) return void response.destroy()
      answer(response, error instanceof URIError ? 400 : 500, error instanceof URIError ? 'bad path' : 'fault')
    }
  })

  let port: number
  try {
    port = await listenOnFreePort(server, host, options.port)
  } catch (error) {
    stop()
    server.close()
    throw error
  }
  let closing: Promise<void> | undefined
  return {
    url: `http://127.0.0.1:${port}/` + (key ? '#k=' + key : ''),
    port,
    close: () =>
      (closing ??= new Promise((resolve) => {
        // The function of the live server stops the watcher and ends each open event stream.
        stop()
        server.close(() => resolve())
        server.closeAllConnections()
      })),
  }
}
