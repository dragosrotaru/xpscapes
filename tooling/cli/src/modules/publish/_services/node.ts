import {
  BodyTooLarge,
  MAX_CHANGES,
  MAX_CHANGE_TEXT,
  MAX_POLICY_OWNERS,
  MAX_TRUST_LOGS,
  NAME,
  SCOPE_LIMITS,
  readBoundedBody,
  type ReleaseSignature,
  type RootRef,
  type ScopeNeed,
  type Signed,
} from '../../../deps.ts'
import type { SignedJson } from '../../identity/_schemas/keylog.ts'
import { logsFromJson, type OwnersFileJson } from '../../owners/_schemas/owners-file.ts'
import { needLines } from '../../release/_domain/release.ts'
import { proofFromJson, type Proof, type ProofJson } from '../../release/_schemas/proof.ts'
import { fromBase64, type Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { hasControl } from '../../shared/_domain/plain.ts'
import { MANIFEST, PERSON, POLICY, STATEMENT } from '../../shared/_domain/shape.ts'
import { GIT_BRANCH, PROTOCOL, type ObjectFormat } from '../_domain/request.ts'

/**
 * A small client of a node (`xpscapes-node@1`). The node has no accounts: each write carries a signature.
 * The client trusts no answer. It reads each answer through the bounded reader of the protocol package, up to the
 * limit of its route (1 MiB; 2 MiB for the owners of a branch; the size limit of the file for a download; 1 MiB
 * for the text of an error), and it checks the type of each field that it
 * uses. A text of the node is cleaned before the tool shows it.
 */

const MAX_ANSWER = 1024 * 1024
/**
 * The answer of `GET /owners`: a node keeps it within the limit of a trust file (policy-change.md, 'Read a branch').
 */
const MAX_OWNERS_ANSWER = 2 * 1024 * 1024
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
export type Health = {
  origin: string
  maxPackageBytes: number
  requireHardware: boolean
  capabilities?: string[]
}

/** A release in the index of a repository. The addresses are as the node gives them. */
export type Entry = { id: string; manifest: string; scapeUrl: string; proofUrl: string; trustUrl: string }

/** A repository on the node, as the node pinned it at its start. */
export type Repo = {
  owner: string
  branch: string
  project: string
  releaseBranch: string
  policyId?: string
  root?: RootRef
  gitUrl: string
  mirrorUrl: string
  objectFormat?: ObjectFormat
}

/**
 * What a node holds for the changes of owners of a branch (`GET /api/v1/repos/<name>/owners?branch=<b>`): the
 * records of the branch and the key logs of each person on its path. A reader takes these logs as OFFERED.
 * `logsLeftOut`: the persons whose key logs the node left out because its answer was full (the bounds of a trust
 * file; docs/packages/protocol/policy-change.md, 'Read a branch'), sorted, each one once; [] when the node left out
 * none.
 */
export type Owners = { changes: Bytes[]; logs: Signed[][]; logsLeftOut: string[] }

/**
 * The most persons that a node can leave out of an answer of `GET /owners`: the 64 stored records of a branch can
 * name 64 x 16 new owners, and the first policy 16 owners. The limit of 64 is for the key logs that the answer
 * sends in `logs`, not for the persons that it leaves out.
 */
export const MAX_LOGS_LEFT_OUT = 65 * MAX_POLICY_OWNERS

/**
 * The field `logsLeftOut` of an answer of `GET /owners`: absent, or a list of at most `MAX_LOGS_LEFT_OUT` key log
 * IDs, sorted by their bytes, each one once. It throws the reason of a bad form.
 */
export function logsLeftOutOf(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_LOGS_LEFT_OUT)
    throw Error(`The field logsLeftOut is not a list of at most ${MAX_LOGS_LEFT_OUT} key log IDs.`)
  const out: string[] = []
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !PERSON.test(item))
      throw Error('An item of the list logsLeftOut is not the ID of a key log.')
    if (out.length && item <= out.at(-1)!)
      throw Error('The list logsLeftOut is not sorted, or it holds an ID two times.')
    out.push(item)
  }
  return out
}

/** The upload ticket: one use, for one repository and one manifest. */
export type Ticket = { upload: string; manifest: string; manifestHex: string }

/** Release-authorized Git source bundle upload ticket. */
export type SourceTicket =
  | { alreadyPresent: true; repo: string; branch: string; commit: string }
  | { alreadyPresent: false; upload: string; repo: string; branch: string; commit: string }

