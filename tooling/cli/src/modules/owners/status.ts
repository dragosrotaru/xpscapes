import { existsSync } from 'node:fs'
import { approvedBy, delegateTeam, followScope, policyStep, type ScopeNeed, type Step } from '../../deps.ts'
import { anchoredFile } from '../identity/_repo/home.ts'
import { segmentExpires } from '../scope/_domain/carry.ts'
import { evaluateScopeWarnings, type ScopeWarning } from '../scope/_domain/warnings.ts'
import { discoverScopes } from '../scope/_repo/store.ts'
import {
  loadScopeWorkspace,
  localKeyLines,
  newestCoveringHeadExpires,
  personDeviceMap,
} from '../scope/_services/context.ts'
import { readArgs } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { ignoredText, sourcesText } from '../release/_services/trust.ts'
import { ownersText, startText } from './_domain/plan.ts'
import {
  beforeOf,
  contextOf,
  fileOrId,
  joinedOwners,
  joinedText,
  openChanges,
  openFolder,
  pathOf,
  type OwnersFolder,
} from './_services/folder.ts'

export const STATUS_USAGE = `xpscapes owners [status] [--json]

Shows the owners of the branch of this Scape folder: the policy now, each change of owners on the path from
the first policy, an open change (who joined, who approved, who must still approve), the copies of key logs
that differ, two changes of one version and the change that you follow. It signs and writes nothing.
Exit code 0: the owners are known. 1: two changes of one version, or a record that is not valid. 3: the
check needs more records or key logs.`

/** The sentences of check 11 for an approval that does not count (L2). */
const BURNED =
  /keylog1:[0-9a-f]{64} approved another change for version \d+ first: stmt1:[0-9a-f]{64}\. That approval counts, not this one\./g

/**
 * The lines of one rival of a conflict, as `owners follow` and `owners status` show it: the owners after it, who
 * approved it, where it starts, and the release that this computer accepted under it.
 */
export async function rivalLines(folder: OwnersFolder, id: string, path: readonly Step[]): Promise<string[]> {
  const name = folder.name
  // The owners file of the folder, else where the record came from (a node, a trust file), else the ID.
  const where = folder.files.has(id) ? fileOrId(folder, id) : (sourcesText(folder.trust, id) ?? id)
  const lines = [`  ${id}  (${plain(where)})`]
  const change = folder.changes.get(id)
  const resolve = folder.resolves.get(id)
  const record = change ?? resolve
  if (!record) return [...lines, '    This computer does not hold this record.']
  const before = beforeOf(folder, record, path)
  const approvers = before ? await approvedBy(folder.bytes.get(id)!, contextOf(folder, before)) : []
  if (change) {
    lines.push(`    A change of owners. Owners after it: ${ownersText(change.next, name)}.`)
    lines.push(`    Approved by: ${approvers.map(name).join(', ') || 'nobody'}.`)
    lines.push(`    ${startText({ effectiveAfter: change.effectiveAfter, from: change.from })}`)
  } else if (resolve) {
    lines.push(
      `    A resolve record. It drops: ${resolve.drop.join(', ')}. ` +
        (resolve.keep === null ? 'It keeps no change.' : `It keeps: ${resolve.keep}.`),
    )
    lines.push(`    Approved by: ${approvers.map(name).join(', ') || 'nobody'}.`)
  }
  const cp = folder.checkpoint
  if (cp && cp.rotation === id) lines.push(`    You accepted release ${cp.sequence} under ${id}.`)
  return lines
}

/** A need of the walk in plain words, with a command at its end. */
function needText(need: ScopeNeed, name: (id: string) => string): string {
  if (need.kind === 'keylog')
    return `The key log of ${name(need.person)}${need.after ? `, newer than ${need.after}` : ''}. Run git pull in the Scape folder, or xpscapes contact add <file>.`
  if (need.kind === 'record') return `The record ${need.id}. Run git pull in the Scape folder.`
  if (need.kind === 'head')
    return `A fresh scope head of ${need.root.project} ${need.root.branch}. Run xpscapes scope head.`
  if (need.kind === 'grant') return `A grant of ${need.project} ${need.branch}. Run xpscapes scope fetch.`
  return `The change of owners to version ${need.version}. Run git pull in the Scape folder.`
}

