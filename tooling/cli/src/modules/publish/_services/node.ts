import type { SignedJson } from '../../identity/_schemas/keylog.ts'
import { nodeAddress } from '../../identity/_schemas/config.ts'
import type { ProofJson } from '../../release/_schemas/proof.ts'
import type { OwnerPolicy } from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { MANIFEST, PERSON, STATEMENT } from '../../shared/_domain/shape.ts'
import { PROTOCOL } from '../_domain/request.ts'

/**
 * A small client of a node (`xpscapes-node@1`). The node has no accounts: each write carries a signature.
 * The client trusts no answer: it checks the type of each field before use and reads at most 1 MiB.
 */

const MAX_ANSWER = 1024 * 1024
const TIMEOUT = 30_000
const UPLOAD_TIMEOUT = 300_000
const MAX_TEXT = 300

type Answer = { status: number; body: unknown }

/** A release in the list of a repository on the node. */
export type Listed = { id: string; manifest: string; packageUrl?: string; proofUrl?: string }

export type Health = { gitBaseUrl?: string }

export type CreateRepo = { owner: string; key: string; keylog: string; requestBytes: string; signature: string }

export type ReleaseUpload = { packageBase64: string; proof: ProofJson; policy: OwnerPolicy }

export type NodeClient = {
  address: string
  health(): Promise<Health>
  /** The head of the key log that the node holds for the person, or nothing when the node has no log. */
  identity(person: string): Promise<string | undefined>
  register(keylog: SignedJson[]): Promise<void>
  /** The releases of a repository, or nothing when the node has no such repository. */
  repoReleases(repo: string): Promise<Listed[] | undefined>
  createRepo(request: CreateRepo, name: string): Promise<void>
  publishRelease(upload: ReleaseUpload, repo: string): Promise<'created' | 'duplicate'>
}

/**
 * A text from the node, safe to show in a terminal: no control characters, no full stop at the end and a short
 * length.
 */
export function plain(value: string): string {
  const clean = Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : char
  })
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/[.\s]+$/, '')
    .trim()
  return clean.length > MAX_TEXT ? clean.slice(0, MAX_TEXT) + '...' : clean
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The `error` text of an answer, or its status when it has none. */
function errorText(answer: Answer): string {
  const error = isObject(answer.body) ? answer.body.error : undefined
  return typeof error === 'string' && error ? plain(error) : `the node answered with status ${answer.status}`
}

/** Reads the body of an answer up to a limit. A larger body is refused before it is all read. */
async function readBody(response: Response, limit: number): Promise<Uint8Array> {
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > limit) {
    await response.body?.cancel()
    throw Error('The answer is too large.')
  }
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw Error('The answer is too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function parse(bytes: Uint8Array): unknown {
  if (!bytes.byteLength) return undefined
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

/** Resolves an address that the node gives against the address of the node. Only http and https are used. */
export function resolveAddress(value: string, base: string): string {
  const url = new URL(value, base + '/')
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Error(`${plain(value)} is not a web address.`)
  return url.href
}

function listed(input: unknown): Listed {
  if (!isObject(input)) throw Error('A release in the list is not an object.')
  const { id, manifest, packageUrl, proofUrl } = input
  if (typeof id !== 'string' || !STATEMENT.test(id)) throw Error('A release in the list has no valid ID.')
  if (typeof manifest !== 'string' || !MANIFEST.test(manifest))
    throw Error('A release in the list has no valid manifest.')
  return {
    id,
    manifest,
    ...(typeof packageUrl === 'string' ? { packageUrl } : {}),
    ...(typeof proofUrl === 'string' ? { proofUrl } : {}),
  }
}

export function nodeClient(fetch: typeof globalThis.fetch, address: string): NodeClient {
  async function call(method: 'GET' | 'POST', path: string, body?: unknown, timeout = TIMEOUT): Promise<Answer> {
    const url = address + path
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers:
          body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A node never sends the client to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      })
      return { status: response.status, body: parse(await readBody(response, MAX_ANSWER)) }
    } catch (error) {
      throw new Failure(
        `The node at ${address} gave no usable answer to ${method} ${path}: ${plain(reason(error))}. Check the address and the network, then try again.`,
      )
    }
  }

  return {
    address,

    async health() {
      const answer = await call('GET', '/health')
      const body = answer.body
      if (answer.status !== 200 || !isObject(body))
        throw new Failure(`${address} is not a node: /health gives status ${answer.status}. Check the address.`)
      if (body.protocol !== PROTOCOL) {
        const named = typeof body.protocol === 'string' ? plain(body.protocol) : 'no protocol'
        throw new Failure(`${address} speaks ${named}, not ${PROTOCOL}. Use a node of XP Scapes.`)
      }
      if (body.gitBaseUrl === undefined) return {}
      try {
        if (typeof body.gitBaseUrl !== 'string') throw Error('It is not a text.')
        return { gitBaseUrl: nodeAddress(resolveAddress(body.gitBaseUrl, address)) }
      } catch (error) {
        throw new Failure(`The node gives a Git address that this tool does not use: ${plain(reason(error))}.`)
      }
    },

    async identity(person) {
      const answer = await call('GET', '/api/v1/identities/' + encodeURIComponent(person))
      if (answer.status === 404) return undefined
      const head = isObject(answer.body) ? answer.body.head : undefined
      if (answer.status !== 200) throw new Failure(`The node cannot say if it knows you: ${errorText(answer)}.`)
      if (typeof head !== 'string' || !PERSON.test(head))
        throw new Failure('The node gives your key log with no valid head. Try another node.')
      return head
    },

    async register(keylog) {
      const answer = await call('POST', '/api/v1/identities', { keylog })
      if (answer.status === 200 || answer.status === 201) return
      if (answer.status === 409)
        throw new Failure(
          `The node holds a key log of you that conflicts with yours: ${errorText(answer)}. Check your key log with xpscapes doctor.`,
        )
      throw new Failure(`The node refuses your key log: ${errorText(answer)}.`)
    },

    async repoReleases(repo) {
      const answer = await call('GET', `/api/v1/repos/${encodeURIComponent(repo)}/releases`)
      if (answer.status === 404) return undefined
      if (answer.status !== 200)
        throw new Failure(`The node does not list the releases of ${repo}: ${errorText(answer)}.`)
      try {
        const releases = isObject(answer.body) ? answer.body.releases : undefined
        if (!Array.isArray(releases)) throw Error('The answer has no list of releases.')
        return releases.map(listed)
      } catch (error) {
        throw new Failure(
          `The node lists the releases of ${repo} in a form that this tool cannot read: ${reason(error)}`,
        )
      }
    },

    async createRepo(request, name) {
      const answer = await call('POST', '/api/v1/repos', request)
      if (answer.status === 201) return
      if (answer.status === 409)
        throw new Failure(
          `The name ${name} is taken on this node by someone else. Choose another repo in xpscapes.json.`,
        )
      throw new Failure(`The node does not make the repository ${name}: ${errorText(answer)}.`)
    },

    async publishRelease(upload, repo) {
      const answer = await call('POST', `/api/v1/repos/${encodeURIComponent(repo)}/releases`, upload, UPLOAD_TIMEOUT)
      if (answer.status === 201) return 'created'
      if (answer.status === 200 && isObject(answer.body) && answer.body.duplicate === true) return 'duplicate'
      throw new Failure(`The node refuses the release: ${errorText(answer)}.`)
    },
  }
}
