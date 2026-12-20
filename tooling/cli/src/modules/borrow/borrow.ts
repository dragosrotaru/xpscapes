import { resolve } from 'node:path'
import { audition, trustText as writeTrust, type Walk } from '../../deps.ts'
import { readArgs, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { CLOSURE, MANIFEST } from '../shared/_domain/shape.ts'
import { report } from '../shared/_services/io.ts'
import { packFolder } from '../package/pack.ts'
import { findScape } from '../scape/_repo/folder.ts'
import { checkpointAgrees, hasIdentity, loadIdentity, readCheckpoint, walkCheckpoint } from '../identity/_repo/home.ts'
import { nodeAddress } from '../identity/_schemas/config.ts'
import { nodeClient } from '../publish/_services/node.ts'
import { plainTrustFromJson, proofFromJson } from '../release/_schemas/proof.ts'
import { laterProofs } from '../release/_services/later.ts'
import { trustOf } from '../release/_services/trust.ts'
import { printForked, readerTrust } from '../release/_services/walk.ts'
import { plain } from '../shared/_domain/plain.ts'
import { describeReference, latestDynamic, readReference, recordName, type Reference } from './_domain/reference.ts'
import { applyWrites, contentName, planWrites } from './_repo/content.ts'
import { checkRecordTarget, listRecords, writeRecord, type Listed } from './_repo/records.ts'
import {
  readEvidence,
  readNode,
  readSource,
  selectPart,
  type Evidence,
  type Part,
  type Source,
} from './_services/source.ts'

const USAGE = `xpscapes borrow <source> <entry> [--pin <sha256:...>] [--proof <file> --trust <file>] [--replace] [--dry-run] [--json]
xpscapes borrow <closure ID> --node <address> [--trust <file>] [--replace] [--dry-run] [--json]
xpscapes borrow --list [--json]

Copies one entry from another Scape into the Scape in this folder, with each entry and media file that it reads.
A record of the source goes into statements/. It travels in each later package, so the credit stays.

<source> is a Scape folder or a .scape file. A folder needs no other option: its own manifest is the pin.
A .scape file needs one of two kinds of evidence:
  --pin <sha256:...>              The manifest digest from a source that you trust. The reference is static.
  --proof <file> --trust <file>   The release proof of the author and your OWN trust file. The reference is
                                  dynamic: a later release of the same branch can update it.

<closure ID> is the ID of one expression: closure2: and 64 hex digits. It is the SHA-256 of the meaning of the
entry, of what it reads and of its context. Comments and layout are not part of the meaning. The ID also covers
the name of the entry and the extension of each media file. The tool gets the package from the node and
calculates the ID again on this computer. When the node sends another expression, the tool refuses it and
writes nothing. The tool writes the ID into the record. The reference is static.
  --node <address>   A node that has the expression. Without it, the tool uses the first node of your identity.
  --trust <file>     Your OWN trust file. The tool also checks the release proof from the node. The reference
                     is then dynamic.

The command shows the reference, the files to add and the files that change before it writes.
  --dry-run   Show the changes and write nothing.
  --replace   Overwrite the files of this Scape that the borrow changes.
  --list      Show the borrow records of this Scape and check each one.`

/** A text that starts like a part ID. `CLOSURE` takes only a full part ID. */
const CLOSURE_LIKE = /^closure[0-9]*:/

const CONTEXT_LINE =
  'The same files can behave differently here: this Scape gives another context (for example key, tempo or song).'

/** Prints the records of the receiving folder. A record that does not pass the strict reader gives exit 1. */
function list(env: Env, json: boolean): number {
  const root = findScape(env.cwd)
  const { records, faults } = listRecords(root)
  for (const fault of faults) env.io.err(`${plain(fault.file)} is not a valid borrow record: ${fault.reason}`)
  report(
    env.io,
    json,
    { records: records.map((item) => ({ file: item.file, ...item.reference })), faults },
    records.length
      ? records.flatMap((item) => [item.file, ...describeReference(item.reference).map((line) => '  ' + line)])
      : ['This Scape has no borrow records.'],
  )
  if (!faults.length) return EXIT.ok
  env.io.err('Remove or repair each file above. Only xpscapes borrow writes a record.')
  return EXIT.failed
}

/** The kind of evidence that the options give. A wrong mix is a wrong use. The files are not read yet. */
function evidenceOf(
  pin: string | undefined,
  proof: string | undefined,
  trust: string | undefined,
): { pin: string } | { proof: string; trust: string } | undefined {
  if (pin !== undefined && (proof !== undefined || trust !== undefined))
    throw wrongUse('Give --pin, or give --proof with --trust. Do not give both.')
  if (pin !== undefined) {
    if (!MANIFEST.test(pin)) throw wrongUse('Give --pin as sha256: and 64 lower case hex digits.')
    return { pin }
  }
  if (proof === undefined && trust === undefined) return undefined
  if (proof === undefined || trust === undefined)
    throw wrongUse('Give --proof and --trust together: the proof of the author and your own trust file.')
  return { proof, trust }
}

type Mark = { id: string; sequence: number; rotation: string | null; segment: null }

/** The later of two releases of one branch. The same sequence with another ID is a conflict. */
function later(a: Mark | undefined, b: Mark | undefined): Mark | undefined {
  if (!a || !b) return a ?? b
  if (a.sequence === b.sequence && a.id !== b.id)
    throw new Failure(
      `Release conflict: two releases have the sequence ${a.sequence}. Keep the last accepted release and ask the owners.`,
    )
  return a.sequence >= b.sequence ? a : b
}

/**
 * The change of owners of the step of a release at `sequence`: the last step of a valid walk whose cut starts at
 * or before it. A borrow record does not name the change of its release. When the guess is wrong, the reader
 * refuses (rows 6 and 7 of `verifyRelease`): the guess never verifies more.
 */
function rotationAt(walk: Walk, sequence: number): string | null {
  if (walk.status !== 'valid') return null
  return walk.steps.filter((step) => (step.cut?.from ?? 0) <= sequence).at(-1)!.rotation
}

/**
 * The trust text for the shared reader: the same trust as `xpscapes verify --trust` (docs/tooling/cli.md, 'After the
 * change'). The private key logs are trusted first, then those of the trust file
 * (docs/packages/protocol/policy-change.md, 'What a reader stores, and what it never does'); the walk goes from the
 * first policy of the trust file over its changes of owners, with `follow.json` and the `follow` of the trust file. The
 * checkpoint is the last release that this person knows of the branch: from the trust file, from xpscapes verify
 * --accept, or from a record of this Scape for any entry. The reader then refuses an older release (rollback) and
 * another release with the same sequence (conflict).
 */
async function withCheckpoint(
  env: Env,
  trustText: string,
  records: readonly Listed[],
): Promise<{ text: string; project: string; branch: string; checkpoint: Mark | undefined }> {
  let trust: Awaited<ReturnType<typeof plainTrustFromJson>>
  try {
    trust = await plainTrustFromJson(trustText)
  } catch (error) {
    if (error instanceof Failure) throw error
    // A parse fault can quote the file.
    throw new Failure(`The trust file cannot be read: ${plain(reason(error))}`)
  }
  const { project, branch } = trust
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const sources = { root: undefined, identity, project, branch, first: trust.policy, trust }
  const free = await readerTrust(env, { ...sources, checkpoint: undefined })
  const stored = readCheckpoint(env.home, project, branch)
  const storedMark = walkCheckpoint(stored)
  await checkpointAgrees(env.home, stored, trust.policy, free.folder.records)
  const recorded = latestDynamic(
    records.map((item) => item.reference),
    project,
    branch,
  )
  const known = later(
    storedMark,
    recorded && {
      id: recorded.release,
      sequence: recorded.sequence,
      rotation: stored?.id === recorded.release ? stored.rotation : rotationAt(free.folder.walk, recorded.sequence),
      segment: null,
    },
  )
  const checkpoint = later(trust.checkpoint, known)
  const { folder } = await readerTrust(env, { ...sources, checkpoint })
  printForked(env, folder)
  const walk = folder.walk
  if (walk.status !== 'valid')
    throw new Failure(
      `${walk.status === 'cannot-verify' ? 'cannot verify' : walk.status}: ${plain(walk.reason, 2000)}`,
      walk.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
    )
  let text: string
  try {
    text = writeTrust(trustOf(folder, checkpoint))
  } catch (error) {
    throw new Failure(`The trust of this computer is too large for one trust file: ${plain(reason(error))}`)
  }
  return { text, project, branch, checkpoint }
}

/**
 * The proof texts of the later releases in the folder of a proof: a device removal that keeps a later release
 * keeps this one too. A proof that cannot be read has none: the shared reader refuses it with its own text.
 */
async function laterOf(proofPath: string, proof: string): Promise<string[]> {
  try {
    return await laterProofs(proofPath, proofFromJson(JSON.parse(proof)).bytes)
  } catch {
    return []
  }
}

/** The trust of the person for a dynamic borrow, with the records of this Scape. It reads no proof. */
type Prepared = { trust: Awaited<ReturnType<typeof withCheckpoint>>; references: Reference[] }

async function prepareDynamic(env: Env, root: string, trustPath: string): Promise<Prepared> {
  const { records, faults } = listRecords(root)
  const fault = faults[0]
  if (fault)
    throw new Failure(`${plain(fault.file)} is not a valid borrow record: ${fault.reason} Run xpscapes borrow --list.`)
  const trust = await withCheckpoint(env, readEvidence(resolve(env.cwd, trustPath), 'trust file'), records)
  return { trust, references: records.map((item) => item.reference) }
}

/** The part that the shared reader selects, and how it relates to the last record of the same entry. */
type Selected = { part: Part; update: Part['update'] }

async function selectDynamic(
  source: Source,
  entry: string,
  proof: string,
  prepared: Prepared,
  laterTexts?: readonly string[],
): Promise<Selected> {
  const { trust, references } = prepared
  // The shared reader accepts only the release of the last record of this entry or its direct successor.
  const last = latestDynamic(references, trust.project, trust.branch, entry)
  // Another entry or verify --accept can be at a newer release of the branch. Then the record of this entry
  // has no direct successor that the reader accepts, and the checkpoint keeps the chain. The record of this
  // entry is the base of the chain only at the checkpoint.
  const follows = !last || !trust.checkpoint || last.sequence >= trust.checkpoint.sequence
  const evidence = { proof, trust: trust.text, ...(laterTexts?.length ? { later: laterTexts } : {}) }
  const part = await selectPart(source, entry, evidence, follows ? last : undefined)
  const update = follows || !last ? part.update : last.closure === part.id ? 'unchanged' : 'available'
  return { part, update }
}

/** A borrow from a Scape folder or a .scape file. */
async function fromFiles(env: Env, args: Args, root: string, sourceArg: string, entry: string): Promise<Selected> {
  const given = evidenceOf(args.text('pin'), args.text('proof'), args.text('trust'))
  const source = await readSource(resolve(env.cwd, sourceArg))
  let evidence: Evidence
  if (source.kind === 'folder') {
    if (given !== undefined && !('pin' in given))
      throw wrongUse('A Scape folder needs no proof: its own manifest is the pin. Give --proof with a .scape file.')
    evidence = given ?? { pin: source.pin }
  } else {
    if (given === undefined)
      throw wrongUse(
        `Tell how you trust ${sourceArg}. Give --pin with the manifest digest from a source that you trust, ` +
          'or give --proof with the proof of the author and --trust with your own trust file.',
      )
    if (!('pin' in given)) {
      const prepared = await prepareDynamic(env, root, given.trust)
      const proofPath = resolve(env.cwd, given.proof)
      const proof = readEvidence(proofPath, 'proof file')
      return selectDynamic(source, entry, proof, prepared, await laterOf(proofPath, proof))
    }
    evidence = given
  }
  const part = await selectPart(source, entry, evidence)
  return { part, update: part.update }
}

/** The node of a borrow by closure ID. A wrong --node is a wrong use of the command. */
async function chooseNode(env: Env, chosen: string | undefined): Promise<string> {
  if (chosen !== undefined) {
    try {
      return nodeAddress(chosen)
    } catch (error) {
      throw wrongUse(plain(reason(error)))
    }
  }
  const first = hasIdentity(env.home) ? (await loadIdentity(env.home)).config.nodes[0] : undefined
  if (first === undefined) throw wrongUse('Name a node that has the expression: --node <address>.')
  return first
}

/**
 * A borrow by closure ID from a node. The node gives the package, and the shared reader calculates the closure
 * ID of the entry on this computer. Only the ID that the person gave passes: so the node needs no trust.
 */
async function fromNode(
  env: Env,
  root: string,
  id: string,
  address: string,
  trustPath?: string,
): Promise<Selected & { repo: string }> {
  // Read the local files first: a fault there needs no request.
  const prepared = trustPath === undefined ? undefined : await prepareDynamic(env, root, trustPath)
  const { source, proof } = await readNode(nodeClient(env.fetch, address), id, prepared !== undefined)
  const { entry, manifest } = source.expression
  let selected: Selected
  if (prepared && proof !== undefined) selected = await selectDynamic(source, entry, proof, prepared)
  else {
    const part = await selectPart(source, entry, { pin: manifest })
    selected = { part, update: part.update }
  }
  // The check that makes the node harmless: another package, entry or context gives another ID.
  const { part } = selected
  if (id !== part.id || part.reference.closure !== part.id)
    throw new Failure('The node sent another expression than the one that you asked for. Nothing was written.')
  return { ...selected, repo: source.expression.repo }
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      pin: { type: 'string' },
      proof: { type: 'string' },
      trust: { type: 'string' },
      node: { type: 'string' },
      replace: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      list: { type: 'boolean' },
    },
    { max: 2 },
  )
  if (!args) return EXIT.ok
  const json = args.flag('json')
  if (args.flag('list')) {
    if (
      args.positionals.length ||
      ['pin', 'proof', 'trust', 'node'].some((name) => args.text(name) !== undefined) ||
      args.flag('replace') ||
      args.flag('dry-run')
    )
      throw wrongUse('Give --list alone, or with --json.\n' + USAGE)
    return list(env, json)
  }
  const [first, second] = args.positionals
  if (first === undefined) throw wrongUse(USAGE)

  if (CLOSURE_LIKE.test(first) && !CLOSURE.test(first))
    throw wrongUse(`${plain(first, 80)} is not a part ID. Give closure2: and 64 lower case hex digits.`)
  if (CLOSURE.test(first)) {
    if (second !== undefined) throw wrongUse('Give the closure ID alone: the node tells which entry it is.\n' + USAGE)
    if (args.text('pin') !== undefined || args.text('proof') !== undefined)
      throw wrongUse(
        '--pin and --proof do not go with a closure ID: the ID itself is the check. ' +
          'Give --trust with your own trust file for a dynamic reference.',
      )
    const address = await chooseNode(env, args.text('node'))
    const root = findScape(env.cwd)
    const selected = await fromNode(env, root, first, address, args.text('trust'))
    return finish(env, args, root, selected, { name: address, node: { node: address, repo: selected.repo } })
  }
  if (args.text('node') !== undefined)
    throw wrongUse('--node goes with a closure ID: xpscapes borrow <closure ID> --node <address>.')
  if (second === undefined) throw wrongUse(USAGE)
  const root = findScape(env.cwd)
  return finish(env, args, root, await fromFiles(env, args, root, first, second), { name: first })
}

