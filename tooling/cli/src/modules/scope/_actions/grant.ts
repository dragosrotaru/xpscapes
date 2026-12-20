import { resolve } from 'node:path'
import {
  SCOPE_LIMITS,
  chainAllows,
  decodeGrant,
  decodeRotation,
  encodeGrant,
  followPolicy,
  followScope,
  policyOrder,
  readerOf,
  recordId,
  roleNameText,
  type DelegateBounds,
  type PolicyContent,
  type ScopeGrant,
  type Signed,
  type Through,
} from '../../../deps.ts'
import { hasIdentity, loadIdentity } from '../../identity/_repo/home.ts'
import { policyId } from '../../scape/_schemas/project.ts'
import { readArgs, wholeNumber } from '../../shared/args.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON, STATEMENT } from '../../shared/_domain/shape.ts'
import { readText } from '../../shared/_services/files.ts'
import { report } from '../../shared/_services/io.ts'
import { MAX_GRANT_DAYS, addDaysTime, findEndedDelegateSegment, widensBounds } from '../_domain/carry.ts'
import { SCOPE_REFUSE, SCOPE_WARN } from '../_domain/refusals.ts'
import { discoverScopes, writeScopeFile } from '../_repo/store.ts'
import { parseDelegatePolicyJson } from '../_schemas/files.ts'
import {
  checkNodesClock,
  findHeldRelease,
  loadScopeWorkspace,
  nodesForScope,
  normalizeListFlags,
  resolveRootForCommand,
  splitListValues,
} from '../_services/context.ts'

export const GRANT_USAGE = `xpscapes scope grant <project> <branch> --delegate <policy.json | me> --days <n>
                     [--bounds-min <n> --bounds-owners <ids>] [--through <release id> | --none]
                     [--revive] [--root <file>] [--node <address>]... [--offline] [--json]

Writes a grant record file releases/scope-<12 hex>.json for a role project (software:<name> or registry:<name>).
Approve the file with xpscapes owners approve.

  --delegate <file | me>   First policy JSON file of the delegate team, or me for your own identity.
  --days <n>               Grant lifetime in days (1 to 399).
  --bounds-min <n>         Minimum owner threshold for delegate rotations (requires --bounds-owners).
  --bounds-owners <ids>    Allowed delegate owner IDs for rotations (requires --bounds-min).
  --through <release id>   Last release of the current delegate to keep when naming a new delegate.
  --none                   Keep no release of the current delegate when naming a new delegate.
  --revive                 Allow a new grant for a delegate policy whose earlier grant ended.
  --root <file>            Path to root.json (default: root.json in or above the current folder).
  --node <address>         Node to check clock against.
  --offline                Skip node clock checks.`

