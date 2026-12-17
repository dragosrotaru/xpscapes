import { decodeRecord, encodeRecord, hex, type Value } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { KEY_TYPES } from '@xpscapes/protocol/sshsig'
import { HttpError } from '../../../lib/http.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'

export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'
export const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
const GIT_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/
const ISO_TIME_RE = /T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$/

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

export type StoredRepoMeta = {
  readonly name: string
  readonly repoFile: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly createdAt: string
}

export function validateRepoName(name: string): string {
  const clean = name.endsWith('.git') ? name.slice(0, -4) : name
  if (!REPO_NAME_RE.test(clean) || clean.includes('..')) {
    throw new HttpError(400, 'Repository name must be lowercase alphanumeric with optional . _ -.')
  }
  return clean
}

export async function computePolicyId(policy: Omit<OwnerPolicy, 'id'>): Promise<string> {
  const fields: Record<string, Value> = {
    v: 1,
    kind: 'policy',
    owners: [...policy.owners],
    threshold: policy.threshold,
  }
  if (policy.version !== undefined) fields.version = policy.version
  if (policy.requiredSuites !== undefined) fields.requiredSuites = [...policy.requiredSuites]
  return 'policy1:' + (await hex('SHA-256', encodeRecord(fields)))
}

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
  expectedOrigin: string,
  now: Date,
  maxClockSkewMs: number,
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
  if (typeof r.node !== 'string' || r.node !== expectedOrigin) {
    throw new HttpError(403, `repo-create record is bound to another node (expected ${expectedOrigin}).`)
  }
  if (typeof r.issued !== 'string' || !ISO_TIME_RE.test(r.issued) || !Number.isFinite(Date.parse(r.issued))) {
    throw new HttpError(400, 'Invalid ISO-8601 issued timestamp in repo-create record.')
  }
  if (Math.abs(now.getTime() - Date.parse(r.issued)) > maxClockSkewMs) {
    throw new HttpError(400, 'repo-create record timestamp is outside the accepted clock skew window.')
  }
  if (typeof r.name !== 'string') throw new HttpError(400, 'Missing repository name.')
  const name = validateRepoName(r.name)
  if (typeof r.owner !== 'string' || !PERSON_ID_RE.test(r.owner)) {
    throw new HttpError(400, 'Invalid owner person ID in repo-create record.')
  }
  if (typeof r.branch !== 'string' || !GIT_BRANCH_RE.test(r.branch) || r.branch.includes('..')) {
    throw new HttpError(400, 'Invalid Git branch name in repo-create record.')
  }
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
    node: r.node,
    issued: r.issued,
    name,
    owner: r.owner,
    branch: r.branch,
    project: r.project,
    releaseBranch: r.releaseBranch,
    policy,
  }
}
