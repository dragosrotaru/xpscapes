import { MAX_BYTES, NAME } from '../../../deps.ts'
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

/**
 * The largest record of an expression. The node puts each file that the entry reads into the record as base64,
 * so a record can be as large as a package and a third more. The tool keeps only a few small fields of it.
 */
const MAX_EXPRESSION = Math.ceil(MAX_BYTES / 3) * 4 + MAX_ANSWER

/** The form of a repository name on a node, without `.git`. */
export const REPO_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/

type Answer = { status: number; body: unknown }

/**
 * The fields of a shared expression (`GET /api/v1/expressions/<closure1:...>`) that the tool uses. The node
 * says them, and nothing proves them: the tool checks the bytes itself.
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
  /**
   * The repository without its releases, or nothing when the node has no repository of that name. The client
   * asks `/meta` first. An older node has no `/meta`: then the client asks for the repository with its index and
   * ignores the index.
   */
  repo(name: string): Promise<Repo | undefined>
  /** Makes a repository. `taken` means that the name exists on the node. */
  createRepo(request: CreateRepo): Promise<Repo | 'taken'>
  /** The whole index of the releases of a repository. Only an older node needs it. */
  releases(name: string): Promise<Entry[]>
  /**
   * One release in the index of a repository, or nothing when the node does not list it. An older node has no
   * route for one release: then the client looks in the whole index, unless `repo` found the new routes on the
   * node.
   */
  release(name: string, id: string): Promise<Entry | undefined>
  uploadTicket(name: string, proof: ProofJson): Promise<Ticket>
  uploadPackage(name: string, ticket: Ticket, data: Bytes): Promise<{ manifest: string; bytes: number }>
  publishRelease(name: string, proof: ProofJson): Promise<{ state: 'created' | 'same'; entry: Entry }>
  /** The proof that the node serves at an address on its origin. */
  storedProof(url: string): Promise<Proof>
  /** The record of a shared expression, or nothing when the node has no expression with this ID. */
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

/** The longest value of a field that `readFields` keeps: a text of 512 characters, each one escaped. */
const MAX_FIELD = 8 * 1024
/** The longest name of a field that `readFields` reads. */
const MAX_NAME = 1024
const SPACE = new Set([0x20, 0x09, 0x0a, 0x0d])
const [QUOTE, SLASH, COLON, COMMA, OPEN, CLOSE, OPEN_LIST, CLOSE_LIST] = Array.from('"\\:,{}[]', (char) =>
  char.charCodeAt(0),
)

/**
 * Reads the top fields of a JSON object from a stream, up to `limit` bytes, and stops when it has each name of
 * `wanted`. It keeps the value of a wanted field, at most 8 KiB: a longer value becomes null. It skips the value
 * of each other field and keeps nothing of it, so a large field costs no memory. The answer is undefined when
 * the bytes are not a JSON object or when a wanted field is there twice. A field that the object does not have
 * is missing from the answer.
 */
async function readFields(
  body: ReadableStream<Uint8Array> | null,
  wanted: readonly string[],
  limit: number,
): Promise<Record<string, unknown> | undefined> {
  if (!body) return undefined
  const found = Object.create(null) as Record<string, unknown>
  // Where the reader is: before the object, before the first name, before a name, in a name, before the colon,
  // before a value, in a value, or after a value.
  let state: 'start' | 'first' | 'name?' | 'name' | 'colon' | 'value?' | 'value' | 'next' = 'start'
  let name: number[] = []
  let key = ''
  let kept: number[] | undefined
  let depth = 0
  let quoted = false
  let escaped = false
  let total = 0
  /** True when each wanted field is there. */
  let finished = false
  /** Ends a value and keeps it when the field is wanted. False means that the value is not JSON. */
  const store = (): boolean => {
    state = 'next'
    if (!kept) return true
    const value = kept.length > MAX_FIELD ? null : parseBytes(new Uint8Array(kept))
    kept = undefined
    if (value === undefined) return false
    found[key] = value
    finished = wanted.every((item) => Object.hasOwn(found, item))
    return true
  }
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read()
      // The object ends before its closing bracket.
      if (done) return undefined
      total += chunk.byteLength
      if (total > limit) throw Error('The answer is too large.')
      for (let at = 0; at < chunk.byteLength; at++) {
        const byte = chunk[at]!
        if (state === 'value') {
          if (kept && kept.length <= MAX_FIELD) kept.push(byte)
          if (escaped) escaped = false
          else if (quoted) {
            if (byte === SLASH) escaped = true
            else if (byte === QUOTE) {
              quoted = false
              if (depth === 0 && !store()) return undefined
            }
          } else if (byte === QUOTE) quoted = true
          else if (byte === OPEN || byte === OPEN_LIST) depth++
          else if ((byte === CLOSE || byte === CLOSE_LIST) && depth > 0) {
            if (--depth === 0 && !store()) return undefined
          } else if (depth === 0 && (byte === COMMA || byte === CLOSE || SPACE.has(byte))) {
            // The end of a number, true, false or null. The byte after it belongs to the object.
            kept?.pop()
            if (!store()) return undefined
            at--
          }
        } else if (state === 'name') {
          name.push(byte)
          if (name.length > MAX_NAME) return undefined
          if (escaped) escaped = false
          else if (byte === SLASH) escaped = true
          else if (byte === QUOTE) {
            const parsed = parseBytes(new Uint8Array(name))
            if (typeof parsed !== 'string') return undefined
            key = parsed
            state = 'colon'
          }
        } else if (SPACE.has(byte)) continue
        else if (state === 'start') {
          if (byte !== OPEN) return undefined
          state = 'first'
        } else if (state === 'first' || state === 'name?') {
          if (state === 'first' && byte === CLOSE) return found
          if (byte !== QUOTE) return undefined
          name = [byte]
          state = 'name'
        } else if (state === 'colon') {
          if (byte !== COLON) return undefined
          state = 'value?'
        } else if (state === 'value?') {
          if (byte === CLOSE || byte === CLOSE_LIST || byte === COLON || byte === COMMA) return undefined
          if (wanted.includes(key)) {
            if (Object.hasOwn(found, key)) return undefined
            kept = [byte]
          }
          state = 'value'
          quoted = byte === QUOTE
          depth = byte === OPEN || byte === OPEN_LIST ? 1 : 0
        } else if (byte === CLOSE) return found
        else if (byte !== COMMA) return undefined
        else state = 'name?'
        // Stop when each wanted field is there: the rest of the answer is not read.
        if (finished) return found
      }
    }
  } finally {
    // The rest of the answer is not needed. A stream that has ended ignores this.
    await reader.cancel().catch(() => undefined)
  }
}

