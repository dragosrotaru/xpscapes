import { existsSync } from 'node:fs'
import { delegateTeam, followScope, readerOf, roleNameText, roleOf } from '../../../deps.ts'
import { anchoredFile, hasIdentity, loadIdentity } from '../../identity/_repo/home.ts'
import { needLines } from '../../release/_domain/release.ts'
import { findScape, readProjectFile } from '../../scape/_repo/folder.ts'
import { readArgs } from '../../shared/args.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { report } from '../../shared/_services/io.ts'
import { segmentExpires } from '../_domain/carry.ts'
import { evaluateScopeWarnings, type ScopeWarning } from '../_domain/warnings.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { discoverScopes } from '../_repo/store.ts'
import {
  loadScopeWorkspace,
  localKeyLines,
  newestCoveringHeadExpires,
  personDeviceMap,
  resolveRootForCommand,
  resolveScopeBootstrap,
} from '../_services/context.ts'

export const STATUS_USAGE = `xpscapes scope status [<project> <branch>] [--root <file>] [--json]

Shows the chain, segments, live grant end, newest head end, usableUntil, ended state, pending needs,
and warnings for one scope or all scopes under the root.`

export interface ScopeStatusSummary {
  project: string
  branch: string
  status: string
  root: { project: string; branch: string; chain: string }
  chain: string[]
  segments: {
    opener: string
    closedBy: string | null
    start: number
    end: number | null
    endId: string | null
    delegate: string
    expires: string
  }[]
  liveGrant: { id: string; expires: string; delegate: string } | null
  newestHeadExpires: string | null
  usableUntil: string | null
  ended: string | null
  pending: unknown[]
  warnings: ScopeWarning[]
  reason?: string
}