export const grant: Command = async (argv, env) => {
  const normalized = normalizeListFlags(argv, ['--bounds-owners'])
  const args = readArgs(
    normalized,
    env.io,
    GRANT_USAGE,
    {
      delegate: { type: 'string' },
      days: { type: 'string' },
      'bounds-min': { type: 'string' },
      'bounds-owners': { type: 'string', multiple: true },
      through: { type: 'string' },
      none: { type: 'boolean' },
      revive: { type: 'boolean' },
      root: { type: 'string' },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
    },
    { min: 2, max: 2 },
  )
  if (!args) return EXIT.ok

  const [project, branch] = args.positionals as [string, string]
  const reader = readerOf(project)
  if (reader === 'plain') throw new Failure(SCOPE_REFUSE.projectNoRole(project))
  if (reader === 'bad') throw new Failure(roleNameText(project))

  const delegateArg = args.text('delegate')
  if (!delegateArg) throw wrongUse('Give the delegate policy with --delegate <policy.json | me>.')

  const daysRaw = args.text('days')
  if (daysRaw === undefined) throw wrongUse('Give the grant length in days with --days <n>.')
  if (!/^[0-9]+$/.test(daysRaw)) throw wrongUse('days must be a whole number of at least 1.')
  const days = Number(daysRaw)
  if (!Number.isSafeInteger(days) || days < 1) throw wrongUse('days must be a whole number of at least 1.')
  if (days > MAX_GRANT_DAYS) throw new Failure(SCOPE_REFUSE.grantTooLong())

  const throughArg = args.text('through')
  const noneFlag = args.flag('none')
  if (throughArg !== undefined && noneFlag) throw wrongUse('Give --through or --none, not both.')
  if (throughArg !== undefined && !STATEMENT.test(throughArg)) {
    throw wrongUse(`${plain(throughArg)} is not a release ID: stmt1: and 64 hex digits.`)
  }

  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const nodes = nodesForScope(env, identity, args.texts('node'), args.flag('offline'))
  if (nodes.length) await checkNodesClock(env, nodes, { ignoreUnreachable: true })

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
    throw new Failure(SCOPE_REFUSE.chainEnded(project, branch, walk.ended))
  }

  // Build delegate PolicyContent.
  let delegate: PolicyContent
  const extraFileLogs: Signed[][] = []
  if (delegateArg === 'me') {
    const me = identity ?? (await loadIdentity(env.home))
    delegate = { owners: [me.config.person], threshold: 1 }
    extraFileLogs.push(me.log)
  } else {
    const policyPath = resolve(env.cwd, delegateArg)
    delegate = parseDelegatePolicyJson(readText(policyPath, 256 * 1024, 'delegate policy file'), plain(delegateArg))
  }
  const delegateId = policyId(delegate)

  // Bounds (--bounds-min and --bounds-owners).
  const boundsMinRaw = args.text('bounds-min')
  const boundsOwnersRaw = splitListValues(args.texts('bounds-owners'))
  let rotation: DelegateBounds | null = null
  if (boundsMinRaw !== undefined || boundsOwnersRaw.length > 0) {
    if (boundsMinRaw === undefined || !boundsOwnersRaw.length) {
      throw wrongUse('Give both --bounds-min and --bounds-owners, or neither.')
    }
    for (const id of boundsOwnersRaw) {
      if (!PERSON.test(id)) throw wrongUse(`${plain(id)} is not a valid keylog1: ID in --bounds-owners.`)
    }
    const allowedOwners = policyOrder([...new Set(boundsOwnersRaw)])
    const minThreshold = wholeNumber(boundsMinRaw, 'bounds-min', 1, allowedOwners.length)!
    for (const owner of delegate.owners) {
      if (!allowedOwners.includes(owner)) {
        throw new Failure(`Delegate owner ${owner} is not in --bounds-owners.`)
      }
    }
    if (delegate.threshold < minThreshold) {
      throw new Failure(`Delegate threshold ${delegate.threshold} is below --bounds-min ${minThreshold}.`)
    }
    rotation = { minThreshold, allowedOwners }
  }

  const open = walk.segments.find((seg) => seg.closedBy === null)

  // 64 live scopes cap on a root (only blocks opening a new live scope when this scope is not already live).
  if (!open) {
    let liveCount = 0
    for (const other of discoverScopes(ws.records, ws.rootRef)) {
      if (other.project === project && other.branch === branch) continue
      const otherWalk = await followScope({
        pin: ws.pin,
        records: ws.records,
        heads: ws.heads,
        logs: ws.logs,
        project: other.project,
        branch: other.branch,
        follow: ws.follow,
      })
      if (otherWalk.status === 'valid' && otherWalk.segments.some((seg) => seg.closedBy === null)) {
        liveCount++
      }
    }
    if (liveCount >= SCOPE_LIMITS.headScopes) {
      throw new Failure(SCOPE_REFUSE.tooManyScopes())
    }
  }

  // If the delegate policy has rotated in this scope and this is not a renewal of the current open segment,
  // refuse granting its old first policy.
  const isRenewal =
    open !== undefined &&
    delegateId === open.delegate.id &&
    widensBounds(open.rotation, rotation) &&
    throughArg === undefined &&
    !noneFlag
  if (!isRenewal) {
    const hasDelegateRotation = ws.records.some((raw) => {
      try {
        const rot = decodeRotation(raw)
        return rot.project === project && rot.branch === branch && rot.chain === delegateId
      } catch {
        return false
      }
    })
    if (hasDelegateRotation) throw new Failure(SCOPE_REFUSE.grantCurrentPolicy())
  }

  // Revive guard: granting a policy whose earlier grant ended requires --revive.
  if (!isRenewal) {
    const endedSame = findEndedDelegateSegment(walk, delegateId)
    if (endedSame !== undefined && !args.flag('revive')) {
      throw new Failure(SCOPE_REFUSE.needsRevive(endedSame.opener))
    }
  }

  // Cut selection.
  let validThrough: Through | null = null
  if (open !== undefined) {
    if (!isRenewal) {
      if (throughArg === undefined && !noneFlag) {
        throw new Failure(SCOPE_REFUSE.newDelegateNeedsCut())
      }
      if (throughArg !== undefined) {
        const held = await findHeldRelease([workspaceDir, env.cwd], project, branch, throughArg)
        validThrough = { project, branch, sequence: held.sequence, id: held.id }
      }
    }
  } else if (throughArg !== undefined) {
    throw wrongUse('This scope has no open grant to cut. Leave out --through.')
  }

  const record: ScopeGrant = {
    v: 1,
    kind: 'scope-grant',
    root: ws.rootRef,
    rootVersion: topRoot.version,
    project,
    branch,
    previous: walk.chain.at(-1) ?? null,
    validThrough,
    delegate,
    rotation,
    expires: addDaysTime(env.now(), days),
  }

  const bytes = encodeGrant(record)
  try {
    decodeGrant(bytes)
  } catch (error) {
    throw new Failure(`The grant record is not valid: ${plain(reason(error))}`)
  }
  if (!(await chainAllows(record, walk.chain, walk.records))) {
    throw new Failure('The grant does not follow the scope chain rules.')
  }

  // Bundle available key logs of delegate owners, bounds owners, and current identity.
  const bundleLogs: Signed[][] = []
  const seenPersons = new Set<string>()
  const addBundle = (person: string, log: Signed[] | undefined) => {
    if (!log || seenPersons.has(person)) return
    seenPersons.add(person)
    bundleLogs.push(log)
  }
  if (identity) addBundle(identity.config.person, identity.log)
  for (const log of extraFileLogs) {
    if (log[0]) addBundle(await recordId('keylog1', log[0].bytes), log)
  }
  for (const owner of [...delegate.owners, ...(rotation?.allowedOwners ?? [])]) {
    addBundle(owner, ws.signed.get(owner))
  }

  const id = await recordId('stmt1', bytes)
  const file = await writeScopeFile(workspaceDir, { record: bytes, logs: bundleLogs }, true)

  const warnings: string[] = []
  if (validThrough !== null) {
    const warn = SCOPE_WARN.doNotSignAfterCut(validThrough.sequence)
    warnings.push(warn)
    env.io.err(warn)
  }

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
      delegate: delegateId,
      rotation,
      expires: record.expires,
      warnings,
    },
    [
      `Wrote releases/${file}`,
      `Grant   ${id}`,
      `Scope   ${plain(project)} ${plain(branch)}`,
      `Expires ${record.expires}`,
      `Next: root owners approve it with xpscapes owners approve releases/${file} --with <recovery key>`,
    ],
  )
  return EXIT.ok
}
