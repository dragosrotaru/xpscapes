import { resolve } from 'node:path'
import {
  MAX_LOG_ENTRIES,
  MAX_TRUST_CHANGES,
  anchorItems,
  anchoredAt,
  approvedBy,
  checkRotation,
  encodeEntry,
  followScope,
  policyStep,
  recordId,
  scopeSlot,
  slotOf,
  type Anchor,
  type LogState,
  type OwnerPolicy,
  type PolicyResolve,
  type PolicyRotation,
  type ScopeGrant,
  type ScopeRevoke,
  type Step,
} from '../../deps.ts'
import { anchorEntry, guardianNotice } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { saveKeyLog } from '../identity/_repo/home.ts'
import { logFromJson, logToJson } from '../identity/_schemas/keylog.ts'
import { readRecoveryArgs } from '../identity/_services/key-args.ts'
import { send, signEntry, type Sent } from '../identity/rotate.ts'
import { nodeClient } from '../publish/_services/node.ts'
import { policyId } from '../scape/_schemas/project.ts'
import {
  carriedTipIntoVersion,
  isRenewalGrant,
  latestEntryRemovedDevice,
  scopeKey,
  validateCarryItem,
} from '../scope/_domain/carry.ts'
import { SCOPE_REFUSE } from '../scope/_domain/refusals.ts'
import { publishToChannel, resolveChannelPath } from '../scope/_repo/channel.ts'
import { discoverScopes, readScopeRecords, writeScopeFile, writeScopeRecords } from '../scope/_repo/store.ts'
import { loadScopeWorkspace } from '../scope/_services/context.ts'
import { readArgs } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { APPROVED_ALREADY, REFUSE, approveEnd, changeBlock, resolveBlock, type ResolveRole } from './_domain/plan.ts'
import { addAnchored } from './_repo/anchored.ts'
import { writeOwnersFile } from './_repo/history.ts'
import { ownersFileToJson, type OwnersFile } from './_schemas/owners-file.ts'
import {
  contextOf,
  fileOrId,
  hold,
  joinedOwners,
  nodesOf,
  openFolder,
  otherInSlot,
  ownHeadCheck,
  pathOf,
  policyOf,
  readAnyGiven,
  refuse,
  tipCheck,
  walkExit,
  warnForked,
  withGiven,
  withLog,
  type GivenAny,
  type OwnersFolder,
} from './_services/folder.ts'

export const APPROVE_USAGE = `xpscapes owners approve <file>... --with <recovery key> [--recovery <public key file>]...
                        [--root <file>] [--channel <path>] [--node <address>]... [--offline] [--dry-run] [--json]

You are an owner of the policy before a change of owners (or a root owner approving scope grants and revokes).
Approve up to 64 records in ONE new entry of your key log signed by your recovery key. Your devices do not
change. The command writes the entry, writes your key log into each file, pushes to the root-acts channel
when configured, and sends your key log and scope records to your nodes.

  --with <file>          The recovery key that the last entry of your key log named. It signs the entry.
  --recovery <file>      The PUBLIC key of a new recovery key for the entry after this one. Without it, the
                         entry names the same recovery key again. You can give more than one.
  --root <file>          Path to root.json when approving records on a root place.
  --channel <path>       Path to the root-acts Git repository to commit and push approved records to.
  --node <address>       A node to compare and send your key log and scope records to.
  --offline              Ask no node, push to no channel, and send to no node.
  --dry-run              Show what you approve. Sign nothing and write nothing.

Your first approval at a position counts, and only that one.`

const SHORT = /^\d+ of \d+ owners of the policy before approved the change in their key logs\./
const FULL_AT = MAX_LOG_ENTRIES - 2
const MAX_BATCH = 64

type AnyRecord = PolicyRotation | PolicyResolve | ScopeGrant | ScopeRevoke
type Item = { g: GivenAny; record: AnyRecord; slot: string }

async function withEntry(state: LogState, entry: Awaited<ReturnType<typeof anchorEntry>>): Promise<LogState> {
  const id = await recordId('keylog1', encodeEntry(entry))
  return { person: state.person, head: id, entries: [...state.entries, { id, entry }] }
}

function anchorsOf(
  logs: ReadonlyMap<string, LogState>,
  policy: { owners: readonly string[] },
  id: string,
  slot: string,
) {
  const yes: string[] = []
  const no: string[] = []
  for (const owner of policy.owners) {
    const log = logs.get(owner)
    const found = log && anchorItems(log).some((item) => item.id === id && item.slot === slot)
    ;(found ? yes : no).push(owner)
  }
  return { yes, no }
}