export type SourceTicketRequest = {
  proof: ProofJson
  gitBranch: string
  owner?: string
  policy?: unknown
  objectFormat?: ObjectFormat
}

export type CreateRepo = { recordBytesBase64: string; signer: { key: string; keylog: string; signature: string } }

/** Request body for `POST /api/v1/scope/heads`. */
export type PostScopeHeadBody = {
  head: { bytes: string; signatures: readonly ReleaseSignature[] }
  records: string[]
  logs: SignedJson[][]
}

/** Answer of `POST /api/v1/scope/heads`. */
export type PostScopeHeadResult = { status: 'stored' } | { status: 'need'; need: ScopeNeed[]; reason: string }

export type NodeClient = {
  address: string
  health(): Promise<Health>
  /** Server clock in UTC milliseconds from `/api/v1/health` Date header or body, or undefined when absent. */
  clock(): Promise<number | undefined>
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
  sourceTicket(name: string, request: SourceTicketRequest): Promise<SourceTicket>
  uploadSourceBundle(name: string, upload: string, data: Bytes): Promise<{ commit: string; branch: string }>
  publishRelease(name: string, proof: ProofJson): Promise<{ state: 'created' | 'same'; entry: Entry }>
  /** The changes of owners of a branch and the logs of its path, or nothing when the node holds no such repository or branch. */
  owners(name: string, branch: string): Promise<Owners | undefined>
  /**
   * Sends one owners file (policy-change.md, 'The owners file'). `stored`: the node holds the record now, or held it
   * already.
   */
  postOwners(name: string, file: OwnersFileJson): Promise<'stored'>
  /** Fetches the portable scope evidence JSON text from `GET /api/v1/scope`, or nothing on 404. */
  getScope(query: {
    rootProject: string
    rootBranch: string
    chain: string
    project: string
    branch: string
  }): Promise<string | undefined>
  /** Sends one scope or root record file (`{ record, logs }`) to `POST /api/v1/scope`. */
  postScope(file: OwnersFileJson): Promise<'stored'>
  /** Sends one signed scope head with supporting records and logs to `POST /api/v1/scope/heads`. */
  postScopeHead(body: PostScopeHeadBody): Promise<PostScopeHeadResult>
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

function rootRefOf(value: unknown): RootRef | undefined {
  if (!isObject(value)) return undefined
  if (
    typeof value.project !== 'string' ||
    !value.project ||
    value.project.length > 512 ||
    typeof value.branch !== 'string' ||
    !value.branch ||
    value.branch.length > 512 ||
    typeof value.chain !== 'string' ||
    !POLICY.test(value.chain)
  )
    return undefined
  return { project: value.project, branch: value.branch, chain: value.chain }
}

/** The needs of an answer of a node (422), in the known forms only. At most 64. */
export function needsOf(value: unknown): ScopeNeed[] {
  if (!Array.isArray(value)) return []
  const out: ScopeNeed[] = []
  for (const item of value.slice(0, 64)) {
    if (!isObject(item)) continue
    if (item.kind === 'keylog' && typeof item.person === 'string' && PERSON.test(item.person))
      out.push({
        kind: 'keylog',
        person: item.person,
        ...(typeof item.after === 'string' && PERSON.test(item.after) ? { after: item.after } : {}),
      })
    else if (item.kind === 'change' && Number.isSafeInteger(item.version))
      out.push({ kind: 'change', version: item.version as number })
    else if (item.kind === 'record' && typeof item.id === 'string' && STATEMENT.test(item.id))
      out.push({ kind: 'record', id: item.id })
    else if (item.kind === 'head') {
      const root = rootRefOf(item.root)
      if (root) out.push({ kind: 'head', root })
    } else if (item.kind === 'grant') {
      const root = rootRefOf(item.root)
      if (
        root &&
        typeof item.project === 'string' &&
        item.project.length > 0 &&
        item.project.length <= 512 &&
        typeof item.branch === 'string' &&
        item.branch.length > 0 &&
        item.branch.length <= 512 &&
        (item.after === null || (typeof item.after === 'string' && STATEMENT.test(item.after)))
      )
        out.push({ kind: 'grant', root, project: item.project, branch: item.branch, after: item.after })
    }
  }
  return out
}

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The sentence for an answer that is not good: `what`, then its `error`, else its `reason` (the answers of the walk and
 * of `verifyRelease` that a node gives: `cannot-verify` 422 with `need`, `conflict` 409, `invalid` 403), else its
 * status. Each need is a plain line of its own after the sentence.
 */
function refusal(what: string, answer: Answer): string {
  const body = isObject(answer.body) ? answer.body : {}
  const error =
    typeof body.error === 'string' && body.error
      ? body.error
      : typeof body.text === 'string' && body.text
        ? body.text
        : body.reason
  const head = typeof error === 'string' && error ? plain(error) : `the node answers with status ${answer.status}`
  // The sentence ends before the need lines: each need line ends with its own full stop.
  return [`${what}: ${head}.`, ...needLines(needsOf(body.need), () => undefined)].join('\n')
}

/** The reason in the network text for an answer over the limit of its reader. */
const TOO_LARGE = 'The answer is too large.'

function parse(bytes: Uint8Array): unknown {
  if (!bytes.byteLength) return undefined
  try {
    return JSON.parse(EXACT_UTF8.decode(bytes))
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

function capabilitiesOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 128) throw Error('The field capabilities is not a list of names.')
  const out: string[] = []
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !item || item.length > 128)
      throw Error('An item of the list capabilities is not a name.')
    out.push(item)
  }
  return out
}

