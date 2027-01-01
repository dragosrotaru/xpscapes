import {
  MAX_PROMPT_RECORD_BYTES,
  PROMPT_ID_RE,
  PROMPT_NAMESPACE,
  XPSCAPES_APPLICATION,
  derivePromptId,
  keyLine,
  readPromptBody,
  readPublicKey,
  recordId,
  verifySignature,
  type SignedPromptStatement,
} from '../../../deps.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import {
  assertVerifiedHumanSigner,
  decodeBase64Bounded,
  ensureIdentityOnNode,
  fetchNodeJson,
  verifyAuthorKeyLog,
  type KeyLogCache,
} from '../../pkg/_services/node-api.ts'
import type { Identity } from '../../identity/_repo/home.ts'
import type { VerifiedNodePrompt } from '../_domain/prompt.ts'

const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_SINGLE_BYTES = 256 * 1024
const MAX_SIGNATURE_LEN = 32_768
const MAX_KEY_LEN = 16_384
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/

/**
 * STRICT VERIFY-BEFORE-PARSE for a prompt returned by a node:
 * 1. Bounded base64 decode & signer shape/size validation
 * 2. SSHSIG signature verification BEFORE decoding `csexp1`
 * 3. Canonical `readPromptBody` decode & strict `visibility === 'venue'` privacy check
 * 4. Statement ID (`stmt1:`) & Prompt ID (`prompt1:`) exact cross-check
 * 5. Author KeyLog verification + `signerAt` + `meetsHumanCustody`
 */
async function verifyNodePrompt(
  origin: string,
  raw: unknown,
  env: Env,
  logCache: KeyLogCache,
): Promise<VerifiedNodePrompt> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure('The node returned a malformed prompt object.')
  }
  const obj = raw as Record<string, unknown>
  const stmt = obj.statement as Record<string, unknown> | undefined
  if (
    typeof obj.id !== 'string' ||
    !STMT_ID_RE.test(obj.id) ||
    typeof obj.prompt !== 'string' ||
    !PROMPT_ID_RE.test(obj.prompt) ||
    !stmt ||
    typeof stmt !== 'object' ||
    typeof stmt.recordBytesBase64 !== 'string' ||
    !stmt.signer ||
    typeof stmt.signer !== 'object'
  ) {
    throw new Failure('The node returned a prompt without a valid signed statement.')
  }
  const signer = stmt.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new Failure('The node returned a malformed prompt signer.')
  }
  if (signer.signature.length > MAX_SIGNATURE_LEN || signer.key.length > MAX_KEY_LEN) {
    throw new Failure('The node returned an oversized prompt signer.')
  }

  const bytes = decodeBase64Bounded(stmt.recordBytesBase64, MAX_PROMPT_RECORD_BYTES, 'prompt record')
  let normalizedKey: string
  let keyBlob: Uint8Array
  try {
    normalizedKey = keyLine(signer.key)
    keyBlob = readPublicKey(normalizedKey).blob
  } catch {
    throw new Failure('The node returned an invalid signer public key in prompt statement.')
  }

  // STRICT VERIFY-BEFORE-PARSE: verify hardware SSHSIG BEFORE decoding csexp1!
  const sigCheck = await verifySignature(signer.signature, bytes, {
    namespace: PROMPT_NAMESPACE,
    key: keyBlob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new Failure(`Prompt signature failed verification: ${sigCheck.reason ?? sigCheck.status}`)
  }

  const [expectedPromptId, expectedStmtId] = await Promise.all([derivePromptId(bytes), recordId('stmt1', bytes)])
  if (expectedStmtId !== obj.id) {
    throw new Failure(`The node returned mismatched prompt statement ID ${obj.id} (expected ${expectedStmtId}).`)
  }
  if (expectedPromptId !== obj.prompt) {
    throw new Failure(`The node returned mismatched prompt ID ${obj.prompt} (expected ${expectedPromptId}).`)
  }

  let record
  try {
    record = readPromptBody(bytes)
  } catch (error) {
    throw new Failure(`The node returned an invalid prompt record: ${reason(error)}`)
  }
  if (record.visibility !== 'venue') {
    throw new Failure(`The node returned a non-venue prompt (${record.visibility}); refusing.`)
  }

  const authorState = await verifyAuthorKeyLog(origin, record.author, env, logCache)
  assertVerifiedHumanSigner(authorState, signer.keylog, normalizedKey, expectedStmtId, 'Prompt author')

  return {
    id: expectedStmtId,
    prompt: expectedPromptId,
    record,
    statement: {
      recordBytesBase64: stmt.recordBytesBase64,
      signer: { key: normalizedKey, keylog: signer.keylog, signature: signer.signature },
    },
    savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : record.issued,
  }
}

export async function listNodePrompts(
  origin: string,
  env: Env,
  filters: { tag?: string; author?: string; q?: string; limit?: number } = {},
): Promise<VerifiedNodePrompt[]> {
  const params = new URLSearchParams()
  if (filters.tag) params.set('tag', filters.tag)
  if (filters.author) params.set('author', filters.author)
  if (filters.q) params.set('q', filters.q)
  if (filters.limit !== undefined) params.set('limit', String(filters.limit))
  const query = params.toString()
  const res = await fetchNodeJson(origin, `/api/v1/prompts${query ? '?' + query : ''}`, env, {
    maxBytes: MAX_LIST_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return []
  const list = (res.data as Record<string, unknown>).prompts
  if (!Array.isArray(list)) return []
  const logCache: KeyLogCache = new Map()
  const out: VerifiedNodePrompt[] = []
  for (const item of list) {
    out.push(await verifyNodePrompt(origin, item, env, logCache))
  }
  return out
}

export async function publishSignedPrompt(
  origin: string,
  identity: Identity,
  statement: SignedPromptStatement,
  env: Env,
): Promise<VerifiedNodePrompt> {
  await ensureIdentityOnNode(origin, identity, env)
  const res = await fetchNodeJson(origin, '/api/v1/prompts', env, {
    method: 'POST',
    body: statement,
    maxBytes: MAX_SINGLE_BYTES,
  })
  return verifyNodePrompt(origin, res.data, env, new Map())
}
