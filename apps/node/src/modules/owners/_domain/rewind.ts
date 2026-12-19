import { staleCheckpoint, type Checkpoint, type Walk } from '@xpscapes/protocol/rotation'
import { UNDER_ROOT } from '@xpscapes/protocol/scope'
import type { StoredReleaseEntry, StoredRepoReleases } from '../../releases/_domain/release-record.ts'
import type { RepoBranchTarget } from '../../repos/_domain/policy.ts'

/** The first generation of node indexes only held releases under the original policy. */
function checkpointOf(entry: StoredReleaseEntry): Checkpoint {
  if (entry.segment !== undefined && entry.segment !== null) throw new Error(UNDER_ROOT)
  return { id: entry.id, sequence: entry.sequence, rotation: entry.rotation ?? null, segment: null }
}

export function branchCheckpoints(index: StoredRepoReleases, target: RepoBranchTarget) {
  const rows = index.releases.filter((r) => r.project === target.project && r.releaseBranch === target.releaseBranch)
  const tip = rows.at(-1)
  if (!tip) throw new Error('There is no release to rewind on this branch.')
  if (rows.some((entry, sequence) => entry.sequence !== sequence || entry.branch !== target.branch))
    throw new Error('The release index does not contain one ordered history for this branch.')
  return { rows, checkpoint: checkpointOf(tip) }
}

/** Only the shared policy walk can name a reset. A missing reset never means "remove every release". */
export function planRewind(index: StoredRepoReleases, target: RepoBranchTarget, walk: Walk) {
  const { rows, checkpoint } = branchCheckpoints(index, target)
  const answer = walk.status === 'valid' ? staleCheckpoint(walk.steps, checkpoint) : walk
  if (!answer || !('reset' in answer) || answer.reset === undefined) {
    if (walk.status !== 'valid') throw new Error('Cannot rewind. ' + walk.reason)
    throw new Error('The ownership history does not require a rewind.')
  }
  const { reset, reason } = answer
  if (reset !== null) {
    const at = rows[reset.sequence]
    if (!at || at.id !== reset.id || checkpointOf(at).rotation !== reset.rotation || at.sequence >= checkpoint.sequence)
      throw new Error('The release before the ownership change does not match this branch’s stored history.')
  }
  const removed = new Set(rows.slice(reset === null ? 0 : reset.sequence + 1))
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
