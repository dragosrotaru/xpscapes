import { base64 } from './public-record.ts'
import { domainSha256 } from '../../../../../../packages/protocol/src/modules/canonical/_domain/canonical.ts'
import { decodeRecord } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'

export const NODE_KEY = /^nodekey1:[0-9a-f]{64}$/
const domain = new TextEncoder().encode('xpscapes-node-challenge@1\0')

export function nonce() {
  const random = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('')
}

// The key in the reply proves possession. Only a separately supplied ID can identify an expected node.
export async function verifyChallenge(
  input: unknown,
  expected: {
    origin: string
    nonce: string
    nodeKey?: string
  },
  now = Date.now(),
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid challenge response.')
  const row = input as Record<string, unknown>
  const spki = base64(row.publicKeySpkiBase64, 44)
  const nodeKey = 'nodekey1:' + (await domainSha256('xpscapes:nodekey1', spki))
  if (spki.length !== 44 || row.nodeKey !== nodeKey || (expected.nodeKey !== undefined && nodeKey !== expected.nodeKey))
    throw Error('The node key does not match.')
  const body = base64(row.recordBytesBase64, 16384)
  const signature = base64(row.signatureBase64, 64)
  const signed = new Uint8Array(domain.length + body.length)
  signed.set(domain)
  signed.set(body, domain.length)
  const key = await crypto.subtle.importKey('spki', spki, 'Ed25519', false, ['verify'])
  if (signature.length !== 64 || !(await crypto.subtle.verify('Ed25519', key, signature, signed)))
    throw Error('Invalid node signature.')
  const record = decodeRecord(body)
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw Error('Invalid signed challenge.')
  const data = record as Record<string, unknown>
  if (
    Object.keys(data).length !== 6 ||
    data.v !== 1 ||
    data.kind !== 'node-challenge' ||
    data.nodeKey !== nodeKey ||
    data.nonce !== expected.nonce ||
    data.origin !== expected.origin
  )
    throw Error('The reply does not match this request.')
  if (
    typeof data.issued !== 'string' ||
    !Number.isFinite(Date.parse(data.issued)) ||
    new Date(data.issued).toISOString() !== data.issued ||
    Math.abs(Date.parse(data.issued) - now) > 300000
  )
    throw Error('Check your clock. The node time differs by more than five minutes or is invalid.')
  return { nodeKey, issued: data.issued, matched: expected.nodeKey !== undefined }
}
