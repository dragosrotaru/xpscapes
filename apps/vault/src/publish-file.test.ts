import type { IncomingMessage } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { MAX_BYTES, pack } from '@xpscapes/scape-core/package'
import { describe, expect, it, vi } from 'vitest'
import { startVaultApp } from './app.ts'
import { fileActions } from './modules/scapes/_actions/publish-file.ts'

const binary = 'application/octet-stream'
const review = '/api/scapes/review-package'
const publish = '/api/scapes/publish'
const page = (text: string) => pack(new Map([['book.txt', new TextEncoder().encode(text)]]))

function stream(length: number | undefined) {
  const input = new Readable({ read() {} })
  return Object.assign(input, {
    headers: { 'content-type': binary, 'content-length': length?.toString() },
  }) as unknown as IncomingMessage
}

describe('local file review and publication', () => {
  it('checks the selection before loading an identity or contacting a node and returns only the inventory', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'vault-package-'))
    const app = await startVaultApp({ homeDir, port: 0, host: '127.0.0.1' })
    try {
      const send = (path: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
        fetch(app.url + path, {
          method: 'POST',
          body,
          headers: { Origin: app.url, 'X-XP-Token': app.csrfToken, 'Content-Type': binary, ...headers },
        })
      const a = await page('One')
      const b = await page('Two')
      const target = { 'X-XP-Node': app.url, 'X-XP-Repo': 'page', 'X-XP-Manifest': a.id }
      for (const path of [review, publish]) {
        const wrongOrigin = await send(path, a.data, { ...target, Origin: 'https://other.example' })
        expect(wrongOrigin.status).toBe(403)
        expect(wrongOrigin.headers.get('access-control-allow-origin')).toBeNull()
        expect((await send(path, a.data, { ...target, 'X-XP-Token': '' })).status).toBe(403)
      }
      const result = await send(review, a.data)
      expect(result.status).toBe(200)
      expect(await result.json()).toEqual({ manifest: a.id, files: [{ path: 'book.txt', role: 'book', size: 3 }] })
      expect((await send(review, a.data, { 'Content-Type': 'text/plain' })).status).toBe(415)
      expect((await send(publish, a.data)).status).toBe(400)
      const wrong = await send(publish, b.data, target)
      expect(wrong.status).toBe(400)
      expect(await wrong.text()).toMatch(/manifest digest mismatch/i)
      const damaged = a.data.slice()
      damaged[damaged.length - 1] = 0
      expect(await (await send(publish, damaged, target)).text()).toMatch(/file digest mismatch/i)
      expect(await (await send(publish, a.data, target)).text()).toMatch(/initialize or import/i)
      const invalidHeader = await pack(new Map([['scape.pal', new TextEncoder().encode('invalid')]]))
      expect((await send(review, invalidHeader.data)).status).toBe(400)
    } finally {
      await app.stop()
      rmSync(homeDir, { recursive: true, force: true })
    }
  })

  it('bounds a single binary transfer, checks declared lengths and frees the slot after errors', async () => {
    const { data, id } = await page('Test')
    const writer = { publish: vi.fn() }
    const handle = fileActions(writer)
    await expect(handle(stream(MAX_BYTES + 1), 'review')).rejects.toMatchObject({ status: 413 })
    await expect(handle(stream(undefined), 'review')).rejects.toMatchObject({ status: 400 })
    await expect(handle(stream(0), 'review')).rejects.toMatchObject({ status: 400 })
    const pending = stream(data.length)
    const result = handle(pending, 'review')
    await expect(handle(stream(data.length), 'review')).rejects.toMatchObject({ status: 409 })
    pending.push(data.slice(0, 4))
    pending.push(data.slice(4))
    pending.push(null)
    expect(await result).toMatchObject({ manifest: id })
    for (const size of [data.length - 1, data.length + 1]) {
      const bad = stream(size)
      bad.push(data)
      bad.push(null)
      await expect(handle(bad, 'review')).rejects.toMatchObject({ status: 400 })
    }
    expect(writer.publish).not.toHaveBeenCalled()

    // Optional x-xp-object-format header is validated and forwarded cleanly.
    const sha256Req = Object.assign(new Readable({ read() {} }), {
      headers: {
        'content-type': binary,
        'content-length': String(data.length),
        'x-xp-manifest': id,
        'x-xp-repo': 'page',
        'x-xp-node': 'http://127.0.0.1:4191',
        'x-xp-object-format': 'sha256',
      },
    }) as unknown as IncomingMessage
    sha256Req.push(data)
    sha256Req.push(null)
    await handle(sha256Req, 'publish')
    expect(writer.publish).toHaveBeenCalledWith(expect.objectContaining({ objectFormat: 'sha256' }))

    const badFormatReq = Object.assign(new Readable({ read() {} }), {
      headers: {
        'content-type': binary,
        'content-length': String(data.length),
        'x-xp-manifest': id,
        'x-xp-repo': 'page',
        'x-xp-node': 'http://127.0.0.1:4191',
        'x-xp-object-format': 'md5',
      },
    }) as unknown as IncomingMessage
    await expect(handle(badFormatReq, 'publish')).rejects.toMatchObject({ status: 400 })
  })
})
