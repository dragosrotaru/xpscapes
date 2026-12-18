import { compareDrafts, type CompareDrafts } from './draft-diff.ts'
import { run, type Request } from './inspect.ts'

import { verifyRegistry, recover, type RecoveryRequest } from './recovery.ts'

// One operation per worker, so replacing the input also stops any work for the previous package.
self.addEventListener(
  'message',
  async ({ data }: MessageEvent<Request | RecoveryRequest | CompareDrafts>) => {
    try {
      const result =
        data.op === 'registry'
          ? await verifyRegistry(data.files)
          : data.op === 'recover'
            ? await recover(data.search, (progress) => send({ progress }))
            : data.op === 'draftDiff'
              ? await compareDrafts(data)
              : await run(data)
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
