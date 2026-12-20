import { resolve } from 'node:path'
import {
  compareUtf8,
  encodeBootstrap,
  loadBootstrap,
  policyOrder,
  policyProblem,
  readerOf,
  roleNameText,
  type PolicyContent,
  type RootBootstrap,
  type Signed,
} from '../../../deps.ts'
import { loadIdentity } from '../../identity/_repo/home.ts'
import { readArgs, wholeNumber } from '../../shared/args.ts'
import { toBase64 } from '../../shared/_domain/bytes.ts'
import type { Command } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { jsonText, writeWhole } from '../../shared/_services/files.ts'
import { report } from '../../shared/_services/io.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { writeStoredRoot } from '../_repo/store.ts'
import { rootToJsonObject } from '../_schemas/files.ts'
import { normalizeListFlags, readKeyLogArg, splitListValues } from '../_services/context.ts'

export const ROOT_USAGE = `xpscapes scope root <project> <branch> --heads <key logs> [--head-threshold <n>]
                    [--owner <key logs>] [--threshold <n>] [--out <file>] [--json]

Makes the root file (root.json) for a root place from the owner key logs and the head signer key logs.
A root project has no software: or registry: prefix, and no head signer may be an owner of the root.

  --heads <key logs>      Key log file path or contact ID of each head signer. Repeat or separate by commas.
  --head-threshold <n>    How many head signers must sign a scope head. Default: all head signers.
  --owner <key logs>      Additional root owner key log file or contact ID (your own identity is included).
  --threshold <n>         How many root owners must approve root changes and grants. Default: all root owners.
  --out <file>            Path to write root.json. Default: root.json in the current folder.`

export const root: Command = async (argv, env) => {
  const normalized = normalizeListFlags(argv, ['--heads', '--owner'])
  const args = readArgs(
    normalized,
    env.io,
    ROOT_USAGE,
    {
      heads: { type: 'string', multiple: true },
      'head-threshold': { type: 'string' },
      owner: { type: 'string', multiple: true },
      threshold: { type: 'string' },
      out: { type: 'string' },
    },
    { min: 2, max: 2 },
  )
  if (!args) return EXIT.ok

  const [project, branch] = args.positionals as [string, string]
  const reader = readerOf(project)
  if (reader === 'bad') throw new Failure(roleNameText(project))
  if (reader !== 'plain') throw new Failure(SCOPE_REFUSE.rootHasRole(project))
  if (!branch.length || branch.length > 512) throw wrongUse('Give a valid branch name.')

  const headArgs = splitListValues(args.texts('heads'))
  if (!headArgs.length) throw wrongUse('Give at least one head signer key log with --heads <key logs>.')

  const identity = await loadIdentity(env.home)
  const firstEntryByPerson = new Map<string, Signed>()
  const ownerSet = new Set<string>([identity.config.person])
  firstEntryByPerson.set(identity.config.person, identity.log[0]!)

  for (const item of splitListValues(args.texts('owner'))) {
    const loaded = await readKeyLogArg(env, item)
    ownerSet.add(loaded.person)
    firstEntryByPerson.set(loaded.person, loaded.log[0]!)
  }

  const headSet = new Set<string>()
  for (const item of headArgs) {
    const loaded = await readKeyLogArg(env, item)
    if (ownerSet.has(loaded.person)) throw new Failure(SCOPE_REFUSE.headSignerIsOwner())
    headSet.add(loaded.person)
    firstEntryByPerson.set(loaded.person, loaded.log[0]!)
  }

  const owners = policyOrder([...ownerSet])
  const headOwners = policyOrder([...headSet])
  const threshold = wholeNumber(args.text('threshold'), 'threshold', 1, owners.length) ?? owners.length
  const headThreshold =
    wholeNumber(args.text('head-threshold'), 'head-threshold', 1, headOwners.length) ?? headOwners.length

  const first: PolicyContent = {
    owners,
    threshold,
    headSigners: {
      owners: headOwners,
      threshold: headThreshold,
    },
  }
  const problem = policyProblem(first)
  if (problem !== undefined) throw new Failure(`The root policy is not valid: ${problem}`)

  const people = [...owners, ...headOwners].toSorted(compareUtf8)
  const logs = people.map((person) => {
    const entry = firstEntryByPerson.get(person)!
    return {
      bytes: toBase64(entry.bytes),
      signatures: entry.signatures.toSorted(compareUtf8),
    }
  })

  const bootstrap: RootBootstrap = { v: 1, project, branch, first, logs }
  let bytes: Uint8Array
  let loaded: Awaited<ReturnType<typeof loadBootstrap>>
  try {
    bytes = encodeBootstrap(bootstrap)
    loaded = await loadBootstrap(bytes)
  } catch (error) {
    throw new Failure(`The root file cannot be built: ${plain(reason(error))}`)
  }

  const outPath = resolve(env.cwd, args.text('out') ?? 'root.json')
  // Pin in private store first so a conflicting stored root fails before writing anything.
  await writeStoredRoot(env.home, project, branch, bootstrap)
  writeWhole(outPath, jsonText(rootToJsonObject(bootstrap)), 0o644)

  const chain = loaded.pin.first.id
  const hex = Buffer.from(bytes).toString('hex')
  report(
    env.io,
    args.flag('json'),
    {
      project,
      branch,
      chain,
      owners,
      threshold,
      headSigners: { owners: headOwners, threshold: headThreshold },
      file: outPath,
      hex,
    },
    [`Wrote ${plain(outPath)}`, `Root  ${plain(project)} ${plain(branch)}`, `Chain ${chain}`],
  )
  return EXIT.ok
}
