import { resolve } from 'node:path'
import {
  MAX_TRUST_LOGS,
  SCOPE_LIMITS,
  compareUtf8,
  decodeHead,
  encodeHead,
  followPolicy,
  followScope,
  holdHeads,
  holderOf,
  recordId,
  verifyLog,
  type HeadFile,
  type HeadScope,
  type LogState,
  type ScopeHead,
  type ScopeNeed,
  type Signed,
} from '../../../deps.ts'
import { logField } from '../../identity/_repo/contacts.ts'
import { loadIdentity } from '../../identity/_repo/home.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import { readArgs } from '../../shared/args.ts'
import { fromBase64, text as decodeUtf8, toBase64 } from '../../shared/_domain/bytes.ts'
import type { Command, Env } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { jsonText, parseJson, readText, writeWhole } from '../../shared/_services/files.ts'
import { report } from '../../shared/_services/io.ts'
import {
  DEFAULT_HEAD_DAYS,
  MAX_HEAD_DAYS,
  addDaysTime,
  nextRotationSlot,
  nextScopeRecordSlot,
  unheldAlarmId,
} from '../_domain/carry.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { readChannel, resolveChannelPath } from '../_repo/channel.ts'
import { discoverScopes, writeScopeHeads } from '../_repo/store.ts'
import {
  checkNodesClock,
  loadScopeWorkspace,
  nodesForScope,
  resolveRootForCommand,
  signHeadBytes,
} from '../_services/context.ts'

export const HEAD_USAGE = `xpscapes scope head [--days <n>] [--root <file>] [--channel <path>] [--key <file>]
                    [--in <file>] [--out <file>] [--node <address>]... [--offline] [--dry-run] [--json]

Signs a scope head for the root from the root-acts Git channel and nodes, checking root, scope, and delegate
alarms and node clock skew. Sends the head to each node and retries up to 3 times when a node asks for records
or key logs.

  --days <n>         Head lifetime in days (1 to 29, default 14).
  --root <file>      Path to root.json.
  --channel <path>   Path to the root-acts Git repository (default: $XPSCAPES_ROOT_ACTS or $XPSCAPES_HOME/root-acts).
  --key <file>       Device key file to sign the head with.
  --in <file>        Co-sign an existing head JSON file instead of building a new head.
  --out <file>       Write the signed head JSON to this file.
  --node <address>   Node to read from, check clock against, and post the signed head to.
  --offline          Do not talk to nodes (still reads the root-acts channel).
  --dry-run          Build and check the head without signing or posting.`

const MAX_POST_TRIES = 3

/** Fetches one person's key log from a node if reachable and valid; returns undefined otherwise. */
async function tryNodeLog(
  env: Env,
  node: string,
  person: string,
): Promise<{ log: Signed[]; state: LogState; source: string } | undefined> {
  try {
    const client = nodeClient(env.fetch, node)
    const head = await client.identity(person)
    if (head === undefined) return undefined
    const bytes = await client.download('/api/v1/identities/' + encodeURIComponent(person), 'key log', 4 << 20)
    const body = parseJson(decodeUtf8(bytes), `key log from ${node}`)
    const log = logField(body)
    const checked = await verifyLog(log)
    if (checked.status !== 'valid' || checked.state.person !== person) return undefined
    return { log, state: checked.state, source: `node ${node}` }
  } catch {
    return undefined
  }
}

function serializeHeadFile(file: HeadFile) {
  return {
    bytes: toBase64(file.bytes),
    signatures: file.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
  }
}

function parseSingleHeadFile(content: string, path: string): HeadFile {
  const parsed = parseJson(content, `head file ${plain(path)}`)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Failure(`The head file ${plain(path)} is not a JSON object.`)
  }
  const obj = parsed as Record<string, unknown>
  if (typeof obj.bytes !== 'string' || !Array.isArray(obj.signatures)) {
    throw new Failure(`The head file ${plain(path)} must have bytes and signatures.`)
  }
  const file: HeadFile = {
    bytes: fromBase64(obj.bytes),
    signatures: obj.signatures as HeadFile['signatures'],
  }
  try {
    decodeHead(file)
  } catch (error) {
    throw new Failure(`The head file ${plain(path)} is not valid: ${plain(reason(error))}`)
  }
  return file
}

