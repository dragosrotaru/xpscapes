import { deepEqual, equal, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { loadSiteFile, siteFileLimit } from '../src/lib/site-file.ts'
import { offlinePage } from '../src/modules/author/_services/page.ts'
import { localReply } from '../src/modules/author/_services/model.ts'

function stream(chunks, init) {
  let cancelled = false
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    }),
    init,
  )
  return { response, cancelled: () => cancelled }
}

test('the homepage and offline player fetch only a complete file, with a deadline and no credentials', async (t) => {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    equal(ms, 60_000)
    return deadline.signal
  })
  const paths = ['/mirage.scape', '/story.template']
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url)
    equal(options.redirect, 'error')
    equal(options.referrerPolicy, 'no-referrer')
    equal(options.credentials, 'omit')
    equal(options.signal, deadline.signal)
    return new Response(new Uint8Array(siteFileLimit))
  })
  for (const path of paths) equal((await loadSiteFile(path)).length, siteFileLimit)
  deepEqual(requests, paths)
})

test('a false or missing length cannot hide an oversized response, and unread bodies are cancelled', async (t) => {
  const contents = [new Uint8Array(siteFileLimit), new Uint8Array(1)]
  const replies = [
    stream([], { headers: { 'content-length': String(siteFileLimit + 1) } }),
    stream(contents),
    stream(contents, { headers: { 'content-length': '1' } }),
    stream([], { status: 206 }),
    stream([], { status: 404 }),
  ]
  t.mock.method(globalThis, 'fetch', async () => replies[0].response)
  while (replies.length) {
    await rejects(loadSiteFile('/story.template'), /too large|complete file/)
    const { response, cancelled } = replies.shift()
    equal(cancelled(), true)
    equal(response.body.locked, false)
  }
})

test('unmounting and the deadline both cancel a pending request, including after the headers', async (t) => {
  const deadlines = []
  t.mock.method(AbortSignal, 'timeout', () => {
    const deadline = new AbortController()
    deadlines.push(deadline)
    return deadline.signal
  })
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
          },
        }),
      ),
  )
  const owner = new AbortController()
  const first = loadSiteFile('/mirage.scape', owner.signal)
  await Promise.resolve()
  owner.abort()
  await rejects(first, { name: 'AbortError' })
  await rejects(loadSiteFile('/mirage.scape', owner.signal), { name: 'AbortError' })
  equal(fetch.mock.callCount(), 1)
  const second = loadSiteFile('/story.template')
  await Promise.resolve()
  deadlines.at(-1).abort(new DOMException('Timed out', 'TimeoutError'))
  await rejects(second, { name: 'TimeoutError' })
})

test('the offline editor refuses an empty or damaged template before creating the download', async (t) => {
  const bad = ['', new Uint8Array([255]), '>__STORY_BYTES__</script>'.repeat(2)]
  t.mock.method(globalThis, 'fetch', async () => new Response(bad.shift()))
  const file = new File(['example'], 'sample.scape')
  await rejects(offlinePage(file), /empty file/)
  await rejects(offlinePage(file), /encoded data/)
  await rejects(offlinePage(file), /Unexpected offline template/)
})

test('a local model error or oversized reply stops the stream and keeps its content out of messages', async (t) => {
  const cases = [
    stream([new TextEncoder().encode('private sentinel')], { status: 500 }),
    stream([], { headers: { 'content-length': '65537' } }),
  ]
  t.mock.method(globalThis, 'fetch', async () => cases[0].response)
  for (const expected of [/returned 500/, /64 KB/]) {
    await rejects(localReply('9999', 'local', '', 'example', [], new AbortController().signal), expected)
    equal(cases.shift().cancelled(), true)
  }
})
