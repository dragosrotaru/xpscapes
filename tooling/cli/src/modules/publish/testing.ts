/**
 * A fake node (`xpscapes-node@1`) for the tests of `xpscapes publish`. It keeps its state in memory and checks
 * each write the way the real node does: the key log, the signature of a request for a repository and the
 * release against the policy that the repository pinned. It records each request, so that a test can check what
 * the client sent. With a Git folder, it serves real Git through the shared Git service. Only tests import it.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  ROOT,
  XPSCAPES_APPLICATIONS,
  compareLogs,
  decodeRecord,
  readPublicKey,
  recordId,
  signerAt,
  unpack,
  verifyLog,
  verifyRelease,
  verifySignature,
  type LogState,
  type OwnerPolicy,
  type Value,
} from '../../deps.ts'
import { logFromJson } from '../identity/_schemas/keylog.ts'
import { proofFromJson } from '../release/_schemas/proof.ts'
import { fromBase64, own } from '../shared/_domain/bytes.ts'
import { GIT_BRANCH, PROTOCOL, REPO_CREATE_NAMESPACE } from './_domain/request.ts'

type GitService = {
  createRepository(
    root: string,
    name: string,
    options: { owners: Record<string, string[]>; signers: string; mirrors?: string[] },
  ): string
  serve(root: string): Promise<{ url: string; stop(): Promise<void> }>
}

export type Recorded = { method: string; path: string; body: unknown }
export type Reply = { status: number; body: unknown }

export type StoredRelease = {
  id: string
  repo: string
  sequence: number
  manifest: string
  packageUrl: string
  proofUrl: string
}

export type FakeRepo = { name: string; owner: string; branch: string; policy: OwnerPolicy; releases: StoredRelease[] }

export type FakeNode = {
  url: string
  /** Each request in order, with its parsed JSON body. */
  requests: Recorded[]
  identities: Map<string, { state: LogState; keylog: unknown }>
  repos: Map<string, FakeRepo>
  /** The folder of the bare repositories, when the node serves Git. */
  gitRoot?: string
  stop(): Promise<void>
}

export type FakeNodeOptions = {
  /** The protocol on `/health`. The default is the real one. */
  protocol?: string
  /** A folder for bare repositories. The node then serves real Git with signed pushes. */
  gitRoot?: string
  /** A reply in place of the usual one. Nothing keeps the usual reply. */
  answer?: (request: Recorded, node: FakeNode) => Reply | undefined
}

const MAX_BODY = 16 * 1024 * 1024
const REPO = /^[a-z0-9][a-z0-9._-]*\.git$/
const PERSON = /^keylog1:[0-9a-f]{64}$/

