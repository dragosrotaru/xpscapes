/**
 * A stand-in node (`xpscapes-node@1`) for the tests of `xpscapes publish`. The real node is apps/node, and
 * publish.real.test.ts runs against it. The stand-in speaks the same contract and checks each write as strictly
 * as the real node:
 *
 * - a key log with `verifyLog`, and `compareLogs` of the sent log against the stored one;
 * - a request for a repository: exactly ten fields, its own origin, a time in the clock window, the policy ID by
 *   the rule, each owner registered, and a signature of a device at the named head;
 * - an upload ticket for one repository and one manifest, used once, and only for release 0 or the next release;
 * - a release against the walk from the PINNED first policy over the stored changes of owners (the walk and
 *   `verifyRelease` of docs/packages/protocol/policy-change.md), with the last release as checkpoint: first, next
 *   or same only, and with Git, a commit that is on the branch;
 * - a change of owners (`POST /owners`, policy-change.md, 'Send an ownership record'): the walk over the stored
 *   records and the new one, the stale check of a change on the path, and the answers 201, 200, 403, 409 and 422.
 *
 * It keeps its state in memory and records each request, so that a test can check what the client sent. With a
 * Git folder, it serves real Git at `/git/` through the shared Git service. It serves `/meta` (with `current`),
 * `GET /owners` and the route for one release as policy-change.md, 'The node', says. It keeps the first stored copy of
 * a key log and moves it forward only with a copy that continues it. It has no operator `follow`. Only tests import it.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, request as forward, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  ROOT,
  XPSCAPES_APPLICATION,
  approvedBy,
  checkRotation,
  compareLogs,
  decodeRecord,
  decodeResolve,
  decodeRotation,
  followPolicy,
  hasHardwareSuite,
  keyLine,
  mergeLogs,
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
  type PolicyResolve,
  type PolicyRotation,
  type Step,
  type Walk,
} from '../../deps.ts'
import { logFromJson, logToJson, type SignedJson } from '../identity/_schemas/keylog.ts'
import { ownersFileFromJson } from '../owners/_schemas/owners-file.ts'
import { proofFromJson, proofToJson, type Proof, type ProofJson } from '../release/_schemas/proof.ts'
import { policyId, readPolicy } from '../scape/_schemas/project.ts'
import { fromBase64, own, toBase64, type Bytes } from '../shared/_domain/bytes.ts'
import { GIT_BRANCH, PROTOCOL, REPO_CREATE_NAMESPACE, type ObjectFormat } from './_domain/request.ts'
import { MAX_LOGS_LEFT_OUT } from './_services/node.ts'

const exec = promisify(execFile)

type GitService = {
  createRepository(
    root: string,
    name: string,
    options: { owners: Record<string, string[]>; signers: string; mirrors?: string[]; objectFormat?: ObjectFormat },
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
  objectFormat?: ObjectFormat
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
  /** The policy of the step of the release, and the change of owners that made it. */
  policy: string
  rotation: string | null
}

export type FakeRepo = {
  meta: Meta
  releases: Entry[]
  /** Uploaded packages by the hex digits of their manifest. */
  staged: Map<string, Bytes>
  proofs: Map<string, ProofJson>
  scapes: Map<string, Bytes>
  /** The stored changes of owners and resolve records, by branch and by ID. */
  owners: Map<string, Map<string, Uint8Array>>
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
  /** Capabilities on `/health`. Default: `['git-sha256']`. Pass `null` to omit the field. */
  capabilities?: readonly string[] | null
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
  /**
   * The bound in bytes of the answer of `GET /owners` when the node serves it. The default is 2 MiB. A test makes
   * it small to see the node leave key logs out (`logsLeftOut`). `POST /owners` keeps the bound of 2 MiB.
   */
  ownersAnswerBytes?: number
}

