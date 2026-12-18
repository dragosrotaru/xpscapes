import { readFollow } from '../../identity/_repo/home.ts'
import { openChanges, openFolder, pathOf } from '../../owners/_services/folder.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { reason } from '../../shared/_domain/failure.ts'
import type { OwnersFacts, Read } from '../_domain/checks.ts'

/** The follow text of a step (the walk, docs/packages/protocol/policy-change.md): '... You follow <id> because ...'. */
const FOLLOWED = /You follow (stmt1:[0-9a-f]{64}) because/

/**
 * The facts of the changes of owners of a Scape folder (docs/tooling/cli.md, 'After the change', `doctor`): the owners
 * files that cannot be read or do not belong to this branch, the copies of a key log that differ, the answer of the
 * walk, the top step, the open changes and their cut, and the IDs of `follow.json` that no conflict uses. It reads the
 * private folder of the person and changes nothing. A folder with no policy has no facts.
 */
export async function readOwnersFacts(env: Env, root: string): Promise<Read<OwnersFacts> | undefined> {
  let folder: Awaited<ReturnType<typeof openFolder>>
  try {
    folder = await openFolder({ ...env, cwd: root }, false)
  } catch (error) {
    const why = reason(error)
    // `sign` reports a project file with no policy; the other rows of the project show it.
    if (/has no ownership policy|has no xpscapes\.json/.test(why)) return undefined
    return { fault: why }
  }
  const { history, trust, checkpoint } = folder
  const walk = trust.walk
  const path = await pathOf(folder)
  const top = path?.steps.at(-1)
  const open = top ? await openChanges(folder, top) : []
  const used = new Set<string>()
  for (const step of path?.steps ?? [])
    for (const warning of step.warnings) {
      const found = FOLLOWED.exec(warning)
      if (found) used.add(found[1]!)
    }
  // A rival of a conflict that the walk answers now is used too: the person chose it, with another pick.
  for (const id of path?.conflict?.ids ?? []) used.add(id)
  return {
    value: {
      problems: history.problems,
      strangers: history.entries
        .filter((entry) => !entry.belongs || entry.problem !== undefined)
        .map((entry) => ({ file: entry.file, belongs: entry.belongs, reason: entry.problem ?? '' })),
      forked: trust.forked.map((fork) => fork.reason),
      walk: walk.status === 'valid' ? { status: 'valid' } : { status: walk.status, reason: walk.reason },
      ...(top
        ? { top: { version: top.version, owners: [...top.policy.owners], threshold: top.policy.threshold } }
        : {}),
      open: open.map((one) => ({
        name: one.file ? `releases/${one.file}` : one.id,
        from: one.change.from,
        ...(checkpoint && checkpoint.sequence >= one.change.from ? { accepted: checkpoint.sequence } : {}),
      })),
      unused: readFollow(env.home, folder.project, folder.branch).filter((id) => !used.has(id)),
    },
  }
}
