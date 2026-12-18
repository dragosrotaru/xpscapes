import { nodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'

const allowed = /^\/api\/v1\/(?:operator|tombstones|venues|identities\/keylog1(?::|%3A)[0-9a-f]{64})$/
const MiB = 1024 * 1024

// One budget per user action, including all public logs requested while verifying a collection.
export function nodeApi(address: string, signal: AbortSignal) {
  const origin = nodeOrigin(address)
  let remaining = 8 * MiB
  let requests = 0
  async function request(path: string, challenge?: string): Promise<unknown> {
    if (++requests > 40 || remaining <= 0) throw Error('This node returned too many records.')
    const response = await fetch(origin + path, {
      ...(challenge === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nonce: challenge }),
          }),
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      if (path === '/api/v1/operator' && response.status === 404) return undefined
      throw Error('The node returned HTTP ' + response.status + '.')
    }
    const limit = Math.min(remaining, challenge === undefined ? 2 * MiB : 32 * 1024)
    const reader = response.body.getReader()
    const tooLarge = (): never => {
      void reader.cancel().catch(() => {})
      throw Error('The node response is too large.')
    }
    if (Number(response.headers.get('content-length')) > limit) tooLarge()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let text = '',
      total = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      remaining -= value.byteLength
      if (total > limit) tooLarge()
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  }
  return {
    origin,
    challenge: (nonce: string) => request('/api/v1/challenge', nonce),
    async read(path: string) {
      if (!allowed.test(path)) throw Error('Unexpected node route.')
      return request(path)
    },
  }
}
