import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import test from 'node:test'
import { readPromptsChannel } from './prompts-api.ts'

async function withServer(handler, run) {
  const srv = createServer(handler)
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  const origin = `http://127.0.0.1:${port}`
  try {
    await run(origin)
  } finally {
    srv.closeAllConnections()
    await new Promise((resolve) => srv.close(resolve))
  }
}

test('readPromptsChannel allows 404 on /api/v1/prompts when /api/v1/venues is reachable', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [], nextCursor: null }))
        return
      }
      res.writeHead(404)
      res.end()
    },
    async (origin) => {
      const result = await readPromptsChannel(origin, new AbortController().signal)
      assert.equal(result.origin, origin)
      assert.equal(result.promptsEndpointAvailable, false)
      assert.deepEqual(result.prompts, [])
    },
  )
})

test('readPromptsChannel throws on 500 or 302 redirect so OFFICIAL_NODES failover triggers', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(302, { Location: 'https://evil.example.org/api/v1/prompts' })
      res.end()
    },
    async (origin) => {
      await assert.rejects(() => readPromptsChannel(origin, new AbortController().signal))
    },
  )

  await withServer(
    (req, res) => {
      if (req.url === '/api/v1/venues') {
        res.writeHead(503)
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    },
    async (origin) => {
      await assert.rejects(() => readPromptsChannel(origin, new AbortController().signal))
    },
  )
})
