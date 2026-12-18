import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { KEY_TYPES, readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '@xpscapes/protocol/sshsig'
import { normalizeNodeOrigin } from '../../../lib/config.ts'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'

export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'
export const REPO_BRANCH_NAMESPACE = 'xpscapes-repo-branch@1'
export const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
const GIT_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

export function validateGitBranchName(branch: string): string {
  if (
    !GIT_BRANCH_RE.test(branch) ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('/.')
  ) {
    throw new HttpError(400, 'Invalid Git branch name.')
  }
  return branch
}

export type RepoCreateProof = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export type RepoCreateRecord = {
  readonly v: 1
  readonly kind: 'repo-create'
  readonly node: string
  readonly issued: string
  readonly name: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
}

export type RepoBranchProof = RepoCreateProof

export type RepoBranchRecord = {
  readonly v: 1
  readonly kind: 'repo-branch'
  readonly node: string
  readonly issued: string
  readonly repo: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
}

export type StoredBranchSpec = {
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly addedAt: string
  readonly proof: RepoBranchProof
}

export type RepoBranchTarget = {
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly isPrimary: boolean
}

export type StoredRepoMeta = {
  readonly name: string
  readonly repoFile: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly createdAt: string
  readonly creationProof?: RepoCreateProof
  readonly branches?: readonly StoredBranchSpec[]
}

export function allRepoBranches(meta: StoredRepoMeta): readonly RepoBranchTarget[] {
  const list: RepoBranchTarget[] = [
    {
      branch: meta.branch,
      project: meta.project,
      releaseBranch: meta.releaseBranch,
      policy: meta.policy,
      isPrimary: true,
    },
  ]
  for (const extra of meta.branches ?? []) {
    list.push({
      branch: extra.branch,
      project: extra.project,
      releaseBranch: extra.releaseBranch,
      policy: extra.policy,
      isPrimary: false,
    })
  }
  return list
}

export function allRepoOwners(meta: StoredRepoMeta): string[] {
  const seen = new Set<string>()
  for (const target of allRepoBranches(meta)) {
    for (const owner of target.policy.owners) {
      seen.add(owner)
    }
  }
  return [...seen]
}

export function validateRepoName(name: string): string {
  const clean = name.endsWith('.git') ? name.slice(0, -4) : name
  if (!REPO_NAME_RE.test(clean) || clean.includes('..')) {
    throw new HttpError(400, 'Repository name must be lowercase alphanumeric with optional . _ -.')
  }
  return clean
}

export const computePolicyId = policyId

export async function parseAndVerifyPolicy(input: unknown): Promise<OwnerPolicy> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Repository policy must be an object.')
  }
  const obj = input as Record<string, unknown>
  const allowed = new Set(['id', 'owners', 'threshold', 'version', 'requiredSuites'])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new HttpError(400, `Unexpected policy field: ${key}`)
  }
  if (typeof obj.id !== 'string' || !/^policy1:[0-9a-f]{64}$/.test(obj.id)) {
    throw new HttpError(400, 'policy.id must be formatted as policy1:<64 hex>.')
  }
  if (!Array.isArray(obj.owners) || obj.owners.length === 0 || obj.owners.length > 16) {
    throw new HttpError(400, 'policy.owners must contain 1 to 16 person IDs.')
  }
  const owners: string[] = []
  for (const o of obj.owners) {
    if (typeof o !== 'string' || !PERSON_ID_RE.test(o)) {
      throw new HttpError(400, 'Every owner in policy.owners must be a valid keylog1:<64 hex> ID.')
    }
    owners.push(o)
  }
  if (new Set(owners).size !== owners.length) {
    throw new HttpError(400, 'policy.owners must not contain duplicates.')
  }
  if (
    typeof obj.threshold !== 'number' ||
    !Number.isSafeInteger(obj.threshold) ||
    obj.threshold < 1 ||
    obj.threshold > owners.length
  ) {
    throw new HttpError(400, 'policy.threshold must be an integer between 1 and owners.length.')
  }
  let version: number | undefined
  if (obj.version !== undefined) {
    if (typeof obj.version !== 'number' || !Number.isSafeInteger(obj.version) || obj.version < 1) {
      throw new HttpError(400, 'policy.version must be a positive integer.')
    }
    version = obj.version
  }
  let requiredSuites: string[] | undefined
  if (obj.requiredSuites !== undefined) {
    if (!Array.isArray(obj.requiredSuites) || obj.requiredSuites.length > 4) {
      throw new HttpError(400, 'policy.requiredSuites must be an array of at most 4 key types.')
    }
    requiredSuites = []
    for (const suite of obj.requiredSuites) {
      if (typeof suite !== 'string' || !(KEY_TYPES as readonly string[]).includes(suite)) {
        throw new HttpError(400, `Unknown key suite in policy.requiredSuites: ${String(suite)}`)
      }
      requiredSuites.push(suite)
    }
  }
  const candidate: Omit<OwnerPolicy, 'id'> = {
    owners,
    threshold: obj.threshold,
    ...(version !== undefined ? { version } : {}),
    ...(requiredSuites !== undefined ? { requiredSuites } : {}),
  }
  const expectedId = await computePolicyId(candidate)
  if (obj.id !== expectedId) {
    throw new HttpError(400, `policy.id mismatch: expected ${expectedId}.`)
  }
  return { id: expectedId, ...candidate }
}

