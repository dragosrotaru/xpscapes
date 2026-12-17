import { resolve } from 'node:path'
import { audition } from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { MANIFEST } from '../shared/_domain/shape.ts'
import { report } from '../shared/_services/io.ts'
import { packFolder } from '../package/pack.ts'
import { findScape } from '../scape/_repo/folder.ts'
import { describeReference, latestDynamic, type Reference } from './_domain/reference.ts'
import { applyWrites, contentName, planWrites } from './_repo/content.ts'
import { listRecords, recordFile, writeRecord } from './_repo/records.ts'
import { readEvidence, readSource, selectPart, type Evidence } from './_services/source.ts'

const USAGE = `xpscapes borrow <source> <entry> [--pin <sha256:...>] [--proof <file> --trust <file>] [--replace] [--dry-run] [--json]
xpscapes borrow --list [--json]

Copies one entry from another Scape into the Scape in this folder, with each entry and media file that it reads.
A record of the source goes into statements/. It travels in each later package, so the credit stays.

<source> is a Scape folder or a .scape file. A folder needs no other option: its own manifest is the pin.
A .scape file needs one of two kinds of evidence:
  --pin <sha256:...>              The manifest digest from a source that you trust. The reference is static.
  --proof <file> --trust <file>   The release proof of the author and your OWN trust file. The reference is
                                  dynamic: a later release of the same branch can update it.

The command shows the reference, the files to add and the files that change before it writes.
  --dry-run   Show the changes and write nothing.
  --replace   Overwrite the files of this Scape that the borrow changes.
  --list      Show the borrow records of this Scape and check each one.`

const CONTEXT_LINE =
  'The same files can behave differently here: this Scape gives another context (for example key, tempo or song).'

/** Prints the records of the receiving folder. A record that does not pass the strict reader gives exit 1. */
function list(env: Env, json: boolean): number {
  const root = findScape(env.cwd)
  const { records, faults } = listRecords(root)
  for (const fault of faults) env.io.err(`${fault.file} is not a valid borrow record: ${fault.reason}`)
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

export const run: Command = async (argv: readonly string[], env: Env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      pin: { type: 'string' },
      proof: { type: 'string' },
      trust: { type: 'string' },
      replace: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      list: { type: 'boolean' },
    },
    { max: 2 },
  )
  if (!args) return EXIT.ok
  const json = args.flag('json')
  if (args.flag('list')) {
    if (args.positionals.length || ['pin', 'proof', 'trust'].some((name) => args.text(name) !== undefined))
      throw wrongUse('Give --list alone, or with --json.\n' + USAGE)
    return list(env, json)
  }
  const [sourceArg, entry] = args.positionals
  if (sourceArg === undefined || entry === undefined) throw wrongUse(USAGE)

  const root = findScape(env.cwd)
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
    evidence =
      'pin' in given
        ? given
        : {
            proof: readEvidence(resolve(env.cwd, given.proof), 'proof file'),
            trust: readEvidence(resolve(env.cwd, given.trust), 'trust file'),
          }
  }

  let part = await selectPart(source, entry, evidence)
  if (part.reference.mode === '@dynamic') {
    // The shared reader accepts only the release of the last record or its direct successor.
    const { records, faults } = listRecords(root)
    const fault = faults[0]
    if (fault)
      throw new Failure(`${fault.file} is not a valid borrow record: ${fault.reason} Run xpscapes borrow --list.`)
    const { project, branch } = part.reference
    const references = records.map((item) => item.reference)
    const saved = latestDynamic(references, project, branch, part.reference.entry)
    if (saved) part = await selectPart(source, entry, evidence, saved)
  }
  const reference: Reference = part.reference

  const host = await packFolder(root)
  let trial: Awaited<ReturnType<typeof audition>>
  try {
    trial = await audition(host.data, part)
  } catch (error) {
    throw new Failure(`${entry} does not fit this Scape: ${reason(error)}`)
  }
  const plan = planWrites(root, part.files, host.paths)
  const record = recordFile(reference).file
  const pathsOf = (names: readonly string[]) =>
    [...part.files.keys()].filter((path) => names.includes(contentName(path)))
  const result = {
    reference,
    update: part.update,
    added: trial.added,
    changed: trial.changed,
    affected: trial.affected,
    contextChanged: trial.contextChanged,
    record,
    manifest: null as string | null,
  }

  // Show what the borrow does before the first write.
  if (!json) {
    const added = pathsOf(trial.added)
    const lines = [`Borrow from ${sourceArg}`, ...describeReference(reference).map((line) => '  ' + line)]
    if (part.update !== 'selected') lines.push(`  Update    ${part.update}`)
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
  if (part.update === 'available') env.io.err('An update is available. Play the result before you keep it.')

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
    throw new Failure(`The files are written, but this Scape does not pack now: ${reason(error)} Check the files.`)
  }
  for (const fault of after.faults) env.io.err('Check ' + fault)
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
