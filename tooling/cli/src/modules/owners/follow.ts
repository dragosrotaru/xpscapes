import { resolve } from 'node:path'
import { MAX_PROOF, MAX_VERSION } from '../../deps.ts'
import { readFollow, writeFollow } from '../identity/_repo/home.ts'
import { plainTrustFromJson } from '../release/_schemas/proof.ts'
import { readArgs, wholeNumber } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { STATEMENT } from '../shared/_domain/shape.ts'
import { readText } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { CHANNEL, REFUSE, RESET_AFTER, stopsAgain } from './_domain/plan.ts'
import { openFolder, openTrust, pathOf, refuse, walkWith, warnForked, type OwnersFolder } from './_services/folder.ts'
import { rivalLines } from './status.ts'

export const FOLLOW_USAGE = `xpscapes owners follow <id> [--trust <file>] [--json]
xpscapes owners follow --none <version> [--trust <file>] [--json]

Two changes of owners (or two resolve records) have one version, and the owners did not decide. Each reader
stops there until its person chooses one. Choose the change that this computer accepts for this branch. The
choice is in follow.json of your private folder. Nothing signs.

  <id>               The change or the resolve record that you choose. It must be one of the changes of the
                     version where the walk stops. A choice of another version stays.
  --trust <file>     The choice is for the project and branch of this trust file. No Scape folder is needed.
  --none <version>   Remove each choice of this version. The version stops again until you choose.

Before it writes, the command shows each change: the owners after it, who approved it and where it starts.`

async function readTrust(path: string) {
  let text: string
  try {
    text = readText(path, MAX_PROOF, 'trust file')
  } catch (error) {
    if (error instanceof Failure) throw new Failure(plain(error.message, 2000), error.exit)
    throw error
  }
  try {
    return await plainTrustFromJson(text)
  } catch (error) {
    throw new Failure(`The trust file ${plain(path)} cannot be read: ${plain(reason(error))}`)
  }
}

/** The version of a held change or resolve, or nothing. */
const versionOf = (folder: OwnersFolder, id: string) =>
  folder.changes.get(id)?.version ?? folder.resolves.get(id)?.version

export const follow: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    FOLLOW_USAGE,
    { trust: { type: 'string' }, none: { type: 'string' } },
    { min: 0, max: 1 },
  )
  if (!args) return EXIT.ok
  const noneArg = args.text('none')
  if ((noneArg === undefined) === (args.positionals.length === 0)) throw wrongUse(FOLLOW_USAGE)
  const trustPath = args.text('trust')
  const folder = trustPath
    ? await openTrust(env, await readTrust(resolve(env.cwd, trustPath)))
    : await openFolder(env, false)
  warnForked(env, folder)
  const mine = readFollow(env.home, folder.project, folder.branch)

  if (noneArg !== undefined) {
    const version = wholeNumber(noneArg, 'none', 2, MAX_VERSION)!
    const kept = mine.filter((id) => versionOf(folder, id) !== version)
    const removed = mine.filter((id) => !kept.includes(id))
    if (removed.length) writeFollow(env.home, folder.project, folder.branch, kept)
    report(env.io, args.flag('json'), { version, removed, follow: kept }, [stopsAgain(version)])
    return EXIT.ok
  }

  const id = args.positionals[0]!
  if (!STATEMENT.test(id)) throw wrongUse(`${plain(id)} is not the ID of a change: stmt1: and 64 hex digits.`)
  const walk = folder.trust.walk
  const version = versionOf(folder, id) ?? (walk.status === 'conflict' ? walk.version : undefined)
  if (version === undefined) refuse(REFUSE.noConflict())
  const trustPicks = folder.trust.trustFollow
  const all = [...new Set([...mine, ...trustPicks])]
  // The walk without a pick at this version. One version can hold two picks: one that ends a conflict of
  // resolves, then one that ends a conflict of changes. A pick that answers an earlier stop of this version comes
  // back, one at a time, until the walk stops at the conflict of `id`. At most 16 picks.
  const picks = all.filter((pick) => versionOf(folder, pick) === version)
  const use = all.filter((pick) => !picks.includes(pick))
  let stop: { version: number; ids: string[] } | undefined
  let last: { version: number; ids: string[] } | undefined
  for (let round = 0; round <= picks.length; round++) {
    const answer = await walkWith(folder, use)
    if (answer.status !== 'conflict' || answer.version !== version) {
      // The walk without a pick at this version does not stop there: nothing to choose. After an earlier pick of
      // this version came back, `id` is not a rival of the stops of this version.
      if (last) refuse(REFUSE.notRival(last.version, last.ids))
      if (answer.status === 'conflict') refuse(REFUSE.notRival(answer.version, answer.ids))
      refuse(REFUSE.noConflict())
    }
    if (answer.ids.includes(id)) {
      stop = answer
      break
    }
    last = answer
    const earlier = picks.find((pick) => answer.ids.includes(pick) && !use.includes(pick))
    if (earlier === undefined) refuse(REFUSE.notRival(version, answer.ids))
    use.push(earlier)
  }
  if (!stop) refuse(REFUSE.noConflict())
  const found = stop
  const byTrust = trustPicks.find((pick) => found.ids.includes(pick))
  if (byTrust !== undefined && byTrust !== id) refuse(REFUSE.twoPicks(byTrust, id, found.version))

  const path = (await pathOf(folder))?.steps ?? []
  env.io.err(`${found.ids.length} changes of owners have version ${found.version}:`)
  for (const rival of found.ids) for (const line of await rivalLines(folder, rival, path)) env.io.err(line)
  env.io.err(CHANNEL)
  const cp = folder.checkpoint
  const reset = cp?.rotation != null && stop.ids.includes(cp.rotation) && cp.rotation !== id
  if (reset) env.io.err(RESET_AFTER)
  const chosen = [...new Set([...mine.filter((pick) => !found.ids.includes(pick)), id])].toSorted()
  writeFollow(env.home, folder.project, folder.branch, chosen)
  report(env.io, args.flag('json'), { version: found.version, rivals: found.ids, follow: chosen, reset }, [
    `You follow ${id} for version ${found.version}.`,
    ...(reset ? [RESET_AFTER] : []),
  ])
  return EXIT.ok
}