/**
 * The steps after the selection, the same for each source: the audition against this Scape, the plan before
 * any write, the refusal of a changed file without --replace, the record and the pack of the folder.
 */
async function finish(
  env: Env,
  args: Args,
  root: string,
  { part, update }: Selected,
  from: { name: string; node?: { node: string; repo: string } },
): Promise<number> {
  const json = args.flag('json')
  const entry = part.reference.entry
  const reference: Reference = part.reference
  // The record must pass its own reader: a later --list shows it.
  const recordTarget = checkRecordTarget(root, reference)
  try {
    readReference(recordName(recordTarget.bytes), recordTarget.bytes)
  } catch (error) {
    throw new Failure(`${entry} cannot be borrowed: its record is not valid. ${reason(error)}`)
  }

  const host = await packFolder(root)
  let trial: Awaited<ReturnType<typeof audition>>
  try {
    trial = await audition(host.data, part)
  } catch (error) {
    // A reason can quote the source.
    throw new Failure(`${entry} does not fit this Scape: ${plain(reason(error))}`)
  }
  const plan = planWrites(root, part.files, host.paths)
  const record = recordTarget.file
  const pathsOf = (names: readonly string[]) =>
    [...part.files.keys()].filter((path) => names.includes(contentName(path)))
  const result = {
    reference,
    update,
    added: trial.added,
    changed: trial.changed,
    affected: trial.affected,
    contextChanged: trial.contextChanged,
    record,
    manifest: null as string | null,
    ...from.node,
  }

  // Show what the borrow does before the first write.
  if (!json) {
    const added = pathsOf(trial.added)
    const lines = [`Borrow from ${from.name}`, ...describeReference(reference).map((line) => '  ' + line)]
    if (from.node) lines.push(`  Repo      ${from.node.repo}`)
    if (update !== 'selected') lines.push(`  Update    ${update}`)
    lines.push(added.length ? 'Files to add:' : 'No files to add.', ...added.map((path) => '  ' + path))
    if (trial.changed.length) {
      lines.push('Files that change:', ...pathsOf(trial.changed).map((path) => '  ' + path))
      for (const item of plan.removals) lines.push(`  ${item.path} goes away: it has the same name and another type.`)
    }
    if (trial.affected.length) lines.push('Entries that read them:', ...trial.affected.map((name) => '  ' + name))
    if (trial.contextChanged) lines.push(CONTEXT_LINE)
    lines.push(`Record ${record}`)
    for (const line of lines) env.io.out(line)
  }
  if (update === 'available') env.io.err('An update is available. Play the result before you keep it.')

  if (args.flag('dry-run')) {
    if (json) report(env.io, true, result, [])
    else env.io.out('Dry run: nothing is written.')
    return EXIT.ok
  }
  if (trial.changed.length && !args.flag('replace'))
    throw new Failure(
      `The borrow changes files of this Scape: ${pathsOf(trial.changed).join(', ')}. ` +
        'Run the command again with --replace to overwrite them.',
    )

  const done = applyWrites(plan)
  const saved = writeRecord(root, reference)
  let after: Awaited<ReturnType<typeof packFolder>>
  try {
    after = await packFolder(root)
  } catch (error) {
    // A reason can quote a borrowed file.
    throw new Failure(
      `The files are written, but this Scape does not pack now: ${plain(reason(error))} Check the files.`,
    )
  }
  for (const fault of after.faults) env.io.err('Check ' + plain(fault))
  result.manifest = after.id
  report(env.io, json, result, [
    done.written.length || done.removed.length
      ? `Wrote ${done.written.length} files. Removed ${done.removed.length} files.`
      : 'The files are there already.',
    `${saved.state === 'written' ? 'Wrote' : 'Already there:'} ${saved.file}`,
    `Manifest ${after.id}`,
  ])
  return EXIT.ok
}
