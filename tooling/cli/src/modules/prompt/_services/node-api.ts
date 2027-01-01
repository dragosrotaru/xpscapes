import {
  BodyTooLarge,
  derivePromptId,
  readBoundedBody,
  readPromptBody,
  type SignedPromptStatement,
} from '../../../deps.ts'
import { fromBase64, text } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { ensureIdentityOnNode } from '../../pkg/_services/node-api.ts'
import type { Identity } from '../../identity/_repo/home.ts'
import type { VerifiedNodePrompt } from '../_domain/prompt.ts'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_SINGLE_BYTES = 256 * 1024

async function fetchJson(
  origin: string,
  path: string,
  env: Env,
  options: { method?: 'GET' | 'POST'; body?: unknown; maxBytes?: number; allow404?: boolean } = {},
): Promise<{ status: number; data: unknown }> {
  const method = options.method ?? 'GET'
  const target = `${origin}${path}`
  let response: Response
  try {
    response = await env.fetch(target, {
      method,
      headers:
        method === 'POST'
          ? { Accept: 'application/json', 'Content-Type': 'application/json' }
          : { Accept: 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Failure(`Could not reach the node at ${origin}: ${reason(error)}`)
  }

  if (options.allow404 && response.status === 404) {
    await response.body?.cancel().catch(() => {})
    return { status: 404, data: null }
  }

  let bodyText: string
  try {
    bodyText = text(await readBoundedBody(response, options.maxBytes ?? MAX_LIST_BYTES))
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new Failure(`The node at ${origin} sent a response exceeding the safety limit on ${path}.`)
    }
    throw new Failure(`Could not read ${path} from ${origin}: ${reason(error)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText) as unknown
  } catch {
    throw new Failure(`The node at ${origin} returned invalid JSON for ${path}.`)
  }

  if (!response.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).error === 'string'
        ? (parsed as Record<string, unknown>).error
        : `HTTP ${response.status}`
    throw new Failure(`The node at ${origin} refused ${method} ${path} (${response.status}): ${errMsg}`)
  }

  return { status: response.status, data: parsed }
}

async function verifyNodePrompt(raw: unknown): Promise<VerifiedNodePrompt> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure('The node returned a malformed prompt object.')
  }
  const obj = raw as Record<string, unknown>
  const stmt = obj.statement as Record<string, unknown> | undefined
  if (
    typeof obj.id !== 'string' ||
    !stmt ||
    typeof stmt !== 'object' ||
    typeof stmt.recordBytesBase64 !== 'string' ||
    !stmt.signer ||
    typeof stmt.signer !== 'object'
  ) {
    throw new Failure('The node returned a prompt without a signed statement.')
  }
  const bytes = fromBase64(stmt.recordBytesBase64)
  const expectedId = await derivePromptId(bytes)
  if (expectedId !== obj.id) {
    throw new Failure(`The node returned mismatched prompt ID ${obj.id} (expected ${expectedId}).`)
  }
  const record = readPromptBody(bytes)
  if (record.visibility !== 'venue') {
    throw new Failure(`The node returned a non-venue prompt (${record.visibility}); refusing.`)
  }
  const signer = stmt.signer as Record<string, unknown>
  if (typeof signer.key !== 'string' || typeof signer.keylog !== 'string' || typeof signer.signature !== 'string') {
    throw new Failure('The node returned a malformed prompt signer.')
  }
  return {
    id: expectedId,
    ...(typeof obj.statementId === 'string' ? { statementId: obj.statementId } : {}),
    record,
    statement: {
      recordBytesBase64: stmt.recordBytesBase64,
      signer: { key: signer.key, keylog: signer.keylog, signature: signer.signature },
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
  const res = await fetchJson(origin, `/api/v1/prompts${query ? '?' + query : ''}`, env, {
    maxBytes: MAX_LIST_BYTES,
    allow404: true,
  })
  if (res.status === 404 || !res.data || typeof res.data !== 'object') return []
  const list = (res.data as Record<string, unknown>).prompts
  if (!Array.isArray(list)) return []
  const out: VerifiedNodePrompt[] = []
  for (const item of list) {
    out.push(await verifyNodePrompt(item))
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
  const res = await fetchJson(origin, '/api/v1/prompts', env, {
    method: 'POST',
    body: statement,
    maxBytes: MAX_SINGLE_BYTES,
  })
  return verifyNodePrompt(res.data)
}
