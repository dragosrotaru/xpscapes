import { keyLine, signerAt, type LogState } from '@xpscapes/protocol/keylog'
import { readOwnerPolicy } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import {
  firstSteps,
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { readerOf, roleNameText, type RootRef } from '@xpscapes/protocol/scope'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { normalizeNodeOrigin } from '../../../lib/config.ts'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { assertHumanHardwareDevice, PERSON_ID_RE } from '../../identities/_domain/identity.ts'

export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'
export const REPO_BRANCH_NAMESPACE = 'xpscapes-repo-branch@1'
export const ROLE_REPO_OWNER_ERROR = "Only an owner of the grant's policy can make this repository."
export const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
export type GitObjectFormat = 'sha1' | 'sha256'
export const DEFAULT_GIT_OBJECT_FORMAT: GitObjectFormat = 'sha1'
const GIT_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

export function validateObjectFormat(raw: unknown): GitObjectFormat {
  if (raw === undefined) return DEFAULT_GIT_OBJECT_FORMAT
  if (raw === 'sha1' || raw === 'sha256') return raw
  throw new HttpError(400, 'Invalid Git objectFormat: expected "sha1" or "sha256".')
}

export function parseOptionalBodyObjectFormat(input: unknown): GitObjectFormat | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const obj = input as Record<string, unknown>
  if (!Object.hasOwn(obj, 'objectFormat') || obj.objectFormat === undefined) return undefined
  return validateObjectFormat(obj.objectFormat)
}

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

export type ReleaseRepoCreateProof = {
  readonly kind: 'release-v1'
  readonly name: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly objectFormat?: GitObjectFormat
  readonly policy?: OwnerPolicy
  readonly proof: {
    readonly bytes: string
    readonly signatures: readonly ReleaseSignature[]
  }
}

export type RepoCreationProof = RepoCreateProof | ReleaseRepoCreateProof

export function isReleaseRepoCreateProof(input: unknown): input is ReleaseRepoCreateProof {
  return Boolean(
    input && typeof input === 'object' && !Array.isArray(input) && (input as { kind?: unknown }).kind === 'release-v1',
  )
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
  readonly policy?: OwnerPolicy
  readonly objectFormat?: GitObjectFormat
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
  readonly policy?: OwnerPolicy
}

export type StoredBranchSpec = {
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy?: OwnerPolicy
  readonly root?: RootRef
  readonly addedAt: string
  readonly proof: RepoBranchProof
}

export type RepoBranchTarget = {
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy?: OwnerPolicy
  readonly root?: RootRef
  readonly isPrimary: boolean
}

export type StoredRepoMeta = {
  readonly name: string
  readonly repoFile: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly objectFormat?: GitObjectFormat
  readonly policy?: OwnerPolicy
  readonly root?: RootRef
  readonly createdAt: string
  readonly creationProof: RepoCreationProof
  readonly branches?: readonly StoredBranchSpec[]
}

// Both forms are accepted by the branch query. They may alias each other only on the same target.
export function assertUnambiguousBranches(branches: readonly Pick<RepoBranchTarget, 'branch' | 'releaseBranch'>[]) {
  const names = new Set<string>()
  for (const { branch, releaseBranch } of branches) {
    for (const name of new Set([branch, releaseBranch])) {
      if (names.has(name)) throw new HttpError(409, `Ambiguous Git or release branch name ${name}.`)
      names.add(name)
    }
  }
}

export function allRepoBranches(meta: StoredRepoMeta): readonly RepoBranchTarget[] {
  const list: RepoBranchTarget[] = [
    {
      branch: meta.branch,
      project: meta.project,
      releaseBranch: meta.releaseBranch,
      ...(meta.policy ? { policy: meta.policy } : {}),
      ...(meta.root ? { root: meta.root } : {}),
      isPrimary: true,
    },
  ]
  for (const extra of meta.branches ?? []) {
    list.push({
      branch: extra.branch,
      project: extra.project,
      releaseBranch: extra.releaseBranch,
      ...(extra.policy ? { policy: extra.policy } : {}),
      ...(extra.root ? { root: extra.root } : {}),
      isPrimary: false,
    })
  }
  return list
}

