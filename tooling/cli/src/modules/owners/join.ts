import { resolve } from 'node:path'
import {
  MAX_ROTATION_BYTES,
  ROTATION_NAMESPACE,
  XPSCAPES_APPLICATION,
  approvedBy,
  decodeRotation,
  encodeRotation,
  fingerprint,
  joinAnswers,
  joinBytes,
  policyStep,
  readPublicKey,
  verifySignature,
  type Join,
  type PolicyRotation,
} from '../../deps.ts'
import { readKeyFile, type KeyFile } from '../identity/_domain/keys.ts'
import { deviceKeys } from '../identity/_repo/home.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { readArgs } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason } from '../shared/_domain/failure.ts'
import { report } from '../shared/_services/io.ts'
import { JOIN_END, REFUSE, changeBlock, fitting, joinSize } from './_domain/plan.ts'
import { writeOwnersFile } from './_repo/history.ts'
import {
  beforeOf,
  contextOf,
  joinedOwners,
  openFolder,
  readGiven,
  refuse,
  withGiven,
  withLog,
  warnForked,
} from './_services/folder.ts'

export const JOIN_USAGE = `xpscapes owners join <file> [--key <path>]... [--dry-run] [--json]

You are a new owner in a change of owners. Join it: each of your devices that the change needs signs the
change, one for each key type of your key log and of the next policy. A hardware key asks for a touch. The
command writes your signatures and your key log into the file. Then send the file back to the owners, or
commit it. A project with several branches has one change for each branch: join each one.

  --key <path>   A device key to sign with. The default is each device key of your identity on this computer.
  --dry-run      Show the change. Sign nothing and write nothing.`

const typeOf = (line: string) => line.slice(0, line.indexOf(' '))
const byJoin = (a: Join, b: Join) => (a.person < b.person ? -1 : a.person > b.person ? 1 : a.key < b.key ? -1 : 1)