const MAX_JSON = 16 * 1024 * 1024
/** The answer of `GET /owners` fits the limit of the CLI and of a trust file. */
const MAX_OWNERS_ANSWER = 2 * 1024 * 1024
const MAX_OWNERS_RECORDS = 64
const MAX_OWNERS_LOGS = 64
const NO_FIT = 'The changes of owners of this branch do not fit a trust file.'
const NOT_APPROVED =
  'No owner of the policy before the change of owners approved it with its slot in a key log that the node ' +
  'holds or that the request gives. Send the owners file after an owner approves the change.'
const CLOCK_SKEW = 15 * 60 * 1000
const TICKET_LIFE = 5 * 60 * 1000
const NAME = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,62}$/
const PERSON = /^keylog1:[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
const ISO_TIME = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const RECORD_FIELDS = ['v', 'kind', 'node', 'issued', 'name', 'owner', 'branch', 'project', 'releaseBranch', 'policy']
const ALLOWED_RECORD_FIELDS = new Set([...RECORD_FIELDS, 'objectFormat'])

class Refusal extends Error {
  readonly status: number
  /** The body of the answer in place of `{ error }`: an answer of the walk or of the release check. */
  readonly body: Record<string, unknown> | undefined
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.body = body
  }
}

const refuse = (status: number, message: string): never => {
  throw new Refusal(status, message)
}