export async function decodeRepoCreateRecord(
  bytes: Uint8Array,
  expectedOrigin: string | null,
  now: Date,
  maxClockSkewMs: number | null,
): Promise<RepoCreateRecord> {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid repo-create canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'repo-create record must be a canonical map.')
  }
  const r = raw as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'node', 'issued', 'name', 'owner', 'branch', 'project', 'releaseBranch', 'policy']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new HttpError(400, 'repo-create record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'repo-create') {
    throw new HttpError(400, 'Expected v:1 and kind:"repo-create".')
  }
  if (typeof r.node !== 'string') {
    throw new HttpError(400, 'Missing node origin in repo-create record.')
  }
  let normalizedNode: string
  try {
    normalizedNode = normalizeNodeOrigin(r.node)
  } catch {
    throw new HttpError(400, 'Invalid node origin in repo-create record.')
  }
  if (expectedOrigin !== null && normalizedNode !== expectedOrigin) {
    throw new HttpError(403, `repo-create record is bound to another node (expected ${expectedOrigin}).`)
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new HttpError(400, 'Invalid ISO-8601 issued timestamp in repo-create record.')
  }
  if (maxClockSkewMs !== null && Math.abs(now.getTime() - Date.parse(r.issued)) > maxClockSkewMs) {
    throw new HttpError(400, 'repo-create record timestamp is outside the accepted clock skew window.')
  }
  if (typeof r.name !== 'string') throw new HttpError(400, 'Missing repository name.')
  const name = validateRepoName(r.name)
  if (typeof r.owner !== 'string' || !PERSON_ID_RE.test(r.owner)) {
    throw new HttpError(400, 'Invalid owner person ID in repo-create record.')
  }
  if (typeof r.branch !== 'string') {
    throw new HttpError(400, 'Invalid Git branch name in repo-create record.')
  }
  const branch = validateGitBranchName(r.branch)
  if (typeof r.project !== 'string' || !r.project.length || r.project.length > 256) {
    throw new HttpError(400, 'Invalid project ID in repo-create record.')
  }
  if (typeof r.releaseBranch !== 'string' || !r.releaseBranch.length || r.releaseBranch.length > 256) {
    throw new HttpError(400, 'Invalid releaseBranch ID in repo-create record.')
  }
  const policy = await parseAndVerifyPolicy(r.policy)
  if (!policy.owners.includes(r.owner)) {
    throw new HttpError(400, 'Repository creator must be listed in policy.owners.')
  }
  return {
    v: 1,
    kind: 'repo-create',
    node: normalizedNode,
    issued: r.issued,
    name,
    owner: r.owner,
    branch,
    project: r.project,
    releaseBranch: r.releaseBranch,
    policy,
  }
}

