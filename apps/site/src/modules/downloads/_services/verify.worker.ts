import '../../../../../player/src/lib/browser-mldsa.ts'
import { type Problem, ScopeRefusal } from '../_domain/scope-report.ts'
import { ApprovalEnded, readDescription, type DescriptionFiles } from './verify.ts'

export type Reply =
  | { ok: true; description: Awaited<ReturnType<typeof readDescription>> }
  | { ok: false; message: string }
  | { ok: false; check: Problem; evidenceRefusal: string | null }

export async function runWorkerCheck(files: DescriptionFiles): Promise<Reply> {
  try {
    return { ok: true, description: await readDescription(files) }
  } catch (error) {
    if (error instanceof ScopeRefusal)
      return { ok: false, check: error.problem, evidenceRefusal: error.evidenceRefusal }
    if (error instanceof ApprovalEnded)
      return {
        ok: false,
        check: { status: 'cannot-verify', code: error.code, reason: error.message, need: [] },
        evidenceRefusal: error.evidenceRefusal,
      }
    // A parser error can include the contents of a file.
    const message =
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : 'Check the description and proof files.'
    return { ok: false, message }
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener(
    'message',
    async ({ data }: MessageEvent<DescriptionFiles>) => {
      self.postMessage(await runWorkerCheck(data), { transfer: [] })
    },
    { once: true },
  )
}
