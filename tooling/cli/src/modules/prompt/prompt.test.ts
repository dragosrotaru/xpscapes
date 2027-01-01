import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PROMPT_NAMESPACE,
  derivePromptId,
  encodePromptBody,
  recordId,
  verifyLog,
  type SignedPromptStatement,
} from '../../deps.ts'
import { inception, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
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

describe('xpscapes prompt create & list (cryptographically verified)', () => {
  it('creates signed local private prompts without overwriting --out, refuses sending private/circle to a public node, and publishes/lists verified venue prompts', async () => {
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
    expect(createdPrivate.id).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(createdPrivate.prompt).toMatch(/^prompt1:[0-9a-f]{64}$/)
    expect(createdPrivate.record.visibility).toBe('private')
    expect(existsSync(outFile)).toBe(true)
    const saved = JSON.parse(readFileSync(outFile, 'utf8'))
    expect(saved.prompt).toBe(createdPrivate.prompt)

    // P1-8: Refuses overwriting existing --out file
    expect(
      await start(['prompt', 'create', '--text', 'Another prompt', '--visibility', 'private', '--out', outFile], t.env),
    ).toBe(1)
    expect(t.takeErr()).toContain('is there already')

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

    // 3. Publish venue prompt and list verified prompts from node (canonical wire contract)
    const stored: Array<{ id: string; prompt: string; statement: SignedPromptStatement; savedAt: string }> = []
    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/identities/')) {
        res.end(
          JSON.stringify({
            person: identity.config.person,
            head: identity.state.head,
            log: logToJson(identity.log),
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/prompts') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          void (async () => {
            const stmt = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SignedPromptStatement
            const bytes = Buffer.from(stmt.recordBytesBase64, 'base64')
            const [promptId, stmtId] = await Promise.all([derivePromptId(bytes), recordId('stmt1', bytes)])
            const entry = { id: stmtId, prompt: promptId, statement: stmt, savedAt: '2027-01-02T03:04:05.000Z' }
            stored.push(entry)
            res.statusCode = 201
            res.end(JSON.stringify(entry))
          })()
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/prompts') {
        res.end(JSON.stringify({ prompts: stored, total: stored.length, nextCursor: null }))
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
    expect(createdVenue.id).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(createdVenue.prompt).toMatch(/^prompt1:[0-9a-f]{64}$/)
    expect(createdVenue.node).toBe(nodeUrl)
    expect(stored).toHaveLength(1)

    // Invalid --author on prompt list is rejected as wrongUse (exit 2)
    expect(await start(['prompt', 'list', '--node', nodeUrl, '--author', 'bad-author'], env)).toBe(2)
    expect(t.takeErr()).toContain('keylog1:')

    // List verified prompts
    expect(await start(['prompt', 'list', '--node', nodeUrl, '--tag', 'dub', '--json'], env)).toBe(0)
    const listJson = JSON.parse(t.takeOut())
    expect(listJson.total).toBe(1)
    expect(listJson.prompts[0].id).toBe(createdVenue.id)
    expect(listJson.prompts[0].prompt).toBe(createdVenue.prompt)
    expect(listJson.prompts[0].record.title).toBe('Dub Echo Chamber')
    expect(listJson.prompts[0].record.skills).toEqual([skillRef])

    // Plain-text prompt list output
    expect(await start(['prompt', 'list', '--node', nodeUrl], env)).toBe(0)
    const listText = t.takeOut()
    expect(listText).toContain('Dub Echo Chamber')
    expect(listText).toContain(createdVenue.prompt)
  })

  it('refuses forged signatures and non-venue prompts returned by a malicious node on prompt list', async () => {
    const sk = testKey('sk-ed25519')
    const log = [await inception([sk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const checked = await verifyLog(log)
    if (checked.status !== 'valid') throw new Error(checked.reason)

    const venueBytes = encodePromptBody({
      v: 1,
      kind: 'prompt',
      author: checked.state.person,
      text: 'Tampered venue prompt',
      visibility: 'venue',
      issued: '2027-01-02T03:00:00.000Z',
    })
    const [venuePromptId, venueStmtId] = await Promise.all([derivePromptId(venueBytes), recordId('stmt1', venueBytes)])

    const privateBytes = encodePromptBody({
      v: 1,
      kind: 'prompt',
      author: checked.state.person,
      text: 'Leaked private prompt',
      visibility: 'private',
      issued: '2027-01-02T03:00:00.000Z',
    })
    const [leakedPromptId, leakedStmtId] = await Promise.all([
      derivePromptId(privateBytes),
      recordId('stmt1', privateBytes),
    ])

    let mode: 'forged' | 'private' = 'forged'

    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname.startsWith('/api/v1/identities/')) {
        res.end(JSON.stringify({ person: checked.state.person, head: checked.state.head, log: logToJson(log) }))
        return
      }
      if (mode === 'forged') {
        res.end(
          JSON.stringify({
            prompts: [
              {
                id: venueStmtId,
                prompt: venuePromptId,
                statement: {
                  recordBytesBase64: toBase64(venueBytes),
                  signer: {
                    key: sk.publicKey,
                    keylog: checked.state.head,
                    signature: '-----BEGIN SSH SIGNATURE-----\nforged\n-----END SSH SIGNATURE-----',
                  },
                },
                savedAt: '2027-01-02T03:00:00.000Z',
              },
            ],
            total: 1,
            nextCursor: null,
          }),
        )
        return
      }
      res.end(
        JSON.stringify({
          prompts: [
            {
              id: leakedStmtId,
              prompt: leakedPromptId,
              statement: {
                recordBytesBase64: toBase64(privateBytes),
                signer: {
                  key: sk.publicKey,
                  keylog: checked.state.head,
                  signature: sk.sign(privateBytes, PROMPT_NAMESPACE),
                },
              },
              savedAt: '2027-01-02T03:00:00.000Z',
            },
          ],
          total: 1,
          nextCursor: null,
        }),
      )
    })

    const env = { ...t.env, fetch: globalThis.fetch }

    // 1. Forged signature rejected BEFORE parse!
    expect(await start(['prompt', 'list', '--node', nodeUrl], env)).toBe(1)
    expect(t.takeErr()).toContain('signature failed verification')

    // 2. Validly signed but non-venue prompt rejected!
    mode = 'private'
    expect(await start(['prompt', 'list', '--node', nodeUrl], env)).toBe(1)
    expect(t.takeErr()).toContain('non-venue prompt')
  })
})