export const status: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, STATUS_USAGE, { root: { type: 'string' } }, { min: 0, max: 2 })
  if (!args) return EXIT.ok

  let target: { project: string; branch: string } | undefined
  if (args.positionals.length === 2) {
    target = { project: args.positionals[0]!, branch: args.positionals[1]! }
  } else if (args.positionals.length === 1) {
    throw wrongUse('Give both <project> and <branch>, or neither.')
  } else {
    try {
      const scapeDir = findScape(env.cwd)
      const proj = readProjectFile(scapeDir)
      if (proj && roleOf(proj.project) !== null) {
        target = { project: proj.project, branch: proj.branch }
      }
    } catch {
      // Not inside a Scape folder; show all scopes under the root.
    }
  }

  if (target) {
    const reader = readerOf(target.project)
    if (reader === 'plain') throw new Failure(SCOPE_REFUSE.projectNoRole(target.project))
    if (reader === 'bad') throw new Failure(roleNameText(target.project))
  }

  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  let workspaceDir = env.cwd
  let root: Awaited<ReturnType<typeof resolveRootForCommand>>['root']
  if (target) {
    const resolved = await resolveScopeBootstrap(env, target.project, target.branch, args.text('root'))
    if (resolved) {
      root = resolved.root
    } else {
      const fallback = await resolveRootForCommand(env, args.text('root'), target)
      workspaceDir = fallback.workspaceDir
      root = fallback.root
    }
  } else {
    const resolved = await resolveRootForCommand(env, args.text('root'))
    workspaceDir = resolved.workspaceDir
    root = resolved.root
  }

  const baseWs = await loadScopeWorkspace(env, root, {
    workspaceDir,
    ...(target ? target : {}),
    identity,
  })
  const targets = target ? [target] : discoverScopes(baseWs.records, baseWs.rootRef)
  const now = env.now()
  const localKeys = localKeyLines(identity)
  const hasRootApprovals = existsSync(anchoredFile(env.home, baseWs.rootRef.project, baseWs.rootRef.branch))

  const results: ScopeStatusSummary[] = []
  const lines: string[] = [
    `Root ${plain(baseWs.rootRef.project)} ${plain(baseWs.rootRef.branch)} (${baseWs.rootRef.chain})`,
  ]

  if (!targets.length) {
    lines.push('  No scopes found under this root.')
  }

  let worstExit: number = EXIT.ok
  for (const item of targets) {
    const ws = target
      ? baseWs
      : await loadScopeWorkspace(env, root, {
          workspaceDir,
          project: item.project,
          branch: item.branch,
          identity,
        })
    const walk = await followScope({
      pin: ws.pin,
      records: ws.records,
      heads: ws.heads,
      logs: ws.logs,
      project: item.project,
      branch: item.branch,
      follow: ws.follow,
    })

    lines.push(`Scope ${plain(item.project)} ${plain(item.branch)}`)
    if (walk.status !== 'valid') {
      const code = walk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed
      if (code === EXIT.failed || worstExit === EXIT.ok) worstExit = code
      lines.push(`  Status  ${walk.status}: ${plain(walk.reason, 2000)}`)
      if (walk.status === 'cannot-verify') {
        for (const line of needLines(walk.need, (p) => ws.names.get(p))) lines.push(`  ${line}`)
      }
      results.push({
        project: item.project,
        branch: item.branch,
        status: walk.status,
        root: ws.rootRef,
        chain: [],
        segments: [],
        liveGrant: null,
        newestHeadExpires: null,
        usableUntil: null,
        ended: null,
        pending: walk.status === 'cannot-verify' ? walk.need : [],
        warnings: [],
        reason: walk.reason,
      })
      continue
    }

    const topRoot = walk.rootSteps.at(-1)!
    const open = walk.segments.find((s) => s.closedBy === null)
    const liveGrant = open ? { id: open.live, expires: segmentExpires(walk, open), delegate: open.delegate.id } : null
    const newestHeadExpires = await newestCoveringHeadExpires(walk, ws.logs)
    let usableUntil: string | null = null
    if (liveGrant && newestHeadExpires) {
      usableUntil =
        Date.parse(liveGrant.expires) <= Date.parse(newestHeadExpires) ? liveGrant.expires : newestHeadExpires
    }

    const team = open ? delegateTeam(open) : []
    const warnings = evaluateScopeWarnings({
      project: item.project,
      branch: item.branch,
      now,
      rootOwners: topRoot.policy.owners,
      headSigners: topRoot.policy.headSigners?.owners ?? [],
      delegateTeam: team,
      liveGrant: liveGrant ? { id: liveGrant.id, expires: liveGrant.expires } : null,
      newestHeadExpires,
      localKeyLines: localKeys,
      personDevices: personDeviceMap(ws.logs),
      ...(identity ? { localPerson: identity.config.person } : {}),
      hasLocalRootApprovals: hasRootApprovals,
    })

    lines.push(`  Chain     ${walk.chain.length ? walk.chain.join(' -> ') : 'none'}`)
    lines.push(`  Segments  ${walk.segments.length}`)
    for (const seg of walk.segments) {
      const range = seg.end === null ? `${seg.start}..open` : `${seg.start}..${seg.end}`
      lines.push(`    ${seg.opener} (${range}, delegate ${seg.delegate.id}, expires ${segmentExpires(walk, seg)})`)
    }
    lines.push(`  Live grant   ${liveGrant ? `${liveGrant.id} (expires ${liveGrant.expires})` : 'none'}`)
    lines.push(`  Newest head  ${newestHeadExpires ?? 'none'}`)
    lines.push(`  Usable until ${usableUntil ?? 'none'}`)
    if (walk.ended !== null) {
      lines.push(`  Ended        at root change ${walk.ended}`)
    } else {
      lines.push('  Ended        no')
    }
    const pending = [...walk.rootPending, ...walk.pending]
    if (pending.length) {
      lines.push('  Pending:')
      for (const line of needLines(pending, (p) => ws.names.get(p))) lines.push(`    ${line}`)
    }
    for (const w of warnings) lines.push(`  Warning: ${w.detail}`)

    results.push({
      project: item.project,
      branch: item.branch,
      status: 'valid',
      root: ws.rootRef,
      chain: [...walk.chain],
      segments: walk.segments.map((seg) => ({
        opener: seg.opener,
        closedBy: seg.closedBy,
        start: seg.start,
        end: seg.end,
        endId: seg.endId,
        delegate: seg.delegate.id,
        expires: segmentExpires(walk, seg),
      })),
      liveGrant,
      newestHeadExpires,
      usableUntil,
      ended: walk.ended,
      pending,
      warnings,
    })
  }

  report(env.io, args.flag('json'), target ? results[0]! : { root: baseWs.rootRef, scopes: results }, lines)
  return worstExit
}