export const join: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    JOIN_USAGE,
    { key: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok
  const opened = await openFolder(env, true)
  const identity = opened.identity!
  const me = identity.config.person
  const given = await readGiven(env, opened, args.positionals[0]!)
  // A file outside releases/ OFFERS its key logs and its record for this run.
  const folder = await withGiven(env, opened, [given])
  warnForked(env, folder)
  if (given.decoded.kind !== 'change') refuse(REFUSE.notNewOwner())
  const change: PolicyRotation = given.decoded.record
  const before = beforeOf(folder, change)
  if (!before)
    throw new Failure(
      'This computer does not hold the policy before this change. Run git pull in the Scape folder, then join again.',
    )
  const added = change.next.owners.filter((owner) => !before.policy.owners.includes(owner))
  if (!added.includes(me)) refuse(REFUSE.notNewOwner())

  const headEntry = identity.state.entries.at(-1)!
  const head = headEntry.entry
  const mine = change.joins.filter((item) => item.person === me)
  if (mine.length && mine[0]!.keylog !== identity.state.head) refuse(REFUSE.headChanged())
  const suites = [...new Set([...head.suites, ...(change.next.requiredSuites ?? [])])].toSorted()
  for (const suite of suites) if (!head.devices.some((line) => typeOf(line) === suite)) refuse(REFUSE.joinSuite(suite))

  const devices = head.devices
  // One device key, one person: the check of the change counts a key with good joins of two complete new owners for
  // none of them. `taken`: each key that the check counts for another new owner (`joinAnswers`).
  const context = contextOf(folder, before)
  const current = await joinAnswers(given.bytes, context)
  const taken = new Map<string, string[]>()
  for (const { person, key } of current.keys)
    if (person !== me) taken.set(key, [...(taken.get(key) ?? []), person].toSorted())
  // A join of mine counts only when its device is at the head, its key counts for no other new owner, and its
  // signature is good over the join bytes of this record: a program can change the record and keep the old joins.
  // Each other join of mine is signed again.
  const bytes = joinBytes(change)
  const good: Join[] = []
  for (const item of mine) {
    if (!devices.includes(item.key) || taken.has(item.key)) continue
    const result = await verifySignature(item.signature, bytes, {
      namespace: ROTATION_NAMESPACE,
      key: readPublicKey(item.key).blob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
    })
    if (result.status === 'valid') good.push(item)
  }
  const chosen: KeyFile[] = args.texts('key').map((path) => {
    const key = readKeyFile(resolve(env.cwd, path))
    if (!devices.includes(key.line))
      throw new Failure(`${key.path} is not a device key at the head of your key log. Only such a key joins.`)
    return key
  })
  const keys = [...chosen, ...deviceKeys(identity)]
  const done = (suite: string) => good.some((item) => typeOf(item.key) === suite)
  const todo = suites.filter((suite) => !done(suite))
  const signers = todo.map((suite) => {
    const key = keys.find((candidate) => candidate.type === suite)
    if (!key)
      throw new Failure(
        `This change needs a signature of your ${suite} key, and this computer does not have its file. ` +
          'Run xpscapes init --show to see your keys.',
      )
    return key
  })
  // Before a key signs: a key that the check counts for another new owner would count for none of you.
  for (const key of signers) {
    const others = taken.get(key.line)
    if (!others) continue
    const who = others.join(', ')
    throw new Failure(
      `The join of ${who} in the change uses your device key ${await fingerprint(readPublicKey(key.line).blob)}. ` +
        'One device key counts for one new owner: with your join it counts for none of you. Join with another ' +
        `device key of the type ${key.type} (--key <file>), or ask ${who} to join with another key. Nothing was signed.`,
    )
  }

  // The joins must fit the limit of a change before a key signs. Choice of text: the guide (docs/tooling/cli.md,
  // 'Change the owners') gives none. `joinSize` is an upper estimate of the joins of the keys that sign now.
  const kept = encodeRotation({
    ...change,
    joins: [...change.joins.filter((item) => item.person !== me), ...good].toSorted(byJoin),
  })
  if (todo.length && fitting(kept.byteLength, [joinSize(signers.map((key) => key.line))], MAX_ROTATION_BYTES) < 1)
    throw new Failure('The change is too large to take your joins. Ask for a new proposal. Nothing was signed.')

  const step = policyStep(before.policy, change.next)
  const approvers = await approvedBy(given.bytes, context)
  const joinState = await joinedOwners(given.bytes, context)
  const view = {
    project: folder.project,
    branch: folder.branch,
    version: change.version,
    cut: { effectiveAfter: change.effectiveAfter, from: change.from },
    before: before.policy,
    after: change.next,
    joined: (person: string) => joinState.get(person) ?? 'The person did not join the change.',
    approvers,
    warnings: step.status === 'valid' ? step.warnings : [],
  }
  for (const line of changeBlock(view, folder.name)) env.io.err(line)
  env.io.err(JOIN_END)

  if (!todo.length && args.flag('dry-run')) {
    report(env.io, args.flag('json'), { joined: true, signatures: 0, dryRun: true }, [
      'You joined this change already.',
      'This was a dry run. Nothing was written.',
    ])
    return EXIT.ok
  }
  if (!todo.length) {
    // Each join is there: write the file again with your log, with no touch. A join of mine that is not good
    // goes, but never from a record that owners approved: a record with other joins has another ID, and their
    // approvals do not count for it.
    if (approvers.length && Buffer.compare(kept, given.bytes) !== 0)
      throw new Failure(
        `The owners ${approvers.join(', ')} approved this change as it is. Without your joins that do not count, ` +
          'the change has another ID, and their approvals do not count for it. Your joins that count are there. ' +
          'Nothing was written.',
      )
    const name = await writeOwnersFile(
      folder.root!,
      { record: kept, logs: await withLog(given.logs, me, identity.log) },
      false,
    )
    report(env.io, args.flag('json'), { file: `releases/${name}`, joined: true, signatures: 0 }, [
      'You joined this change already.',
      `Wrote releases/${name}`,
    ])
    return EXIT.ok
  }
  if (args.flag('dry-run')) {
    report(env.io, args.flag('json'), { suites: todo, dryRun: true }, [
      'This was a dry run. Nothing was signed and nothing was written.',
    ])
    return EXIT.ok
  }
  const joins: Join[] = []
  for (const key of signers) {
    env.io.err(`${key.path} now signs the change.`)
    const signature = await signChecked(env.signer, key, ROTATION_NAMESPACE, bytes)
    joins.push({ person: me, keylog: identity.state.head, key: key.line, signature })
  }
  const record: PolicyRotation = {
    ...change,
    joins: [...change.joins.filter((item) => item.person !== me), ...good, ...joins].toSorted(byJoin),
  }
  const out = encodeRotation(record)
  try {
    decodeRotation(out)
  } catch (error) {
    throw new Failure(`The change with your joins cannot be written: ${reason(error)} Nothing was written.`)
  }
  // After the touch: your joins must count, and they must take no join away that counted (a key of two new owners).
  const after = await joinAnswers(out, context)
  const answer = after.owners.get(me)
  const lost = [...current.owners]
    .filter(([person, was]) => person !== me && was === true && after.owners.get(person) !== true)
    .map(([person]) => person)
  if (lost.length || (answer !== true && answer?.status === 'invalid')) {
    const why = lost.length
      ? `they take away the join of ${lost.join(', ')}`
      : answer !== true && answer !== undefined
        ? answer.reason.replace(/\.$/, '')
        : 'the check does not count them'
    throw new Failure(`Your joins do not pass their own check: ${why}. Nothing was written.`)
  }
  const name = await writeOwnersFile(
    folder.root!,
    { record: out, logs: await withLog(given.logs, me, identity.log) },
    false,
  )
  report(env.io, args.flag('json'), { file: `releases/${name}`, joined: true, signatures: joins.length }, [
    `Wrote releases/${name}`,
    'Send the file to the owners, or commit it. The owners of the policy before approve it: xpscapes owners ' +
      `approve releases/${name} --with <recovery key>`,
  ])
  return EXIT.ok
}
