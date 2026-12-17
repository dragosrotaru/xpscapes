import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { startDev, type Dev } from './server.ts'

let t: TestEnv
let player: string
let scape: string
let dev: Dev | undefined

beforeEach(() => {
  t = testEnv()
  player = join(t.dir, 'player')
  mkdirSync(join(player, 'assets'), { recursive: true })
  writeFileSync(join(player, 'index.html'), '<!doctype html><title>player</title>')
  writeFileSync(join(player, 'assets', 'app.js'), 'export {}\n')
  // A file outside the player folder, and a link to it inside.
  writeFileSync(join(t.dir, 'secret.txt'), 'private')
  symlinkSync(join(t.dir, 'secret.txt'), join(player, 'link.txt'))
  scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content'), { recursive: true })
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk" :language 2)\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
})
afterEach(async () => {
  await dev?.close()
  dev = undefined
  t.cleanup()
})

type Answer = { status: number; headers: IncomingHttpHeaders; body: string }

/** One request with the exact path and headers. Node fetch cannot set Host, and it cleans `..` from a path. */
function ask(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const port = dev!.port
  return new Promise<Answer>((resolve, reject) => {
    const outgoing = httpRequest(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => (body += chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }))
      },
    )
    outgoing.on('error', reject)
    outgoing.end(options.body)
  })
}

// A fixed key for each test, so that a test can give it. The server makes its own key without one.
const KEY = randomBytes(24).toString('base64url')
const TOKEN = createHash('sha256')
  .update(Buffer.from('xpscapes-live-read\0' + KEY, 'utf8'))
  .digest('base64url')
const keyed = (headers: Record<string, string> = {}) => ({ ...headers, 'X-Scape-Key': KEY })
const start = async () => (dev = await startDev({ root: scape, player, host: '127.0.0.1', port: 0, key: KEY }))
const origin = () => `http://127.0.0.1:${dev!.port}`

