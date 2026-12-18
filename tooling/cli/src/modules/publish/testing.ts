/**
 * A stand-in node (`xpscapes-node@1`) for the tests of `xpscapes publish`. The real node is not on this branch
 * yet. The stand-in speaks the same contract and checks each write as strictly as the real node:
 *
 * - a key log with `verifyLog`, and `compareLogs` of the sent log against the stored one;
 * - a request for a repository: exactly ten fields, its own origin, a time in the clock window, the policy ID by
 *   the rule, each owner registered, and a signature of a device at the named head;
 * - an upload ticket for one repository and one manifest, used once, and only for release 0 or the next release;
 * - a release against the PINNED policy with the last release as checkpoint: first, next or same only, and with
 *   Git, a commit that is on the branch.
 *
 * It keeps its state in memory and records each request, so that a test can check what the client sent. With a
 * Git folder, it serves real Git at `/git/` through the shared Git service. It serves `/meta` and the route for
 * one release as the real node does. With `older`, it is an older node that has neither route. Only tests
 * import it.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, request as forward, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  ROOT,
  XPSCAPES_APPLICATIONS,
  compareLogs,
  decodeRecord,
  keyLine,
  readPublicKey,
  recordId,
  signerAt,
  unpack,
  verifyLog,
  verifyRelease,
  verifySignature,
  sameNodeOrigin,
  type LogState,
  type OwnerPolicy,
} from '../../deps.ts'
import { logFromJson, logToJson, type SignedJson } from '../identity/_schemas/keylog.ts'
import { proofFromJson, proofToJson, type Proof, type ProofJson } from '../release/_schemas/proof.ts'
import { policyId, readPolicy } from '../scape/_schemas/project.ts'
import { fromBase64, own, type Bytes } from '../shared/_domain/bytes.ts'
import { GIT_BRANCH, PROTOCOL, REPO_CREATE_NAMESPACE } from './_domain/request.ts'

const exec = promisify(execFile)

type GitService = {
  createRepository(
    root: string,
    name: string,
    options: { owners: Record<string, string[]>; signers: string; mirrors?: string[] },
  ): string
  serve(root: string): Promise<{ url: string; stop(): Promise<void> }>
}

/**
 * One request. `body` is the parsed JSON, or `{ bytes }` with the length of a package upload. `status` is the
 * status of the answer, after the node sends it.
 */
export type Recorded = { method: string; path: string; query: string; body: unknown; status?: number }
/** An answer: JSON, or raw bytes. `headers` go with it. `hang` sends no answer at all. */
export type Reply = { status: number; body: unknown; raw?: Uint8Array; headers?: Record<string, string>; hang?: true }

export type Meta = {
  name: string
  repoFile: string
  owner: string
  branch: string
  project: string
  releaseBranch: string
  policy: OwnerPolicy
  createdAt: string
}

export type Entry = {
  id: string
  releaseHex: string
  sequence: number
  previous: string | null
  manifest: string
  manifestHex: string
  commit: { algorithm: string; id: string }
  title: string
  scapeBytes: number
  scapeUrl: string
  proofUrl: string
  trustUrl: string
  expressions: string[]
  publishedAt: string
}

export type FakeRepo = {
  meta: Meta
  releases: Entry[]
  /** Uploaded packages by the hex digits of their manifest. */
  staged: Map<string, Bytes>
  proofs: Map<string, ProofJson>
  scapes: Map<string, Bytes>
}

export type FakeNode = {
  url: string
  /** The address that `/api/v1/health` gives and that a request for a repository must name. */
  origin: string
  /** Each request in order. Git requests are not in it. */
  requests: Recorded[]
  identities: Map<string, { state: LogState; log: SignedJson[]; updatedAt: string }>
  /** The repositories by name, without `.git`. */
  repos: Map<string, FakeRepo>
  /** The folder of the bare repositories, when the node serves Git. */
  gitRoot?: string
  /** The address of the shared Git service behind `/git/`, when the node serves Git. It is another host. */
  gitService?: string
  stop(): Promise<void>
}

