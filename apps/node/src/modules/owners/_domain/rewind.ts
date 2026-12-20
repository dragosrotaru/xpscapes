import { staleCheckpoint, type Checkpoint, type Walk } from '@xpscapes/protocol/rotation'
import type { ScopeCheckpoint } from '@xpscapes/protocol/scope'
import type { StoredReleaseEntry, StoredRepoReleases } from '../../releases/_domain/release-record.ts'
import type { RepoBranchTarget } from '../../repos/_domain/policy.ts'

/** Builds the 4-key checkpoint (`segment: null` on plain places, grant ID on scoped places). */
export function scopeCheckpointOf(entry: StoredReleaseEntry): ScopeCheckpoint {
  return {
    id: entry.id,
    sequence: entry.sequence,
    rotation: entry.rotation ?? null,
    segment: entry.segment ?? null,
  }
}

function plainCheckpointOf(entry: StoredReleaseEntry): Checkpoint {
  if (entry.segment !== undefined && entry.segment !== null) {
    throw new Error('This branch uses scoped releases. Rewind with a scoped reset target.')
  }
  return { id: entry.id, sequence: entry.sequence, rotation: entry.rotation ?? null, segment: null }
}

export function branchScopeCheckpoints(index: StoredRepoReleases, target: RepoBranchTarget) {
  const rows = index.releases.filter((r) => r.project === target.project && r.releaseBranch === target.releaseBranch)
  const tip = rows.at(-1)
  if (!tip) throw new Error('There is no release to rewind on this branch.')
  if (rows.some((entry, i) => entry.branch !== target.branch || (i > 0 && entry.sequence <= rows[i - 1]!.sequence)))
    throw new Error('The release index does not contain one ordered history for this branch.')
  return { rows, checkpoint: scopeCheckpointOf(tip) }
}

export function branchCheckpoints(index: StoredRepoReleases, target: RepoBranchTarget) {
  const { rows } = branchScopeCheckpoints(index, target)
  if (rows.some((entry, sequence) => entry.sequence !== sequence))
    throw new Error('The release index does not contain one ordered history for this branch.')
  return { rows, checkpoint: plainCheckpointOf(rows.at(-1)!) }
}

function applyReset(
  index: StoredRepoReleases,
  target: RepoBranchTarget,
  rows: readonly StoredReleaseEntry[],
  checkpoint: ScopeCheckpoint,
  reset: ScopeCheckpoint | null,
  reason: string,
) {
  if (reset !== null) {
    const at = rows.find((entry) => entry.sequence === reset.sequence)
    const atCp = at ? scopeCheckpointOf(at) : null
    if (
      !at ||
      !atCp ||
      at.id !== reset.id ||
      atCp.rotation !== reset.rotation ||
      atCp.segment !== reset.segment ||
      at.sequence >= checkpoint.sequence
    ) {
      throw new Error('The release before the ownership change does not match this branch’s stored history.')
    }
  }
  const removed = new Set(rows.filter((entry) => reset === null || entry.sequence > reset.sequence))
  const releases = index.releases.filter((entry) => !removed.has(entry))
  let latest = index.latest
  if (latest && [...removed].some((entry) => entry.id === index.latest?.id))
    latest =
      (target.isPrimary
        ? releases.findLast((entry) => entry.project === target.project && entry.releaseBranch === target.releaseBranch)
        : undefined) ??
      releases.at(-1) ??
      null
  const next: StoredRepoReleases = { ...index, latest, releases, rewound: [...(index.rewound ?? []), ...removed] }
  return { from: checkpoint.id, to: reset?.id ?? null, rewound: [...removed].map((entry) => entry.id), reason, next }
}

/** Only the shared policy walk can name a reset. A missing reset never means "remove every release". */
export function planRewind(index: StoredRepoReleases, target: RepoBranchTarget, walk: Walk) {
  const { rows, checkpoint } = branchCheckpoints(index, target)
  const answer = walk.status === 'valid' ? staleCheckpoint(walk.steps, checkpoint) : walk
  if (!answer || !('reset' in answer) || answer.reset === undefined) {
    if (walk.status !== 'valid') throw new Error('Cannot rewind. ' + walk.reason)
    throw new Error('The ownership history does not require a rewind.')
  }
  return applyReset(index, target, rows, checkpoint, answer.reset, answer.reason)
}

/** Plans an atomic release-index rewind for a scoped branch using a 4-key `ScopeCheckpoint` reset from `verifyScoped`. */
export function planScopedRewind(
  index: StoredRepoReleases,
  target: RepoBranchTarget,
  reset: ScopeCheckpoint | null,
  reason: string,
) {
  const { rows, checkpoint } = branchScopeCheckpoints(index, target)
  return applyReset(index, target, rows, checkpoint, reset, reason)
}