describe('the dev server', () => {
  it('serves the player pages with safe headers', async () => {
    await start()
    const page = await ask('/')
    expect(page.status).toBe(200)
    expect(page.body).toContain('<title>player</title>')
    expect(page.headers['content-type']).toMatch(/^text\/html/)
    expect(page.headers['cache-control']).toBe('no-store')
    expect(page.headers['x-content-type-options']).toBe('nosniff')
    expect(page.headers['referrer-policy']).toBe('no-referrer')
    expect(page.headers['cross-origin-resource-policy']).toBe('same-origin')
    const script = await ask('/assets/app.js')
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toMatch(/^text\/javascript/)
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect((await ask('/nothing.js')).status).toBe(404)
  })

  it('never serves a file outside the player folder', async () => {
    await start()
    for (const path of [
      '/../secret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/%2E%2E/index.html',
    ])
      expect((await ask(path)).status).toBe(400)
    for (const path of ['/a%5c..%5csecret.txt', '/a%00.txt', '/assets//app.js', '/assets/', '/%e0'])
      expect((await ask(path)).status).toBe(400)
    const linked = await ask('/link.txt')
    expect(linked.status).toBe(404)
    expect(linked.body).not.toContain('private')
  })

  it('answers only GET and HEAD for a static path', async () => {
    await start()
    const headers = { Origin: origin() }
    expect((await ask('/', { method: 'POST', headers, body: 'x' })).status).toBe(405)
    expect((await ask('/assets/app.js', { method: 'PUT', headers, body: 'x' })).status).toBe(405)
    const head = await ask('/assets/app.js', { method: 'HEAD', headers })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
  })

  it('refuses a request for another host name', async () => {
    await start()
    const headers = { Host: 'evil.example' }
    expect((await ask('/', { headers })).status).toBe(403)
    expect((await ask('/live/all', { headers })).status).toBe(403)
    expect((await ask('/live/all', { headers: keyed(headers) })).status).toBe(403)
  })

  it('serves the standalone Scape at /live', async () => {
    await start()
    const all = await ask('/live/all', { headers: keyed() })
    expect(all.status).toBe(200)
    const snapshot = JSON.parse(all.body)
    expect(snapshot).toMatchObject({ title: 'Night Walk', language: 2, texts: { tempo: '96' } })
    expect((await ask('/live/nothing', { headers: keyed() })).status).toBe(404)
    expect((await ask('/live', { headers: keyed() })).status).toBe(404)
  })

  it('writes an edit with the same origin only', async () => {
    await start()
    const file = join(scape, 'content', 'tempo.pal')
    const foreign = await ask('/live/entry/tempo', {
      method: 'PUT',
      headers: keyed({ Origin: 'http://evil.example' }),
      body: '200',
    })
    expect(foreign.status).toBe(403)
    expect(readFileSync(file, 'utf8')).toBe('96\n')
    const own = await ask('/live/entry/tempo?from=test', {
      method: 'PUT',
      headers: keyed({ Origin: origin() }),
      body: '120',
    })
    expect(own.status).toBe(204)
    expect(readFileSync(file, 'utf8')).toBe('120\n')
  })

  it('sends the snapshot first on the event stream', async () => {
    await start()
    const first = await new Promise<string>((resolve, reject) => {
      const path = '/live/events?t=' + TOKEN
      const outgoing = httpRequest({ host: '127.0.0.1', port: dev!.port, path }, (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          text += chunk
          if (text.includes('\n\n')) {
            outgoing.destroy()
            resolve(text.slice(0, text.indexOf('\n\n')))
          }
        })
      })
      outgoing.on('error', reject)
      outgoing.end()
    })
    expect(first.split('\n')[0]).toBe('event: snapshot')
    expect(JSON.parse(first.split('\n')[1]!.slice('data: '.length)).title).toBe('Night Walk')
  })

  it('closes with an open event stream and frees the port', async () => {
    await start()
    const port = dev!.port
    // An open stream must not keep the server alive.
    const stream = httpRequest({ host: '127.0.0.1', port, path: '/live/events', headers: keyed() })
    stream.on('error', () => {})
    stream.end()
    await new Promise((resolve) => stream.once('response', resolve))
    await dev!.close()
    dev = undefined
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', resolve)
    })
    await new Promise((resolve) => probe.close(resolve))
  })

  it('gives the address with the key of this run', async () => {
    await start()
    expect(dev!.url).toBe(`http://127.0.0.1:${dev!.port}/#k=${KEY}`)
    await dev!.close()
    dev = await startDev({ root: scape, player, host: '127.0.0.1', port: 0 })
    const made = /^http:\/\/127\.0\.0\.1:\d+\/#k=([A-Za-z0-9_-]{32})$/.exec(dev.url)
    expect(made).not.toBeNull()
    expect(made![1]).not.toBe(KEY)
    expect((await ask('/live/all', { headers: { 'X-Scape-Key': made![1]! } })).status).toBe(200)
    expect((await ask('/live/all', { headers: keyed() })).status).toBe(401)
  })

  it('serves the player pages without the key and refuses /live without it', async () => {
    await start()
    const file = join(scape, 'content', 'tempo.pal')
    expect((await ask('/')).status).toBe(200)
    expect((await ask('/assets/app.js')).status).toBe(200)
    const own = { Origin: origin() }
    const wrong = KEY.slice(0, -1) + (KEY.endsWith('A') ? 'B' : 'A')
    const refused: Record<string, string>[] = [{}, { 'X-Scape-Key': wrong }, { 'X-Scape-Key': KEY.slice(2) }]
    for (const headers of refused) {
      for (const query of ['', '?k=' + KEY, '?t=' + TOKEN]) {
        const answers = [
          await ask('/live/all' + query, { headers }),
          await ask('/live/address' + query, { headers }),
          await ask('/live/entry/tempo' + query, { method: 'PUT', headers: { ...headers, ...own }, body: '1' }),
          await ask('/live/entry/tempo' + query, {
            method: 'PATCH',
            headers: { ...headers, ...own },
            body: JSON.stringify({ before: '96', after: '1', expected: {} }),
          }),
          await ask('/live/entry/tempo' + query, { method: 'DELETE', headers: { ...headers, ...own } }),
          await ask('/live/session/scene' + query, { method: 'PUT', headers: { ...headers, ...own }, body: 'x' }),
        ]
        for (const answer of answers) expect([answer.status, answer.body]).toEqual([401, 'key needed'])
      }
    }
    expect(readFileSync(file, 'utf8')).toBe('96\n')
    expect((await ask('/live/events')).status).toBe(401)
    expect((await ask('/live/file/tempo.pal')).status).toBe(401)
    const workspace = await ask('/live/workspace')
    expect(workspace.status).toBe(200)
    expect(workspace.body).toMatch(/^[0-9a-f]{64}$/)
  })

  it('loads a media address of the snapshot with its read token', async () => {
    writeFileSync(join(scape, 'content', 'art.svg'), '<svg/>')
    await start()
    const url: string = JSON.parse((await ask('/live/all', { headers: keyed() })).body).media.art.url
    expect(url).toMatch(new RegExp('^/live/file/art\\.svg\\?v=\\d+&t=' + TOKEN + '$'))
    const file = await ask(url)
    expect(file.status).toBe(200)
    expect(file.body).toBe('<svg/>')
  })

  it('refuses a port that is in use', async () => {
    const taken = createServer()
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const address = taken.address()
    if (!address || typeof address === 'string') throw Error('The test has no port.')
    try {
      await expect(startDev({ root: scape, player, host: '127.0.0.1', port: address.port })).rejects.toThrow(
        /is in use/,
      )
    } finally {
      await new Promise((resolve) => taken.close(resolve))
    }
  })

  it('refuses a Scape with a bad header before it listens', async () => {
    writeFileSync(join(scape, 'scape.pal'), '(scape)\n')
    await expect(startDev({ root: scape, player, host: '127.0.0.1', port: 0 })).rejects.toBeInstanceOf(Failure)
  })
})

