import { nodeApi as publicApi } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'

export function nodeApi(address: string, signal: AbortSignal, mode?: 'venues') {
  return publicApi(address, signal, (url, options) => fetch(url, options), mode)
}