export function parseRawRepoCreateProof(input: unknown): {
  recordBytes: Uint8Array
  recordBytesBase64: string
  signer: { key: string; keylog: string; signature: string }
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Expected JSON object with recordBytesBase64 and signer.')
  }
  const obj = input as Record<string, unknown>
  if (typeof obj.recordBytesBase64 !== 'string' || !obj.recordBytesBase64.length) {
    throw new HttpError(400, 'Missing recordBytesBase64 for repo-create.')
  }
  const recordBytes = decodeBase64Strict(obj.recordBytesBase64, 64 * 1024)
  const signer = obj.signer as Record<string, unknown> | undefined
  if (
    !signer ||
    typeof signer !== 'object' ||
    typeof signer.key !== 'string' ||
    typeof signer.keylog !== 'string' ||
    typeof signer.signature !== 'string'
  ) {
    throw new HttpError(400, 'Missing signer { key, keylog, signature } for repo-create.')
  }
  return {
    recordBytes,
    recordBytesBase64: obj.recordBytesBase64,
    signer: { key: signer.key, keylog: signer.keylog, signature: signer.signature },
  }
}

/**
 * Cryptographically verifies an owner-signed `xpscapes-repo-create@1` proof against the owner's
 * independently verified key log. Used both on direct repo creation and on peer mirror federation.
 */