function resolveRole(folder: OwnersFolder, top: Step, r: PolicyResolve, me: string): ResolveRole | undefined {
  if (top.policy.owners.includes(me)) return { as: 'before' }
  if (r.keep !== null && folder.changes.get(r.keep)?.next.owners.includes(me)) return { as: 'kept', id: r.keep }
  const others =
    r.keep === null
      ? []
      : [...folder.changes]
          .filter(([cid, c]) => cid !== r.keep && c.version === r.version && c.previousPolicy === r.previousPolicy)
          .map(([cid]) => cid)
  for (const cid of [...new Set([...r.drop, ...others])].toSorted())
    if (folder.changes.get(cid)?.next.owners.includes(me)) return { as: 'dropped', id: cid }
  return undefined
}

async function notCounted(
  folder: OwnersFolder,
  top: Step,
  change: PolicyRotation,
  id: string,
  mine: LogState,
  logs: ReadonlyMap<string, LogState>,
) {
  const other = await otherInSlot(mine, id, change)
  if (!other) return new Failure('Your approval of this change would not count.')
  const after = logs.get(mine.person)!
  for (const item of anchorItems(after)) {
    if (item.at <= other.at) continue
    const r = folder.resolves.get(item.id)
    if (!r || r.version !== change.version || r.previousPolicy !== top.policy.id || !r.drop.includes(other.id)) continue
    const slot = await slotOf(r)
    if (item.slot !== slot) continue
    const groups: { label: string; policy: { owners: readonly string[]; threshold: number } | undefined }[] = [
      { label: 'before', policy: top.policy },
      ...(r.keep === null ? [] : [{ label: r.keep, policy: folder.changes.get(r.keep)?.next }]),
      ...r.drop.map((did) => ({ label: did, policy: folder.changes.get(did)?.next })),
    ]
    for (const { label, policy } of groups) {
      if (!policy)
        return new Failure(
          REFUSE.resolveShort(item.id, other.id, 0, top.policy.threshold, `the owners of change ${label}`).text,
        )
      const { yes, no } = anchorsOf(logs, policy, item.id, slot)
      if (yes.length < policy.threshold)
        return new Failure(
          REFUSE.resolveShort(item.id, other.id, yes.length, policy.threshold, no.map(folder.name).join(', ')).text,
        )
    }
  }
  const r = REFUSE.approvedOther(change.version, other.id, fileOrId(folder, other.id))
  return new Failure(r.text, r.exit)
}

function scopeRecordLines(record: ScopeGrant | ScopeRevoke, id: string): string[] {
  if (record.kind === 'scope-grant') {
    const cutText =
      record.validThrough === null ? 'none' : `release ${record.validThrough.sequence} (${record.validThrough.id})`
    const boundsText =
      record.rotation === null
        ? 'none (delegate cannot rotate)'
        : `min threshold ${record.rotation.minThreshold}, ${record.rotation.allowedOwners.length} allowed owner(s)`
    return [
      `Scope grant ${id}`,
      `  Scope      ${plain(record.project)} ${plain(record.branch)} (root version ${record.rootVersion})`,
      `  Previous   ${record.previous ?? 'none'}`,
      `  Delegate   ${policyId(record.delegate)} (${record.delegate.threshold} of ${record.delegate.owners.length} owners)`,
      `  Bounds     ${boundsText}`,
      `  Cut        ${cutText}`,
      `  Expires    ${record.expires}`,
    ]
  }
  const cutText =
    record.validThrough === null
      ? 'none (keep no release of the ended grant)'
      : `release ${record.validThrough.sequence} (${record.validThrough.id})`
  return [
    `Scope revoke ${id}`,
    `  Scope      ${plain(record.project)} ${plain(record.branch)} (root version ${record.rootVersion})`,
    `  Previous   ${record.previous}`,
    `  Cut        ${cutText}`,
  ]
}