export type FakeNodeOptions = {
  /** The protocol on `/health`. The default is the real one. */
  protocol?: string
  /** The origin on `/health` in place of the address of the stand-in. */
  origin?: string
  /** Refuse a key log with no hardware suite at its head. The default is false. */
  requireHardware?: boolean
  maxPackageBytes?: number
  /** The clock of the node. The default is the clock of this computer. */
  now?: () => Date
  /** A folder for bare repositories. The node then serves real Git with signed pushes at `/git/`. */
  gitRoot?: string
  /** A reply in place of the usual one. Nothing keeps the usual reply. */
  answer?: (request: Recorded, node: FakeNode) => Reply | undefined
  /** A reply to a Git request at `/git/` in place of the shared Git service. Nothing forwards the request. */
  git?: (request: Recorded, node: FakeNode) => Reply | undefined
  /** An older node: it has no `/meta` and no route for one release, and answers 404 to both. */
  older?: boolean
}

const MAX_JSON = 16 * 1024 * 1024
const CLOCK_SKEW = 15 * 60 * 1000
const TICKET_LIFE = 5 * 60 * 1000
const NAME = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,62}$/
const PERSON = /^keylog1:[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
const ISO_TIME = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const RECORD_FIELDS = ['v', 'kind', 'node', 'issued', 'name', 'owner', 'branch', 'project', 'releaseBranch', 'policy']

class Refusal extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const refuse = (status: number, message: string): never => {
  throw new Refusal(status, message)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A repository name in a path or a record: `name` or `name.git`. */
function cleanName(value: string): string {
  const name = value.endsWith('.git') ? value.slice(0, -'.git'.length) : value
  if (!NAME.test(name)) refuse(400, 'Repository name must be lowercase alphanumeric with optional . _ -.')
  return name
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > limit) refuse(413, `Request body exceeds ${limit} byte limit.`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The policy of a request for a repository: known fields only, and the ID by the rule. */
function pinnedPolicy(input: unknown): OwnerPolicy {
  let policy: OwnerPolicy
  // The real node reads only these fields (apps/node, parseAndVerifyPolicy). The stand-in takes no more.
  if (input && typeof input === 'object' && !Array.isArray(input))
    for (const key of Object.keys(input))
      if (!['id', 'owners', 'threshold', 'version', 'requiredSuites'].includes(key))
        refuse(400, `Unexpected policy field: ${key}`)
  try {
    policy = readPolicy(input)
  } catch (error) {
    return refuse(400, `Invalid policy: ${error instanceof Error ? error.message : String(error)}`)
  }
  const { id, ...content } = policy
  if (!POLICY.test(id) || id !== policyId(content)) refuse(400, `policy.id mismatch: expected ${policyId(content)}.`)
  return policy
}

function index(repo: FakeRepo) {
  return { repo: repo.meta.name, latest: repo.releases.at(-1) ?? null, releases: repo.releases }
}

function readProof(body: unknown): Proof {
  try {
    if (!isObject(body)) throw Error('Expected JSON body { proof }.')
    return proofFromJson(body.proof)
  } catch (error) {
    return refuse(400, `Invalid proof: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Sends a Git request to the shared Git service, as the real node serves Git at `/git/`. */
function proxyGit(request: IncomingMessage, response: ServerResponse, target: string): void {
  const { host: _, ...headers } = request.headers
  const out = forward(target, { method: request.method ?? 'GET', headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers)
    answer.pipe(response)
  })
  out.on('error', () => {
    if (!response.headersSent) response.writeHead(502)
    response.end()
  })
  request.pipe(out)
}

export async function startFakeNode(options: FakeNodeOptions = {}): Promise<FakeNode> {
  const now = options.now ?? (() => new Date())
  const requireHardware = options.requireHardware ?? false
  const maxPackageBytes = options.maxPackageBytes ?? 256 * 1024 * 1024
  let git: { service: GitService; url: string; stop(): Promise<void> } | undefined
  if (options.gitRoot) {
    // The shared Git service of the repository: the same code that the real node runs.
    const service = (await import(join(ROOT, 'apps', 'node', 'service.mjs'))) as GitService
    git = { service, ...(await service.serve(options.gitRoot)) }
  }
  const tickets = new Map<string, { repo: string; manifestHex: string; expiresAt: number }>()

  const node: FakeNode = {
    url: '',
    origin: '',
    requests: [],
    identities: new Map(),
    repos: new Map(),
    ...(options.gitRoot ? { gitRoot: options.gitRoot } : {}),
    ...(git ? { gitService: git.url } : {}),
    stop: async () => {},
  }

  function storedIdentity(person: string) {
    const held = node.identities.get(person)
    if (!held) return undefined
    const head = held.state.entries.at(-1)!.entry
    return {
      person,
      head: held.state.head,
      seq: head.seq,
      updatedAt: held.updatedAt,
      devices: [...head.devices],
      suites: [...head.suites],
      log: held.log,
    }
  }

  async function register(body: unknown): Promise<Reply> {
    const raw = isObject(body) && 'log' in body ? body.log : body
    let log
    try {
      log = logFromJson(raw)
    } catch (error) {
      return refuse(400, `Invalid key log: ${error instanceof Error ? error.message : String(error)}`)
    }
    const check = await verifyLog(log)
    if (check.status !== 'valid') return refuse(400, `Invalid key log at entry ${check.at}: ${check.reason}`)
    const next = check.state
    if (requireHardware && !next.entries.at(-1)!.entry.suites.some((suite) => suite.startsWith('sk-')))
      refuse(400, 'This node requires at least one FIDO2 hardware key suite (sk-*) in the head key log entry.')
    const existing = node.identities.get(next.person)
    if (existing) {
      // The SENT log against the stored one: only a longer log of the same history replaces it.
      const relation = compareLogs(next, existing.state)
      if (relation === 'same') return { status: 200, body: storedIdentity(next.person) }
      if (relation !== 'ahead') refuse(409, `Key log refused: the sent log is ${relation} the stored one.`)
    }
    node.identities.set(next.person, { state: next, log: logToJson(log), updatedAt: now().toISOString() })
    return { status: existing ? 200 : 201, body: storedIdentity(next.person) }
  }

  async function createRepo(body: unknown): Promise<Reply> {
    if (!isObject(body) || typeof body.recordBytesBase64 !== 'string')
      return refuse(400, 'Expected JSON body with recordBytesBase64 and signer.')
    const signer = body.signer
    if (
      !isObject(signer) ||
      typeof signer.key !== 'string' ||
      typeof signer.keylog !== 'string' ||
      typeof signer.signature !== 'string'
    )
      return refuse(400, 'Missing signer { key, keylog, signature } for repo-create.')
    let bytes: Bytes
    let record: unknown
    try {
      bytes = fromBase64(body.recordBytesBase64)
      record = decodeRecord(bytes)
    } catch {
      return refuse(400, 'Invalid repo-create canonical record.')
    }
    if (!isObject(record)) return refuse(400, 'repo-create record must be a canonical map.')
    const keys = Object.keys(record)
    if (keys.length !== RECORD_FIELDS.length || !RECORD_FIELDS.every((key) => Object.hasOwn(record, key)))
      refuse(400, 'repo-create record must contain exact required fields.')
    if (record.v !== 1 || record.kind !== 'repo-create') refuse(400, 'Expected v:1 and kind:"repo-create".')
    // Both addresses are read with the one rule before they are compared. The real node reads the address of
    // the record with a looser rule (it takes spaces around it, and plain http for each host). The tool signs
    // only an address in its one form, so the strict rule here refuses nothing that the tool sends.
    if (!sameNodeOrigin(String(record.node), node.origin))
      refuse(403, `repo-create record is bound to another node (expected ${node.origin}).`)
    const { issued, owner, branch, project, releaseBranch } = record
    if (typeof issued !== 'string' || !ISO_TIME.test(issued) || !Number.isFinite(Date.parse(issued)))
      refuse(400, 'Invalid ISO-8601 issued timestamp in repo-create record.')
    if (Math.abs(now().getTime() - Date.parse(issued as string)) > CLOCK_SKEW)
      refuse(400, 'repo-create record timestamp is outside the accepted clock skew window.')
    if (typeof record.name !== 'string') return refuse(400, 'Missing repository name.')
    const name = cleanName(record.name)
    if (typeof owner !== 'string' || !PERSON.test(owner)) return refuse(400, 'Invalid owner person ID.')
    if (typeof branch !== 'string' || !GIT_BRANCH.test(branch)) return refuse(400, 'Invalid Git branch name.')
    if (typeof project !== 'string' || !project || project.length > 256) return refuse(400, 'Invalid project ID.')
    if (typeof releaseBranch !== 'string' || !releaseBranch || releaseBranch.length > 256)
      return refuse(400, 'Invalid releaseBranch ID.')
    const policy = pinnedPolicy(record.policy)
    if (!policy.owners.includes(owner)) refuse(400, 'Repository creator must be listed in policy.owners.')
    if (node.repos.has(name)) refuse(409, `Repository ${name} already exists on this node.`)

    const held = node.identities.get(owner)
    if (!held) return refuse(403, 'Repository owner identity is not registered on this node.')
    let key: string
    try {
      key = keyLine(signer.key)
    } catch {
      return refuse(400, 'Invalid signer public key format.')
    }
    const device = signerAt(held.state, signer.keylog, key, await recordId('stmt1', bytes))
    if (device.status !== 'valid') refuse(403, `Signer device rejected: ${device.reason}`)
    const checked = await verifySignature(signer.signature, bytes, {
      namespace: REPO_CREATE_NAMESPACE,
      key: readPublicKey(key).blob,
      application: XPSCAPES_APPLICATIONS,
      present: true,
      verified: true,
    })
    if (checked.status !== 'valid') refuse(403, `repo-create signature invalid: ${checked.reason}`)
    const signers: string[] = []
    for (const person of policy.owners) {
      const identity = node.identities.get(person)
      if (!identity) return refuse(400, `Policy owner ${person} is not registered on this node yet.`)
      for (const line of identity.state.entries.at(-1)!.entry.devices) signers.push(`${person} ${line}\n`)
    }

    const repoFile = `${name}.git`
    if (git && options.gitRoot)
      git.service.createRepository(options.gitRoot, repoFile, {
        owners: { [`refs/heads/${branch}`]: [...policy.owners] },
        signers: signers.join(''),
      })
    const meta: Meta = {
      name,
      repoFile,
      owner,
      branch,
      project,
      releaseBranch,
      policy,
      createdAt: now().toISOString(),
    }
    node.repos.set(name, { meta, releases: [], staged: new Map(), proofs: new Map(), scapes: new Map() })
    return { status: 201, body: described(meta) }
  }

  function described(meta: Meta) {
    return {
      ...meta,
      gitUrl: `${node.origin}/git/${meta.repoFile}`,
      mirrorUrl: `${node.origin}/mirrors/${meta.repoFile}`,
    }
  }

  /** Checks a proof against the policy that the repository pinned at its start, never a policy of the request. */
  async function verifyPinned(repo: FakeRepo, proof: Proof, checkpoint?: { id: string; sequence: number }) {
    const { meta } = repo
    const logs = new Map<string, LogState>()
    for (const owner of meta.policy.owners) {
      const held = node.identities.get(owner)
      if (!held) return refuse(500, `Stored identity for policy owner ${owner} is missing.`)
      logs.set(owner, held.state)
    }
    const check = await verifyRelease(proof.bytes, proof.signatures, {
      logs,
      policy: meta.policy,
      ...(checkpoint ? { checkpoint } : {}),
    })
    if (check.status !== 'verified' || !check.id || !check.manifest)
      return refuse(403, `Release verification failed (${check.status}): ${check.reason ?? 'incomplete proof'}`)
    const claim = decodeRecord(proof.bytes)
    if (!isObject(claim)) return refuse(400, 'Proof bytes do not contain a release record.')
    if (claim.project !== meta.project || claim.branch !== meta.releaseBranch)
      refuse(403, `Release project/branch mismatch: repository pins ${meta.project} / ${meta.releaseBranch}.`)
    if (claim.policyVersion !== meta.policy.version)
      refuse(403, 'Release policyVersion does not match the pinned repository policy.')
    return { check: { ...check, id: check.id, manifest: check.manifest }, claim }
  }

  function repoOf(name: string): FakeRepo {
    const repo = node.repos.get(cleanName(name))
    if (!repo) return refuse(404, `Repository ${name} not found.`)
    return repo
  }

  async function uploadTicket(repo: FakeRepo, body: unknown): Promise<Reply> {
    // As the real node: only a proof of release 0 for an empty branch, or of the next release, opens an upload.
    const last = repo.releases.at(-1)
    const { check, claim } = await verifyPinned(repo, readProof(body), last && { id: last.id, sequence: last.sequence })
    if (!last) {
      if (claim.sequence !== 0 || claim.previous !== null)
        refuse(409, 'Package upload requires a fresh sequence 0 proof (previous: null).')
    } else if (check.freshness !== 'next') refuse(409, `Package upload refused (${check.freshness}).`)
    const manifestHex = check.manifest.slice('sha256:'.length)
    const upload = randomBytes(16).toString('hex')
    const expiresAt = now().getTime() + TICKET_LIFE
    tickets.set(upload, { repo: repo.meta.name, manifestHex, expiresAt })
    return {
      status: 201,
      body: { upload, manifest: check.manifest, manifestHex, expiresAt: new Date(expiresAt).toISOString() },
    }
  }

  async function stagePackage(repo: FakeRepo, manifestHex: string, query: string, data: Bytes): Promise<Reply> {
    const upload = new URLSearchParams(query).get('upload')
    if (!upload) return refuse(401, 'Provide ?upload=<ticket> from POST /uploads.')
    const ticket = tickets.get(upload)
    if (!ticket || ticket.expiresAt <= now().getTime()) {
      tickets.delete(upload)
      return refuse(403, 'Upload ticket is missing or expired.')
    }
    if (ticket.repo !== repo.meta.name || ticket.manifestHex !== manifestHex)
      refuse(403, 'Upload ticket is bound to a different repository or manifest digest.')
    tickets.delete(upload)
    if (data.byteLength > maxPackageBytes) refuse(413, `Package exceeds ${maxPackageBytes} byte limit.`)
    const manifest = `sha256:${manifestHex}`
    try {
      await unpack(data, manifest)
    } catch (error) {
      refuse(400, error instanceof Error ? error.message : 'Package unpack or manifest digest failed.')
    }
    repo.staged.set(manifestHex, data)
    return { status: 201, body: { manifest, bytes: data.byteLength } }
  }

  async function onBranch(meta: Meta, commit: unknown): Promise<void> {
    if (!options.gitRoot) return
    const id = isObject(commit) && typeof commit.id === 'string' ? commit.id : ''
    try {
      await exec('git', [
        '-C',
        join(options.gitRoot, meta.repoFile),
        'merge-base',
        '--is-ancestor',
        id,
        `refs/heads/${meta.branch}`,
      ])
    } catch {
      refuse(
        409,
        `Release commit ${id} is not reachable from refs/heads/${meta.branch}. Push the signed Git commit first.`,
      )
    }
  }

  async function publish(repo: FakeRepo, body: unknown): Promise<Reply> {
    const proof = readProof(body)
    const last = repo.releases.at(-1)
    const { check, claim } = await verifyPinned(repo, proof, last && { id: last.id, sequence: last.sequence })
    if (!last) {
      if (claim.sequence !== 0 || claim.previous !== null)
        refuse(409, 'First release for a repository must have sequence 0 and previous null.')
    } else if (check.freshness === 'same') return { status: 200, body: last }
    else if (check.freshness !== 'next') refuse(409, `Release freshness refused (${check.freshness}).`)
    await onBranch(repo.meta, claim.commit)
    const manifestHex = check.manifest.slice('sha256:'.length)
    const data = repo.staged.get(manifestHex)
    if (!data) return refuse(400, `Missing package for ${check.manifest}. Upload it first.`)
    const releaseHex = check.id.slice('stmt1:'.length)
    const base = `/api/v1/repos/${repo.meta.name}`
    const entry: Entry = {
      id: check.id,
      releaseHex,
      sequence: claim.sequence as number,
      previous: claim.previous as string | null,
      manifest: check.manifest,
      manifestHex,
      commit: claim.commit as Entry['commit'],
      title: repo.meta.name,
      scapeBytes: data.byteLength,
      scapeUrl: `${base}/scapes/${releaseHex}.scape`,
      proofUrl: `${base}/proofs/${releaseHex}.proof.json`,
      trustUrl: `${base}/trust/${releaseHex}.trust.json`,
      expressions: [],
      publishedAt: now().toISOString(),
    }
    repo.scapes.set(releaseHex, data)
    repo.proofs.set(releaseHex, proofToJson(proof))
    repo.releases.push(entry)
    return { status: 201, body: entry }
  }

  async function route(recorded: Recorded, data: Bytes): Promise<Reply> {
    const { method, path, query, body } = recorded
    if (method === 'GET' && (path === '/api/v1/health' || path === '/health'))
      return {
        status: 200,
        body: {
          ok: true,
          protocol: options.protocol ?? PROTOCOL,
          origin: options.origin ?? node.origin,
          maxPackageBytes,
          maxGitPushBytes: 256 * 1024 * 1024,
          maxVaultBytes: 64 * 1024 * 1024,
          requireHardware,
          maxClockSkewMs: CLOCK_SKEW,
        },
      }
    if (method === 'POST' && path === '/api/v1/identities') return register(body)
    const person = /^\/api\/v1\/identities\/([^/]+)$/.exec(path)
    if (method === 'GET' && person) {
      const id = decodeURIComponent(person[1]!)
      if (!PERSON.test(id)) refuse(400, 'Expected person ID formatted as keylog1:<64 lowercase hex>.')
      return { status: 200, body: storedIdentity(id) ?? refuse(404, 'Identity not found.') }
    }
    if (method === 'POST' && path === '/api/v1/repos') return createRepo(body)
    const parts = /^\/api\/v1\/repos\/([^/]+)(\/.*)?$/.exec(path)
    if (!parts) return refuse(404, 'Not found.')
    const rest = parts[2] ?? ''
    const single = /^\/releases\/([^/]+)$/.exec(rest)
    if (options.older && method === 'GET' && (rest === '/meta' || single)) return refuse(404, 'Not found.')
    const repo = repoOf(decodeURIComponent(parts[1]!))
    if (method === 'GET' && rest === '')
      return { status: 200, body: { ...described(repo.meta), releases: index(repo) } }
    // The repository without its releases.
    if (method === 'GET' && rest === '/meta')
      return {
        status: 200,
        body: { ...described(repo.meta), latest: repo.releases.at(-1) ?? null, releaseCount: repo.releases.length },
      }
    // One release, by its ID or by the 64 hex digits of its ID.
    if (method === 'GET' && single) {
      const id = decodeURIComponent(single[1]!)
      const found = repo.releases.find((item) => item.id === id || item.releaseHex === id)
      return { status: 200, body: found ?? refuse(404, 'Release not found.') }
    }
    if (method === 'POST' && rest === '/uploads') return uploadTicket(repo, body)
    if (method === 'GET' && rest === '/releases') return { status: 200, body: index(repo) }
    if (method === 'POST' && rest === '/releases') return publish(repo, body)
    const file = /^\/(packages|scapes|proofs|trust)\/([0-9a-f]+)\.(scape|proof\.json|trust\.json)$/.exec(rest)
    const hex = file?.[2] ?? ''
    if (!file || !HEX64.test(hex)) return refuse(404, 'Not found.')
    if (method === 'PUT' && file[1] === 'packages') return stagePackage(repo, hex, query, data)
    if (method === 'GET' && file[1] === 'scapes') {
      const stored = repo.scapes.get(hex) ?? refuse(404, 'Release package not found.')
      return { status: 200, body: undefined, raw: stored }
    }
    if (method === 'GET' && file[1] === 'proofs')
      return { status: 200, body: repo.proofs.get(hex) ?? refuse(404, 'Release proof not found.') }
    if (method === 'GET' && file[1] === 'trust') {
      if (!repo.scapes.has(hex)) refuse(404, 'Release preview trust not found.')
      const { project, releaseBranch, policy } = repo.meta
      const logs = policy.owners.map((owner) => node.identities.get(owner)?.log ?? [])
      return { status: 200, body: { project, branch: releaseBranch, policy, logs } }
    }
    return refuse(404, 'Not found.')
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname.startsWith('/git/') && git) {
      const answered = options.git?.({ method, path: url.pathname, query: url.search.slice(1), body: undefined }, node)
      if (answered?.hang) return
      if (!answered) return proxyGit(request, response, git.url + url.pathname.slice('/git'.length) + url.search)
      response.writeHead(answered.status, answered.headers ?? {})
      response.end(answered.raw ?? '')
      return
    }
    let reply: Reply
    let recorded: Recorded | undefined
    try {
      const raw = await readBody(request, method === 'PUT' ? maxPackageBytes : MAX_JSON)
      let body: unknown
      if (method === 'PUT') body = { bytes: raw.length }
      else if (raw.length) {
        try {
          body = JSON.parse(raw.toString('utf8'))
        } catch {
          body = undefined
        }
      }
      recorded = { method, path: url.pathname, query: url.search.slice(1), body }
      node.requests.push(recorded)
      if (raw.length && body === undefined) refuse(400, 'Malformed JSON request body.')
      reply = options.answer?.(recorded, node) ?? (await route(recorded, own(raw)))
    } catch (error) {
      reply =
        error instanceof Refusal
          ? { status: error.status, body: { error: error.message } }
          : { status: 500, body: { error: error instanceof Error ? error.message : String(error) } }
    }
    if (reply.hang) return
    if (recorded) recorded.status = reply.status
    if (reply.raw) {
      response.writeHead(reply.status, { 'content-type': 'application/octet-stream', ...reply.headers })
      response.end(reply.raw)
      return
    }
    response.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', ...reply.headers })
    response.end(JSON.stringify(reply.body))
  }

  const server = createServer((request, response) => void handle(request, response))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  node.url = `http://127.0.0.1:${port}`
  node.origin = node.url
  node.stop = async () => {
    const closed = new Promise<void>((done) => server.close(() => done()))
    server.closeAllConnections()
    await closed
    await git?.stop()
  }
  return node
}
