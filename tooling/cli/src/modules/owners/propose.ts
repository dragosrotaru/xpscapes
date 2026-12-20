import {
  KEY_TYPES,
  MAX_ROTATION_BYTES,
  approvedBy,
  decodeRotation,
  encodeRotation,
  followScope,
  policyOrder,
  policyProblem,
  policyStep,
  recordId,
  type Carry,
  type HeadSigners,
  type LogState,
  type PolicyRotation,
  type Signed,
} from '../../deps.ts'
import { contactRecord } from '../identity/_repo/contacts.ts'
import {
  carriedTipIntoVersion,
  scopeKey,
  sortCarry,
  validateCarryItem,
  validateProposedCarry,
} from '../scope/_domain/carry.ts'
import { SCOPE_REFUSE } from '../scope/_domain/refusals.ts'
import { discoverScopes } from '../scope/_repo/store.ts'
import { extractPairFlag, loadScopeWorkspace, normalizeListFlags, splitListValues } from '../scope/_services/context.ts'
import { readArgs, wholeNumber } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { PERSON } from '../shared/_domain/shape.ts'
import { report } from '../shared/_services/io.ts'
import { REFUSE, RIVAL_WARNING, changeBlock, fitting, joinSize } from './_domain/plan.ts'
import { writeOwnersFile } from './_repo/history.ts'
import {
  contextOf,
  nodesOf,
  openChanges,
  openFolder,
  pathOf,
  refuse,
  tipCheck,
  walkExit,
  warnForked,
} from './_services/folder.ts'

export const PROPOSE_USAGE = `xpscapes owners propose [--add <ID>]... [--remove <ID>]... [--threshold <n>]
                        [--head-signers <IDs> --head-threshold <n>] [--end <project> <branch>]...
                        [--require-suite <type>]... [--no-required-suites] [--require-source-tree]
                        [--all-must-sign] [--root <file>] [--node <address>]... [--offline] [--dry-run] [--json]

Proposes a change of owners for the branch of this Scape or root folder. It writes the file
releases/owners-v<version>-<12 hex>.json with the change and no approval. Nothing signs. Each new owner then
joins it (xpscapes owners join), and the owners of the policy now approve it (xpscapes owners approve).

  --add <ID>               A new owner: the ID of a person in your contacts. You can give more than one.
  --remove <ID>            An owner who is no longer an owner. You can give more than one.
  --threshold <n>          The number of owners who must sign each release after the change. The default
                           is the threshold now.
  --head-signers <IDs>     On a root place: replace the head signers (keylog1: IDs, repeated or comma-separated).
  --head-threshold <n>     On a root place: how many head signers must sign a scope head.
  --end <project> <branch> On a root place: omit a scope from carryDelegations (ending its grants).
  --require-suite <type>   A key type that each release needs a signature of. Each owner must have a device
                           of that type.
  --no-required-suites     The policy after the change needs no key type.
  --require-source-tree    Each release must name its source tree. A change can never turn this off.
  --all-must-sign          Accept a threshold that equals the number of owners.
  --root <file>            Path to root.json when proposing a change on a root place.
  --node <address>         A node that holds the releases of this branch, with the nodes of your identity.
  --offline                Ask no node for its last release.
  --dry-run                Show the change. Write nothing.

The change starts after the last release that you accepted (xpscapes verify --accept, or publish). That
release must be the newest release of the folder and of each node.`

const KNOWN = KEY_TYPES as readonly string[]

