import { existsSync } from 'node:fs'
import { delegateTeam, followScope, roleOf } from '../../../deps.ts'
import { anchoredFile, hasIdentity, loadIdentity } from '../../identity/_repo/home.ts'
import { readProjectFile } from '../../scape/_repo/folder.ts'
import { segmentExpires } from '../../scope/_domain/carry.ts'
import { evaluateScopeWarnings } from '../../scope/_domain/warnings.ts'
import { discoverScopes, listTrackedScopePlaces } from '../../scope/_repo/store.ts'
import { type ParsedRootFile } from '../../scope/_schemas/files.ts'
import {
  findRootWorkspace,
  loadScopeWorkspace,
  localKeyLines,
  newestCoveringHeadExpires,
  personDeviceMap,
  resolveReaderBootstrap,
} from '../../scope/_services/context.ts'
import type { Env } from '../../shared/_domain/env.ts'
import type { Check } from '../_domain/checks.ts'

/**
 * Evaluates scope warnings for `xpscapes doctor`:
 * - 60 and 30 days before a grant ends;
 * - 7 days before the newest covering head ends;
 * - a head signer who is also inside a delegate team;
 * - a head signer key on a computer that also holds a root owner key.
 *
 * Checks the current root folder or role Scape folder (if any), plus tracked scope places
 * in `$XPSCAPES_HOME/releases/`. Never touches the network or disk.
 */
export async function readScopeDoctorChecks(env: Env, scapeDir?: string): Promise<Check[]> {
  let identity: Awaited<ReturnType<typeof loadIdentity>> | undefined
  if (hasIdentity(env.home)) {
    try {
      identity = await loadIdentity(env.home)
    } catch {
      identity = undefined
    }
  }
  let localKeys: string[] = []
  try {
    localKeys = localKeyLines(identity)
  } catch {
    localKeys = []
  }
  const now = env.now()

  const targets: {
    group: 'identity' | 'scape'
    workspaceDir?: string
    root: ParsedRootFile
    project: string
    branch: string
  }[] = []
  const seen = new Set<string>()
  const pushTarget = (
    group: 'identity' | 'scape',
    root: ParsedRootFile,
    project: string,
    branch: string,
    workspaceDir?: string,
  ) => {
    const key = JSON.stringify([root.hex, project, branch])
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ group, root, project, branch, ...(workspaceDir ? { workspaceDir } : {}) })
  }

  // 1. Current role Scape folder (reader check: built-in root ONLY, never cwd/stored root.json).
  if (scapeDir) {
    try {
      const proj = readProjectFile(scapeDir)
      if (proj && roleOf(proj.project) !== null) {
        const resolved = await resolveReaderBootstrap(env, proj.project, proj.branch)
        if (resolved) pushTarget('scape', resolved.root, proj.project, proj.branch, scapeDir)
      }
    } catch {
      // Malformed xpscapes.json or mismatched stored root is handled by scapeChecks / verify.
    }
  }

  // 2. Current author root workspace (`root.json` directly in an author's non-Scape root folder).
  // Advisory warnings only; doctor never verifies or accepts releases.
  let currentRoot: { workspaceDir: string; root: ParsedRootFile } | undefined
  if (scapeDir === undefined) {
    try {
      const found = await findRootWorkspace(env.cwd)
      if (found) currentRoot = { workspaceDir: found.workspaceDir, root: found.root }
    } catch {
      // Ignore damaged root.json during doctor scan.
    }
  }
  if (currentRoot) {
    const ws = await loadScopeWorkspace(env, currentRoot.root, {
      workspaceDir: currentRoot.workspaceDir,
      ...(identity ? { identity } : {}),
    })
    const scopes = discoverScopes(ws.records, ws.rootRef)
    for (const sc of scopes) {
      pushTarget('scape', currentRoot.root, sc.project, sc.branch, currentRoot.workspaceDir)
    }
    if (!scopes.length) {
      // Still check root-level head key separation even before the first grant.
      const warnings = evaluateScopeWarnings({
        project: ws.rootRef.project,
        branch: ws.rootRef.branch,
        now,
        rootOwners: ws.pin.first.owners,
        headSigners: ws.pin.first.headSigners?.owners ?? [],
        delegateTeam: [],
        localKeyLines: localKeys,
        personDevices: personDeviceMap(ws.logs),
        ...(identity ? { localPerson: identity.config.person } : {}),
        hasLocalRootApprovals: existsSync(anchoredFile(env.home, ws.rootRef.project, ws.rootRef.branch)),
      })
      if (warnings.length) {
        return warnings.map((w) => ({
          group: 'identity' as const,
          id: `scope-${w.kind}`,
          subject: w.subject,
          status: 'warn' as const,
          detail: w.detail,
        }))
      }
    }
  }

  // 3. Tracked scope places in `$XPSCAPES_HOME/releases/`.
  // Role places are checked ONLY against the built-in root (`resolveReaderBootstrap`).
  try {
    for (const place of await listTrackedScopePlaces(env.home)) {
      try {
        if (roleOf(place.project) !== null) {
          const resolved = await resolveReaderBootstrap(env, place.project, place.branch)
          if (resolved && resolved.root.hex === place.root.hex) {
            pushTarget('identity', resolved.root, place.project, place.branch)
          }
        } else {
          const ws = await loadScopeWorkspace(env, place.root, identity ? { identity } : {})
          for (const sc of discoverScopes(ws.records, ws.rootRef)) {
            pushTarget('identity', place.root, sc.project, sc.branch)
          }
        }
      } catch {
        // Ignore individual mismatched or unreadable tracked scope places.
      }
    }
  } catch {
    // Ignore scan faults.
  }

  const rows: Check[] = []
  for (const item of targets) {
    try {
      const ws = await loadScopeWorkspace(env, item.root, {
        ...(item.workspaceDir ? { workspaceDir: item.workspaceDir } : {}),
        project: item.project,
        branch: item.branch,
        ...(identity ? { identity } : {}),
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
      if (walk.status !== 'valid') continue
      const topRoot = walk.rootSteps.at(-1)!
      const open = walk.segments.find((s) => s.closedBy === null)
      const newestHeadExpires = await newestCoveringHeadExpires(walk, ws.logs)
      const team = open ? delegateTeam(open) : []
      const warnings = evaluateScopeWarnings({
        project: item.project,
        branch: item.branch,
        now,
        rootOwners: topRoot.policy.owners,
        headSigners: topRoot.policy.headSigners?.owners ?? [],
        delegateTeam: team,
        liveGrant: open ? { id: open.live, expires: segmentExpires(walk, open) } : null,
        newestHeadExpires,
        localKeyLines: localKeys,
        personDevices: personDeviceMap(ws.logs),
        ...(identity ? { localPerson: identity.config.person } : {}),
        hasLocalRootApprovals: existsSync(anchoredFile(env.home, ws.rootRef.project, ws.rootRef.branch)),
      })
      for (const w of warnings) {
        rows.push({
          group: item.group,
          id: `scope-${w.kind}`,
          subject: w.subject,
          status: 'warn',
          detail: w.detail,
        })
      }
    } catch {
      // Never crash doctor on one damaged scope folder.
    }
  }
  return rows
}