/** The JSON value of a few bytes, or undefined when they are not JSON text. */
function parseBytes(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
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

/** The list of an index of releases: `{ repo, latest, releases }`. */
function index(input: unknown): Entry[] {
  if (!isObject(input) || !Array.isArray(input.releases)) throw Error('The index has no list of releases.')
  return input.releases.map(entry)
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

/** The fields of an expression record that the tool reads. */
const EXPRESSION_FIELDS = ['entry', 'manifest', 'repo', 'release', 'sequence', 'project', 'branch']

function expressionOf(input: unknown): Expression {
  if (!isObject(input)) throw Error('It is not an object.')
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
   * One request. A good answer (200) is read up to `limit` bytes. With `fields`, only those top fields of a good
   * JSON answer are read (see readFields), and `bytes` is empty. Any other answer is read up to 1 MiB: it only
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
      fields?: readonly string[]
    } = {},
  ): Promise<{ status: number; bytes: Bytes; fields?: Record<string, unknown> | undefined }> {
    const { body, timeout = TIMEOUT, limit = MAX_ANSWER, accept = 'application/json', fields } = options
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
      if (response.status !== 200 || !fields)
        return {
          status: response.status,
          bytes: await readBody(response, response.status === 200 ? limit : MAX_ANSWER),
        }
      await refuseLength(response, limit)
      return { status: 200, bytes: new Uint8Array(), fields: await readFields(response.body, fields, limit) }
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

  /**
   * True when `repo` found `/meta` on this node. Such a node also has the route for one release, so a 404 there
   * means that the node does not list the release.
   */
  let modern = false

  async function releases(name: string): Promise<Entry[]> {
    const answer = await call('GET', api(repoPath(name) + '/releases'))
    if (answer.status !== 200)
      throw new Failure(`The node does not list the releases of ${name}: ${errorText(answer)}.`)
    return read(`the releases of ${name}`, answer, index)
  }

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
      const meta = await call('GET', api(repoPath(name) + '/meta'))
      if (meta.status === 200) {
        const repo = read(`the repository ${name}`, meta, (body) => repoOf(body, address))
        modern = true
        return repo
      }
      if (meta.status !== 404) throw new Failure(`The node does not show the repository ${name}: ${errorText(meta)}.`)
      // A node with /meta has no such repository. An older node has no /meta: its answer here holds the whole
      // index, and the tool does not use the index.
      const answer = await call('GET', api(repoPath(name)))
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

    releases,

    async release(name, id) {
      if (!STATEMENT.test(id)) throw new Failure(`${plain(id)} is not the ID of a release.`)
      const answer = await call('GET', api(`${repoPath(name)}/releases/${id.slice('stmt1:'.length)}`))
      if (answer.status === 200) {
        const found = read(`the release ${id}`, answer, entry)
        if (found.id !== id)
          throw new Failure(`The node sends another release than ${id}: ${found.id}. Do not trust this node.`)
        return found
      }
      if (answer.status !== 404)
        throw new Failure(`The node does not show the release ${id} of ${name}: ${errorText(answer)}.`)
      if (modern) return undefined
      // An older node has no route for one release. Look in the whole index.
      return (await releases(name)).find((item) => item.id === id)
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
      // The record holds each file that the entry reads, so it can be as large as a package. The tool reads
      // only the fields that it uses: the node writes the files after them. The files are never read or used.
      const answer = await exchange('GET', here('/api/v1/expressions/' + encodeURIComponent(id)), {
        limit: MAX_EXPRESSION,
        fields: EXPRESSION_FIELDS,
      })
      if (answer.status === 404) return undefined
      if (answer.status !== 200)
        throw new Failure(
          `The node does not show the expression ${id}: ${errorText({ status: answer.status, body: parse(answer.bytes) })}.`,
        )
      // Only the checked fields leave this function.
      return read(`the expression ${id}`, { status: 200, body: answer.fields }, expressionOf)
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