export const head: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    HEAD_USAGE,
    {
      days: { type: 'string' },
      root: { type: 'string' },
      channel: { type: 'string' },
      key: { type: 'string' },
      in: { type: 'string' },
      out: { type: 'string' },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    { max: 0 },
  )
  if (!args) return EXIT.ok

  const daysRaw = args.text('days')
  let days = DEFAULT_HEAD_DAYS
  if (daysRaw !== undefined) {
    if (!/^[0-9]+$/.test(daysRaw)) throw wrongUse('days must be a whole number of at least 1.')
    days = Number(daysRaw)
    if (!Number.isSafeInteger(days) || days < 1) throw wrongUse('days must be a whole number of at least 1.')
    if (days > MAX_HEAD_DAYS) throw new Failure(SCOPE_REFUSE.headTooLong())
  }

  // Always read the root-acts channel FIRST; refuse if unreadable so a head is never signed from node copies alone.
  const channelPath = resolveChannelPath(env, args.text('channel'))
  const channel = await readChannel(env, channelPath)

  const identity = await loadIdentity(env.home)
  const me = identity.config.person
  const nodes = nodesForScope(env, identity, args.texts('node'), args.flag('offline'))

  // Check node clocks (refuses > 5 minutes skew).
  if (nodes.length) await checkNodesClock(env, nodes, { ignoreUnreachable: true })

  // Resolve root: explicit --root > channel root.json > cwd / home root.
  const resolvedRoot = args.text('root')
    ? await resolveRootForCommand(env, args.text('root'))
    : channel.root
      ? { workspaceDir: env.cwd, root: channel.root }
      : await resolveRootForCommand(env)
  const { workspaceDir, root } = resolvedRoot

  // Initial workspace merge from channel + local store.
  const initialWs = await loadScopeWorkspace(env, root, { workspaceDir, identity, channel })

  // Gather key logs and scope evidence from nodes as offered copies (never trusted over channel/local).
  const nodeExtraLogs: { log: Signed[]; state: LogState; source: string }[] = []
  const nodeExtraRecords: Uint8Array[] = []
  if (nodes.length) {
    const peopleToPoll = new Set<string>(initialWs.logs.keys())
    for (const owner of initialWs.pin.first.owners) peopleToPoll.add(owner)
    for (const signer of initialWs.pin.first.headSigners?.owners ?? []) peopleToPoll.add(signer)
    for (const node of nodes) {
      for (const person of peopleToPoll) {
        const fetched = await tryNodeLog(env, node, person)
        if (fetched) nodeExtraLogs.push(fetched)
      }
    }
  }

  const ws =
    nodeExtraLogs.length || nodeExtraRecords.length
      ? await loadScopeWorkspace(env, root, {
          workspaceDir,
          identity,
          channel,
          extraLogs: nodeExtraLogs,
          extraRecords: nodeExtraRecords,
        })
      : initialWs

  for (const fork of ws.forked) env.io.err(plain(fork.reason, 2000))

  // Walk root and verify this identity is a head signer of the top root step.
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
  const headSigners = topRoot.policy.headSigners
  if (!headSigners || !headSigners.owners.includes(me)) {
    throw new Failure(SCOPE_REFUSE.notHeadSigner(ws.rootRef.project, ws.rootRef.branch))
  }

  // Root alarm: if root owners anchored a next root change at threshold that this computer does not hold, refuse!
  const heldIds = new Set<string>(ws.recordsById.keys())
  const nextRootSlot = await nextRotationSlot(ws.rootRef.project, ws.rootRef.branch, ws.rootRef.chain, topRoot)
  const rootAlarm = unheldAlarmId(
    topRoot.policy.owners,
    topRoot.policy.threshold,
    ws.logs,
    nextRootSlot,
    heldIds,
    topRoot.policy.forbidGuardians !== false,
  )
  if (rootAlarm !== undefined) {
    throw new Failure(SCOPE_REFUSE.rootAlarm())
  }

  // Poll delegate owner logs from nodes too (for delegate alarms) if nodes are active.
  let finalWs = ws
  if (nodes.length) {
    const extraDelLogs: { log: Signed[]; state: LogState; source: string }[] = []
    const seenPolled = new Set<string>(ws.logs.keys())
    for (const scope of discoverScopes(ws.records, ws.rootRef)) {
      const sw = await followScope({
        pin: ws.pin,
        records: ws.records,
        heads: ws.heads,
        logs: ws.logs,
        project: scope.project,
        branch: scope.branch,
        follow: ws.follow,
      })
      if (sw.status !== 'valid') continue
      const open = sw.segments.find((s) => s.closedBy === null)
      if (!open) continue
      for (const owner of [...open.delegate.owners, ...(open.rotation?.allowedOwners ?? [])]) {
        if (seenPolled.has(owner)) continue
        seenPolled.add(owner)
        for (const node of nodes) {
          const fetched = await tryNodeLog(env, node, owner)
          if (fetched) extraDelLogs.push(fetched)
        }
      }
    }
    if (extraDelLogs.length) {
      finalWs = await loadScopeWorkspace(env, root, {
        workspaceDir,
        identity,
        channel,
        extraLogs: [...nodeExtraLogs, ...extraDelLogs],
        extraRecords: nodeExtraRecords,
      })
    }
  }

  const finalHeldIds = new Set<string>(finalWs.recordsById.keys())
  const inArg = args.text('in')
  let headBytes: Uint8Array
  let headRecord: ScopeHead
  let existingSigs: HeadFile['signatures'] = []
  const omitted: { project: string; branch: string; reason: string }[] = []

  if (inArg !== undefined) {
    const incoming = parseSingleHeadFile(readText(resolve(env.cwd, inArg), 256 * 1024, 'head file'), inArg)
    headBytes = incoming.bytes
    headRecord = decodeHead(incoming)
    existingSigs = incoming.signatures
    if (
      headRecord.root.project !== finalWs.rootRef.project ||
      headRecord.root.branch !== finalWs.rootRef.branch ||
      headRecord.root.chain !== finalWs.rootRef.chain
    ) {
      throw new Failure('The head file is for another root.')
    }
    if (!headRecord.signers.includes(me)) {
      throw new Failure('The head file does not list you in signers.')
    }
  } else {
    const discovered = discoverScopes(finalWs.records, finalWs.rootRef)
    const included: HeadScope[] = []

    for (const scope of discovered) {
      const sw = await followScope({
        pin: finalWs.pin,
        records: finalWs.records,
        heads: finalWs.heads,
        logs: finalWs.logs,
        project: scope.project,
        branch: scope.branch,
        follow: finalWs.follow,
      })
      if (sw.status !== 'valid') {
        const msg = `Omitting ${scope.project} ${scope.branch}: ${plain(sw.reason, 400)}`
        omitted.push({ project: scope.project, branch: scope.branch, reason: sw.reason })
        env.io.err(msg)
        continue
      }
      if (sw.ended !== null || sw.chain.length === 0) {
        continue
      }
      const tip = sw.chain.at(-1)!

      // Scope alarm: root owners anchored a next scope record at threshold that this computer lacks -> omit ONLY this scope!
      const scopeNextSlot = await nextScopeRecordSlot(
        finalWs.rootRef,
        topRoot.version,
        scope.project,
        scope.branch,
        tip,
      )
      const scopeAlarm = unheldAlarmId(
        topRoot.policy.owners,
        topRoot.policy.threshold,
        finalWs.logs,
        scopeNextSlot,
        finalHeldIds,
        topRoot.policy.forbidGuardians !== false,
      )
      if (scopeAlarm !== undefined) {
        const why = `Root owners approved scope record ${scopeAlarm}, which this computer does not hold.`
        omitted.push({ project: scope.project, branch: scope.branch, reason: why })
        env.io.err(`Omitting ${plain(scope.project)} ${plain(scope.branch)}: ${why}`)
        continue
      }

      // Delegate alarm and raw delegate top (for open segments).
      const open = sw.segments.find((seg) => seg.closedBy === null)
      let delegateTop: string | null = null
      if (open !== undefined) {
        const delWalk = await followPolicy({
          first: open.delegate,
          records: finalWs.records,
          logs: finalWs.logs,
          project: scope.project,
          branch: scope.branch,
          follow: finalWs.follow,
        })
        if (delWalk.status !== 'valid') {
          const why = `Delegate walk is not valid: ${plain(delWalk.reason, 400)}`
          omitted.push({ project: scope.project, branch: scope.branch, reason: why })
          env.io.err(`Omitting ${plain(scope.project)} ${plain(scope.branch)}: ${why}`)
          continue
        }
        const topDel = delWalk.steps.at(-1)!
        delegateTop = topDel.rotation
        const nextDelSlot = await nextRotationSlot(scope.project, scope.branch, open.delegate.id, topDel)
        const delAlarm = unheldAlarmId(
          topDel.policy.owners,
          topDel.policy.threshold,
          finalWs.logs,
          nextDelSlot,
          finalHeldIds,
          topDel.policy.forbidGuardians !== false,
        )
        if (delAlarm !== undefined) {
          const why = `Delegate owners approved change ${delAlarm}, which this computer does not hold.`
          omitted.push({ project: scope.project, branch: scope.branch, reason: why })
          env.io.err(`Omitting ${plain(scope.project)} ${plain(scope.branch)}: ${why}`)
          continue
        }
      }

      included.push({
        project: scope.project,
        branch: scope.branch,
        tip,
        delegateTop,
      })
    }

    if (!included.length) {
      throw new Failure('No scope is ready to include in a head.')
    }

    const sortedScopes = included.toSorted(
      (a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch),
    )
    const signers = headSigners.threshold > 1 ? [...headSigners.owners].toSorted(compareUtf8) : [me]

    headRecord = {
      v: 1,
      kind: 'scope-head',
      root: finalWs.rootRef,
      rootTop: topRoot.rotation,
      scopes: sortedScopes,
      expires: addDaysTime(env.now(), days),
      signers,
    }
    headBytes = encodeHead(headRecord)
  }

  const headId = await recordId('stmt1', headBytes)
  if (args.flag('dry-run')) {
    report(
      env.io,
      args.flag('json'),
      {
        id: headId,
        root: headRecord.root,
        rootTop: headRecord.rootTop,
        scopes: headRecord.scopes,
        expires: headRecord.expires,
        signers: headRecord.signers,
        omitted,
        dryRun: true,
      },
      [
        `Head ${headId} (${headRecord.scopes.length} scope(s), expires ${headRecord.expires})`,
        'This was a dry run. Nothing was signed or sent.',
      ],
    )
    return EXIT.ok
  }

  const mine = await signHeadBytes(env, identity, headBytes, args.text('key'))
  const mergedSigs = [...existingSigs.filter((s) => s.person !== me), ...mine.signatures]
  const signedFile: HeadFile = { bytes: headBytes, signatures: mergedSigs }
  decodeHead(signedFile)

  const outArg = args.text('out')
  if (outArg !== undefined) {
    writeWhole(resolve(env.cwd, outArg), jsonText(serializeHeadFile(signedFile)), 0o644)
  }

  // Persist into local heads.json in keepHeads order when threshold is met.
  const holder = await holderOf(
    { pin: finalWs.pin, records: finalWs.records, logs: finalWs.logs, follow: finalWs.follow },
    headRecord.scopes.map((s) => ({ project: s.project, branch: s.branch })),
  )
  const kept = await holdHeads([...finalWs.heads, signedFile], holder, finalWs.logs, env.now())
  if (kept.length) {
    writeScopeHeads(env.home, finalWs.rootRef.project, finalWs.rootRef.branch, kept)
  }

  // Build supporting records & logs for POST /api/v1/scope/heads (expanding on 422 D-HEAD-NEED up to 3 tries).
  const baseRecordIds = new Set<string>()
  const baseLogPersons = new Set<string>()
  for (const step of rootWalk.steps) {
    if (step.rotation) baseRecordIds.add(step.rotation)
    for (const owner of step.policy.owners) baseLogPersons.add(owner)
    for (const signer of step.policy.headSigners?.owners ?? []) baseLogPersons.add(signer)
  }
  for (const scope of headRecord.scopes) {
    const sw = await followScope({
      pin: finalWs.pin,
      records: finalWs.records,
      heads: finalWs.heads,
      logs: finalWs.logs,
      project: scope.project,
      branch: scope.branch,
      follow: finalWs.follow,
    })
    if (sw.status === 'valid') {
      for (const id of sw.chain) baseRecordIds.add(id)
      const open = sw.segments.find((s) => s.closedBy === null)
      if (open) {
        for (const owner of open.delegate.owners) baseLogPersons.add(owner)
        for (const owner of open.rotation?.allowedOwners ?? []) baseLogPersons.add(owner)
        const delWalk = await followPolicy({
          first: open.delegate,
          records: finalWs.records,
          logs: finalWs.logs,
          project: scope.project,
          branch: scope.branch,
          follow: finalWs.follow,
        })
        if (delWalk.status === 'valid') {
          for (const step of delWalk.steps) {
            if (step.rotation) baseRecordIds.add(step.rotation)
            for (const owner of step.policy.owners) baseLogPersons.add(owner)
          }
        } else if (scope.delegateTop) {
          baseRecordIds.add(scope.delegateTop)
        }
      }
    }
  }
  // Include any remaining records in finalWs up to cap on expansion.
  const expandNeeds = (needs: readonly ScopeNeed[], recIds: Set<string>, persons: Set<string>): boolean => {
    let added = false
    for (const need of needs) {
      if (need.kind === 'record' && finalWs.recordsById.has(need.id) && !recIds.has(need.id)) {
        recIds.add(need.id)
        added = true
      } else if (need.kind === 'keylog' && finalWs.signed.has(need.person) && !persons.has(need.person)) {
        persons.add(need.person)
        added = true
      } else if (need.kind === 'grant' || need.kind === 'change') {
        for (const id of finalWs.recordsById.keys()) {
          if (!recIds.has(id) && recIds.size < SCOPE_LIMITS.postRecords) {
            recIds.add(id)
            added = true
          }
        }
        for (const person of finalWs.signed.keys()) {
          if (!persons.has(person) && persons.size < MAX_TRUST_LOGS) {
            persons.add(person)
            added = true
          }
        }
      }
    }
    return added
  }

  const posted: { node: string; status: 'stored' | 'need'; tries: number; reason?: string }[] = []
  for (const node of nodes) {
    const client = nodeClient(env.fetch, node)
    const recIds = new Set(baseRecordIds)
    const persons = new Set(baseLogPersons)
    let result: Awaited<ReturnType<typeof client.postScopeHead>> = { status: 'stored' }
    let tries = 0
    for (tries = 1; tries <= MAX_POST_TRIES; tries++) {
      const recordsPayload = [...recIds]
        .toSorted(compareUtf8)
        .slice(0, SCOPE_LIMITS.postRecords)
        .flatMap((id) => {
          const raw = finalWs.recordsById.get(id)
          return raw ? [toBase64(raw)] : []
        })
      const logsPayload = [...persons]
        .toSorted(compareUtf8)
        .slice(0, MAX_TRUST_LOGS)
        .flatMap((person) => {
          const entries = finalWs.signed.get(person)
          return entries ? [logToJson(entries)] : []
        })
      result = await client.postScopeHead({
        head: serializeHeadFile(signedFile),
        records: recordsPayload,
        logs: logsPayload,
      })
      if (result.status === 'stored') break
      if (tries < MAX_POST_TRIES) {
        expandNeeds(result.need, recIds, persons)
      }
    }
    if (result.status === 'stored') {
      posted.push({ node, status: 'stored', tries })
    } else {
      throw new Failure(
        `The node ${node} still needs more records or key logs for head ${headId} after ${MAX_POST_TRIES} tries: ${result.reason}`,
      )
    }
  }

  report(
    env.io,
    args.flag('json'),
    {
      id: headId,
      root: headRecord.root,
      rootTop: headRecord.rootTop,
      scopes: headRecord.scopes,
      expires: headRecord.expires,
      signatures: signedFile.signatures.length,
      omitted,
      posted,
      ...(outArg ? { file: resolve(env.cwd, outArg) } : {}),
    },
    [
      `Signed head ${headId}`,
      `Scopes  ${headRecord.scopes.length} (${headRecord.scopes.map((s) => `${plain(s.project)} ${plain(s.branch)}`).join(', ')})`,
      `Expires ${headRecord.expires}`,
      ...(omitted.length ? [`Omitted ${omitted.length} scope(s) due to alarms or walk problems.`] : []),
      ...posted.map((p) => `Sent to ${p.node} (${p.tries === 1 ? '1 try' : `${p.tries} tries`})`),
    ],
  )
  return EXIT.ok
}
