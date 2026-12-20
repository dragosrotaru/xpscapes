import { resolve } from 'node:path'
import {
  followScope,
  mergeOffer,
  readScopeEvidence,
  readerOf,
  recordId,
  roleNameText,
  roleOf,
  verifyLog,
  type HeadFile,
  type ScopeHeld,
  type ScopeProof,
  type ScopeWalkValid,
} from '../../../deps.ts'
import { hasIdentity, loadIdentity, readCheckpoint, scopeCheckpoint } from '../../identity/_repo/home.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import { findScape, readProjectFile } from '../../scape/_repo/folder.ts'
import { readArgs } from '../../shared/args.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { writeWhole } from '../../shared/_services/files.ts'
import { report } from '../../shared/_services/io.ts'
import { packScopeEvidence } from '../_domain/evidence.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import {
  loadScopeWorkspace,
  newestCoveringHeadExpires,
  nodesForScope,
  resolveScopeBootstrap,
} from '../_services/context.ts'

export const FETCH_USAGE = `xpscapes scope fetch [<project> <branch>] [--out <file>] [--root <file>] [--node <address>]... [--json]

Queries nodes for scope evidence (grants, revokes, root changes, delegate changes, heads, and key logs)
and validates each answer against the root. Writes nothing to your private folder; with --out it writes
a portable evidence file for offline checking (xpscapes verify --evidence <file>).

  --out <file>       Write the merged portable evidence file (<= 2 MiB) to this path.
  --root <file>      Path to root.json (not allowed for the official registry).
  --node <address>   Node to query, in addition to your configured nodes.`

async function newestCoveringHeadMs(walk: ScopeWalkValid, now: Date): Promise<number> {
  const newest = await newestCoveringHeadExpires(walk, walk.input.logs, now)
  return newest === null ? -1 : Date.parse(newest)
}

