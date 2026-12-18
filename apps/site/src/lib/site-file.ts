import { readBoundedBytes } from '../../../../packages/protocol/src/modules/node/_services/public-api.ts'

// Both files ship with the website. This limit is independent of user packages in Explorer.
export const siteFileLimit = 4 * 1024 * 1024

export async function loadSiteFile(path: '/mirage.scape' | '/story.template', cancel?: AbortSignal) {
  const deadline = AbortSignal.timeout(60_000)
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline
  signal.throwIfAborted()
  const response = await fetch(path, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  })
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {})
    throw Error('Could not load the complete file.')
  }
  const data = await readBoundedBytes(response, siteFileLimit)
  signal.throwIfAborted()
  if (!data.length) throw Error('The website returned an empty file.')
  return data
}