function objectFormatOf(input: Record<string, unknown>): ObjectFormat | undefined {
  const value = input.objectFormat
  if (value === undefined) return undefined
  if (value !== 'sha1' && value !== 'sha256') throw Error('The field objectFormat is not sha1 or sha256.')
  return value
}

function repoOf(input: unknown, address: string): Repo {
  if (!isObject(input)) throw Error('The repository is not an object.')
  const policy = input.policy
  const root = input.root
  const policyId = isObject(policy) ? text(policy, 'id') : undefined
  const rootRef: RootRef | undefined = isObject(root)
    ? { project: text(root, 'project'), branch: text(root, 'branch'), chain: text(root, 'chain', POLICY) }
    : undefined
  if (policyId === undefined && rootRef === undefined) throw Error('The repository has no policy.')
  const objectFormat = objectFormatOf(input)
  return {
    owner: text(input, 'owner', PERSON),
    branch: text(input, 'branch', GIT_BRANCH),
    project: text(input, 'project'),
    releaseBranch: text(input, 'releaseBranch'),
    ...(policyId === undefined ? {} : { policyId }),
    ...(rootRef === undefined ? {} : { root: rootRef }),
    gitUrl: onNode(text(input, 'gitUrl'), address),
    mirrorUrl: onNode(text(input, 'mirrorUrl'), address),
    ...(objectFormat === undefined ? {} : { objectFormat }),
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
      /** The text for a good answer over `limit`, in place of the text about the network. */
      large?: string
    } = {},
  ): Promise<{ status: number; bytes: Bytes; dateHeader: string | null }> {
    const { body, timeout = TIMEOUT, limit = MAX_ANSWER, accept = 'application/json', large } = options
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
    let good = false
    try {
      const response = await fetch(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        // A node never sends the client to another address.
        redirect: 'error',
        // The time limit covers the read of the body too.
        signal: AbortSignal.timeout(timeout),
      })
      good = response.status === 200
      // The shared reader of a node answer. An error body only carries a text, so it gets the limit of 1 MiB.
      const bytes = await readBoundedBody(response, good ? limit : MAX_ANSWER)
      // One buffer of its own: the package functions ask for it. The shared reader can keep spare room after the bytes.
      return {
        status: response.status,
        bytes: bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice(),
        dateHeader: response.headers.get('date'),
      }
    } catch (error) {
      const tooLarge = error instanceof BodyTooLarge
      if (tooLarge && good && large !== undefined) throw new Failure(large)
      throw new Failure(
        `The node at ${address} gives no usable answer to ${method} ${plain(shown)}: ` +
          `${plain(tooLarge ? TOO_LARGE : reason(error))}. Check the address and the network, then try again.`,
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
        const capabilities = capabilitiesOf(body.capabilities)
        return {
          origin: text(body, 'origin'),
          maxPackageBytes: count(body, 'maxPackageBytes'),
          requireHardware,
          ...(capabilities === undefined ? {} : { capabilities }),
        }
      })
    },

    async clock() {
      const raw = await exchange('GET', api('/health'))
      if (raw.status !== 200) return undefined
      if (raw.dateHeader) {
        const parsed = Date.parse(raw.dateHeader)
        if (Number.isFinite(parsed)) return parsed
      }
      const body = parse(raw.bytes)
      if (isObject(body)) {
        const candidate =
          typeof body.now === 'string' ? body.now : typeof body.time === 'string' ? body.time : undefined
        if (candidate !== undefined) {
          const parsed = Date.parse(candidate)
          if (Number.isFinite(parsed)) return parsed
        }
      }
      return undefined
    },

    async identity(person) {
      const answer = await call('GET', api('/identities/' + encodeURIComponent(person)))
      if (answer.status === 404) return undefined
      if (answer.status !== 200)
        throw new Failure(refusal(`The node cannot say if it holds a key log of ${person}`, answer))
      return read(`the key log of ${person}`, answer, (body) => {
        if (!isObject(body) || body.person !== person) throw Error('It is the key log of another person.')
        return text(body, 'head', PERSON)
      })
    },

    async register(log) {
      const answer = await call('POST', api('/identities'), { json: { log } })
      if (answer.status === 200 || answer.status === 201) return 'stored'
      if (answer.status === 409) return 'newer'
      throw new Failure(refusal('The node refuses a key log', answer))
    },

    async repo(name) {
      const answer = await call('GET', api(repoPath(name) + '/meta'))
      if (answer.status === 404) return undefined
      if (answer.status !== 200) throw new Failure(refusal(`The node does not show the repository ${name}`, answer))
      return read(`the repository ${name}`, answer, (body) => repoOf(body, address))
    },

    async createRepo(request) {
      const answer = await call('POST', api('/repos'), { json: request })
      if (answer.status === 409) return 'taken'
      if (answer.status !== 201) throw new Failure(refusal('The node does not make the repository', answer))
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
      throw new Failure(refusal(`The node does not show the release ${id} of ${name}`, answer))
    },

    async uploadTicket(name, proof) {
      const answer = await call('POST', api(repoPath(name) + '/uploads'), { json: { proof } })
      if (answer.status !== 201) throw new Failure(refusal('The node gives no upload ticket', answer))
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
      if (answer.status !== 201) throw new Failure(refusal('The node does not take the package', answer))
      return read('the stored package', answer, (body) => {
        if (!isObject(body)) throw Error('It is not an object.')
        return { manifest: text(body, 'manifest', MANIFEST), bytes: count(body, 'bytes') }
      })
    },

    async sourceTicket(name, request) {
      const answer = await call('POST', api(repoPath(name) + '/source-tickets'), { json: request })
      if (answer.status !== 201) throw new Failure(refusal('The node gives no source upload ticket', answer))
      return read('a source upload ticket', answer, (body) => {
        if (!isObject(body)) throw Error('It is not an object.')
        const alreadyPresent = body.alreadyPresent === true
        const repo = text(body, 'repo', REPO_NAME)
        const branch = text(body, 'branch', GIT_BRANCH)
        const commit = text(body, 'commit')
        if (alreadyPresent) return { alreadyPresent: true as const, repo, branch, commit }
        return {
          alreadyPresent: false as const,
          upload: text(body, 'upload', TICKET),
          repo,
          branch,
          commit,
        }
      })
    },

    async uploadSourceBundle(name, upload, data) {
      const path = `${repoPath(name)}/source-bundle/${encodeURIComponent(upload)}`
      const answer = await call('PUT', api(path), { bytes: data }, UPLOAD_TIMEOUT)
      if (answer.status !== 200) throw new Failure(refusal('The node does not take the Git source bundle', answer))
      return read('the stored Git source', answer, (body) => {
        if (!isObject(body)) throw Error('It is not an object.')
        return { commit: text(body, 'commit'), branch: text(body, 'branch', GIT_BRANCH) }
      })
    },

    async publishRelease(name, proof) {
      const answer = await call('POST', api(repoPath(name) + '/releases'), { json: { proof } })
      if (answer.status !== 201 && answer.status !== 200)
        throw new Failure(refusal('The node refuses the release', answer))
      return read('the stored release', answer, (body) => ({
        state: answer.status === 201 ? ('created' as const) : ('same' as const),
        entry: entry(body),
      }))
    },

    async owners(name, branch) {
      const path = `${repoPath(name)}/owners?branch=${encodeURIComponent(branch)}`
      const raw = await exchange('GET', api(path), {
        limit: MAX_OWNERS_ANSWER,
        large:
          `The node at ${address} gives more than 2 MiB of changes of owners for the branch ${plain(branch)} of ` +
          `${plain(name)}. A trust file cannot hold them. Ask the operator of the node.`,
      })
      if (raw.status === 404) return undefined
      const answer = { status: raw.status, body: parse(raw.bytes) }
      if (answer.status !== 200)
        throw new Failure(refusal(`The node does not show the changes of owners of ${name}`, answer))
      return read('the changes of owners', answer, (body) => {
        if (!isObject(body) || !Array.isArray(body.changes)) throw Error('The field changes is not a list.')
        if (body.changes.length > MAX_CHANGES) throw Error(`The list changes holds more than ${MAX_CHANGES} records.`)
        const changes = body.changes.map((item: unknown) => {
          if (typeof item !== 'string' || !item.length || item.length > MAX_CHANGE_TEXT)
            throw Error('A record of the list changes is not a base64 text.')
          return fromBase64(item)
        })
        return {
          changes,
          logs: logsFromJson(body.logs, MAX_TRUST_LOGS),
          logsLeftOut: logsLeftOutOf(body.logsLeftOut),
        }
      })
    },

    async postOwners(name, file) {
      const answer = await call('POST', api(repoPath(name) + '/owners'), { json: file })
      if (answer.status === 200 || answer.status === 201) return 'stored'
      // A 404 is a repository or a branch that the node does not hold: the plain text of the node says which.
      throw new Failure(refusal('The node refuses a change of owners', answer))
    },

    async getScope(query) {
      const params = new URLSearchParams({
        rootProject: query.rootProject,
        rootBranch: query.rootBranch,
        chain: query.chain,
        project: query.project,
        branch: query.branch,
      })
      const raw = await exchange('GET', api(`/scope?${params.toString()}`), {
        limit: SCOPE_LIMITS.evidenceBytes,
        large: `The offer of the node ${address} is over a limit. It is ignored.`,
      })
      if (raw.status === 404) return undefined
      if (raw.status !== 200) {
        const answer = { status: raw.status, body: parse(raw.bytes) }
        throw new Failure(refusal(`The node does not serve scope evidence for ${plain(query.project)}`, answer))
      }
      try {
        return EXACT_UTF8.decode(raw.bytes)
      } catch {
        throw new Failure(`The node at ${address} sent scope evidence that is not valid UTF-8 text.`)
      }
    },

    async postScope(file) {
      const answer = await call('POST', api('/scope'), { json: file })
      if (answer.status === 200 || answer.status === 201) return 'stored'
      throw new Failure(refusal('The node refuses a scope record', answer))
    },

    async postScopeHead(body) {
      const answer = await call('POST', api('/scope/heads'), { json: body })
      if (answer.status === 200 || answer.status === 201) return { status: 'stored' }
      if (answer.status === 422 && isObject(answer.body) && answer.body.code === 'D-HEAD-NEED') {
        const reasonText =
          typeof answer.body.text === 'string'
            ? plain(answer.body.text)
            : typeof answer.body.reason === 'string'
              ? plain(answer.body.reason)
              : 'The node needs more records for this head.'
        return { status: 'need', need: needsOf(answer.body.need), reason: reasonText }
      }
      throw new Failure(refusal('The node refuses the scope head', answer))
    },

    async storedProof(url) {
      const answer = await call('GET', url)
      if (answer.status !== 200) throw new Failure(refusal('The node does not serve the proof', answer))
      return read('the stored proof', answer, proofFromJson)
    },

    async expression(id) {
      // The summary is the record with no files.
      const answer = await call('GET', here('/api/v1/expressions/' + encodeURIComponent(id) + '?summary=1'))
      if (answer.status === 404) return undefined
      if (answer.status !== 200) throw new Failure(refusal(`The node does not show the expression ${id}`, answer))
      // Only the checked fields leave this function.
      return read(`the expression ${id}`, answer, expressionOf)
    },

    async download(path, what, limit, timeout = TIMEOUT) {
      const url = here(path)
      const answer = await exchange('GET', url, { timeout, limit, accept: 'application/octet-stream' })
      if (answer.status !== 200)
        throw new Failure(
          refusal(`The node does not serve ${what}`, { status: answer.status, body: parse(answer.bytes) }),
        )
      return answer.bytes
    },
  }
}
