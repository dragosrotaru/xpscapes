import { verifyPerson, invalid, fields, base64 } from './public-record.ts'
import {
  keyLine,
  signerAt,
  type LogState,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/keylog.ts'
import {
  readPublicKey,
  verifySignature,
  XPSCAPES_APPLICATION,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import {
  headHasHardwareDevice,
  isHardwareSuite,
  meetsHumanCustody,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/suites.ts'
import { decodeRecord, recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { sameNodeOrigin } from '../../../../../../packages/protocol/src/modules/node/_domain/address.ts'

const personId = /^keylog1:[0-9a-f]{64}$/
const nodeId = /^nodekey1:[0-9a-f]{64}$/
const roles = new Set(['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'])
const skew = 15 * 60_000
const maxSpan = 180 * 86_400_000

function time(value: string) {
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) invalid()
  return Date.parse(value)
}

// Only the signed bytes supply fields. The server also sends an unsigned copy under "record".
async function statement(input: unknown, nodeKey: string, kind: 'node-operator' | 'node-tombstone') {
  const item = fields(input)
  const body = fields(item.statement)
  const { key, keylog, signature } = fields(body.signer)
  if (
    typeof key !== 'string' ||
    key.length > 16384 ||
    typeof keylog !== 'string' ||
    !personId.test(keylog) ||
    typeof signature !== 'string' ||
    signature.length > 32768
  )
    invalid()
  const bytes = base64(body.recordBytesBase64, kind === 'node-operator' ? 32768 : 16384)
  const device = keyLine(key)
  const result = await verifySignature(signature, bytes, {
    key: readPublicKey(device).blob,
    namespace: 'xpscapes-' + kind + '@1',
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (result.status !== 'valid') throw Error('Could not verify the node statement signature.')
  const id = await recordId('stmt1', bytes)
  if (id !== item.id) invalid()
  const record = fields(decodeRecord(bytes))
  const { operator, previous, sequence } = record
  const allowed =
    kind === 'node-operator'
      ? ['originHint', 'since', 'expires', 'roles', 'region', 'replaces']
      : ['targetKind', 'targetId', 'issued', 'reason']
  allowed.push('v', 'kind', 'nodeKey', 'operator', 'previous', 'sequence')
  if (
    Object.keys(record).some((k) => !allowed.includes(k)) ||
    record.v !== 1 ||
    record.kind !== kind ||
    record.nodeKey !== nodeKey ||
    !nodeId.test(nodeKey) ||
    typeof operator !== 'string' ||
    !personId.test(operator) ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    (sequence === 0 ? previous !== null : typeof previous !== 'string' || !/^stmt1:[0-9a-f]{64}$/.test(previous))
  )
    invalid()
  return { id, record, keylog, device, operator, sequence }
}

function authorize(state: LogState, signed: Awaited<ReturnType<typeof statement>>) {
  const { keylog, device, operator, id } = signed
  const check = signerAt(state, keylog, device, id)
  if (state.person !== operator || check.status !== 'valid')
    throw Error('The operator did not authorize this signature.')
  const hardware = state.entries
    .slice(check.at)
    .some(({ entry }) => entry.devices.includes(device) && headHasHardwareDevice(entry))
  if (!meetsHumanCustody(state.entries[check.at]!.entry, device) || (!isHardwareSuite(device) && hardware))
    throw Error('This operator must sign with a security key.')
}

// The endpoint provides one signed statement, not a full history or an independent trust anchor.
export async function verifyOperator(
  input: unknown,
  nodeKey: string,
  origin: string,
  read: (path: string) => Promise<unknown>,
  now = Date.now(),
) {
  const signed = await statement(input, nodeKey, 'node-operator')
  const { id, operator, sequence } = signed
  const { originHint, since, expires, region, roles: list, replaces } = signed.record
  if (
    typeof originHint !== 'string' ||
    !sameNodeOrigin(originHint, origin) ||
    typeof since !== 'string' ||
    typeof expires !== 'string' ||
    typeof region !== 'string' ||
    !region.trim() ||
    region.length > 64 ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(region) ||
    !Array.isArray(list) ||
    !list.length ||
    list.length > 8 ||
    list.some((r) => typeof r !== 'string' || !roles.has(r)) ||
    new Set(list).size !== list.length ||
    (replaces !== undefined && (typeof replaces !== 'string' || !nodeId.test(replaces) || replaces === nodeKey))
  )
    invalid()
  const start = time(since),
    end = time(expires)
  if (start > now + skew || end <= start || end - start > maxSpan || end - now > maxSpan || end <= now)
    throw Error('The operator statement is outside its validity period.')
  const state = await verifyPerson(await read('/api/v1/identities/' + encodeURIComponent(operator)), operator)
  authorize(state, signed)
  return { id, operator, sequence, nodeKey, originHint, region, roles: list as string[], since, expires, state }
}
export type VerifiedOperator = Awaited<ReturnType<typeof verifyOperator>>

export type VerifiedTombstone = {
  id: string
  sequence: number
  targetKind: 'repo' | 'venue' | 'vault'
  targetId: string
  reason?: string
  issued: string
}

const targets = {
  repo: /^[a-z0-9][a-z0-9._-]{0,63}$/,
  venue: /^venue1:[0-9a-f]{64}$/,
  vault: /^(?:env1|cipher1):[0-9a-f]{64}$/,
}

// Verify every link from zero. A valid prefix cannot prove that the node included every removal.
export async function verifyTombstones(input: unknown, nodeKey: string, operator: VerifiedOperator, now = Date.now()) {
  const { tombstones } = fields(input)
  if (
    !Array.isArray(tombstones) ||
    tombstones.length > 1024 ||
    operator.nodeKey !== nodeKey ||
    time(operator.expires) <= now
  )
    invalid()
  const results: VerifiedTombstone[] = []
  for (const row of tombstones) {
    const signed = await statement(row, nodeKey, 'node-tombstone')
    authorize(operator.state, signed)
    const { id, sequence } = signed
    const { targetKind, targetId, issued, reason, previous } = signed.record
    if (
      sequence !== results.length ||
      previous !== (results.at(-1)?.id ?? null) ||
      (targetKind !== 'repo' && targetKind !== 'venue' && targetKind !== 'vault') ||
      typeof targetId !== 'string' ||
      !targets[targetKind].test(targetId) ||
      typeof issued !== 'string' ||
      time(issued) > now + skew ||
      (reason !== undefined && (typeof reason !== 'string' || reason.length > 240 || /\p{Bidi_Control}/u.test(reason)))
    )
      invalid()
    results.push({ id, sequence, targetKind, targetId, issued, reason })
  }
  return results
}
