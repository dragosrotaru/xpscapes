import {
  chainAllows,
  decodeRevoke,
  encodeRevoke,
  followPolicy,
  followScope,
  readerOf,
  recordId,
  roleNameText,
  type ScopeRevoke,
  type Through,
} from '../../../deps.ts'
import { hasIdentity, loadIdentity } from '../../identity/_repo/home.ts'
import { readArgs } from '../../shared/args.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { STATEMENT } from '../../shared/_domain/shape.ts'
import { report } from '../../shared/_services/io.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { writeScopeFile } from '../_repo/store.ts'
import { findHeldRelease, loadScopeWorkspace, resolveRootForCommand } from '../_services/context.ts'

export const REVOKE_USAGE = `xpscapes scope revoke <project> <branch> (--through <release id> | --none) [--root <file>] [--json]

Writes a revoke record file releases/scope-<12 hex>.json that ends the open grant of a scope.
Approve the file with xpscapes owners approve.

  --through <release id>   Last release of the open grant that remains valid.
  --none                   End the open grant and keep none of its releases.
  --root <file>            Path to root.json.`

export const revoke: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    REVOKE_USAGE,
    {
      through: { type: 'string' },
      none: { type: 'boolean' },
      root: { type: 'string' },
    },
    { min: 2, max: 2 },
  )
  if (!args) return EXIT.ok

  const [project, branch] = args.positionals as [string, string]
  const reader = readerOf(project)
  if (reader === 'plain') throw new Failure(SCOPE_REFUSE.projectNoRole(project))
  if (reader === 'bad') throw new Failure(roleNameText(project))

  const throughArg = args.text('through')
  const noneFlag = args.flag('none')
  if ((throughArg === undefined) === !noneFlag) {
    throw wrongUse('Give exactly one of --through <release id> or --none.')
  }
  if (throughArg !== undefined && !STATEMENT.test(throughArg)) {
    throw wrongUse(`${plain(throughArg)} is not a release ID: stmt1: and 64 hex digits.`)
  }

  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const { workspaceDir, root } = await resolveRootForCommand(env, args.text('root'), { project, branch })
  const ws = await loadScopeWorkspace(env, root, { workspaceDir, project, branch, identity })

  const rootWalk = await followPolicy({
    first: ws.pin.first,
    records: ws.records,
    logs: ws.logs,
    project: ws.rootRef.project,
    branch: ws.rootRef.branch,
    follow: ws.rootFollow,
  })
  if (rootWalk.status !== 'valid') {
    throw new Failure(plain(rootWalk.reason, 2000), rootWalk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed)
  }
  const topRoot = rootWalk.steps.at(-1)!

  const walk = await followScope({
    pin: ws.pin,
    records: ws.records,
    heads: ws.heads,
    logs: ws.logs,
    project,
    branch,
    follow: ws.follow,
  })
  if (walk.status !== 'valid') {
    throw new Failure(plain(walk.reason, 2000), walk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed)
  }
  if (walk.ended !== null) {
    throw new Failure(SCOPE_REFUSE.alreadyEnded())
  }
  const open = walk.segments.find((seg) => seg.closedBy === null)
  if (!open || !walk.chain.length) {
    throw new Failure(SCOPE_REFUSE.alreadyEnded())
  }

  let validThrough: Through | null = null
  if (throughArg !== undefined) {
    const held = await findHeldRelease([workspaceDir, env.cwd], project, branch, throughArg)
    validThrough = { project, branch, sequence: held.sequence, id: held.id }
  }

  const record: ScopeRevoke = {
    v: 1,
    kind: 'scope-revoke',
    root: ws.rootRef,
    rootVersion: topRoot.version,
    project,
    branch,
    previous: walk.chain.at(-1)!,
    validThrough,
  }
  const bytes = encodeRevoke(record)
  try {
    decodeRevoke(bytes)
  } catch (error) {
    throw new Failure(`The revoke record is not valid: ${plain(reason(error))}`)
  }
  if (!(await chainAllows(record, walk.chain, walk.records))) {
    throw new Failure('The revoke does not follow the scope chain rules.')
  }

  const id = await recordId('stmt1', bytes)
  const file = await writeScopeFile(workspaceDir, { record: bytes, logs: identity ? [identity.log] : [] }, true)
  report(
    env.io,
    args.flag('json'),
    {
      id,
      file: `releases/${file}`,
      project,
      branch,
      root: ws.rootRef,
      rootVersion: record.rootVersion,
      previous: record.previous,
      validThrough,
    },
    [
      `Wrote releases/${file}`,
      `Revoke  ${id}`,
      `Scope   ${plain(project)} ${plain(branch)}`,
      `Next: root owners approve it with xpscapes owners approve releases/${file} --with <recovery key>`,
    ],
  )
  return EXIT.ok
}