export const approve: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    APPROVE_USAGE,
    {
      with: { type: 'string' },
      recovery: { type: 'string', multiple: true },
      root: { type: 'string' },
      channel: { type: 'string' },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    { min: 1, max: 1024 },
  )
  if (!args) return EXIT.ok
  if (args.positionals.length > MAX_BATCH) throw new Failure(SCOPE_REFUSE.tooManyInEntry())

  const withPath = args.text('with')
  if (!withPath) throw wrongUse('Give the recovery key that signs the entry with --with <file>.\n\n' + APPROVE_USAGE)
  const explicitRoot = args.text('root')
  const opened = await openFolder(env, true, undefined, explicitRoot)
  const identity = opened.identity!
  const me = identity.config.person
  const nodes = nodesOf(identity, args)

  // Read each named owners file or scope record file; deduplicate by record ID.
  const given: GivenAny[] = []
  for (const arg of args.positionals) {
    const g = await readAnyGiven(env, opened, arg)
    if (!given.some((item) => item.id === g.id)) given.push(g)
  }
  if (given.length > MAX_BATCH) throw new Failure(SCOPE_REFUSE.tooManyInEntry())

  const folder = await withGiven(env, opened, given, explicitRoot)
  warnForked(env, folder)
  hold(folder, given)

  const records: Item[] = await Promise.all(
    given.map(async (g) => {
      const record = g.decoded.record
      const slot =
        record.kind === 'scope-grant' || record.kind === 'scope-revoke' ? await scopeSlot(record) : await slotOf(record)
      return { g, record, slot }
    }),
  )

  const hasScopeRecords = records.some(({ record }) => record.kind === 'scope-grant' || record.kind === 'scope-revoke')
  const isRootPlace = folder.rootBootstrap !== undefined || hasScopeRecords

  // Crash repair: each record is anchored already. No touch; the files get the log again.
  const fresh = records.filter(({ g }) => anchoredAt(identity.state, g.id) < 0)
  const writeFiles = async (log: typeof identity.log): Promise<{ names: string[]; payloads: OwnersFile[] }> => {
    const names: string[] = []
    const payloads: OwnersFile[] = []
    for (const { g, record } of records) {
      const payload: OwnersFile = { record: g.bytes, logs: await withLog(g.logs, me, log) }
      payloads.push(payload)
      if (record.kind === 'scope-grant' || record.kind === 'scope-revoke') {
        names.push(await writeScopeFile(folder.root!, payload, false))
      } else {
        names.push(await writeOwnersFile(folder.root!, payload, false))
      }
    }
    return { names, payloads }
  }
  const remember = () => {
    const droppable = records.flatMap(({ g, record }) =>
      record.kind === 'policy-rotate' || record.kind === 'policy-resolve'
        ? [
            {
              kind: (record.kind === 'policy-rotate' ? 'change' : 'resolve') as 'change' | 'resolve',
              version: record.version,
              id: g.id,
            },
          ]
        : [],
    )
    if (droppable.length) addAnchored(env.home, folder.project, folder.branch, droppable)
  }

  if (!fresh.length) {
    if (args.flag('dry-run')) {
      report(env.io, args.flag('json'), { approved: true, signatures: 0, dryRun: true }, [
        APPROVED_ALREADY,
        'This was a dry run. Nothing was written.',
      ])
      return EXIT.ok
    }
    const { names } = await writeFiles(identity.log)
    remember()
    report(env.io, args.flag('json'), { approved: true, signatures: 0, files: names.map((n) => `releases/${n}`) }, [
      APPROVED_ALREADY,
      ...names.map((n) => `Wrote releases/${n}`),
    ])
    return EXIT.ok
  }

  const walk = folder.trust.walk
  if (walk.status === 'cannot-verify' || walk.status === 'invalid')
    throw new Failure(plain(walk.reason, 4000), walkExit(walk.status))
  const path = await pathOf(folder)
  if (!path) throw new Failure('The walk of the owners has no answer. Run xpscapes owners status.')
  const top = path.steps.at(-1)!

  // Validate position and role for every fresh record.
  const roles = new Map<string, ResolveRole>()
  for (const { g, record, slot } of fresh) {
    if (record.kind === 'policy-rotate') {
      const other = await otherInSlot(identity.state, g.id, record)
      const inForce = other && path.steps.find((step) => step.rotation === other.id)
      if (inForce) refuse(REFUSE.inForce(other.id, inForce.version))
      const after =
        record.version === top.version + 1 &&
        record.previousPolicy === top.policy.id &&
        record.previousRotation === top.rotation
      if (!after) refuse(REFUSE.notAfterTop())
      if (!top.policy.owners.includes(me)) refuse(REFUSE.notBeforeOwner())
    } else if (record.kind === 'policy-resolve') {
      const after = record.version === top.version + 1 && record.previousPolicy === top.policy.id
      if (!after) refuse(REFUSE.notAfterTop())
      const role = resolveRole(folder, top, record, me)
      if (!role) refuse(REFUSE.notResolveOwner())
      roles.set(g.id, role)
    } else {
      // scope-grant or scope-revoke
      if (!top.policy.owners.includes(me)) refuse(REFUSE.notBeforeOwner())
      if (record.rootVersion !== top.version) refuse(REFUSE.notAfterTop())
      const existingInSlot = anchorItems(identity.state).find((item) => item.slot === slot && item.id !== g.id)
      if (existingInSlot) throw new Failure(SCOPE_REFUSE.duplicateSlot())
    }
  }

  if (identity.state.entries.length >= FULL_AT) refuse(REFUSE.logFull(identity.state.entries.length))
  const others = top.policy.owners.some((owner) => owner !== me)
  await ownHeadCheck(env, folder, identity.state, nodes, others)

  // Duplicate slots inside one batch.
  const rotationSlots = new Map<string, number>()
  const scopeSlots = new Map<string, number>()
  for (const { record, slot } of fresh) {
    if (record.kind === 'policy-rotate') rotationSlots.set(slot, (rotationSlots.get(slot) ?? 0) + 1)
    if (record.kind === 'scope-grant' || record.kind === 'scope-revoke')
      scopeSlots.set(slot, (scopeSlots.get(slot) ?? 0) + 1)
  }
  for (const { record, slot } of fresh) {
    if (record.kind === 'policy-rotate' && rotationSlots.get(slot)! > 1) refuse(REFUSE.twoInBatch(record.version))
    if ((record.kind === 'scope-grant' || record.kind === 'scope-revoke') && scopeSlots.get(slot)! > 1) {
      throw new Failure(SCOPE_REFUSE.duplicateSlot())
    }
  }

  // Root-specific checks: headSigners, carryDelegations validation, and renewal-after-device-removal guard.
  const scopeWs = folder.rootBootstrap
    ? await loadScopeWorkspace(env, folder.rootBootstrap, {
        ...(folder.root ? { workspaceDir: folder.root } : {}),
        identity,
        extraRecords: fresh.map(({ g }) => g.bytes),
      })
    : undefined

  for (const { record } of fresh) {
    if (
      record.kind === 'policy-rotate' &&
      (folder.rootBootstrap !== undefined || top.policy.headSigners !== undefined)
    ) {
      if (!record.next.headSigners) throw new Failure(SCOPE_REFUSE.missingHeadSigners())
      if (scopeWs) {
        const carriedKeys = new Set(record.carryDelegations.map((c) => scopeKey(c.project, c.branch)))
        for (const item of record.carryDelegations) {
          const sw = await followScope({
            pin: scopeWs.pin,
            records: scopeWs.records,
            heads: scopeWs.heads,
            logs: scopeWs.logs,
            project: item.project,
            branch: item.branch,
            follow: scopeWs.follow,
          })
          if (sw.status !== 'valid') {
            throw new Failure(
              `Cannot check carried scope ${plain(item.project)} ${plain(item.branch)}: ${plain(sw.reason, 400)}`,
              sw.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
            )
          }
          const priorTip = await carriedTipIntoVersion(path.steps, scopeWs.records, item.project, item.branch)
          const problem = await validateCarryItem({
            item,
            walk: sw,
            topVersion: top.version,
            priorTip,
          })
          if (problem !== null) throw new Failure(problem)
        }
        // Warn clearly if any live scope is omitted (ended by this root rotation).
        for (const scope of discoverScopes(scopeWs.records, scopeWs.rootRef)) {
          if (carriedKeys.has(scopeKey(scope.project, scope.branch))) continue
          const sw = await followScope({
            pin: scopeWs.pin,
            records: scopeWs.records,
            heads: scopeWs.heads,
            logs: scopeWs.logs,
            project: scope.project,
            branch: scope.branch,
            follow: scopeWs.follow,
          })
          if (sw.status === 'valid' && sw.ended === null && sw.segments.some((s) => s.closedBy === null)) {
            env.io.err(
              `Warning: this root change does not carry ${plain(scope.project)} ${plain(scope.branch)} (its grant will end).`,
            )
          }
        }
      }
    }
    if (record.kind === 'scope-grant' && scopeWs) {
      const sw = await followScope({
        pin: scopeWs.pin,
        records: scopeWs.records,
        heads: scopeWs.heads,
        logs: scopeWs.logs,
        project: record.project,
        branch: record.branch,
        follow: scopeWs.follow,
      })
      if (sw.status === 'valid') {
        const open = sw.segments.find((s) => s.closedBy === null)
        if (isRenewalGrant(open, record, policyId(record.delegate))) {
          for (const owner of new Set([...(open?.delegate.owners ?? []), ...record.delegate.owners])) {
            const ownerLog = scopeWs.logs.get(owner)
            if (ownerLog && latestEntryRemovedDevice(ownerLog)) {
              throw new Failure(SCOPE_REFUSE.renewalAfterDeviceRemoval())
            }
          }
        }
      }
    }
  }

  // Check joins and validity of policy-rotate records.
  const context = contextOf(folder, top)
  for (const { g, record } of fresh) {
    if (record.kind !== 'policy-rotate') continue
    for (const owner of record.next.owners.filter((p) => !top.policy.owners.includes(p)))
      if (!record.joins.some((item) => item.person === owner)) refuse(REFUSE.notJoined(folder.name(owner)))
    const check = await checkRotation(g.bytes, context)
    if (check.status === 'invalid') {
      const owner = /^The new owner (keylog1:[0-9a-f]{64}) did not sign/.exec(check.reason)?.[1]
      if (owner) refuse(REFUSE.notJoined(folder.name(owner)))
      throw new Failure(plain(check.reason, 2000))
    }
    if (check.status === 'cannot-verify' && !SHORT.test(check.reason))
      throw new Failure(plain(check.reason, 2000), EXIT.unknown)
  }

  // Build the single key log entry anchoring all fresh records.
  const key = readKeyFile(resolve(env.cwd, withPath))
  const recovery = args.texts('recovery').length ? readRecoveryArgs(args, env.cwd, APPROVE_USAGE) : undefined
  const ever = new Set(identity.state.entries.flatMap((item) => item.entry.devices))
  if (ever.has(key.line) || recovery?.keys.some((one) => ever.has(one.line)))
    throw new Failure(
      'A recovery key cannot be a device key, also not a device key that you remove or removed. A thief of the ' +
        'device could then change your key log. Use a separate key and keep it in a safe place.',
    )
  const anchors: Anchor[] = fresh.map(({ g, slot }) => ({ id: g.id, slot }))
  const head = identity.state.entries.at(-1)!
  const entry = await anchorEntry(
    head,
    key.line,
    anchors,
    recovery?.keys.map((one) => one.line),
  )
  const bytes = encodeEntry(entry)
  try {
    logFromJson(logToJson([...identity.log, { bytes, signatures: ['-'] }]))
  } catch (error) {
    throw new Failure(`Your key log cannot take one more entry: ${reason(error)} Nothing was signed.`)
  }

  // Simulate approval for policy-rotate records (first-item-per-slot rule).
  const simulated = new Map(folder.trust.logs)
  simulated.set(me, await withEntry(identity.state, entry))
  for (const { g, record } of fresh) {
    if (record.kind !== 'policy-rotate') continue
    const counted = await approvedBy(g.bytes, contextOf(folder, top, simulated))
    if (!counted.includes(me)) throw await notCounted(folder, top, record, g.id, identity.state, simulated)
  }

  // Tip check for policy-rotate records.
  const cuts = new Map<string, { id: string; sequence: number } | null>()
  for (const { record } of fresh)
    if (record.kind === 'policy-rotate')
      cuts.set(
        String(record.effectiveAfter),
        record.effectiveAfter === null ? null : { id: record.effectiveAfter, sequence: record.from - 1 },
      )
  for (const after of cuts.values()) await tipCheck(env, folder, after, top, nodes, args.flag('offline'))

  // Print every record clearly before the recovery key signs.
  for (const { g, record } of fresh) {
    if (record.kind === 'policy-rotate') {
      const step = policyStep(top.policy, record.next)
      const approvers = await approvedBy(g.bytes, context)
      const joinState = await joinedOwners(g.bytes, context)
      const view = {
        project: folder.project,
        branch: folder.branch,
        version: record.version,
        cut: { effectiveAfter: record.effectiveAfter, from: record.from },
        before: top.policy,
        after: record.next,
        joined: (person: string) => joinState.get(person) ?? 'The person did not join the change.',
        approvers,
        approving: me,
        warnings: step.status === 'valid' ? step.warnings : [],
      }
      for (const line of changeBlock(view, folder.name)) env.io.err(line)
    } else if (record.kind === 'policy-resolve') {
      const approvers = await approvedBy(g.bytes, context)
      for (const line of resolveBlock({
        project: folder.project,
        branch: folder.branch,
        version: record.version,
        keep: record.keep,
        drop: record.drop,
        count: approvers.length,
        threshold: top.policy.threshold,
        role: roles.get(g.id)!,
      }))
        env.io.err(line)
    } else {
      for (const line of scopeRecordLines(record, g.id)) env.io.err(line)
    }
  }
  if (entry.guardians) env.io.err(guardianNotice(entry.guardians))
  env.io.err(approveEnd(recovery !== undefined))

  const value = { person: me, approves: anchors.map((item) => item.id), entry: entry.seq }
  if (args.flag('dry-run')) {
    report(env.io, args.flag('json'), { ...value, dryRun: true }, [
      'This was a dry run. Nothing was signed and nothing was written.',
    ])
    return EXIT.ok
  }

  env.io.err(`The recovery key ${key.path} now signs the entry.`)
  const signed = await signEntry(env, identity, key, bytes, [])
  saveKeyLog(env.home, signed.log)
  remember()
  const { names, payloads } = await writeFiles(signed.log)

  // Keep private records.json updated for root/scope places so local commands see approved records immediately.
  if (isRootPlace) {
    const existing = readScopeRecords(env.home, folder.project, folder.branch)
    const byId = new Map<string, Uint8Array>()
    for (const raw of existing) byId.set(await recordId('stmt1', raw), raw)
    for (const { g } of records) byId.set(g.id, g.bytes)
    if (byId.size <= MAX_TRUST_CHANGES) {
      writeScopeRecords(env.home, folder.project, folder.branch, [...byId.values()])
    }
  }

  // Publish to root-acts Git channel if configured and not offline.
  let channelPublished: { path: string; committed: boolean; pushed: boolean } | undefined
  if (!args.flag('offline') && isRootPlace) {
    const channelPath = resolveChannelPath(env, args.text('channel'))
    if (channelPath !== undefined) {
      const res = await publishToChannel(env, channelPath, {
        ...(folder.rootBootstrap ? { root: folder.rootBootstrap.bootstrap } : {}),
        records: payloads,
        ownerLog: { person: me, log: signed.log },
      })
      channelPublished = { path: channelPath, ...res }
    }
  }

  const sent: Sent[] = args.flag('offline') ? [] : await send(env, { ...identity, ...signed }, nodes)
  const scopeSent: { node: string; status: 'stored' | 'failed'; error?: string }[] = []
  if (!args.flag('offline') && isRootPlace && nodes.length) {
    for (const node of nodes) {
      const client = nodeClient(env.fetch, node)
      try {
        for (const payload of payloads) await client.postScope(ownersFileToJson(payload))
        scopeSent.push({ node, status: 'stored' })
      } catch (error) {
        const msg = plain(reason(error), 400)
        scopeSent.push({ node, status: 'failed', error: msg })
        env.io.err(`Warning: could not send scope record to ${node}: ${msg}`)
      }
    }
  }

  if (args.flag('offline')) env.io.err('No node got the key log. Send it with xpscapes rotate --send.')
  const policies: OwnerPolicy[] = fresh.flatMap(({ record }) =>
    record.kind === 'policy-rotate' ? [policyOf(record)] : [],
  )
  report(
    env.io,
    args.flag('json'),
    {
      ...value,
      head: signed.state.head,
      files: names.map((n) => `releases/${n}`),
      sent,
      ...(scopeSent.length ? { scopeSent } : {}),
      ...(channelPublished ? { channel: channelPublished } : {}),
    },
    [
      `Your key log has ${signed.state.entries.length} entries now. Head ${signed.state.head}`,
      ...names.map((n) => `Wrote releases/${n}`),
      ...(channelPublished
        ? [
            `Published to root-acts channel ${plain(channelPublished.path)}` +
              (channelPublished.pushed ? ' (pushed to origin).' : '.'),
          ]
        : []),
      ...(policies.length ? ['Commit the files, or send them to the other owners. See xpscapes owners status.'] : []),
    ],
  )
  return EXIT.ok
}
