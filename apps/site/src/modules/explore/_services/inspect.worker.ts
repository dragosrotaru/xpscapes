import { run, type Request } from './inspect.ts'

// One operation per worker, so replacing the input also stops any work for the previous package.
self.addEventListener(
  'message',
  async ({ data }: MessageEvent<Request>) => {
    try {
      const result = await run(data)
      send({ ok: true, result })
    } catch (error) {
      send({ ok: false, message: error instanceof Error ? error.message : 'Cannot read the package.' })
    }
  },
  { once: true },
)
// A dedicated worker can only reply to its creator. Worker.postMessage takes transferables, not an origin.
function send(message: unknown) {
  self.postMessage(message, { transfer: [] })
}
