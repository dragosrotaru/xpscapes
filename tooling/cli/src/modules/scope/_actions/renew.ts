import {
  SCOPE_LIMITS,
  chainAllows,
  decodeGrant,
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
} from '../../../deps.ts'
import { hasIdentity, loadIdentity } from '../../identity/_repo/home.ts'
import { readArgs, wholeNumber } from '../../shared/args.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON } from '../../shared/_domain/shape.ts'
import { report } from '../../shared/_services/io.ts'
import { MAX_GRANT_DAYS, RENEW_WARN_RECORDS, addDaysTime, widensBounds } from '../_domain/carry.ts'
import { SCOPE_REFUSE, SCOPE_WARN } from '../_domain/refusals.ts'
import { discoverScopes, writeScopeFile } from '../_repo/store.ts'
import {
  checkNodesClock,
  loadScopeWorkspace,
  nodesForScope,
  normalizeListFlags,
  resolveRootForCommand,
  splitListValues,
} from '../_services/context.ts'

export const RENEW_USAGE = `xpscapes scope renew <project> <branch> --days <n> [--bounds-owners <ids>] [--bounds-min <n>]
                     [--root <file>] [--node <address>]... [--offline] [--json]
xpscapes scope renew --all --days <n> [--root <file>] [--node <address>]... [--offline] [--json]

Renews a live grant (or all live grants under the root with --all). Only the end date and wider bounds can
change in a renewal; to switch to another delegate, use xpscapes scope grant --through.

  --days <n>               New grant lifetime in days (1 to 399).
  --bounds-owners <ids>    Wider set of allowed delegate owner IDs for rotations.
  --bounds-min <n>         Lower or equal minimum threshold for delegate rotations.
  --all                    Renew every live scope under the root.
  --root <file>            Path to root.json.
  --node <address>         Node to check clock against.
  --offline                Skip node clock checks.`

function stripPolicyMeta(policy: {
  owners: readonly string[]
  threshold: number
  requiredSuites?: readonly string[]
  requireAttested?: boolean
  requireSourceTree?: boolean
  forbidGuardians?: boolean
}): PolicyContent {
  return {
    owners: [...policy.owners],
    threshold: policy.threshold,
    ...(policy.requiredSuites === undefined ? {} : { requiredSuites: [...policy.requiredSuites] }),
    ...(policy.requireAttested === undefined ? {} : { requireAttested: policy.requireAttested }),
    ...(policy.requireSourceTree === undefined ? {} : { requireSourceTree: policy.requireSourceTree }),
    ...(policy.forbidGuardians === undefined ? {} : { forbidGuardians: policy.forbidGuardians }),
  }
}

