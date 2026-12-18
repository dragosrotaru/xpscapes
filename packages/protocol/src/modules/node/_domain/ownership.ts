import { MAX_LOG_ENTRIES } from '../../identity/_domain/keylog.ts'
import { MAX_POLICY_OWNERS } from '../../release/_domain/policy.ts'
import { MAX_CHANGES, MAX_FOLLOW, MAX_ROTATION_BYTES, MAX_VERSION } from '../../release/_domain/rotation.ts'
import type { Catalog } from './catalog.ts'

type Branch = Catalog['repos'][number]['branches'][number]
export type BranchListing = Pick<Branch, 'branch' | 'project' | 'releaseBranch' | 'policyId' | 'isPrimary'>

function invalid(): never {
  throw Error('This ownership report is incomplete or does not match the listed branch. Refresh the catalog.')
}

function fields(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) invalid()
  return value
}

function checkId(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) invalid()
  return value
}

const personId = (value: unknown) => checkId(value, /^keylog1:[0-9a-f]{64}$/)
const statement = (value: unknown) => checkId(value, /^stmt1:[0-9a-f]{64}$/)
const policy = (value: unknown) => checkId(value, /^policy1:[0-9a-f]{64}$/)

function sortedIds(value: unknown, limit: number) {
  const ids = list(value, limit).map(statement)
  if (ids.some((id, i) => i > 0 && id <= ids[i - 1]!)) invalid()
  return ids
}

function version(value: unknown, min: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > MAX_VERSION) invalid()
  return value
}

export function ownershipTarget(repo: string, target: BranchListing) {
  if (typeof repo !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,62}\.git$/.test(repo) || repo.includes('..')) invalid()
  const name = repo.slice(0, -4)
  const branch = target.releaseBranch
  if (
    name.endsWith('.git') ||
    typeof branch !== 'string' ||
    !branch.length ||
    branch.length > 256 ||
    /[\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(branch)
  )
    invalid()
  policy(target.policyId)
  return { name, branch }
}

// These are the node operator's claims. A client must never take its first policy or conflict choices from them.
function describe(row: Record<string, unknown>, first: string) {
  if (row.current === null) {
    if (row.conflict === undefined) return { status: 'unknown' } as const
    const conflict = fields(row.conflict)
    const ids = sortedIds(conflict.ids, MAX_CHANGES)
    if (ids.length < 2) invalid()
    const step = version(conflict.version, 2)
    const previousPolicy = conflict.previousPolicy === undefined ? undefined : policy(conflict.previousPolicy)
    if (previousPolicy && (step === 2) !== (previousPolicy === first)) invalid()
    return { status: 'conflict', version: step, ids, ...(previousPolicy && { previousPolicy }) } as const
  }
  if (row.conflict !== undefined) invalid()
  const current = fields(row.current)
  const id = policy(current.policy)
  const step = version(current.version, 1)
  const rotation = current.rotation === null ? null : statement(current.rotation)
  if ((step === 1) !== (rotation === null) || (step === 1) !== (id === first)) invalid()
  return {
    status: 'current',
    version: step,
    policy: id,
    rotation,
    operatorChoices: sortedIds(current.follow, MAX_FOLLOW),
  } as const
}

function encoded(value: unknown) {
  if (typeof value !== 'string' || !value.length || value.length > Math.ceil(MAX_ROTATION_BYTES / 3) * 4) invalid()
  try {
    const bytes = atob(value)
    if (bytes.length > MAX_ROTATION_BYTES || btoa(bytes) !== value) invalid()
  } catch {
    invalid()
  }
  return value
}

function offeredLog(input: unknown) {
  const entries = list(input, MAX_LOG_ENTRIES)
  if (!entries.length) invalid()
  return entries.map((value) => {
    const entry = fields(value)
    const signatures = list(entry.signatures, 16).map((text) => {
      if (typeof text !== 'string' || !text.length || text.length > 32768) invalid()
      return text
    })
    return { bytes: encoded(entry.bytes), signatures }
  })
}

/** Check the two envelopes against the same catalog row. Only a proof reader can verify the offered records. */
export function ownershipReport(repo: string, target: BranchListing, metadata: unknown, evidence: unknown) {
  const { name, branch } = ownershipTarget(repo, target)
  const root = fields(metadata)
  const owners = fields(evidence)
  if (root.name !== name || root.repoFile !== repo || owners.repo !== name || owners.branch !== branch) invalid()
  const rows = [root, ...list(root.branches === undefined ? [] : root.branches, 4095).map(fields)]
  // A node can resolve the query by Git ref OR signed branch. Reject ambiguous answers.
  const [selected, duplicate] = rows.filter(
    (row) => row.branch === branch || row.releaseBranch === branch || row.branch === target.branch,
  )
  if (
    !selected ||
    duplicate ||
    (selected === root) !== target.isPrimary ||
    selected.branch !== target.branch ||
    selected.releaseBranch !== branch ||
    selected.project !== target.project ||
    fields(selected.policy).id !== target.policyId
  )
    invalid()
  const forked = list(owners.forked, 64).map((value) => {
    const { person, at } = fields(value)
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at >= MAX_LOG_ENTRIES) invalid()
    return { person: personId(person), at }
  })
  if (new Set(forked.map((item) => item.person)).size !== forked.length) invalid()
  // The first policy and each proposed change may name a different set of people.
  const logsLeftOut =
    owners.logsLeftOut === undefined
      ? []
      : list(owners.logsLeftOut, (MAX_CHANGES + 1) * MAX_POLICY_OWNERS).map(personId)
  if (logsLeftOut.some((person, i) => i > 0 && person <= logsLeftOut[i - 1]!)) invalid()
  return {
    report: describe(selected, target.policyId),
    forked,
    logsLeftOut,
    offered: { changes: list(owners.changes, MAX_CHANGES).map(encoded), logs: list(owners.logs, 64).map(offeredLog) },
  }
}
