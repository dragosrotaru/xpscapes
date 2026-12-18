import { nonce, NODE_KEY, verifyChallenge } from '../_domain/liveness.ts'
import { verifyOperator, verifyTombstones } from '../_domain/operator.ts'
import { nodeApi } from './node-api.ts'

export async function nodeStatus(address: string, expectedKey: string, signal: AbortSignal) {
  const api = nodeApi(address, signal)
  const nodeKey = expectedKey.trim() || undefined
  if (nodeKey && !NODE_KEY.test(nodeKey)) throw Error('Use the full node ID starting with nodekey1:.')
  const token = nonce()
  const live = await verifyChallenge(await api.challenge(token), { origin: api.origin, nonce: token, nodeKey })
  const read = api.read
  try {
    const statement = await read('/api/v1/operator')
    if (statement === undefined)
      return { live, warning: 'This node has no operator statement. Removal notices cannot be verified.' }
    const operator = await verifyOperator(statement, live.nodeKey, api.origin, read)
    const { id, operator: person, region, roles, expires } = operator
    const info = { id, person, region, roles, expires }
    try {
      const removed = await verifyTombstones(await read('/api/v1/tombstones'), live.nodeKey, operator)
      return { live, info, removed }
    } catch {
      signal.throwIfAborted()
      return { live, info, warning: 'Could not verify the removal notices. The list is unavailable.' }
    }
  } catch {
    signal.throwIfAborted()
    return { live, warning: 'Could not verify the operator statement. The operator and removal notices are unknown.' }
  }
}