export const status: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, STATUS_USAGE)
  if (!args) return EXIT.ok
  const folder = await openFolder(env, false)
  const name = folder.name
  const walk = folder.trust.walk
  const path = await pathOf(folder)
  const steps = path?.steps ?? []
  const top = steps.at(-1)
  const lines: string[] = [`Owners of project ${plain(folder.project)}, branch ${plain(folder.branch)}`]
  if (top) lines.push(`  Version ${top.version}: ${ownersText(top.policy, name)}. Policy ${top.policy.id}`)
  for (const step of steps.slice(1)) {
    lines.push(`  Version ${step.version} came with the change ${step.rotation}. ${startText(step.cut!)}`)
    for (const warning of step.warnings) lines.push(`    Warning: ${plain(warning, 2000)}`)
  }
  for (const fork of folder.trust.forked) lines.push(`  ${plain(fork.reason, 2000)}`)
  const ignored = ignoredText(folder.trust)
  if (ignored) lines.push(`  ${plain(ignored)}`)
  for (const problem of folder.history.problems) lines.push(`  ${plain(problem.reason, 2000)}`)
  for (const entry of folder.history.entries)
    if (entry.problem) lines.push(`  releases/${plain(entry.file)}: ${plain(entry.problem, 2000)}`)

  const open: Record<string, unknown>[] = []
  let next = ''
  if (walk.status === 'valid' && top) {
    for (const item of await openChanges(folder, top)) {
      const { change, check } = item
      const where = plain(fileOrId(folder, item.id))
      const added = change.next.owners.filter((owner) => !top.policy.owners.includes(owner))
      // 'joined: yes' only when the joins of the person pass checks 8 to 10 of `checkRotation`.
      const joinState = await joinedOwners(change, top.policy, folder.trust.logs)
      const joined = added.filter((owner) => joinState.get(owner) === true)
      const approvers = await approvedBy(item.bytes, contextOf(folder, top))
      const waiting = top.policy.owners.filter((owner) => !approvers.includes(owner))
      const step = policyStep(top.policy, change.next)
      const burned = check.status === 'cannot-verify' ? (check.reason.match(BURNED) ?? []) : []
      lines.push(`  Open change for version ${change.version}: ${item.id}  (${where})`)
      lines.push(`    Owners after it: ${ownersText(change.next, name)}. ${startText(change)}`)
      for (const owner of added)
        lines.push(
          `    ${name(owner)} is a new owner. ${name(owner)} joined: ${joinedText(joinState.get(owner))}` +
            (joinState.get(owner) === true ? '.' : ''),
        )
      lines.push(
        `    The owners of version ${top.version}: approved by ${approvers.length} of ${top.policy.threshold}: ` +
          `${approvers.map(name).join(', ') || 'nobody'}; waiting for: ${waiting.map(name).join(', ') || 'nobody'}.`,
      )
      for (const suite of change.next.requiredSuites ?? [])
        lines.push(
          `    Devices of the type ${suite}: ` +
            change.next.owners
              .map((owner) => {
                const devices = folder.trust.logs.get(owner)?.entries.at(-1)!.entry.devices ?? []
                return `${name(owner)} ${devices.some((line) => line.startsWith(suite + ' ')) ? 'yes' : 'no'}`
              })
              .join(', ') +
            '.',
        )
      for (const warning of step.status === 'valid' ? step.warnings : []) lines.push(`    Warning: ${warning}`)
      for (const sentence of burned) lines.push(`    ${sentence}`)
      open.push({
        id: item.id,
        file: item.file ? `releases/${item.file}` : null,
        version: change.version,
        joined: Object.fromEntries(added.map((owner) => [owner, joined.includes(owner)])),
        joinProblems: Object.fromEntries(
          added.flatMap((owner) => {
            const answer = joinState.get(owner)
            return answer === true ? [] : [[owner, answer ?? null]]
          }),
        ),
        approvedBy: approvers,
        waiting,
        reason: check.status === 'cannot-verify' ? check.reason : null,
      })
      const missing = added.filter((owner) => !change.joins.some((one) => one.person === owner))
      next ||= missing.length
        ? `Next: ${missing.map(name).join(', ')} join: xpscapes owners join ${where}`
        : `Next: ${waiting.map(name).join(', ')} approve: xpscapes owners approve ${where} --with <recovery key>`
    }
    next ||= 'Next: no change of owners is open. An owner can propose one: xpscapes owners propose.'
  }
  // Row 7 of `verifyRelease`: the last accepted release is at or past the cut of the next step. Each release check
  // fails until the person goes back. The text of `staleCheckpoint` ends with the line of xpscapes verify --reset.
  const stale = folder.trust.stale
  if (stale) {
    lines.push(`  ${plain(stale.reason, 2000)}`)
    next = 'Next: xpscapes verify --reset.'
  }
  if (walk.status === 'conflict') {
    lines.push(`  ${plain(walk.reason, 4000)}`)
    for (const id of walk.ids) lines.push(...(await rivalLines(folder, id, steps)))
    next =
      'Next: choose the change that you accept: xpscapes owners follow <id>. A resolve record that the owners ' +
      'of the changes approve can also decide.'
  }
  if (walk.status === 'cannot-verify') {
    lines.push(`  ${plain(walk.reason, 4000)}`)
    for (const need of walk.need) lines.push(`    Needs: ${needText(need, name)}`)
    next = walk.reset !== undefined ? 'Next: xpscapes verify --reset.' : 'Next: get what the check needs.'
  }
  if (walk.status === 'invalid') {
    lines.push(`  ${plain(walk.reason, 4000)}`)
    next = 'Next: remove the file that does not belong, or ask the owners.'
  }
  if (walk.status === 'valid') for (const need of walk.pending) lines.push(`    Needs: ${needText(need, name)}`)
  // A pick is used when a step of the walk follows it.
  const used = (id: string) =>
    steps.some((step) => step.warnings.some((warning) => warning.includes(`You follow ${id} `)))
  const follow = folder.trust.follow.map((id) => ({ id, used: used(id) }))
  for (const item of follow) lines.push(`  You follow ${item.id}: ${item.used ? 'followed' : 'not used'}.`)

  // Scope warnings when viewing a root place (60d/30d grant, 7d head, head signer in delegate, head key separation).
  const scopeWarnings: ScopeWarning[] = []
  if (folder.rootBootstrap !== undefined && top) {
    const ws = await loadScopeWorkspace(env, folder.rootBootstrap, {
      ...(folder.root ? { workspaceDir: folder.root } : {}),
      ...(folder.identity ? { identity: folder.identity } : {}),
    })
    const localKeys = localKeyLines(folder.identity)
    const devices = personDeviceMap(ws.logs)
    const hasRootApprovals = existsSync(anchoredFile(env.home, ws.rootRef.project, ws.rootRef.branch))
    const scopes = discoverScopes(ws.records, ws.rootRef)
    for (const sc of scopes) {
      const sw = await followScope({
        pin: ws.pin,
        records: ws.records,
        heads: ws.heads,
        logs: ws.logs,
        project: sc.project,
        branch: sc.branch,
        follow: ws.follow,
      })
      if (sw.status !== 'valid') continue
      const openSeg = sw.segments.find((s) => s.closedBy === null)
      const newestHeadExpires = await newestCoveringHeadExpires(sw, ws.logs)
      const team = openSeg ? delegateTeam(openSeg) : []
      scopeWarnings.push(
        ...evaluateScopeWarnings({
          project: sc.project,
          branch: sc.branch,
          now: env.now(),
          rootOwners: top.policy.owners,
          headSigners: top.policy.headSigners?.owners ?? [],
          delegateTeam: team,
          liveGrant: openSeg ? { id: openSeg.live, expires: segmentExpires(sw, openSeg) } : null,
          newestHeadExpires,
          localKeyLines: localKeys,
          personDevices: devices,
          ...(folder.identity ? { localPerson: folder.identity.config.person } : {}),
          hasLocalRootApprovals: hasRootApprovals,
        }),
      )
    }
    if (!scopes.length) {
      scopeWarnings.push(
        ...evaluateScopeWarnings({
          project: folder.project,
          branch: folder.branch,
          now: env.now(),
          rootOwners: top.policy.owners,
          headSigners: top.policy.headSigners?.owners ?? [],
          delegateTeam: [],
          localKeyLines: localKeys,
          personDevices: devices,
          ...(folder.identity ? { localPerson: folder.identity.config.person } : {}),
          hasLocalRootApprovals: hasRootApprovals,
        }),
      )
    }
    for (const w of scopeWarnings) lines.push(`  Warning: ${w.detail}`)
  }

  lines.push(next)
  report(
    env.io,
    args.flag('json'),
    {
      project: folder.project,
      branch: folder.branch,
      status: walk.status,
      version: top?.version ?? null,
      policy: top?.policy ?? null,
      steps: steps.map((step) => ({
        version: step.version,
        rotation: step.rotation,
        cut: step.cut,
        warnings: step.warnings,
      })),
      open,
      conflict: walk.status === 'conflict' ? { version: walk.version, ids: walk.ids } : null,
      reason: walk.status === 'valid' ? null : walk.reason,
      need: walk.status === 'cannot-verify' ? walk.need : walk.status === 'valid' ? walk.pending : [],
      follow,
      forked: folder.trust.forked.map((fork) => fork.reason),
      changesAdded: folder.trust.changesAdded,
      changesIgnored: folder.trust.changesIgnored,
      logsIgnored: folder.trust.logsIgnored,
      stale,
      ...(scopeWarnings.length ? { scopeWarnings } : {}),
      next,
    },
    lines,
  )
  if (walk.status === 'valid') return EXIT.ok
  return walk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed
}
