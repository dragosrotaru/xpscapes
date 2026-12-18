import { NAME } from '../../../deps.ts'
import type { SignedJson } from '../../identity/_schemas/keylog.ts'
import { proofFromJson, type Proof, type ProofJson } from '../../release/_schemas/proof.ts'
import type { Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { hasControl } from '../../shared/_domain/plain.ts'
import { MANIFEST, PERSON, STATEMENT } from '../../shared/_domain/shape.ts'
import { GIT_BRANCH, PROTOCOL } from '../_domain/request.ts'

/**
 * A small client of a node (`xpscapes-node@1`). The node has no accounts: each write carries a signature.
 * The client trusts no answer. It reads at most 1 MiB of each answer and checks the type of each field that it
 * uses. A text of the node is cleaned before the tool shows it.
 */

const MAX_ANSWER = 1024 * 1024
const TIMEOUT = 30_000
const UPLOAD_TIMEOUT = 600_000
const MAX_TEXT = 300
const HEX64 = /^[0-9a-f]{64}$/
const TICKET = /^[A-Za-z0-9_-]{1,256}$/

/** The time limit of a transfer of a package. A JSON answer has 30 s. */
export const TRANSFER_TIMEOUT = UPLOAD_TIMEOUT

/** The form of a repository name on a node, without `.git`. */
export const REPO_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/

type Answer = { status: number; body: unknown }

/**
 * The first source of a shared expression (`GET /api/v1/expressions/<closure ID>?summary=1`): the release
 * that published it first. The node says it, and nothing proves it: the tool checks the bytes itself.
 */
export type Expression = {
  entry: string
  manifest: string
  repo: string
  release: string
  sequence: number
  project: string
  branch: string
}

/** What `/api/v1/health` says about the node. */
export type Health = { origin: string; maxPackageBytes: number; requireHardware: boolean }

/** A release in the index of a repository. The addresses are as the node gives them. */
export type Entry = { id: string; manifest: string; scapeUrl: string; proofUrl: string; trustUrl: string }

/** A repository on the node, as the node pinned it at its start. */
export type Repo = {
  owner: string
  branch: string
  project: string
  releaseBranch: string
  policyId: string
  gitUrl: string
  mirrorUrl: string
}

/** The upload ticket: one use, for one repository and one manifest. */
export type Ticket = { upload: string; manifest: string; manifestHex: string }

export type CreateRepo = { recordBytesBase64: string; signer: { key: string; keylog: string; signature: string } }

export type NodeClient = {
  address: string
  health(): Promise<Health>
  /** The head of the key log that the node holds for the person, or nothing when the node has no log. */
  identity(person: string): Promise<string | undefined>
  /** Sends a key log. `newer` means that the node holds a newer log or a log that conflicts with it. */
  register(log: SignedJson[]): Promise<'stored' | 'newer'>
  /** The repository without its releases (`/meta`), or nothing when the node has no repository of that name. */
  repo(name: string): Promise<Repo | undefined>
  /** Makes a repository. `taken` means that the name exists on the node. */
  createRepo(request: CreateRepo): Promise<Repo | 'taken'>
  /** One release in the index of a repository, or nothing when the node does not list it. */
  release(name: string, id: string): Promise<Entry | undefined>
  uploadTicket(name: string, proof: ProofJson): Promise<Ticket>
  uploadPackage(name: string, ticket: Ticket, data: Bytes): Promise<{ manifest: string; bytes: number }>
  publishRelease(name: string, proof: ProofJson): Promise<{ state: 'created' | 'same'; entry: Entry }>
  /** The proof that the node serves at an address on its origin. */
  storedProof(url: string): Promise<Proof>
  /** The first source of a shared expression, or nothing when the node has no expression with this ID. */
  expression(id: string): Promise<Expression | undefined>
  /**
   * The bytes at a path on the node, at most `limit` bytes. `what` names them in a message. A larger answer is
   * refused before it is all read.
   */
  download(path: string, what: string, limit: number, timeout?: number): Promise<Bytes>
}

/**
 * A text from the node, safe to show in a terminal: no control characters, no full stop at the end and at most
 * 300 characters.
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
  return typeof error === 'string' && error ? plain(error) : `the node answers with status ${answer.status}`
}

/** Refuses an answer whose Content-Length is over the limit, before any byte of the body is read. */
async function refuseLength(response: Response, limit: number): Promise<void> {
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > limit) {
    await response.body?.cancel()
    throw Error('The answer is too large.')
  }
}