/** The status of a complete answer, or 'closed' when the server closes the connection before the end. */
function outcome(path: string): Promise<number | 'closed'> {
  return new Promise((resolve) => {
    const outgoing = httpRequest({ host: '127.0.0.1', port: dev!.port, path, agent: false }, (response) => {
      response.resume()
      response.on('error', () => {})
      response.on('close', () => resolve(response.complete ? (response.statusCode ?? 0) : 'closed'))
    })
    outgoing.on('error', () => resolve('closed'))
    outgoing.end()
  })
}

/** Asks for a file and closes the connection after the first bytes, as a video element does on a seek. */
function abort(path: string, range: boolean): Promise<void> {
  return new Promise((resolve) => {
    const headers = range ? { Range: 'bytes=0-' } : undefined
    const outgoing = httpRequest({ host: '127.0.0.1', port: dev!.port, path, headers, agent: false }, (response) => {
      response.once('data', () => {
        outgoing.destroy()
        resolve()
      })
    })
    outgoing.on('error', () => resolve())
    outgoing.end()
  })
}

const openFiles = () => readdirSync('/dev/fd').length

describe('a file that the dev server cannot send', () => {
  it('refuses a folder with a media name and stays up', async () => {
    mkdirSync(join(scape, 'content', 'poster.png'))
    await start()
    expect(await outcome('/live/file/poster.png?t=' + TOKEN)).toBe(404)
    expect((await ask('/live/all', { headers: keyed() })).status).toBe(200)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'closes the answer for a media file that it cannot read and stays up',
    async () => {
      const photo = join(scape, 'content', 'photo.png')
      writeFileSync(photo, 'x')
      chmodSync(photo, 0)
      await start()
      expect(JSON.parse((await ask('/live/all', { headers: keyed() })).body).media.photo.url).toMatch(
        /^\/live\/file\/photo\.png\?v=/,
      )
      expect(await outcome('/live/file/photo.png?t=' + TOKEN)).not.toBe(200)
      expect((await ask('/live/all', { headers: keyed() })).status).toBe(200)
    },
  )

  it.skipIf(process.platform === 'win32')('closes the file of each aborted request', async () => {
    const big = Buffer.alloc(16 * 1024 * 1024)
    writeFileSync(join(scape, 'content', 'clip.mp4'), big)
    writeFileSync(join(player, 'assets', 'big.js'), big)
    await start()
    const before = openFiles()
    for (let i = 0; i < 20; i++) {
      await abort('/live/file/clip.mp4?t=' + TOKEN, i % 2 === 0)
      await abort('/assets/big.js', false)
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(openFiles()).toBeLessThanOrEqual(before + 5)
    expect((await ask('/live/all', { headers: keyed() })).status).toBe(200)
  })
})