export const propose: Command = async (argv, env) => {
  const { pairs: endedPairs, rest: withoutEnd } = extractPairFlag(argv, '--end')
  const normalized = normalizeListFlags(withoutEnd, ['--head-signers'])
  const args = readArgs(normalized, env.io, PROPOSE_USAGE, {
    add: { type: 'string', multiple: true },
    remove: { type: 'string', multiple: true },
    threshold: { type: 'string' },
    'head-signers': { type: 'string', multiple: true },
    'head-threshold': { type: 'string' },
    'no-head-signers': { type: 'boolean' },
    'require-suite': { type: 'string', multiple: true },
    'no-required-suites': { type: 'boolean' },
    'require-source-tree': { type: 'boolean' },
    'all-must-sign': { type: 'boolean' },
    root: { type: 'string' },
    node: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  })
  if (!args) return EXIT.ok
  const adds = args.texts('add')
  const removes = args.texts('remove')
  for (const id of [...adds, ...removes])
    if (!PERSON.test(id)) throw wrongUse(`${plain(id)} is not the ID of a person: keylog1: and 64 hex digits.`)
  if (new Set([...adds, ...removes]).size !== adds.length + removes.length)
    throw wrongUse('Name each person once in --add and --remove.')
  const suitesAsked = args.texts('require-suite')
  for (const suite of suitesAsked)
    if (!KNOWN.includes(suite)) throw wrongUse(`${plain(suite)} is not a key type. Use one of: ${KNOWN.join(', ')}.`)
  if (suitesAsked.length && args.flag('no-required-suites'))
    throw wrongUse('Give --require-suite or --no-required-suites, not both.')

  const headSignersRaw = splitListValues(args.texts('head-signers'))
  for (const id of headSignersRaw) {
    if (!PERSON.test(id)) throw wrongUse(`${plain(id)} is not the ID of a person: keylog1: and 64 hex digits.`)
  }

  const folder = await openFolder(env, true, undefined, args.text('root'))
  warnForked(env, folder)
  const identity = folder.identity!
  const me = identity.config.person
  const name = folder.name
  const walk = folder.trust.walk
  if (walk.status !== 'valid') throw new Failure(plain(walk.reason, 4000), walkExit(walk.status))
  const path = await pathOf(folder)
  if (!path || path.conflict) throw new Failure('The walk of the owners has no answer. Run xpscapes owners status.')
  const top = path.steps.at(-1)!
  const nodes = nodesOf(identity, args)
  if (!top.policy.owners.includes(me)) refuse(REFUSE.notOwner())

  // An open change at its threshold must be finished or dropped first. Below the threshold it is a warning.
  const open = await openChanges(folder, top)
  let rival = false
  for (const item of open) {
    const count = (await approvedBy(item.bytes, contextOf(folder, top))).length
    if (count >= top.policy.threshold) refuse(REFUSE.openAtThreshold(top.version + 1, item.file ?? item.id))
    rival = true
  }

  // The next policy.
  for (const id of adds) if (top.policy.owners.includes(id)) throw wrongUse(`${id} is an owner already.`)
  for (const id of removes)
    if (!top.policy.owners.includes(id)) throw wrongUse(`${id} is not an owner of version ${top.version}.`)
  const newLogs: Signed[][] = []
  const heads = new Map<string, LogState>()
  for (const id of adds) {
    const contact = await contactRecord(env.home, id)
    if (!contact) refuse(REFUSE.notContact(id))
    newLogs.push(contact.log)
    heads.set(id, contact.state)
  }
  const owners = policyOrder([...top.policy.owners.filter((owner) => !removes.includes(owner)), ...adds])
  if (!owners.length) throw wrongUse('A policy needs at least one owner. Add a new owner with --add.')
  const allMustSign = args.flag('all-must-sign')
  let threshold = wholeNumber(args.text('threshold'), 'threshold', 1, owners.length)
  if (allMustSign && threshold !== undefined && threshold !== owners.length)
    throw wrongUse(`--all-must-sign gives the threshold ${owners.length}. Leave out --threshold.`)
  threshold ??= allMustSign ? owners.length : top.policy.threshold
  if (threshold > owners.length)
    throw wrongUse(
      `The policy after the change has ${owners.length} owners. Give --threshold from 1 to ${owners.length}.`,
    )
  const suites = args.flag('no-required-suites')
    ? []
    : policyOrder([...new Set([...(top.policy.requiredSuites ?? []), ...suitesAsked])])

  // Head signers on a root place (copied from top step unless explicitly changed).
  // Overlap between owners and headSigners is checked by `policyProblem(next)` below.
  const isRootPlace = folder.rootBootstrap !== undefined || top.policy.headSigners !== undefined
  let nextHeadSigners: HeadSigners | undefined
  if (args.flag('no-head-signers')) {
    if (isRootPlace) throw new Failure(SCOPE_REFUSE.missingHeadSigners())
  } else if (headSignersRaw.length > 0) {
    const headOwners = policyOrder([...new Set(headSignersRaw)])
    for (const signer of headOwners) {
      if (!folder.trust.logs.has(signer) && !heads.has(signer)) {
        const contact = await contactRecord(env.home, signer)
        if (contact) newLogs.push(contact.log)
      }
    }
    const defaultHeadThreshold =
      top.policy.headSigners && top.policy.headSigners.threshold <= headOwners.length
        ? top.policy.headSigners.threshold
        : headOwners.length
    const headThreshold =
      wholeNumber(args.text('head-threshold'), 'head-threshold', 1, headOwners.length) ?? defaultHeadThreshold
    nextHeadSigners = { owners: headOwners, threshold: headThreshold }
  } else if (args.text('head-threshold') !== undefined) {
    if (!top.policy.headSigners) throw wrongUse('--head-threshold requires --head-signers.')
    const headOwners = [...top.policy.headSigners.owners]
    const headThreshold = wholeNumber(args.text('head-threshold'), 'head-threshold', 1, headOwners.length)!
    nextHeadSigners = { owners: headOwners, threshold: headThreshold }
  } else if (top.policy.headSigners) {
    nextHeadSigners = {
      owners: [...top.policy.headSigners.owners],
      threshold: top.policy.headSigners.threshold,
    }
  } else if (isRootPlace) {
    throw new Failure(SCOPE_REFUSE.missingHeadSigners())
  }

  // Carry delegations for root places: auto-fill live chain tips, omitting any --end <p> <b>.
  let carryDelegations: Carry[] = []
  if (folder.rootBootstrap !== undefined) {
    const ws = await loadScopeWorkspace(env, folder.rootBootstrap, {
      ...(folder.root ? { workspaceDir: folder.root } : {}),
      identity,
    })
    const endedSet = new Set(endedPairs.map((item) => scopeKey(item.project, item.branch)))
    const liveScopes: { project: string; branch: string }[] = []
    const builtCarry: Carry[] = []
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
      if (sw.status !== 'valid') {
        throw new Failure(
          `Cannot walk scope ${plain(scope.project)} ${plain(scope.branch)}: ${plain(sw.reason, 400)}`,
          sw.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
        )
      }
      if (sw.ended !== null) {
        // An ended chain is omitted from carryDelegations so a fresh grant can start after this root change.
        continue
      }
      const isLive = sw.segments.some((seg) => seg.closedBy === null)
      const tip = sw.chain.at(-1)
      if (!isLive || tip === undefined) continue
      liveScopes.push(scope)
      if (endedSet.has(scopeKey(scope.project, scope.branch))) continue
      const item: Carry = { project: scope.project, branch: scope.branch, tip }
      const priorTip = await carriedTipIntoVersion(path.steps, ws.records, scope.project, scope.branch)
      const problem = await validateCarryItem({
        item,
        walk: sw,
        topVersion: top.version,
        priorTip,
      })
      if (problem !== null) throw new Failure(problem)
      builtCarry.push(item)
    }
    const missingCarry = validateProposedCarry(liveScopes, builtCarry, endedPairs)
    if (missingCarry !== null) throw new Failure(missingCarry)
    carryDelegations = sortCarry(builtCarry)
  } else if (endedPairs.length > 0) {
    throw wrongUse('--end is only for a root place with root.json.')
  }

  const next: PolicyRotation['next'] = {
    owners,
    threshold,
    version: top.version + 1,
    chain: folder.first.id,
    ...(suites.length ? { requiredSuites: suites } : {}),
    ...(top.policy.requireAttested ? { requireAttested: true } : {}),
    ...(top.policy.requireSourceTree || args.flag('require-source-tree') ? { requireSourceTree: true } : {}),
    ...(top.policy.forbidGuardians === false ? { forbidGuardians: false } : {}),
    ...(nextHeadSigners ? { headSigners: nextHeadSigners } : {}),
  }
  const problem = policyProblem(next)
  if (problem !== undefined) throw new Failure(`The next policy is not valid: ${problem}`)
  const step = policyStep(top.policy, next)
  if (step.status === 'invalid') {
    if (step.reason === 'The change does not change the policy.') refuse(REFUSE.samePolicy())
    throw new Failure(step.reason)
  }
  // Choice: one owner always signs each release, so the refusal is for two or more owners.
  if (owners.length >= 2 && threshold === owners.length && !allMustSign) refuse(REFUSE.allMustSign())

  // Each owner of the next policy has a device of each required suite at the head of the log that this reader
  // holds. An owner with no log here has no such device for this check.
  for (const owner of owners) {
    const log = heads.get(owner) ?? folder.trust.logs.get(owner)
    const devices = log?.entries.at(-1)!.entry.devices ?? []
    for (const suite of suites)
      if (!devices.some((line) => line.startsWith(suite + ' '))) refuse(REFUSE.noSuiteDevice(name(owner), suite))
  }

  const cp = folder.checkpoint
  const record: PolicyRotation = {
    v: 1,
    kind: 'policy-rotate',
    project: folder.project,
    branch: folder.branch,
    effectiveAfter: cp ? cp.id : null,
    from: cp ? cp.sequence + 1 : 0,
    chain: folder.first.id,
    version: top.version + 1,
    previousRotation: top.rotation,
    previousPolicy: top.policy.id,
    next,
    joins: [],
    carryDelegations,
  }
  const bytes = encodeRotation(record)
  try {
    decodeRotation(bytes)
  } catch (error) {
    throw new Failure(`The change cannot be written: ${reason(error)}`)
  }
  // Each new owner joins with a device of each suite of their head and of the next policy.
  const sizes = adds.map((id) => {
    const head = heads.get(id)!.entries.at(-1)!.entry
    const need = [...new Set([...head.suites, ...suites])]
    return joinSize(need.map((suite) => head.devices.find((line) => line.startsWith(suite + ' ')) ?? suite + ' '))
  })
  const fit = fitting(bytes.byteLength, sizes, MAX_ROTATION_BYTES)
  if (fit < adds.length) refuse(REFUSE.tooLarge(fit))

  await tipCheck(env, folder, cp ? { id: cp.id, sequence: cp.sequence } : null, top, nodes, args.flag('offline'))

  if (rival) env.io.err(RIVAL_WARNING)
  const view = {
    project: folder.project,
    branch: folder.branch,
    version: record.version,
    cut: { effectiveAfter: record.effectiveAfter, from: record.from },
    before: top.policy,
    after: next,
    joined: (person: string) => `The new owner ${person} did not join the change.`,
    approvers: [],
    warnings: step.warnings,
  }
  for (const line of changeBlock(view, name)) env.io.err(line)
  if (carryDelegations.length) {
    env.io.err(`  Carries ${carryDelegations.length} scope(s):`)
    for (const c of carryDelegations) env.io.err(`    ${plain(c.project)} ${plain(c.branch)} -> ${c.tip}`)
  }
  if (endedPairs.length) {
    env.io.err(`  Ends ${endedPairs.length} scope(s):`)
    for (const e of endedPairs) env.io.err(`    ${plain(e.project)} ${plain(e.branch)}`)
  }
  const id = await recordId('stmt1', bytes)
  const value = {
    id,
    version: record.version,
    owners,
    threshold,
    ...(suites.length ? { requiredSuites: suites } : {}),
    ...(nextHeadSigners ? { headSigners: nextHeadSigners } : {}),
    ...(carryDelegations.length ? { carryDelegations } : {}),
    ...(endedPairs.length ? { ended: endedPairs } : {}),
    cut: { effectiveAfter: record.effectiveAfter, from: record.from },
    warnings: step.warnings,
  }
  if (args.flag('dry-run')) {
    report(env.io, args.flag('json'), { ...value, dryRun: true }, ['This was a dry run. Nothing was written.'])
    return EXIT.ok
  }
  const file = await writeOwnersFile(folder.root!, { record: bytes, logs: [identity.log, ...newLogs] }, true)
  const joiners = adds.map(name)
  report(env.io, args.flag('json'), { ...value, file: `releases/${file}` }, [
    `Wrote releases/${file}`,
    ...(joiners.length ? [`Next: ${joiners.join(', ')} join the change: xpscapes owners join releases/${file}`] : []),
    `Then the owners of version ${top.version} approve it: xpscapes owners approve releases/${file} --with <recovery key>`,
  ])
  return EXIT.ok
}
