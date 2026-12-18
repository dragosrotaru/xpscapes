import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  anchoredAt,
  decodeResolve,
  encodeResolve,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
} from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import type { Command } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { STATEMENT } from '../shared/_domain/shape.ts'
import { report } from '../shared/_services/io.ts'
import { readAnchored } from './_repo/anchored.ts'
import { ownersFileName, writeOwnersFile } from './_repo/history.ts'
import {
  beforeOf,
  copiesOf,
  inGit,
  nodesOf,
  openFolder,
  pathOf,
  readGiven,
  type OwnersFolder,
  warnForked,
} from './_services/folder.ts'

export const DROP_USAGE = `xpscapes owners drop <file | id> [--keep <file>] [--node <address>]... [--offline] [--json]

Ends a change of owners that you do not want. When no owner of the policy before approved it (the command
reads their newest key logs from the nodes and the owners files) and no Git commit holds its file, the
command deletes the file. Else it writes a resolve record, releases/owners-v<n>-resolve-<12 hex>.json, that
drops the change. The owners of the policy before then approve the resolve record (xpscapes owners approve),
and the owners after each change that it drops. Nothing signs here.

  <id>              The ID of the change (stmt1:...). It works also when the file is gone: the command reads
                    the changes that you approved on this computer.
  --keep <file>     A change of the same version that the resolve record keeps: each other change of that
                    version is dropped.
  --node <address>  A node to read the key logs of the owners from, with the nodes of your identity.
  --offline         Ask no node.`

/** The change to drop: its ID, and its record and file when the folder holds them. */
type Target = { id: string; record?: PolicyRotation; file?: string; version: number }

async function target(env: Parameters<Command>[1], folder: OwnersFolder, arg: string): Promise<Target> {
  if (STATEMENT.test(arg)) {
    const record = folder.changes.get(arg)
    if (record) return { id: arg, record, version: record.version, ...fileOf(folder, arg) }
    if (folder.resolves.has(arg)) throw wrongUse('xpscapes owners drop takes a change of owners, not a resolve record.')
    const item = readAnchored(env.home, folder.project, folder.branch).find((one) => one.id === arg)
    if (!item)
      throw new Failure(
        `This computer holds no change ${arg}: no owners file of this branch and no approval in anchored.json.`,
      )
    if (item.kind !== 'change') throw wrongUse('xpscapes owners drop takes a change of owners, not a resolve record.')
    return { id: arg, version: item.version }
  }
  const g = await readGiven(env, folder, arg)
  if (g.decoded.kind !== 'change')
    throw wrongUse('xpscapes owners drop takes a change of owners, not a resolve record.')
  return { id: g.id, record: g.decoded.record, version: g.decoded.record.version, ...fileOf(folder, g.id) }
}

const fileOf = (folder: OwnersFolder, id: string) => {
  const file = folder.files.get(id)
  return file ? { file } : {}
}

export const drop: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    DROP_USAGE,
    {
      keep: { type: 'string' },
      node: { type: 'string', multiple: true },
      offline: { type: 'boolean' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok
  const folder = await openFolder(env, false)
  warnForked(env, folder)
  const nodes = folder.identity ? nodesOf(folder.identity, args) : []
  const chosen = await target(env, folder, args.positionals[0]!)
  const path = await pathOf(folder)

  // The policy before the change.
  let before: Step | undefined = chosen.record ? beforeOf(folder, chosen.record, path?.steps) : undefined
  before ??= path?.steps.find((step) => step.version === chosen.version - 1)
  if (!before)
    throw new Failure(
      `This computer does not know the policy before version ${chosen.version}. Run git pull in the Scape folder.`,
    )

  // An approval of any owner before, in any copy of their log that the reader sees, needs a resolve record.
  let anchored = false
  for (const owner of before.policy.owners) {
    for (const copy of await copiesOf(env, folder, owner, nodes)) if (anchoredAt(copy, chosen.id) >= 0) anchored = true
    if (anchored) break
  }
  const file = chosen.file ? `releases/${chosen.file}` : undefined
  if (!anchored && file && !inGit(env, folder.root!, file)) {
    rmSync(join(folder.root!, file))
    report(env.io, args.flag('json'), { id: chosen.id, deleted: file }, [
      `Deleted ${file}. No owner approved the change, and no Git commit holds the file.`,
    ])
    return EXIT.ok
  }
  if (!anchored && !file) {
    report(env.io, args.flag('json'), { id: chosen.id, deleted: null }, [
      `No owner approved ${chosen.id}, and this folder has no file of it. There is nothing to drop.`,
    ])
    return EXIT.ok
  }

  let keep: string | null = null
  const keepArg = args.text('keep')
  if (keepArg !== undefined) {
    const g = await readGiven(env, folder, keepArg)
    const kept = g.decoded.record
    if (
      g.decoded.kind !== 'change' ||
      kept.version !== chosen.version ||
      kept.previousPolicy !== before.policy.id ||
      g.id === chosen.id
    )
      throw wrongUse(`--keep must name another change of version ${chosen.version} after the same policy.`)
    keep = g.id
  }
  const resolve: PolicyResolve = {
    v: 1,
    kind: 'policy-resolve',
    project: folder.project,
    branch: folder.branch,
    chain: folder.first.id,
    version: chosen.version,
    previousPolicy: before.policy.id,
    keep,
    drop: [chosen.id],
  }
  const bytes = encodeResolve(resolve)
  try {
    decodeResolve(bytes)
  } catch (error) {
    throw new Failure(`The resolve record cannot be written: ${reason(error)}`)
  }
  const name = await ownersFileName(bytes)
  if (existsSync(join(folder.root!, 'releases', name))) {
    report(env.io, args.flag('json'), { id: chosen.id, resolve: `releases/${name}` }, [
      `releases/${name} drops this change already. Approve it: xpscapes owners approve releases/${name} --with <recovery key>`,
    ])
    return EXIT.ok
  }
  const written = await writeOwnersFile(folder.root!, { record: bytes, logs: [] }, true)
  report(env.io, args.flag('json'), { id: chosen.id, resolve: `releases/${written}`, keep }, [
    `Wrote releases/${written}. It drops ${chosen.id}${keep ? ` and keeps ${keep}` : ''}.`,
    `${file ? `The change was approved or committed (${plain(file)}), so` : 'The change was approved, so'} the ` +
      'owners must approve the resolve record: xpscapes owners approve ' +
      `releases/${written} --with <recovery key>`,
  ])
  return EXIT.ok
}