/** Reads the body of an answer up to a limit. A larger body is refused before it is all read. */
async function readBody(response: Response, limit: number): Promise<Bytes> {
  await refuseLength(response, limit)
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
  // One buffer of its own: the package functions ask for it.
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

function parse(bytes: Uint8Array): unknown {
  if (!bytes.byteLength) return undefined
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

/**
 * The full address of a path or an address that the node gives. It must stay on the node: a path starts with
 * one `/`, and a full address starts with the address of the node. The result is in the normal form of a web
 * address, so a node that writes its origin in another form (`HTTPS://`, a default port) still passes.
 */
export function onNode(value: string, address: string): string {
  let url: URL
  try {
    url = new URL(value.startsWith('/') && !value.startsWith('//') ? address + value : value)
  } catch {
    throw Error(`${plain(value)} is not an address.`)
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    !url.href.startsWith(address + '/')
  )
    throw Error(`${plain(value)} is not an address on ${address}.`)
  return url.href
}

function text(input: Record<string, unknown>, name: string, pattern?: RegExp, max = 2048): string {
  const value = input[name]
  if (typeof value !== 'string' || !value || value.length > max || (pattern && !pattern.test(value)))
    throw Error(`The field ${name} is missing or has the wrong form.`)
  return value
}

function count(input: Record<string, unknown>, name: string): number {
  const value = input[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw Error(`The field ${name} is not a whole number.`)
  return value
}

/** An address in a field. The tool can print it, so a control character is refused. */
function link(input: Record<string, unknown>, name: string): string {
  const value = text(input, name)
  if (hasControl(value)) throw Error(`The field ${name} holds a control character.`)
  return value
}

function entry(input: unknown): Entry {
  if (!isObject(input)) throw Error('A release in the index is not an object.')
  return {
    id: text(input, 'id', STATEMENT),
    manifest: text(input, 'manifest', MANIFEST),
    scapeUrl: link(input, 'scapeUrl'),
    proofUrl: link(input, 'proofUrl'),
    trustUrl: link(input, 'trustUrl'),
  }
}

function repoOf(input: unknown, address: string): Repo {
  if (!isObject(input)) throw Error('The repository is not an object.')
  const policy = input.policy
  if (!isObject(policy)) throw Error('The repository has no policy.')
  return {
    owner: text(input, 'owner', PERSON),
    branch: text(input, 'branch', GIT_BRANCH),
    project: text(input, 'project'),
    releaseBranch: text(input, 'releaseBranch'),
    policyId: text(policy, 'id'),
    gitUrl: onNode(text(input, 'gitUrl'), address),
    mirrorUrl: onNode(text(input, 'mirrorUrl'), address),
  }
}

/** A name of a project or a branch. The tool can print it, so a control character is refused. */
function label(input: Record<string, unknown>, name: string): string {
  const value = text(input, name, undefined, 512)
  if (hasControl(value)) throw Error(`The field ${name} holds a control character.`)
  return value
}

/** The first item of `sources` in the summary of an expression. */
function expressionOf(body: unknown): Expression {
  if (!isObject(body)) throw Error('It is not an object.')
  if (!Array.isArray(body.sources) || !body.sources.length) throw Error('The field sources has no item.')
  const input: unknown = body.sources[0]
  if (!isObject(input)) throw Error('The first source is not an object.')
  const repo = text(input, 'repo', REPO_NAME)
  if (repo.includes('..')) throw Error('The field repo is missing or has the wrong form.')
  return {
    entry: text(input, 'entry', NAME, 512),
    manifest: text(input, 'manifest', MANIFEST),
    repo,
    release: text(input, 'release', STATEMENT),
    sequence: count(input, 'sequence'),
    project: label(input, 'project'),
    branch: label(input, 'branch'),
  }
}

const repoPath = (name: string) => '/repos/' + encodeURIComponent(name)

/** Reads the body of a good answer. A body of the wrong form is a Failure that says what was asked. */
function read<T>(what: string, answer: Answer, reader: (body: unknown) => T): T {
  try {
    return reader(answer.body)
  } catch (error) {
    throw new Failure(`The node gives ${what} in a form that this tool cannot read: ${reason(error)}`)
  }
}

export function nodeClient(fetch: typeof globalThis.fetch, address: string): NodeClient {
  /**
   * One request. A good answer (200) is read up to `limit` bytes. Any other answer is read up to 1 MiB: it only
   * carries an error text.
   */
  async function exchange(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    options: {
      body?: { json: unknown } | { bytes: Bytes }
      timeout?: number
      limit?: number
      accept?: string
    } = {},
  ): Promise<{ status: number; bytes: Bytes }> {
    const { body, timeout = TIMEOUT, limit = MAX_ANSWER, accept = 'application/json' } = options
    const shown = url.startsWith(address) ? url.slice(address.length) : url
    const headers: Record<string, string> = { accept }
    let payload: string | Bytes | undefined
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body.json)
    } else if (body) {
      headers['content-type'] = 'application/octet-stream'
      payload = body.bytes
    }
    try {
      const response = await fetch(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        // A node never sends the client to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      })
      return {
        status: response.status,
        bytes: await readBody(response, response.status === 200 ? limit : MAX_ANSWER),
      }
    } catch (error) {
      throw new Failure(
        `The node at ${address} gives no usable answer to ${method} ${plain(shown)}: ${plain(reason(error))}. ` +
          'Check the address and the network, then try again.',
      )
    }
  }

  async function call(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    body?: { json: unknown } | { bytes: Bytes },
    timeout = TIMEOUT,
  ): Promise<Answer> {
    const answer = await exchange(method, url, { ...(body ? { body } : {}), timeout })
    return { status: answer.status, body: parse(answer.bytes) }
  }

  /** The full address of a path that the tool builds. It must stay on the node. */
  const here = (path: string) => {
    try {
      return onNode(path, address)
    } catch (error) {
      throw new Failure(reason(error))
    }
  }

  const api = (path: string) => address + '/api/v1' + path

  return {
    address,

    async health() {
      const answer = await call('GET', api('/health'))
      const body = answer.body
      if (answer.status !== 200 || !isObject(body))
        throw new Failure(`${address} is not a node: /api/v1/health gives status ${answer.status}. Check the address.`)
      if (body.protocol !== PROTOCOL) {
        const named = typeof body.protocol === 'string' ? plain(body.protocol) : 'no protocol'
        throw new Failure(`${address} speaks ${named}, not ${PROTOCOL}. Use a node of XP Scapes.`)
      }
      return read('its health', answer, () => {
        const requireHardware = body.requireHardware
        if (typeof requireHardware !== 'boolean') throw Error('The field requireHardware is not true or false.')
        return { origin: text(body, 'origin'), maxPackageBytes: count(body, 'maxPackageBytes'), requireHardware }
      })
    },

    async identity(person) {
      const answer = await call('GET', api('/identities/' + encodeURIComponent(person)))
      if (answer.status === 404) return undefined
      if (answer.status !== 200)
        throw new Failure(`The node cannot say if it holds a key log of ${person}: ${errorText(answer)}.`)
      return read(`the key log of ${person}`, answer, (body) => {
        if (!isObject(body) || body.person !== person) throw Error('It is the key log of another person.')
        return text(body, 'head', PERSON)
      })
    },

    async register(log) {
      const answer = await call('POST', api('/identities'), { json: { log } })
      if (answer.status === 200 || answer.status === 201) return 'stored'
      if (answer.status === 409) return 'newer'
      throw new Failure(`The node refuses a key log: ${errorText(answer)}.`)
    },

    async repo(name) {
      const answer = await call('GET', api(repoPath(name) + '/meta'))
      if (answer.status === 404) return undefined
      if (answer.status !== 200)
        throw new Failure(`The node does not show the repository ${name}: ${errorText(answer)}.`)
      return read(`the repository ${name}`, answer, (body) => repoOf(body, address))
    },

    async createRepo(request) {
      const answer = await call('POST', api('/repos'), { json: request })
      if (answer.status === 409) return 'taken'
      if (answer.status !== 201) throw new Failure(`The node does not make the repository: ${errorText(answer)}.`)
      return read('the new repository', answer, (body) => repoOf(body, address))
    },

    async release(name, id) {
      if (!STATEMENT.test(id)) throw new Failure(`${plain(id)} is not the ID of a release.`)
      const answer = await call('GET', api(`${repoPath(name)}/releases/${id.slice('stmt1:'.length)}`))
      if (answer.status === 200) {
        const found = read(`the release ${id}`, answer, entry)
        if (found.id !== id)
          throw new Failure(`The node sends another release than ${id}: ${found.id}. Do not trust this node.`)
        return found
      }
      if (answer.status === 404) return undefined
      throw new Failure(`The node does not show the release ${id} of ${name}: ${errorText(answer)}.`)
    },

    async uploadTicket(name, proof) {
      const answer = await call('POST', api(repoPath(name) + '/uploads'), { json: { proof } })
      if (answer.status !== 201) throw new Failure(`The node gives no upload ticket: ${errorText(answer)}.`)
      return read('an upload ticket', answer, (body) => {
        if (!isObject(body)) throw Error('It is not an object.')
        return {
          upload: text(body, 'upload', TICKET),
          manifest: text(body, 'manifest', MANIFEST),
          manifestHex: text(body, 'manifestHex', HEX64),
        }
      })
    },

    async uploadPackage(name, ticket, data) {
      const path = `${repoPath(name)}/packages/${ticket.manifestHex}.scape?upload=${encodeURIComponent(ticket.upload)}`
      const answer = await call('PUT', api(path), { bytes: data }, UPLOAD_TIMEOUT)
      if (answer.status !== 201) throw new Failure(`The node does not take the package: ${errorText(answer)}.`)
      return read('the stored package', answer, (body) => {
        if (!isObject(body)) throw Error('It is not an object.')
        return { manifest: text(body, 'manifest', MANIFEST), bytes: count(body, 'bytes') }
      })
    },

    async publishRelease(name, proof) {
      const answer = await call('POST', api(repoPath(name) + '/releases'), { json: { proof } })
      if (answer.status !== 201 && answer.status !== 200)
        throw new Failure(`The node refuses the release: ${errorText(answer)}.`)
      return read('the stored release', answer, (body) => ({
        state: answer.status === 201 ? ('created' as const) : ('same' as const),
        entry: entry(body),
      }))
    },

    async storedProof(url) {
      const answer = await call('GET', url)
      if (answer.status !== 200) throw new Failure(`The node does not serve the proof: ${errorText(answer)}.`)
      return read('the stored proof', answer, proofFromJson)
    },

    async expression(id) {
      // The summary is the record with no files.
      const answer = await call('GET', here('/api/v1/expressions/' + encodeURIComponent(id) + '?summary=1'))
      if (answer.status === 404) return undefined
      if (answer.status !== 200) throw new Failure(`The node does not show the expression ${id}: ${errorText(answer)}.`)
      // Only the checked fields leave this function.
      return read(`the expression ${id}`, answer, expressionOf)
    },

    async download(path, what, limit, timeout = TIMEOUT) {
      const url = here(path)
      const answer = await exchange('GET', url, { timeout, limit, accept: 'application/octet-stream' })
      if (answer.status !== 200)
        throw new Failure(
          `The node does not serve ${what}: ${errorText({ status: answer.status, body: parse(answer.bytes) })}.`,
        )
      return answer.bytes
    },
  }
}
