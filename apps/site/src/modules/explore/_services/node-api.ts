import { nodeApi as publicApi } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'

export function nodeApi(
  address: string,
  signal: AbortSignal,
  mode?: 'venues',
  request: typeof fetch = (url, options) => fetch(url, options),
) {
  return publicApi(address, signal, request, mode)
}