const fail = (status: number, error: string): Reply => ({ status, body: { error } })

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > MAX_BODY) throw Error('The body is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The pinned policy from the decoded `policy` of a request for a repository. */
function pinnedPolicy(input: Value | undefined): OwnerPolicy {
  if (!isObject(input)) throw Error('The request has no policy.')
  const { id, owners, threshold, version, requiredSuites } = input
  if (typeof id !== 'string' || !Array.isArray(owners) || !owners.every((item) => typeof item === 'string'))
    throw Error('The policy has no ID or no owners.')
  if (typeof threshold !== 'number') throw Error('The policy has no threshold.')
  if (version !== null && typeof version !== 'number') throw Error('The policy version is not a number.')
  if (!Array.isArray(requiredSuites) || !requiredSuites.every((item) => typeof item === 'string'))
    throw Error('The policy has no list of suites.')
  return {
    id,
    owners: owners as string[],
    threshold,
    ...(version === null ? {} : { version }),
    ...(requiredSuites.length ? { requiredSuites: requiredSuites as string[] } : {}),
  }
}

export async function startFakeNode(options: FakeNodeOptions = {}): Promise<FakeNode> {
  let git: { service: GitService; url: string; stop(): Promise<void> } | undefined
  if (options.gitRoot) {
    // The shared Git service of the repository: the same code that the real node runs.
    const path = join(ROOT, 'apps', 'node', 'service.mjs')
    const service = (await import(path)) as GitService
    const served = await service.serve(options.gitRoot)
    git = { service, ...served }
  }

  const node: FakeNode = {
    url: '',
    requests: [],
    identities: new Map(),
    repos: new Map(),
    ...(options.gitRoot ? { gitRoot: options.gitRoot } : {}),
    stop: async () => {},
  }

  async function register(body: unknown): Promise<Reply> {
    if (!isObject(body)) return fail(400, 'Expected { keylog }.')
    const log = logFromJson(body.keylog)
    const check = await verifyLog(log)
    if (check.status !== 'valid') return fail(403, `Identity key log rejected: ${check.reason}`)
    const existing = node.identities.get(check.state.person)
    if (existing) {
      const relation = compareLogs(existing.state, check.state)
      if (relation === 'conflict') return fail(409, 'Key log conflict compared to stored head.')
      // The node keeps the longer log.
      if (relation === 'ahead' || relation === 'same')
        return { status: 200, body: { person: existing.state.person, head: existing.state.head } }
    }
    node.identities.set(check.state.person, { state: check.state, keylog: body.keylog })
    return { status: existing ? 200 : 201, body: { person: check.state.person, head: check.state.head } }
  }

  async function createRepo(body: unknown): Promise<Reply> {
    if (!isObject(body)) return fail(400, 'Missing signed repo-create fields.')
    const { owner, key, keylog, requestBytes, signature } = body
    if (
      typeof owner !== 'string' ||
      typeof key !== 'string' ||
      typeof keylog !== 'string' ||
      typeof requestBytes !== 'string' ||
      typeof signature !== 'string'
    )
      return fail(400, 'Missing signed repo-create fields.')
    const identity = node.identities.get(owner)
    if (!identity) return fail(404, 'Owner identity is not registered on this node.')
    const bytes = fromBase64(requestBytes)
    const device = signerAt(identity.state, keylog, key, await recordId('stmt1', bytes))
    if (device.status !== 'valid') return fail(403, `Signer key is not authorized: ${device.reason}`)
    const checked = await verifySignature(signature, bytes, {
      namespace: REPO_CREATE_NAMESPACE,
      key: readPublicKey(key).blob,
      application: XPSCAPES_APPLICATIONS,
      present: true,
      verified: true,
    })
    if (checked.status !== 'valid') return fail(403, `Repo-create signature rejected: ${checked.reason}`)
    const parsed = decodeRecord(bytes)
    if (
      !isObject(parsed) ||
      parsed.v !== 1 ||
      parsed.kind !== 'repo-create' ||
      parsed.owner !== owner ||
      typeof parsed.name !== 'string' ||
      !REPO.test(parsed.name) ||
      typeof parsed.branch !== 'string' ||
      !GIT_BRANCH.test(parsed.branch)
    )
      return fail(400, 'Invalid canonical repo-create record.')
    const policy = pinnedPolicy(parsed.policy)
    if (node.repos.has(parsed.name)) return fail(409, `Repository ${parsed.name} already exists.`)
    if (git && options.gitRoot) {
      const devices = identity.state.entries.at(-1)!.entry.devices
      git.service.createRepository(options.gitRoot, parsed.name, {
        owners: { [`refs/heads/${parsed.branch}`]: [owner] },
        signers: devices.map((line) => `${owner} ${line}\n`).join(''),
      })
    }
    node.repos.set(parsed.name, { name: parsed.name, owner, branch: parsed.branch, policy, releases: [] })
    return { status: 201, body: { name: parsed.name, owner, branch: parsed.branch, gitUrl: `/git/${parsed.name}` } }
  }

  async function publish(repo: FakeRepo, body: unknown): Promise<Reply> {
    if (!isObject(body) || typeof body.packageBase64 !== 'string')
      return fail(400, 'Expected { packageBase64, proof: { bytes, signatures }, policy }.')
    let manifest: string
    try {
      manifest = (await unpack(own(fromBase64(body.packageBase64)))).id
    } catch (error) {
      return fail(400, `Invalid .scape package: ${error instanceof Error ? error.message : String(error)}`)
    }
    const proof = proofFromJson(body.proof)
    // The policy that the repository pinned at its start, never the one in the upload.
    const policy = repo.policy
    const logs = new Map<string, LogState>()
    for (const owner of policy.owners) {
      const identity = node.identities.get(owner)
      if (identity) logs.set(owner, identity.state)
    }
    const last = repo.releases.at(-1)
    const check = await verifyRelease(proof.bytes, proof.signatures, {
      logs,
      policy,
      ...(last ? { checkpoint: { id: last.id, sequence: last.sequence } } : {}),
      expected: { manifest },
    })
    if (check.status !== 'verified' || !check.id)
      return fail(check.status === 'cannot-verify' ? 422 : 403, `Release proof rejected: ${check.reason}`)
    if (check.freshness === 'rollback' || check.freshness === 'conflict')
      return fail(409, `Release ${check.freshness} rejected.`)
    if (last && check.freshness === 'same') return { status: 200, body: { release: last, duplicate: true } }
    if (!policy.owners.includes(repo.owner)) return fail(403, 'Policy must include the repository owner.')
    const claim = decodeRecord(proof.bytes)
    const sequence = isObject(claim) && typeof claim.sequence === 'number' ? claim.sequence : -1
    const manifestHex = manifest.slice('sha256:'.length)
    const releaseHex = check.id.slice('stmt1:'.length)
    const release: StoredRelease = {
      id: check.id,
      repo: repo.name,
      sequence,
      manifest,
      packageUrl: `/api/v1/repos/${repo.name}/packages/${manifestHex}.scape`,
      proofUrl: `/api/v1/repos/${repo.name}/proofs/${releaseHex}.proof.json`,
    }
    repo.releases.push(release)
    return { status: 201, body: { release } }
  }

  async function route(recorded: Recorded): Promise<Reply> {
    const { method, path, body } = recorded
    if (method === 'GET' && path === '/health')
      return {
        status: 200,
        body: { ok: true, protocol: options.protocol ?? PROTOCOL, version: 1, gitBaseUrl: git?.url ?? '/git' },
      }
    if (method === 'POST' && path === '/api/v1/identities') return register(body)
    if (method === 'GET' && path.startsWith('/api/v1/identities/')) {
      const person = decodeURIComponent(path.slice('/api/v1/identities/'.length))
      if (!PERSON.test(person)) return fail(400, 'Invalid person ID.')
      const identity = node.identities.get(person)
      if (!identity) return fail(404, 'Identity not found.')
      return { status: 200, body: { person, head: identity.state.head, keylog: identity.keylog } }
    }
    if (method === 'POST' && path === '/api/v1/repos') return createRepo(body)
    const releases = /^\/api\/v1\/repos\/([^/]+)\/releases$/.exec(path)
    if (releases) {
      const repo = node.repos.get(decodeURIComponent(releases[1]!))
      if (!repo) return fail(404, 'Repository not found.')
      if (method === 'GET') return { status: 200, body: { repo: repo.name, releases: repo.releases } }
      if (method === 'POST') return publish(repo, body)
    }
    return fail(404, 'Not found.')
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET'
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    let reply: Reply
    try {
      const raw = await readBody(request)
      let body: unknown
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString('utf8'))
        } catch {
          body = undefined
        }
      }
      const recorded: Recorded = { method, path, body }
      node.requests.push(recorded)
      reply = options.answer?.(recorded, node) ?? (await route(recorded))
    } catch (error) {
      reply = fail(400, error instanceof Error ? error.message : String(error))
    }
    response.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(reply.body))
  }

  const server = createServer((request, response) => void handle(request, response))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  node.url = `http://127.0.0.1:${port}`
  node.stop = async () => {
    const closed = new Promise<void>((done) => server.close(() => done()))
    server.closeAllConnections()
    await closed
    await git?.stop()
  }
  return node
}
