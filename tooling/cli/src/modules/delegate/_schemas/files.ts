import { readPublicKey, type PersonSignature } from '../../../deps.ts'
import { fromBase64, toBase64 } from '../../shared/_domain/bytes.ts'
import { PERSON, matching, record, string, whole } from '../../shared/_domain/shape.ts'
import { DRAFT } from '../_domain/draft.ts'

/**
 * The two JSON files of a delegation. A reader refuses a field that is missing, unknown or of the wrong form.
 *
 * - The delegation file: the exact bytes of the grant and the signature of the person.
 * - The draft file: the exact bytes of the work, its numbered place, the signature of the agent and the grant.
 */

export type Delegation = { bytes: Uint8Array; signer: PersonSignature }
export type DelegationJson = { bytes: string; signer: PersonSignature }

export type DraftFile = {
  work: Uint8Array
  kind: typeof DRAFT
  number: number
  namespace: string
  agentSignature: string
  delegation: Delegation
}
export type DraftJson = Omit<DraftFile, 'work' | 'delegation'> & { work: string; delegation: DelegationJson }

const MAX_GRANT = 64 * 1024
const MAX_WORK = 16 * 1024
const MAX_SIGNATURE = 32 * 1024
/** The largest file of each kind that a command reads. */
export const MAX_FILE = 512 * 1024

function keyText(input: unknown, name: string): string {
  const line = string(input, name, MAX_SIGNATURE)
  try {
    readPublicKey(line)
  } catch {
    throw Error(`${name} is not a public key.`)
  }
  return line
}

export function delegationToJson(delegation: Delegation): DelegationJson {
  const { key, keylog, signature } = delegation.signer
  return { bytes: toBase64(delegation.bytes), signer: { key, keylog, signature } }
}

export function delegationFromJson(input: unknown): Delegation {
  const d = record(input, ['bytes', 'signer'])
  const s = record(d.signer, ['key', 'keylog', 'signature'])
  return {
    bytes: fromBase64(string(d.bytes, 'bytes', MAX_GRANT)),
    signer: {
      key: keyText(s.key, 'The key of the person'),
      // The head of a key log has the same form as the ID of a person.
      keylog: matching(s.keylog, 'keylog', PERSON),
      signature: string(s.signature, 'signature', MAX_SIGNATURE),
    },
  }
}

export function draftToJson(draft: DraftFile): DraftJson {
  return {
    work: toBase64(draft.work),
    kind: draft.kind,
    number: draft.number,
    namespace: draft.namespace,
    agentSignature: draft.agentSignature,
    delegation: delegationToJson(draft.delegation),
  }
}

export function draftFromJson(input: unknown): DraftFile {
  const d = record(input, ['work', 'kind', 'number', 'namespace', 'agentSignature', 'delegation'])
  if (d.kind !== DRAFT) throw Error(`kind must be ${DRAFT}.`)
  return {
    work: fromBase64(string(d.work, 'work', MAX_WORK)),
    kind: DRAFT,
    number: whole(d.number, 'number', 1),
    namespace: string(d.namespace, 'namespace', 128),
    agentSignature: string(d.agentSignature, 'agentSignature', MAX_SIGNATURE),
    delegation: delegationFromJson(d.delegation),
  }
}