/** The answer of the node ('Check a release') for a walk or a check that is not valid: 403, 409 or 422 with `need`. */
function refuseAnswer(answer: { status: string; reason?: string; need?: unknown }): never {
  const { status, reason = '' } = answer
  if (status === 'cannot-verify') throw new Refusal(422, reason, { status, reason, need: answer.need ?? [] })
  if (status === 'conflict')
    throw new Refusal(409, reason, {
      status,
      ...('version' in answer ? { version: answer.version } : {}),
      ...('ids' in answer ? { ids: answer.ids } : {}),
      reason: "The node's operator must choose one change of owners.",
    })
  throw new Refusal(403, reason, { status, reason })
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

/**
 * The policy of a request for a repository, and the ID by the rule. The real node reads it with `readOwnerPolicy`
 * of the protocol package. `readPolicy` takes and refuses the same policies (see project.test.ts).
 */
function pinnedPolicy(input: unknown): OwnerPolicy {
  let policy: OwnerPolicy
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

/** The stored changes of owners and resolves of a branch. */
const recordsOf = (repo: FakeRepo, branch: string) => [...(repo.owners.get(branch)?.values() ?? [])]

/** A step as `/meta` shows it in `current`. The stand-in node has no operator `follow`. */
const shown = (step: Step) => ({ policy: step.policy.id, version: step.version, rotation: step.rotation, follow: [] })

/** A stored record: a change or a resolve, or nothing for junk. */
function decodeOwnersRecord(bytes: Uint8Array): PolicyRotation | PolicyResolve | undefined {
  try {
    return decodeRotation(bytes)
  } catch {
    // Not a change.
  }
  try {
    return decodeResolve(bytes)
  } catch {
    return undefined
  }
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

  /** The stored log of each person: the first stored copy, moved forward by each copy that continues it. */
  function storedLogs(): Map<string, LogState> {
    return new Map([...node.identities].map(([person, held]) => [person, held.state]))
  }

  /** The walk of a branch from the first policy of the repository over the stored records (the walk). */
  function walkOf(repo: FakeRepo, branch: string, records: Uint8Array[], checkpoint?: Entry): Promise<Walk> {
    return followPolicy({
      first: repo.meta.policy,
      records,
      logs: storedLogs(),
      project: repo.meta.project,
      branch,
      follow: [],
      ...(checkpoint
        ? {
            checkpoint: {
              id: checkpoint.id,
              sequence: checkpoint.sequence,
              rotation: checkpoint.rotation,
              segment: null,
            },
          }
        : {}),
    })
  }

  /**
   * The persons of the path of a branch: the first owners and the owners of the next policy of each stored
   * change. At a conflict both rivals count.
   */
  function pathPersonsOf(
    repo: FakeRepo,
    records: readonly Uint8Array[],
    has: (person: string) => boolean = (person) => node.identities.has(person),
  ): string[] {
    const persons = new Set(repo.meta.policy.owners)
    for (const bytes of records) {
      const record = decodeOwnersRecord(bytes)
      if (record?.kind === 'policy-rotate') for (const owner of record.next.owners) persons.add(owner)
    }
    return [...persons].toSorted().filter(has)
  }

  /** The body of `GET /owners` for these records and the logs of `logOf` (policy-change.md, 'Read a branch'). */
  function ownersAnswer(
    repo: FakeRepo,
    records: readonly Uint8Array[],
    logOf: (person: string) => SignedJson[] | undefined = (person) => node.identities.get(person)?.log,
  ) {
    const persons = pathPersonsOf(repo, records, (person) => logOf(person) !== undefined)
    return {
      repo: repo.meta.name,
      branch: repo.meta.releaseBranch,
      changes: records.map((bytes) => toBase64(bytes)),
      logs: persons.map((person) => logOf(person)!),
      forked: [],
    }
  }

  /**
   * The body of `GET /owners` as the node SERVES it ('Read a branch'): each record, and the key logs of the path, in
   * the order of the persons, while the answer holds at most 64 key logs and stays within its bound. The node
   * leaves out each key log that does not fit and names its person in `logsLeftOut`, sorted. While it decides,
   * it counts each person after it as left out, so the final answer is never larger. Work: at most 64 texts of the
   * answer of at most 2 MiB.
   */
  function servedOwners(repo: FakeRepo, records: readonly Uint8Array[]) {
    const bound = options.ownersAnswerBytes ?? MAX_OWNERS_ANSWER
    const persons = pathPersonsOf(repo, records)
    const base = ownersAnswer(repo, records, () => undefined)
    const logs: SignedJson[][] = []
    const left: string[] = []
    for (const [i, person] of persons.entries()) {
      const log = node.identities.get(person)!.log
      const trial = { ...base, logs: [...logs, log], logsLeftOut: [...left, ...persons.slice(i + 1)] }
      if (logs.length < MAX_OWNERS_LOGS && Buffer.byteLength(JSON.stringify(trial)) <= bound) logs.push(log)
      else left.push(person)
    }
    // The persons of a path are at most the 16 first owners and 16 new owners of each of 64 records.
    if (left.length > MAX_LOGS_LEFT_OUT) throw Error('The stand-in node leaves out more key logs than a reader takes.')
    return { ...base, logs, ...(left.length ? { logsLeftOut: left.toSorted() } : {}) }
  }

  /**
   * The current step of a branch for `/meta` ('Read a branch'): the top step, or at a conflict the last step before
   * it with the conflict. The steps before a conflict do not depend on a pick: one rival is picked at each stop.
   */
  async function currentOf(repo: FakeRepo, branch: string) {
    const records = recordsOf(repo, branch)
    const walk = await walkOf(repo, branch, records)
    if (walk.status === 'valid') return shown(walk.steps.at(-1)!)
    if (walk.status !== 'conflict')
      return {
        ...shown({ version: 1, policy: repo.meta.policy, rotation: null, cut: null, warnings: [] }),
        status: walk.status,
      }
    let follow: string[] = []
    let again: Walk = walk
    for (let i = 0; i < 64 && again.status === 'conflict'; i++) {
      const ids = again.ids
      follow = [...follow.filter((id) => !ids.includes(id)), ids[0]!].toSorted()
      again = await followPolicy({
        first: repo.meta.policy,
        records,
        logs: storedLogs(),
        project: repo.meta.project,
        branch,
        follow,
      })
    }
    const before =
      again.status === 'valid'
        ? again.steps.filter((step) => step.version < walk.version).at(-1)!
        : { version: 1, policy: repo.meta.policy, rotation: null, cut: null, warnings: [] }
    return { ...shown(before), conflict: { version: walk.version, ids: walk.ids } }
  }

  /**
   * `POST /api/v1/repos/:name/owners` ('Send an ownership record'): one owners file, under the rule of what a node
   * stores.
   *
   * The answers follow the real node (apps/node, `OwnersService.registerOwnersRecord`): a body that is not an
   * owners file and a key log that `verifyLog` refuses get 400; a record for a project or a branch that the
   * repository does not hold gets 404; the walk over the stored records and the new one, with the stored logs
   * merged with the logs of the body (`mergeLogs`, L1), with no follow and no checkpoint: `invalid` 403,
   * `cannot-verify` 422 `{ status, reason, need }`. The logs of the body are stored only with the record.
   *
   * Where the real node does not follow policy-change.md, 'The node', yet, this stand-in follows it:
   * - A record that the node holds answers 200 before each other check (idempotent).
   * - It stores a record that decodes for the branch when (a) the walk with it is valid or a conflict and the
   *   record is a step, a rival, or a candidate at the version after the top whose approval needs only newer key
   *   logs and that at least one owner of its policy before approved with its slot; (b) it is a resolve that an
   *   owner of its policy before anchored in a log that the node holds, and that owner is an owner of the current
   *   step of the branch; or (c) it is a change that a stored
   *   resolve names in `drop` or `keep`, valid or not. Each other record: 422 with the reason (no one fills the
   *   64 records of a branch).
   * - It refuses a record after which `GET /owners` would hold more than 64 records or 64 key logs, or more than
   *   2 MiB: 422 'The changes of owners of this branch do not fit a trust file.' ('Read a branch').
   * - A change on the path: 409 only when the node holds a release at `from` that does not name it, or a release
   *   at `from - 1` that is not `effectiveAfter`.
   */
  async function postOwners(repo: FakeRepo, body: unknown): Promise<Reply> {
    let file: ReturnType<typeof ownersFileFromJson>
    try {
      file = ownersFileFromJson(body)
    } catch (error) {
      return refuse(400, `Invalid owners file: ${error instanceof Error ? error.message : String(error)}`)
    }
    const record = decodeOwnersRecord(file.record)
    if (!record) return refuse(400, 'The record is neither a valid change of owners nor a resolve record.')
    if (record.project !== repo.meta.project || record.branch !== repo.meta.releaseBranch)
      return refuse(
        404,
        `Repository ${repo.meta.name} has no branch configured for (${record.project}, ${record.branch}).`,
      )
    const branch = record.branch
    const id = await recordId('stmt1', file.record)
    const held = repo.owners.get(branch) ?? new Map<string, Uint8Array>()
    const answer = (status: 200 | 201, state: string) => ({
      status,
      body: { status: state, id, repo: repo.meta.name, branch },
    })
    if (held.has(id)) return answer(200, 'stored')
    // A 65th record never fits a trust file. The walk would refuse it with its own text, so the count comes
    // first; the size and the logs are checked before the record is stored (`keep`).
    if (held.size >= MAX_OWNERS_RECORDS) refuse(422, NO_FIT)
    const offered: { state: LogState; log: SignedJson[] }[] = []
    for (const [i, log] of file.logs.entries()) {
      const check = await verifyLog(log)
      if (check.status !== 'valid')
        return refuse(400, `Offered key log #${i} invalid at entry ${check.at}: ${check.reason}`)
      offered.push({ state: check.state, log: logToJson(log) })
    }
    const merged = mergeLogs(
      storedLogs(),
      offered.map((one, i) => ({ state: one.state, source: `POST /owners #${i}` })),
    ).logs
    const keep = () => {
      // The logs of the body that the merge took: a stored log moves forward only with a copy that continues it.
      const updates = new Map<string, { state: LogState; log: SignedJson[] }>()
      for (const [person, state] of merged) {
        const copy = offered.find((one) => one.state.person === person && one.state.head === state.head)
        if (copy && node.identities.get(person)?.state.head !== state.head)
          updates.set(person, { state, log: copy.log })
      }
      // `GET /owners` with this record must still fit a trust file and the limit of a reader.
      const records = [...held.values(), file.record]
      const served = ownersAnswer(
        repo,
        records,
        (person) => updates.get(person)?.log ?? node.identities.get(person)?.log,
      )
      if (
        records.length > MAX_OWNERS_RECORDS ||
        served.logs.length > MAX_OWNERS_LOGS ||
        Buffer.byteLength(JSON.stringify(served)) > MAX_OWNERS_ANSWER
      )
        refuse(422, NO_FIT)
      held.set(id, file.record)
      repo.owners.set(branch, held)
      for (const [person, update] of updates) node.identities.set(person, { ...update, updatedAt: now().toISOString() })
    }
    const walk = await followPolicy({
      first: repo.meta.policy,
      records: [...held.values(), file.record],
      logs: merged,
      project: repo.meta.project,
      branch,
      follow: [],
    })
    if (walk.status === 'invalid' || walk.status === 'cannot-verify') refuseAnswer(walk)
    // (a) A step of the path: the stale check of a release, then stored.
    const step = walk.status === 'valid' ? walk.steps.find((one) => one.rotation === id) : undefined
    if (step && record.kind === 'policy-rotate') {
      const releases = repo.releases
      const at = releases.find((entry) => entry.sequence === record.from)
      const before = releases.find((entry) => entry.sequence === record.from - 1)
      if ((at && at.rotation !== id) || (before && before.id !== record.effectiveAfter))
        refuse(409, 'A release came after the release that the change names. Propose the change again.')
      keep()
      return answer(201, 'valid')
    }
    // (a) A rival of a conflict: stored and served, so that each reader stops until its person chooses.
    if (walk.status === 'conflict' && walk.ids.includes(id)) {
      keep()
      return answer(201, 'conflict')
    }
    const stored = [...held.values()].map(decodeOwnersRecord)
    if (record.kind === 'policy-rotate') {
      // (a) A candidate at the version after the top whose approval needs only newer key logs, and that at least
      // one owner of its policy before approved: an anchor with its ID and its slot that counts (check 11 of
      // `checkRotation`), in a log that the node holds or that the request gives. A proposal with no approval travels
      // by Git, not through a node, so a stranger cannot fill the 64 records of a branch.
      const candidate = walk.status === 'valid' && walk.candidates.some((one) => one.id === id)
      const top = walk.status === 'valid' ? walk.steps.at(-1)! : undefined
      const context = top && {
        project: repo.meta.project,
        branch,
        before: top,
        logs: merged,
        changes: new Map<string, PolicyRotation>(),
        resolves: new Map<string, PolicyResolve>(),
      }
      if (context)
        for (const [one, bytes] of held) {
          const decoded = decodeOwnersRecord(bytes)
          if (decoded?.kind === 'policy-rotate') context.changes.set(one, decoded)
          else if (decoded) context.resolves.set(one, decoded)
        }
      const check =
        context && top.version === record.version - 1 && top.rotation === record.previousRotation
          ? await checkRotation(file.record, context)
          : undefined
      const waits =
        candidate &&
        check?.status === 'cannot-verify' &&
        check.need.length > 0 &&
        check.need.every((need) => need.kind === 'keylog' && need.after !== undefined)
      const approved = waits && context ? await approvedBy(file.record, context) : []
      if (approved.length > 0) {
        keep()
        return answer(201, 'cannot-verify')
      }
      // (c) A change that a stored resolve names in `drop` or `keep`, valid or not: a reader counts a second
      // approval of an owner only when it holds the change that the resolve drops (the exception of rule L2).
      if (stored.some((one) => one?.kind === 'policy-resolve' && (one.drop.includes(id) || one.keep === id))) {
        keep()
        return answer(201, 'stored')
      }
      if (waits) refuse(422, NOT_APPROVED)
      refuse(
        422,
        check && check.status !== 'valid'
          ? check.reason
          : 'The change of owners is no step, no rival and no candidate of this branch, and no stored resolve names it.',
      )
    }
    // (b) A resolve that an owner of its policy before anchored in a log that the node holds.
    const resolve = record as PolicyResolve
    const policyBefore: OwnerPolicy | undefined =
      resolve.previousPolicy === repo.meta.policy.id
        ? repo.meta.policy
        : stored
            .flatMap((one) => (one?.kind === 'policy-rotate' ? [one] : []))
            .map((change) => ({ id: policyId(change.next), ...change.next }) as OwnerPolicy)
            .find((policy) => policy.id === resolve.previousPolicy)
    // The rule of policy-change.md, 'Send an ownership record' (the owners of the policy before who still own the
    // branch): the anchor must be of an owner of the policy
    // before who is also an owner of the current step of the branch (`/meta`). Else a removed owner fills the 64
    // records with resolves of an older step and, by rule (c), the junk that they drop. A resolve that makes a
    // conflict is a rival (rule a) and is stored above.
    const current = (await currentOf(repo, branch)).policy
    const currentOwners =
      current === repo.meta.policy.id
        ? repo.meta.policy.owners
        : (stored
            .flatMap((one) => (one?.kind === 'policy-rotate' ? [one.next] : []))
            .find((next) => policyId(next) === current)?.owners ?? [])
    // An anchor counts only with the slot of the resolve (step 4 of `checkResolve`): `approvedBy`, the helper of rule
    // (a).
    const approvers = policyBefore
      ? await approvedBy(file.record, {
          project: repo.meta.project,
          branch,
          before: { version: resolve.version - 1, policy: policyBefore, rotation: null, cut: null, warnings: [] },
          logs: merged,
          changes: new Map<string, PolicyRotation>(),
          resolves: new Map<string, PolicyResolve>(),
        })
      : []
    const anchored = approvers.some((owner) => currentOwners.includes(owner))
    if (anchored) {
      keep()
      return answer(201, 'stored')
    }
    return refuse(422, 'No owner of the policy before the resolve record anchored it in a key log that the node holds.')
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
    if (requireHardware && !hasHardwareSuite(next.entries.at(-1)!.entry.suites))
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
    if (
      !RECORD_FIELDS.every((key) => Object.hasOwn(record, key)) ||
      !keys.every((key) => ALLOWED_RECORD_FIELDS.has(key))
    )
      refuse(400, 'repo-create record must contain exact required fields.')
    let objectFormat: ObjectFormat = 'sha1'
    if (Object.hasOwn(record, 'objectFormat')) {
      const rawFormat = record.objectFormat
      if (rawFormat !== 'sha1' && rawFormat !== 'sha256')
        return refuse(400, 'Invalid Git objectFormat: expected "sha1" or "sha256".')
      objectFormat = rawFormat
    }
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
      application: XPSCAPES_APPLICATION,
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
        objectFormat,
      })
    const meta: Meta = {
      name,
      repoFile,
      owner,
      branch,
      project,
      releaseBranch,
      objectFormat,
      policy,
      createdAt: now().toISOString(),
    }
    node.repos.set(name, {
      meta,
      releases: [],
      staged: new Map(),
      proofs: new Map(),
      scapes: new Map(),
      owners: new Map(),
    })
    return { status: 201, body: described(meta) }
  }

  function described(meta: Meta) {
    return {
      ...meta,
      objectFormat: meta.objectFormat ?? 'sha1',
      gitUrl: `${node.origin}/git/${meta.repoFile}`,
      mirrorUrl: `${node.origin}/mirrors/${meta.repoFile}`,
    }
  }

  /**
   * Checks a proof against the walk from the policy that the repository pinned at its start, over the stored
   * changes of owners, never a policy of the request. The last release of the index is the checkpoint.
   */
  async function verifyPinned(repo: FakeRepo, proof: Proof) {
    const { meta } = repo
    const last = repo.releases.at(-1)
    const walk = await walkOf(repo, meta.releaseBranch, recordsOf(repo, meta.releaseBranch), last)
    if (walk.status !== 'valid') return refuseAnswer(walk)
    const check = await verifyRelease(proof.bytes, proof.signatures, {
      logs: storedLogs(),
      steps: walk.steps,
      ...(last ? { checkpoint: { id: last.id, sequence: last.sequence, rotation: last.rotation, segment: null } } : {}),
      expected: { project: meta.project, branch: meta.releaseBranch },
      pending: walk.pending,
      candidates: walk.candidates,
    })
    if (check.status === 'cannot-verify') refuseAnswer(check)
    if (check.status !== 'verified' || !check.id || !check.manifest || !check.policy)
      return refuse(403, `Release verification failed (${check.status}): ${check.reason ?? 'incomplete proof'}`)
    const claim = decodeRecord(proof.bytes)
    if (!isObject(claim)) return refuse(400, 'Proof bytes do not contain a release record.')
    return {
      check: {
        ...check,
        id: check.id,
        manifest: check.manifest,
        policy: check.policy,
        rotation: check.rotation ?? null,
      },
      claim,
    }
  }

  function repoOf(name: string): FakeRepo {
    const repo = node.repos.get(cleanName(name))
    if (!repo) return refuse(404, `Repository ${name} not found.`)
    return repo
  }

  async function uploadTicket(repo: FakeRepo, body: unknown): Promise<Reply> {
    // As the real node: only a proof of release 0 for an empty branch, or of the next release, opens an upload.
    const last = repo.releases.at(-1)
    const { check, claim } = await verifyPinned(repo, readProof(body))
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
    const algorithm = isObject(commit) && typeof commit.algorithm === 'string' ? commit.algorithm : ''
    const expected = meta.objectFormat ?? 'sha1'
    if (algorithm !== expected)
      refuse(409, `Release commit algorithm ${algorithm} does not match repository objectFormat ${expected}.`)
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
    const { check, claim } = await verifyPinned(repo, proof)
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
      policy: check.policy.id,
      rotation: check.rotation,
    }
    repo.scapes.set(releaseHex, data)
    repo.proofs.set(releaseHex, proofToJson(proof))
    repo.releases.push(entry)
    return { status: 201, body: entry }
  }

  async function route(recorded: Recorded, data: Bytes): Promise<Reply> {
    const { method, path, query, body } = recorded
    if (method === 'GET' && path === '/api/v1/health')
      return {
        status: 200,
        body: {
          ok: true,
          protocol: options.protocol ?? PROTOCOL,
          origin: options.origin ?? node.origin,
          ...(options.capabilities === null ? {} : { capabilities: options.capabilities ?? ['git-sha256'] }),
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
    const repo = repoOf(decodeURIComponent(parts[1]!))
    if (method === 'GET' && rest === '')
      return { status: 200, body: { ...described(repo.meta), releases: index(repo) } }
    // The repository without its releases.
    if (method === 'GET' && rest === '/meta')
      return {
        status: 200,
        body: {
          ...described(repo.meta),
          latest: repo.releases.at(-1) ?? null,
          releaseCount: repo.releases.length,
          current: await currentOf(repo, repo.meta.releaseBranch),
        },
      }
    if (method === 'POST' && rest === '/owners') return postOwners(repo, body)
    if (method === 'GET' && rest === '/owners') {
      // As the real node: no branch is the branch of the repository; another branch is 404.
      const branch = new URLSearchParams(query).get('branch') ?? repo.meta.releaseBranch
      if (branch !== repo.meta.releaseBranch && branch !== repo.meta.branch)
        refuse(404, `Branch ${branch} not found on repository ${repo.meta.name}.`)
      return { status: 200, body: servedOwners(repo, recordsOf(repo, repo.meta.releaseBranch)) }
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
      const records = recordsOf(repo, releaseBranch)
      const logs = pathPersonsOf(repo, records).map((one) => node.identities.get(one)!.log)
      const changes = records.map((bytes) => toBase64(bytes))
      return { status: 200, body: { project, branch: releaseBranch, policy, logs, changes, follow: [] } }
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
          ? { status: error.status, body: error.body ?? { error: error.message } }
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
