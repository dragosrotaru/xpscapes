import { resolve } from 'node:path'
import {
  MAX_LOG_ENTRIES,
  anchorItems,
  anchoredAt,
  approvedBy,
  checkRotation,
  encodeEntry,
  policyStep,
  recordId,
  slotOf,
  type Anchor,
  type LogState,
  type OwnerPolicy,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from '../../deps.ts'
import { anchorEntry } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import { saveKeyLog } from '../identity/_repo/home.ts'
import { logFromJson, logToJson } from '../identity/_schemas/keylog.ts'
import { readRecoveryArgs } from '../identity/_services/key-args.ts'
import { send, signEntry, type Sent } from '../identity/rotate.ts'
import { readArgs } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { APPROVED_ALREADY, REFUSE, approveEnd, changeBlock, resolveBlock, type ResolveRole } from './_domain/plan.ts'
import { addAnchored } from './_repo/anchored.ts'
import { writeOwnersFile } from './_repo/history.ts'
import {
  contextOf,
  fileOrId,
  hold,
  nodesOf,
  openFolder,
  joinedOwners,
  otherInSlot,
  ownHeadCheck,
  pathOf,
  policyOf,
  readGiven,
  refuse,
  tipCheck,
  walkExit,
  withGiven,
  withLog,
  type Given,
  type OwnersFolder,
  warnForked,
} from './_services/folder.ts'

export const APPROVE_USAGE = `xpscapes owners approve <file>... --with <recovery key> [--recovery <public key file>]...
                        [--node <address>]... [--offline] [--dry-run] [--json]

You are an owner of the policy before a change of owners. Approve the change (or a resolve record): your
recovery key signs ONE new entry of your key log that anchors each record of the files. Your devices do not
change. The command writes the entry, your key log into each file, and sends your key log to your nodes.
An owner of the next policy of a change that a resolve record keeps or drops also approves that resolve record.

  --with <file>          The recovery key that the last entry of your key log named. It signs the entry.
  --recovery <file>      The PUBLIC key of a new recovery key for the entry after this one. Without it, the
                         entry names the same recovery key again. You can give more than one.
  --node <address>       A node to compare and to send your key log to, with the nodes of your identity.
  --offline              Ask no node and send to no node.
  --dry-run              Show what you approve. Sign nothing and write nothing.

Your first approval for a version counts, and only that one. To approve another change for that version,
drop the first one with a resolve record first (xpscapes owners drop).`

/**
 * The reason of check 11 of `checkRotation` (docs/packages/protocol/policy-change.md): each other check of the change
 * passed.
 */
const SHORT = /^\d+ of \d+ owners of the policy before approved the change in their key logs\./

/** One entry with at most 64 anchors; the log keeps two entries to replace a lost device. */
const FULL_AT = MAX_LOG_ENTRIES - 2

type Item = { g: Given; record: PolicyRotation | PolicyResolve; slot: string }

/** A log with one more entry that is not signed: the walk reads anchors, never signatures. */
async function withEntry(state: LogState, entry: Awaited<ReturnType<typeof anchorEntry>>): Promise<LogState> {
  const id = await recordId('keylog1', encodeEntry(entry))
  return { person: state.person, head: id, entries: [...state.entries, { id, entry }] }
}

/**
 * The owners of `policy` whose log anchors the resolve with its slot, and the others. The rule of step 4 of
 * `checkResolve`: an anchor counts with the slot of the record. Work: one look at each anchor of each owner.
 */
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

/**
 * The role in which `me` approves the resolve `r` after the step `top`, or nothing. The groups of step 4 of
 * `checkResolve` and of the exception of rule L2: (a) the owners of the policy before, (b) the owners of the next
 * policy of the kept change, (c) the owners of the next policy of each change that the resolve excludes ('The resolve
 * record `policy-resolve`') and that the folder holds, valid or not. Work: at most 64 held changes of 16 owners.
 */
function resolveRole(folder: OwnersFolder, top: Step, r: PolicyResolve, me: string): ResolveRole | undefined {
  if (top.policy.owners.includes(me)) return { as: 'before' }
  if (r.keep !== null && folder.changes.get(r.keep)?.next.owners.includes(me)) return { as: 'kept', id: r.keep }
  // EXCLUDED (the resolve record): with `keep`, each other held change of its version after its policy, and `drop`.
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

/**
 * Why the approval of this person of `change` would not count (L2), as a refusal of `approve`. `logs` holds the
 * own log with the new entry. A resolve that the person anchored after the first approval, and that drops it,
 * excuses it only when it reaches its threshold in each group that the exception of rule L2 names: the
 * owners of the policy before, of the kept change, and of the next policy of each change that it drops (held or
 * not, valid or not). The refusal names the first group that is short, with the owners who must still approve.
 * Work: the items of the log (at most 128 x 64), and for each resolve at most 18 groups of 16 owners.
 */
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

export const approve: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    APPROVE_USAGE,
    {
      with: { type: 'string' },
      recovery: { type: 'string', multiple: true },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    { min: 1, max: 64 },
  )
  if (!args) return EXIT.ok
  const withPath = args.text('with')
  if (!withPath) throw wrongUse('Give the recovery key that signs the entry with --with <file>.\n\n' + APPROVE_USAGE)
  const opened = await openFolder(env, true)
  const identity = opened.identity!
  const me = identity.config.person
  const nodes = nodesOf(identity, args)

  // The files: Git conflict marks, the form, the project and the branch. Each record once.
  const given: Given[] = []
  for (const arg of args.positionals) {
    const g = await readGiven(env, opened, arg)
    if (!given.some((item) => item.id === g.id)) given.push(g)
  }
  // A file outside releases/ OFFERS its key logs and its record for this run (S10).
  const folder = await withGiven(env, opened, given)
  warnForked(env, folder)
  hold(folder, given)
  const records: Item[] = await Promise.all(
    given.map(async (g) => ({ g, record: g.decoded.record, slot: await slotOf(g.decoded.record) })),
  )

  // Crash repair: each record is anchored already. No touch; the files get the log again.
  const fresh = records.filter(({ g }) => anchoredAt(identity.state, g.id) < 0)
  const writeFiles = async (log: typeof identity.log) => {
    const names: string[] = []
    for (const { g } of records)
      names.push(await writeOwnersFile(folder.root!, { record: g.bytes, logs: await withLog(g.logs, me, log) }, false))
    return names
  }
  const remember = () =>
    addAnchored(
      env.home,
      folder.project,
      folder.branch,
      records.map(({ g, record }) => ({
        kind: record.kind === 'policy-rotate' ? 'change' : 'resolve',
        version: record.version,
        id: g.id,
      })),
    )
  if (!fresh.length) {
    if (args.flag('dry-run')) {
      report(env.io, args.flag('json'), { approved: true, signatures: 0, dryRun: true }, [
        APPROVED_ALREADY,
        'This was a dry run. Nothing was written.',
      ])
      return EXIT.ok
    }
    const names = await writeFiles(identity.log)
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

  // L2: a change of a slot where your first approval is a change in force.
  for (const { g, record } of fresh) {
    if (record.kind !== 'policy-rotate') continue
    const other = await otherInSlot(identity.state, g.id, record)
    const inForce = other && path.steps.find((step) => step.rotation === other.id)
    if (inForce) refuse(REFUSE.inForce(other.id, inForce.version))
  }
  for (const { record } of fresh) {
    const after =
      record.version === top.version + 1 &&
      record.previousPolicy === top.policy.id &&
      (record.kind === 'policy-resolve' || record.previousRotation === top.rotation)
    if (!after) refuse(REFUSE.notAfterTop())
  }
  // A change: only the owners of the top step approve it. A resolve: also the owners that a change that it keeps
  // or drops names (step 4 of `checkResolve` and the exception of rule L2).
  const roles = new Map<string, ResolveRole>()
  for (const { g, record } of fresh) {
    if (record.kind === 'policy-rotate') {
      if (!top.policy.owners.includes(me)) refuse(REFUSE.notBeforeOwner())
      continue
    }
    const role = resolveRole(folder, top, record, me)
    if (!role) refuse(REFUSE.notResolveOwner())
    roles.set(g.id, role)
  }
  if (identity.state.entries.length >= FULL_AT) refuse(REFUSE.logFull(identity.state.entries.length))
  // The OWN-HEAD CHECK comes before each rule that reads the own log: a fork of the log changes what counts.
  const others = top.policy.owners.some((owner) => owner !== me)
  await ownHeadCheck(env, folder, identity.state, nodes, others)
  // Two changes of one slot in one entry: neither counts.
  const slots = new Map<string, number>()
  for (const { record, slot } of fresh) if (record.kind === 'policy-rotate') slots.set(slot, (slots.get(slot) ?? 0) + 1)
  for (const { record, slot } of fresh)
    if (record.kind === 'policy-rotate' && slots.get(slot)! > 1) refuse(REFUSE.twoInBatch(record.version))

  // Each new owner joined with a device of each suite.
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
    // Only the approvals may be missing (check 11). When this reader cannot check a join (checks 8 to 10), the
    // change can be `invalid` for each reader that can, and an approval of it would use the slot of its version.
    if (check.status === 'cannot-verify' && !SHORT.test(check.reason))
      throw new Failure(plain(check.reason, 2000), EXIT.unknown)
  }

  // The recovery key and the new entry. Nothing signs yet.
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

  // L2: the approval of each change must count with the new entry.
  const simulated = new Map(folder.trust.logs)
  simulated.set(me, await withEntry(identity.state, entry))
  for (const { g, record } of fresh) {
    if (record.kind !== 'policy-rotate') continue
    const counted = await approvedBy(g.bytes, contextOf(folder, top, simulated))
    if (!counted.includes(me)) throw await notCounted(folder, top, record, g.id, identity.state, simulated)
  }

  // The TIP CHECK of each change.
  const cuts = new Map<string, { id: string; sequence: number } | null>()
  for (const { record } of fresh)
    if (record.kind === 'policy-rotate')
      cuts.set(
        String(record.effectiveAfter),
        record.effectiveAfter === null ? null : { id: record.effectiveAfter, sequence: record.from - 1 },
      )
  for (const after of cuts.values()) await tipCheck(env, folder, after, top, nodes, args.flag('offline'))

  // The plain words before the key signs.
  for (const { g, record } of fresh) {
    if (record.kind === 'policy-rotate') {
      const step = policyStep(top.policy, record.next)
      const approvers = await approvedBy(g.bytes, context)
      const joinState = await joinedOwners(record, top.policy, folder.trust.logs)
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
    } else {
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
    }
  }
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
  // The approval is made. From here on the command writes what other people read.
  remember()
  const names = await writeFiles(signed.log)
  const sent: Sent[] = args.flag('offline') ? [] : await send(env, { ...identity, ...signed }, nodes)
  if (args.flag('offline')) env.io.err('No node got the key log. Send it with xpscapes rotate --send.')
  const policies: OwnerPolicy[] = fresh.flatMap(({ record }) =>
    record.kind === 'policy-rotate' ? [policyOf(record)] : [],
  )
  report(
    env.io,
    args.flag('json'),
    { ...value, head: signed.state.head, files: names.map((n) => `releases/${n}`), sent },
    [
      `Your key log has ${signed.state.entries.length} entries now. Head ${signed.state.head}`,
      ...names.map((n) => `Wrote releases/${n}`),
      ...(policies.length ? ['Commit the files, or send them to the other owners. See xpscapes owners status.'] : []),
    ],
  )
  return EXIT.ok
}
