import '../../../../../player/src/lib/browser-mldsa.ts'
import { verificationMessage } from '../../../lib/verification-message.ts'
import { ScopeRefusal } from '../../downloads/_domain/scope-report.ts'
import { compareDrafts, type CompareDrafts } from './draft-diff.ts'
import { run, type Request } from './inspect.ts'

import { verifyRegistry, recover, checkServerOwners, type RecoveryRequest } from './recovery.ts'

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
            : data.op === 'serverOwners'
              ? await checkServerOwners(data.search, (progress) => send({ progress }))
              : data.op === 'draftDiff'
                ? await compareDrafts(data)
                : await run(data, (progress) => send({ progress }))
      send({ ok: true, result })
    } catch (error) {
      if (error instanceof ScopeRefusal) {
        send({
          ok: false,
          message: error.message,
          problem: error.problem,
          evidenceRefusal: error.evidenceRefusal,
          trustIgnored: error.trustIgnored,
        })
        return
      }
      // JSON.parse may include part of the selected private file in a SyntaxError.
      const message =
        error instanceof SyntaxError
          ? 'One of the files contains invalid JSON. Check that you selected the correct files.'
          : error instanceof Error
            ? error.message
            : 'Cannot read the package.'
      // An archive path may contain words that resemble a CLI instruction.
      send({ ok: false, message: data.op === 'sourceArchive' ? message : verificationMessage(message) })
    }
  },
  { once: true },
)
// A dedicated worker can only reply to its creator. Worker.postMessage takes transferables, not an origin.
function send(message: unknown) {
  self.postMessage(message, { transfer: [] })
}
