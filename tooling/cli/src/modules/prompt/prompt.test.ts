import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROMPT_NAMESPACE, derivePromptId, encodePromptBody, type SignedPromptStatement } from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'

let t: TestEnv
const servers: Array<() => Promise<void>> = []

beforeEach(() => {
  t = testEnv()
})

afterEach(async () => {
  while (servers.length > 0) {
    const close = servers.pop()!
    await close()
  }
  t.cleanup()
})

async function startMockNode(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${port}`
}

describe('xpscapes prompt create & list', () => {
  it('creates signed local private prompts, refuses sending private/circle prompts to a public node, and publishes/lists venue prompts', async () => {
    const identity = await makeIdentity(t, { hybrid: false })

    // 1. Local private prompt written to --out
    const outFile = join(t.dir, 'private.prompt.json')
    expect(
      await start(
        [
          'prompt',
          'create',
          '--text',
          'Slow FM bells with stereo spring reverb.',
          '--title',
          'FM Bells',
          '--tag',
          'ambient',
          '--tag',
          'fm',
          '--visibility',
          'private',
          '--out',
          outFile,
          '--json',
        ],
        t.env,
      ),
    ).toBe(0)
    const createdPrivate = JSON.parse(t.takeOut())
    expect(createdPrivate.id).toMatch(/^prompt1:[0-9a-f]{64}$/)
    expect(createdPrivate.record.visibility).toBe('private')
    expect(existsSync(outFile)).toBe(true)
    const saved = JSON.parse(readFileSync(outFile, 'utf8'))
    expect(saved.id).toBe(createdPrivate.id)

    // 2. Refuses sending private or circle prompt to a public --node
    for (const vis of ['private', 'circle'] as const) {
      expect(
        await start(
          ['prompt', 'create', '--text', 'Keep secret.', '--visibility', vis, '--node', 'http://127.0.0.1:4192'],
          t.env,
        ),
      ).toBe(1)
      expect(t.takeErr()).toContain('cannot be published to a public node')
    }

    // 3. Publish venue prompt and list verified prompts from node
    const stored: Array<{ id: string; statement: SignedPromptStatement; savedAt: string }> = []
    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/identities/')) {
        res.end(JSON.stringify({ head: identity.state.head }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/prompts') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          void (async () => {
            const stmt = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SignedPromptStatement
            const bytes = Buffer.from(stmt.recordBytesBase64, 'base64')
            const id = await derivePromptId(bytes)
            const entry = { id, statement: stmt, savedAt: '2027-01-02T03:04:05.000Z' }
            stored.push(entry)
            res.statusCode = 201
            res.end(JSON.stringify(entry))
          })()
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/prompts') {
        res.end(JSON.stringify({ prompts: stored, total: stored.length }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Not found' }))
    })

    const env = { ...t.env, fetch: globalThis.fetch }
    const skillRef = 'pkg1:' + '5'.repeat(64)
    expect(
      await start(
        [
          'prompt',
          'create',
          '--text',
          'Build a dub chord echo chamber with tempo-synced feedback.',
          '--title',
          'Dub Echo Chamber',
          '--tag',
          'dub',
          '--skill',
          skillRef,
          '--visibility',
          'venue',
          '--node',
          nodeUrl,
          '--json',
        ],
        env,
      ),
    ).toBe(0)
    const createdVenue = JSON.parse(t.takeOut())
    expect(createdVenue.id).toMatch(/^prompt1:[0-9a-f]{64}$/)
    expect(createdVenue.node).toBe(nodeUrl)
    expect(stored).toHaveLength(1)

    // List verified prompts
    expect(await start(['prompt', 'list', '--node', nodeUrl, '--tag', 'dub', '--json'], env)).toBe(0)
    const listJson = JSON.parse(t.takeOut())
    expect(listJson.total).toBe(1)
    expect(listJson.prompts[0].id).toBe(createdVenue.id)
    expect(listJson.prompts[0].record.title).toBe('Dub Echo Chamber')
    expect(listJson.prompts[0].record.skills).toEqual([skillRef])

    // Plain-text prompt list output
    expect(await start(['prompt', 'list', '--node', nodeUrl], env)).toBe(0)
    const listText = t.takeOut()
    expect(listText).toContain('Dub Echo Chamber')
    expect(listText).toContain(createdVenue.id)
  })

  it('refuses a lying node that returns a non-venue prompt on prompt list', async () => {
    const sk = testKey('sk-ed25519')
    const author = 'keylog1:' + 'c'.repeat(64)
    const privateBytes = encodePromptBody({
      v: 1,
      kind: 'prompt',
      author,
      text: 'Leaked private prompt',
      visibility: 'private',
      issued: '2027-01-02T03:00:00.000Z',
    })
    const leakedId = await derivePromptId(privateBytes)
    const nodeUrl = await startMockNode((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          prompts: [
            {
              id: leakedId,
              statement: {
                recordBytesBase64: toBase64(privateBytes),
                signer: {
                  key: sk.publicKey,
                  keylog: 'keylog1:' + '9'.repeat(64),
                  signature: sk.sign(privateBytes, PROMPT_NAMESPACE),
                },
              },
              savedAt: '2027-01-02T03:00:00.000Z',
            },
          ],
          total: 1,
        }),
      )
    })

    const env = { ...t.env, fetch: globalThis.fetch }
    expect(await start(['prompt', 'list', '--node', nodeUrl], env)).toBe(1)
    expect(t.takeErr()).toContain('non-venue prompt')
  })
})