export function allRepoOwners(meta: StoredRepoMeta): string[] {
  const seen = new Set<string>()
  for (const target of allRepoBranches(meta)) {
    for (const owner of target.policy?.owners ?? []) {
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

export async function parseAndVerifyPolicy(input: unknown): Promise<OwnerPolicy> {
  try {
    return await readOwnerPolicy(input)
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid repository ownership policy.')
  }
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
  if (typeof r.project !== 'string' || !r.project.length || r.project.length > 256) {
    throw new HttpError(400, 'Invalid project ID in repo-create record.')
  }
  const reader = readerOf(r.project)
  if (reader === 'bad') {
    throw new HttpError(400, roleNameText(r.project))
  }
  const baseKeys = ['v', 'kind', 'node', 'issued', 'name', 'owner', 'branch', 'project', 'releaseBranch']
  if (reader === 'scope' && Object.hasOwn(r, 'policy')) {
    throw new HttpError(400, 'A role project repository must not specify a policy; authority comes from its grant.')
  }
  const requiredKeys = reader === 'scope' ? baseKeys : [...baseKeys, 'policy']
  const allowedKeys = new Set([...requiredKeys, 'objectFormat'])
  const actualKeys = Object.keys(r)
  if (!requiredKeys.every((k) => Object.hasOwn(r, k)) || !actualKeys.every((k) => allowedKeys.has(k))) {
    throw new HttpError(400, 'repo-create record must contain exact required fields.')
  }
  let objectFormat: GitObjectFormat | undefined
  if (Object.hasOwn(r, 'objectFormat')) {
    if (r.objectFormat !== 'sha1' && r.objectFormat !== 'sha256') {
      throw new HttpError(400, 'Invalid Git objectFormat: expected "sha1" or "sha256".')
    }
    objectFormat = r.objectFormat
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
  if (typeof r.releaseBranch !== 'string' || !r.releaseBranch.length || r.releaseBranch.length > 256) {
    throw new HttpError(400, 'Invalid releaseBranch ID in repo-create record.')
  }
  if (reader === 'scope') {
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
      ...(objectFormat !== undefined ? { objectFormat } : {}),
    }
  }
  const policy = await parseAndVerifyPolicy(r.policy)
  if (policy.version !== undefined) {
    throw new HttpError(400, 'A new repository starts with the first policy of a project.')
  }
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
    ...(objectFormat !== undefined ? { objectFormat } : {}),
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
    application: XPSCAPES_APPLICATION,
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

/**
 * Cryptographically verifies a release-authorized repository creation proof (`kind: "release-v1"`).
 * Reuses the owner's already-signed release proof (hardware UP+UV + any required post-quantum suite)
 * so publishing a brand-new Scape never forces a redundant second YubiKey signature.
 */
export async function verifyReleaseRepoCreateProof(
  rawProof: unknown,
  options: {
    verifyOwner: (person: string) => Promise<{ state: LogState } | null>
    requireHardware?: boolean
  },
): Promise<{
  record: {
    readonly name: string
    readonly owner: string
    readonly branch: string
    readonly project: string
    readonly releaseBranch: string
    readonly objectFormat?: GitObjectFormat
    readonly policy?: OwnerPolicy
  }
  proof: ReleaseRepoCreateProof
}> {
  if (!isReleaseRepoCreateProof(rawProof)) {
    throw new HttpError(400, 'Expected release-v1 repository creation proof.')
  }
  const obj = rawProof as Record<string, unknown>
  const name = validateRepoName(typeof obj.name === 'string' ? obj.name : '')
  if (typeof obj.owner !== 'string' || !PERSON_ID_RE.test(obj.owner)) {
    throw new HttpError(400, 'Invalid owner identity in release-v1 repository creation proof.')
  }
  const owner = obj.owner
  const branch = validateGitBranchName(typeof obj.branch === 'string' ? obj.branch : '')
  if (typeof obj.project !== 'string' || !obj.project) {
    throw new HttpError(400, 'Missing project in release-v1 repository creation proof.')
  }
  const project = obj.project
  if (typeof obj.releaseBranch !== 'string' || !obj.releaseBranch) {
    throw new HttpError(400, 'Missing releaseBranch in release-v1 repository creation proof.')
  }
  const releaseBranch = obj.releaseBranch
  const objectFormat = obj.objectFormat !== undefined ? validateObjectFormat(obj.objectFormat) : undefined

  const rawWire = obj.proof as Record<string, unknown> | undefined
  if (
    !rawWire ||
    typeof rawWire !== 'object' ||
    Array.isArray(rawWire) ||
    typeof rawWire.bytes !== 'string' ||
    !Array.isArray(rawWire.signatures) ||
    rawWire.signatures.length === 0 ||
    rawWire.signatures.length > MAX_RELEASE_SIGNATURES
  ) {
    throw new HttpError(400, 'Invalid proof inside release-v1 repository creation proof.')
  }
  const recordBytes = decodeBase64Strict(rawWire.bytes, MAX_RELEASE_BYTES)
  if (recordBytes.byteLength === 0 || recordBytes.byteLength > MAX_RELEASE_BYTES) {
    throw new HttpError(400, 'Invalid proof.bytes size in release-v1 repository creation proof.')
  }
  const signatures: ReleaseSignature[] = []
  for (const rawSig of rawWire.signatures) {
    if (!rawSig || typeof rawSig !== 'object' || Array.isArray(rawSig)) {
      throw new HttpError(400, 'Invalid signature entry in release-v1 creation proof.')
    }
    const s = rawSig as Record<string, unknown>
    if (typeof s.person !== 'string' || typeof s.key !== 'string' || typeof s.signature !== 'string') {
      throw new HttpError(400, 'Signature entry must have person, key, and signature strings.')
    }
    signatures.push({
      person: s.person,
      key: s.key,
      signature: s.signature,
    })
  }

  let decoded: unknown
  try {
    decoded = decodeRecord(recordBytes)
  } catch (error) {
    throw new HttpError(400, `Malformed release record: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!decoded || typeof decoded !== 'object' || (decoded as { kind?: unknown }).kind !== 'release') {
    throw new HttpError(400, 'Creation proof bytes must be a release record.')
  }
  const claim = decoded as Release
  if (claim.project !== project || claim.branch !== releaseBranch) {
    throw new HttpError(400, 'Release record project/branch does not match repository creation metadata.')
  }
  if (objectFormat !== undefined && claim.commit.algorithm !== objectFormat) {
    throw new HttpError(400, 'Release commit algorithm does not match objectFormat.')
  }

  const projectKind = readerOf(project)
  if (projectKind === 'bad') throw new HttpError(400, roleNameText(project))
  if (projectKind === 'scope') {
    throw new HttpError(400, 'Scoped role repositories must use signed repo-create records.')
  }

  const policy = await parseAndVerifyPolicy(obj.policy)
  if (!policy.owners.includes(owner)) {
    throw new HttpError(403, 'Repository creator must be listed in the owner policy.')
  }

  const logs = new Map<string, LogState>()
  for (const person of policy.owners) {
    const verified = await options.verifyOwner(person)
    if (!verified) {
      throw new HttpError(403, `Policy owner ${person} is not registered on this node yet.`)
    }
    logs.set(person, verified.state)
  }

  const checked = await verifyRelease(recordBytes, signatures, {
    logs,
    steps: firstSteps(policy),
    expected: { project, branch: releaseBranch },
  })
  if (checked.status !== 'verified') {
    throw new HttpError(
      403,
      `Release-authorized repository creation failed (${checked.status}): ${checked.reason ?? 'invalid proof'}`,
    )
  }

  if (options.requireHardware !== false) {
    const ownerState = logs.get(owner)!
    const hasHuman = signatures.some((sig) => {
      if (sig.person !== owner) return false
      try {
        const line = keyLine(sig.key)
        assertHumanHardwareDevice(ownerState, ownerState.head, line)
        return true
      } catch {
        return false
      }
    })
    if (!hasHuman) {
      throw new HttpError(
        403,
        'Release-authorized repository creation requires a hardware-key signature from the owner.',
      )
    }
  }

  const normalizedProof: ReleaseRepoCreateProof = {
    kind: 'release-v1',
    name,
    owner,
    branch,
    project,
    releaseBranch,
    ...(objectFormat ? { objectFormat } : {}),
    policy,
    proof: { bytes: rawWire.bytes, signatures },
  }
  return {
    record: { name, owner, branch, project, releaseBranch, ...(objectFormat ? { objectFormat } : {}), policy },
    proof: normalizedProof,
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
  if (typeof r.project !== 'string' || !r.project.length || r.project.length > 256) {
    throw new HttpError(400, 'Invalid project ID in repo-branch record.')
  }
  const reader = readerOf(r.project)
  if (reader === 'bad') {
    throw new HttpError(400, roleNameText(r.project))
  }
  const baseKeys = ['v', 'kind', 'node', 'issued', 'repo', 'owner', 'branch', 'project', 'releaseBranch']
  if (reader === 'scope') {
    if (Object.hasOwn(r, 'policy')) {
      throw new HttpError(400, 'A role project branch must not specify a policy; authority comes from its grant.')
    }
    if (Object.keys(r).length !== baseKeys.length || !baseKeys.every((k) => Object.hasOwn(r, k))) {
      throw new HttpError(400, 'repo-branch record must contain exact required fields.')
    }
  } else {
    const expectedKeys = [...baseKeys, 'policy']
    if (Object.keys(r).length !== expectedKeys.length || !expectedKeys.every((k) => Object.hasOwn(r, k))) {
      throw new HttpError(400, 'repo-branch record must contain exact required fields.')
    }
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
  if (typeof r.releaseBranch !== 'string' || !r.releaseBranch.length || r.releaseBranch.length > 256) {
    throw new HttpError(400, 'Invalid releaseBranch ID in repo-branch record.')
  }
  if (reader === 'scope') {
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
    }
  }
  const policy = await parseAndVerifyPolicy(r.policy)
  if (policy.version !== undefined) {
    throw new HttpError(400, 'A new repository starts with the first policy of a project.')
  }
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
    application: XPSCAPES_APPLICATION,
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