export const renew: Command = async (argv, env) => {
  const normalized = normalizeListFlags(argv, ['--bounds-owners'])
  const args = readArgs(
    normalized,
    env.io,
    RENEW_USAGE,
    {
      days: { type: 'string' },
      'bounds-owners': { type: 'string', multiple: true },
      'bounds-min': { type: 'string' },
      delegate: { type: 'string' },
      through: { type: 'string' },
      none: { type: 'boolean' },
      all: { type: 'boolean' },
      root: { type: 'string' },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
    },
    { min: 0, max: 2 },
  )
  if (!args) return EXIT.ok

  // Exact refusal when caller tries to change delegate or cut in a renewal.
  if (args.text('delegate') !== undefined || args.text('through') !== undefined || args.flag('none')) {
    throw new Failure(SCOPE_REFUSE.renewChangesOnly())
  }

  const allFlag = args.flag('all')
  if (allFlag && args.positionals.length > 0) {
    throw wrongUse('Leave out <project> <branch> when using --all.')
  }
  if (!allFlag && args.positionals.length !== 2) {
    throw wrongUse('Give <project> <branch>, or use --all.')
  }

  const daysRaw = args.text('days')
  if (daysRaw === undefined) throw wrongUse('Give the grant length in days with --days <n>.')
  if (!/^[0-9]+$/.test(daysRaw)) throw wrongUse('days must be a whole number of at least 1.')
  const days = Number(daysRaw)
  if (!Number.isSafeInteger(days) || days < 1) throw wrongUse('days must be a whole number of at least 1.')
  if (days > MAX_GRANT_DAYS) throw new Failure(SCOPE_REFUSE.grantTooLong())

  const boundsOwnersRaw = splitListValues(args.texts('bounds-owners'))
  const boundsMinRaw = args.text('bounds-min')
  if (allFlag && (boundsOwnersRaw.length > 0 || boundsMinRaw !== undefined)) {
    throw wrongUse('--bounds-owners and --bounds-min do not go with --all.')
  }
  for (const id of boundsOwnersRaw) {
    if (!PERSON.test(id)) throw wrongUse(`${plain(id)} is not a valid keylog1: ID in --bounds-owners.`)
  }

  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const nodes = nodesForScope(env, identity, args.texts('node'), args.flag('offline'))
  if (nodes.length) await checkNodesClock(env, nodes, { ignoreUnreachable: true })

  const targetArg = allFlag ? undefined : { project: args.positionals[0]!, branch: args.positionals[1]! }
  if (targetArg) {
    const reader = readerOf(targetArg.project)
    if (reader === 'plain') throw new Failure(SCOPE_REFUSE.projectNoRole(targetArg.project))
    if (reader === 'bad') throw new Failure(roleNameText(targetArg.project))
  }

  const { workspaceDir, root } = await resolveRootForCommand(env, args.text('root'), targetArg)
  const baseWs = await loadScopeWorkspace(env, root, {
    workspaceDir,
    ...(targetArg ? targetArg : {}),
    identity,
  })

  const rootWalk = await followPolicy({
    first: baseWs.pin.first,
    records: baseWs.records,
    logs: baseWs.logs,
    project: baseWs.rootRef.project,
    branch: baseWs.rootRef.branch,
    follow: baseWs.rootFollow,
  })
  if (rootWalk.status !== 'valid') {
    throw new Failure(plain(rootWalk.reason, 2000), rootWalk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed)
  }
  const topRoot = rootWalk.steps.at(-1)!

  const targets = targetArg ? [targetArg] : discoverScopes(baseWs.records, baseWs.rootRef)
  if (!targets.length) throw new Failure('This root has no live scopes to renew.')

  const expires = addDaysTime(env.now(), days)
  const written: {
    id: string
    file: string
    project: string
    branch: string
    expires: string
    warnings: string[]
  }[] = []

  for (const target of targets) {
    const ws = targetArg
      ? baseWs
      : await loadScopeWorkspace(env, root, {
          workspaceDir,
          project: target.project,
          branch: target.branch,
          identity,
        })
    const walk = await followScope({
      pin: ws.pin,
      records: ws.records,
      heads: ws.heads,
      logs: ws.logs,
      project: target.project,
      branch: target.branch,
      follow: ws.follow,
    })
    if (walk.status !== 'valid') {
      if (allFlag) continue
      throw new Failure(plain(walk.reason, 2000), walk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed)
    }
    if (walk.ended !== null) {
      if (allFlag) continue
      throw new Failure(SCOPE_REFUSE.chainEnded(target.project, target.branch, walk.ended))
    }
    const open = walk.segments.find((seg) => seg.closedBy === null)
    if (!open) {
      if (allFlag) continue
      throw new Failure(SCOPE_REFUSE.alreadyEnded())
    }

    let nextRotation: DelegateBounds | null = open.rotation
      ? { minThreshold: open.rotation.minThreshold, allowedOwners: [...open.rotation.allowedOwners] }
      : null
    if (boundsOwnersRaw.length > 0 || boundsMinRaw !== undefined) {
      const allowedOwners = boundsOwnersRaw.length
        ? policyOrder([...new Set(boundsOwnersRaw)])
        : open.rotation
          ? [...open.rotation.allowedOwners]
          : [...open.delegate.owners]
      const minThreshold =
        boundsMinRaw !== undefined
          ? wholeNumber(boundsMinRaw, 'bounds-min', 1, allowedOwners.length)!
          : open.rotation
            ? open.rotation.minThreshold
            : open.delegate.threshold
      const candidate: DelegateBounds = { minThreshold, allowedOwners }
      if (!widensBounds(open.rotation, candidate)) {
        throw new Failure(SCOPE_REFUSE.renewChangesOnly())
      }
      for (const owner of open.delegate.owners) {
        if (!candidate.allowedOwners.includes(owner)) throw new Failure(SCOPE_REFUSE.renewChangesOnly())
      }
      if (open.delegate.threshold < candidate.minThreshold) {
        throw new Failure(SCOPE_REFUSE.renewChangesOnly())
      }
      nextRotation = candidate
    }

    const countInTop = walk.chain.filter((id) => walk.records.get(id)?.rootVersion === topRoot.version).length
    if (countInTop >= SCOPE_LIMITS.carryPath) {
      throw new Failure(
        `${target.project} ${target.branch} already has ${SCOPE_LIMITS.carryPath} records in root version ${topRoot.version}. ` +
          'Propose a change of owners of the root first.',
      )
    }

    const record: ScopeGrant = {
      v: 1,
      kind: 'scope-grant',
      root: ws.rootRef,
      rootVersion: topRoot.version,
      project: target.project,
      branch: target.branch,
      previous: walk.chain.at(-1)!,
      validThrough: null,
      delegate: stripPolicyMeta(open.delegate),
      rotation: nextRotation,
      expires,
    }
    const bytes = encodeGrant(record)
    try {
      decodeGrant(bytes)
    } catch (error) {
      throw new Failure(`The renewal record is not valid: ${plain(reason(error))}`)
    }
    if (!(await chainAllows(record, walk.chain, walk.records))) {
      throw new Failure('The renewal does not follow the scope chain rules.')
    }

    const bundleLogs: Signed[][] = []
    const seen = new Set<string>()
    const addBundle = (person: string, log: Signed[] | undefined) => {
      if (!log || seen.has(person)) return
      seen.add(person)
      bundleLogs.push(log)
    }
    if (identity) addBundle(identity.config.person, identity.log)
    for (const owner of [...record.delegate.owners, ...(nextRotation?.allowedOwners ?? [])]) {
      addBundle(owner, ws.signed.get(owner))
    }

    const id = await recordId('stmt1', bytes)
    const file = await writeScopeFile(workspaceDir, { record: bytes, logs: bundleLogs }, true)
    const warnings: string[] = []
    if (countInTop + 1 >= RENEW_WARN_RECORDS) {
      const warn = SCOPE_WARN.manyRecordsInVersion(target.project, target.branch, countInTop + 1, topRoot.version)
      warnings.push(warn)
      env.io.err(warn)
    }
    written.push({ id, file: `releases/${file}`, project: target.project, branch: target.branch, expires, warnings })
  }

  if (!written.length) {
    throw new Failure('This root has no live scopes to renew.')
  }

  const lines = [
    ...written.map(
      (item) => `Wrote ${item.file} (${plain(item.project)} ${plain(item.branch)}, expires ${item.expires})`,
    ),
    `Next: root owners approve with xpscapes owners approve ${written.map((item) => item.file).join(' ')} --with <recovery key>`,
  ]
  report(env.io, args.flag('json'), allFlag ? { renewed: written } : { ...written[0]! }, lines)
  return EXIT.ok
}