export async function verifyRepoCreateProof(
  rawProof: unknown,
  options: {
    expectedOrigin: string | null
    now: Date
    maxClockSkewMs: number | null
    verifyOwner: (person: string) => Promise<{ state: LogState } | null>
  },
): Promise<{ record: RepoCreateRecord; proof: RepoCreateProof }> {
  const parsed = parseRawRepoCreateProof(rawProof)
  const record = await decodeRepoCreateRecord(
    parsed.recordBytes,
    options.expectedOrigin,
    options.now,
    options.maxClockSkewMs,
  )
  const ownerVerified = await options.verifyOwner(record.owner)
  if (!ownerVerified) {
    throw new HttpError(403, 'Repository owner identity is not registered on this node.')
  }
  let normalizedKey: string
  try {
    normalizedKey = keyLine(parsed.signer.key)
  } catch {
    throw new HttpError(400, 'Invalid signer public key format.')
  }
  const stmtId = await recordId('stmt1', parsed.recordBytes)
  const deviceCheck = signerAt(ownerVerified.state, parsed.signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Signer device rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(ownerVerified.state, parsed.signer.keylog, normalizedKey)
  const sigCheck = await verifySignature(parsed.signer.signature, parsed.recordBytes, {
    namespace: REPO_CREATE_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `repo-create signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }
  return {
    record,
    proof: {
      recordBytesBase64: parsed.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: parsed.signer.keylog,
        signature: parsed.signer.signature,
      },
    },
  }
}

export async function decodeRepoBranchRecord(
  bytes: Uint8Array,
  expectedOrigin: string | null,
  now: Date,
  maxClockSkewMs: number | null,
): Promise<RepoBranchRecord> {
  let raw: unknown
  try {
    raw = decodeRecord(bytes)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid repo-branch canonical record.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'repo-branch record must be a canonical map.')
  }
  const r = raw as Record<string, unknown>
  const expectedKeys = ['v', 'kind', 'node', 'issued', 'repo', 'owner', 'branch', 'project', 'releaseBranch', 'policy']
  if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
    throw new HttpError(400, 'repo-branch record must contain exact required fields.')
  }
  if (r.v !== 1 || r.kind !== 'repo-branch') {
    throw new HttpError(400, 'Expected v:1 and kind:"repo-branch".')
  }
  if (typeof r.node !== 'string') {
    throw new HttpError(400, 'Missing node origin in repo-branch record.')
  }
  let normalizedNode: string
  try {
    normalizedNode = normalizeNodeOrigin(r.node)
  } catch {
    throw new HttpError(400, 'Invalid node origin in repo-branch record.')
  }
  if (expectedOrigin !== null && normalizedNode !== expectedOrigin) {
    throw new HttpError(403, `repo-branch record is bound to another node (expected ${expectedOrigin}).`)
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new HttpError(400, 'Invalid ISO-8601 issued timestamp in repo-branch record.')
  }
  if (maxClockSkewMs !== null && Math.abs(now.getTime() - Date.parse(r.issued)) > maxClockSkewMs) {
    throw new HttpError(400, 'repo-branch record timestamp is outside the accepted clock skew window.')
  }
  if (typeof r.repo !== 'string') throw new HttpError(400, 'Missing repository name in repo-branch record.')
  const repo = validateRepoName(r.repo)
  if (typeof r.owner !== 'string' || !PERSON_ID_RE.test(r.owner)) {
    throw new HttpError(400, 'Invalid owner person ID in repo-branch record.')
  }
  if (typeof r.branch !== 'string') {
    throw new HttpError(400, 'Invalid Git branch name in repo-branch record.')
  }
  const branch = validateGitBranchName(r.branch)
  if (typeof r.project !== 'string' || !r.project.length || r.project.length > 256) {
    throw new HttpError(400, 'Invalid project ID in repo-branch record.')
  }
  if (typeof r.releaseBranch !== 'string' || !r.releaseBranch.length || r.releaseBranch.length > 256) {
    throw new HttpError(400, 'Invalid releaseBranch ID in repo-branch record.')
  }
  const policy = await parseAndVerifyPolicy(r.policy)
  return {
    v: 1,
    kind: 'repo-branch',
    node: normalizedNode,
    issued: r.issued,
    repo,
    owner: r.owner,
    branch,
    project: r.project,
    releaseBranch: r.releaseBranch,
    policy,
  }
}

/**
 * Cryptographically verifies an owner-signed `xpscapes-repo-branch@1` proof authorizing an additional
 * branch (with its own Git ref ownership, release project/branch, and policy) inside a multi-branch repo.
 */
export async function verifyRepoBranchProof(
  rawProof: unknown,
  options: {
    expectedRepo: string
    allowedRootOwners: readonly string[]
    expectedOrigin: string | null
    now: Date
    maxClockSkewMs: number | null
    verifyOwner: (person: string) => Promise<{ state: LogState } | null>
  },
): Promise<{ record: RepoBranchRecord; proof: RepoBranchProof }> {
  const parsed = parseRawRepoCreateProof(rawProof)
  const record = await decodeRepoBranchRecord(
    parsed.recordBytes,
    options.expectedOrigin,
    options.now,
    options.maxClockSkewMs,
  )
  if (record.repo !== options.expectedRepo) {
    throw new HttpError(403, `repo-branch record targets ${record.repo}, expected ${options.expectedRepo}.`)
  }
  if (!options.allowedRootOwners.includes(record.owner)) {
    throw new HttpError(403, 'Only a root repository policy owner may add branches.')
  }
  const ownerVerified = await options.verifyOwner(record.owner)
  if (!ownerVerified) {
    throw new HttpError(403, 'Repository owner identity is not registered on this node.')
  }
  let normalizedKey: string
  try {
    normalizedKey = keyLine(parsed.signer.key)
  } catch {
    throw new HttpError(400, 'Invalid signer public key format.')
  }
  const stmtId = await recordId('stmt1', parsed.recordBytes)
  const deviceCheck = signerAt(ownerVerified.state, parsed.signer.keylog, normalizedKey, stmtId)
  if (deviceCheck.status !== 'valid') {
    throw new HttpError(403, `Signer device rejected: ${deviceCheck.reason}`)
  }
  assertHumanHardwareDevice(ownerVerified.state, parsed.signer.keylog, normalizedKey)
  const sigCheck = await verifySignature(parsed.signer.signature, parsed.recordBytes, {
    namespace: REPO_BRANCH_NAMESPACE,
    key: readPublicKey(normalizedKey).blob,
    application: XPSCAPES_APPLICATIONS,
    present: true,
    verified: true,
  })
  if (sigCheck.status !== 'valid') {
    throw new HttpError(403, `repo-branch signature invalid: ${sigCheck.reason ?? sigCheck.status}`)
  }
  return {
    record,
    proof: {
      recordBytesBase64: parsed.recordBytesBase64,
      signer: {
        key: normalizedKey,
        keylog: parsed.signer.keylog,
        signature: parsed.signer.signature,
      },
    },
  }
}