async function headIdSet(heads: readonly HeadFile[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (const h of heads) out.add(await recordId('stmt1', h.bytes))
  return out
}

export const fetchScope: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    FETCH_USAGE,
    {
      out: { type: 'string' },
      root: { type: 'string' },
      node: { type: 'string', multiple: true },
    },
    { min: 0, max: 2 },
  )
  if (!args) return EXIT.ok

  let project: string
  let branch: string
  if (args.positionals.length === 2) {
    project = args.positionals[0]!
    branch = args.positionals[1]!
  } else if (args.positionals.length === 0) {
    let scapeDir: string
    try {
      scapeDir = findScape(env.cwd)
    } catch {
      throw wrongUse('Give <project> <branch>, or run this command inside a role Scape folder.')
    }
    const proj = readProjectFile(scapeDir)
    if (!proj || roleOf(proj.project) === null) {
      throw wrongUse('Give <project> <branch> for a role project (software:<name> or registry:<name>).')
    }
    project = proj.project
    branch = proj.branch
  } else {
    throw wrongUse('Give both <project> and <branch>, or neither inside a role Scape folder.')
  }

  const reader = readerOf(project)
  if (reader === 'plain') throw new Failure(SCOPE_REFUSE.projectNoRole(project))
  if (reader === 'bad') throw new Failure(roleNameText(project))

  const resolved = await resolveScopeBootstrap(env, project, branch, args.text('root'))
  if (!resolved) {
    throw new Failure(`No root is configured for ${plain(project)} ${plain(branch)}. Give --root <file>.`, EXIT.unknown)
  }
  const { root } = resolved
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const nodes = nodesForScope(env, identity, args.texts('node'), false)
  if (!nodes.length) {
    throw new Failure('No node is configured. Give at least one node with --node <address>.')
  }

  const ws = await loadScopeWorkspace(env, root, { project, branch, identity })
  const storedCp = readCheckpoint(env.home, project, branch)
  const cp = scopeCheckpoint(storedCp) ?? null
  const now = env.now()

  const beforeWalk = await followScope({
    pin: ws.pin,
    records: ws.records,
    heads: ws.heads,
    logs: ws.logs,
    project,
    branch,
    follow: ws.follow,
  })
  const beforeTip = beforeWalk.status === 'valid' ? (beforeWalk.chain.at(-1) ?? null) : null
  const beforeChainLen = beforeWalk.status === 'valid' ? beforeWalk.chain.length : 0
  const beforeRootSteps = beforeWalk.status === 'valid' ? beforeWalk.rootSteps.length : 0
  const beforeHeadMs = beforeWalk.status === 'valid' ? await newestCoveringHeadMs(beforeWalk, now) : -1
  const beforeHeads = await headIdSet(ws.heads)

  let held: ScopeHeld = {
    project,
    branch,
    records: ws.records,
    heads: ws.heads,
    logs: [...ws.signed.values()],
    follow: ws.follow,
    later: [],
    checkpoint: cp,
  }

  const offeredLater: ScopeProof[] = []
  const queried: { node: string; status: 'ok' | 'empty' | 'refused' | 'error'; detail?: string }[] = []

  for (const node of nodes) {
    let raw: string | undefined
    try {
      raw = await nodeClient(env.fetch, node).getScope({
        rootProject: ws.rootRef.project,
        rootBranch: ws.rootRef.branch,
        chain: ws.rootRef.chain,
        project,
        branch,
      })
    } catch (error) {
      const msg = plain(reason(error), 400)
      queried.push({ node, status: 'error', detail: msg })
      env.io.err(`Warning: ${node}: ${msg}`)
      continue
    }
    if (raw === undefined) {
      queried.push({ node, status: 'empty' })
      continue
    }
    let parsed: ReturnType<typeof readScopeEvidence>
    try {
      parsed = readScopeEvidence(raw, ws.rootRef)
    } catch (error) {
      const msg = plain(reason(error), 400)
      queried.push({ node, status: 'refused', detail: msg })
      env.io.err(`Warning: ignored offer from ${node}: ${msg}`)
      continue
    }
    if (parsed.project !== project || parsed.branch !== branch) {
      const msg = `The node sent evidence for ${parsed.project} ${parsed.branch}, not ${project} ${branch}.`
      queried.push({ node, status: 'refused', detail: msg })
      env.io.err(`Warning: ignored offer from ${node}: ${msg}`)
      continue
    }
    const merged = await mergeOffer(
      held,
      {
        source: `the node ${node}`,
        raw,
        records: parsed.records,
        heads: parsed.heads,
        logs: parsed.logs,
        later: parsed.later,
      },
      ws.pin,
      now,
    )
    if (merged.refused !== null) {
      queried.push({ node, status: 'refused', detail: merged.refused })
      env.io.err(`Warning: ${merged.refused}`)
      continue
    }
    held = merged.merged
    for (const proof of parsed.later) offeredLater.push(proof)
    queried.push({ node, status: 'ok' })
  }

  // Re-verify merged logs into a map for followScope.
  const mergedLogsMap = new Map(ws.logs)
  for (const entries of held.logs) {
    const res = await verifyLog(entries)
    if (res.status === 'valid') mergedLogsMap.set(res.state.person, res.state)
  }

  const afterWalk = await followScope({
    pin: ws.pin,
    records: held.records,
    heads: held.heads,
    logs: mergedLogsMap,
    project,
    branch,
    follow: held.follow,
  })
  const afterTip = afterWalk.status === 'valid' ? (afterWalk.chain.at(-1) ?? null) : null
  const afterChainLen = afterWalk.status === 'valid' ? afterWalk.chain.length : 0
  const afterRootSteps = afterWalk.status === 'valid' ? afterWalk.rootSteps.length : 0
  const afterHeadMs = afterWalk.status === 'valid' ? await newestCoveringHeadMs(afterWalk, now) : -1
  const afterHeads = await headIdSet(held.heads)

  const newerGrant = afterTip !== beforeTip || afterChainLen > beforeChainLen || afterRootSteps > beforeRootSteps
  const newerHead = afterHeadMs > beforeHeadMs || [...afterHeads].some((id) => !beforeHeads.has(id))

  if (!newerGrant && !newerHead) {
    throw new Failure(
      SCOPE_REFUSE.noNewerEvidence(project, branch, `${ws.rootRef.project} ${ws.rootRef.branch}`),
      EXIT.unknown,
    )
  }

  const packed = await packScopeEvidence({
    root: ws.rootRef,
    project,
    branch,
    records: held.records,
    heads: held.heads,
    logs: held.logs,
    later: offeredLater,
    ...(afterWalk.status === 'valid' ? { walk: afterWalk } : {}),
  })

  const outArg = args.text('out')
  let outPath: string | undefined
  if (outArg !== undefined) {
    outPath = resolve(env.cwd, outArg)
    writeWhole(outPath, packed.json, 0o644)
  }

  report(
    env.io,
    args.flag('json'),
    {
      project,
      branch,
      root: ws.rootRef,
      tip: afterTip,
      records: packed.evidence.records.length,
      heads: packed.evidence.heads.length,
      logs: packed.evidence.logs.length,
      later: packed.evidence.later.length,
      newerGrant,
      newerHead,
      ...(outPath ? { file: outPath } : {}),
      queried,
    },
    [
      `Fetched scope evidence for ${plain(project)} ${plain(branch)}`,
      `Records ${packed.evidence.records.length}, heads ${packed.evidence.heads.length}, key logs ${packed.evidence.logs.length}`,
      ...(afterTip ? [`Tip     ${afterTip}`] : []),
      outPath
        ? `Wrote ${plain(outPath)} (your private folder was not changed).`
        : 'Your private folder was not changed. Pass --out <file> to write a portable evidence file.',
    ],
  )
  return EXIT.ok
}
