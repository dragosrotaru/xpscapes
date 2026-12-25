import { resolve } from 'node:path'
import { compareLogs, fingerprint, readPublicKey, type LogState, type Signed } from '../../deps.ts'
import {
  checkedLog,
  contactRecord,
  keyLogFile,
  listContacts,
  logField,
  saveContact,
  type Contact,
} from '../identity/_repo/contacts.ts'
import { hasIdentity, loadIdentity, replaceBranchLogs } from '../identity/_repo/home.ts'
import { nodeAddress } from '../identity/_schemas/config.ts'
import { nodeClient } from '../publish/_services/node.ts'
import { readArgs, type Args } from '../shared/args.ts'
import { text } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { hasControl, plain } from '../shared/_domain/plain.ts'
import { PERSON } from '../shared/_domain/shape.ts'
import { parseJson, readJson } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { checkGuardianNotice } from './guardian-notice.ts'

const USAGE = `xpscapes contact add <key log file> --person <ID> --name <name>
xpscapes contact add <ID> --node <address> --name <name>
xpscapes contact add <key log file or ID> --person <ID> --replace --head <entry ID> [--node <address>]
xpscapes contact list [--json]
xpscapes contact show <ID> [--json]

A contact is a person whose key log you accept. The tool checks the releases of a project with the key logs of
its owners: yours and those of your contacts. The companion app reads and writes the same contacts.

  add    Adds a person, or takes a newer key log of a person that you have.
         A new person needs the ID that this person gave you on a channel that you trust, for example in person
         (--person, or the ID in place of the file), and a name for your lists (--name). The ID is the hash of
         the first entry of the key log, so a file or a node cannot give you the log of another person.
         For a person that you have, the command takes only a log that continues the one that you hold. It
         refuses an older log, and it refuses a log that does not agree with yours.
         A node can report a pending guardian recovery. An unverified notice does not change your contacts.
         If two signed histories for this person disagree, the command stops before it writes a change.
         Each form shows the head of the log and its number of entries: compare the head with the person on a
         channel that you trust.
  list   Shows your contacts.
  show   Shows the keys of one contact.

  --person <ID>      The ID of the person: keylog1: and 64 hex digits.
  --name <name>      The name of the person in your lists.
  --node <address>   The node that holds the key log, when you give an ID in place of a file. The default is the
                     first node of your identity.
  --replace          Replace the key log that you hold with a copy that does not agree with it. This is the one way
                     to change a key log that you trust. It needs --person and --head.
  --head <entry ID>  The head of the new copy, as the person told it to you on a channel that you trust. The command
                     compares it with the head of the copy before it writes. It also replaces the copy of the person
                     in each logs.json of your private folder.

A key log file is the file identity/keylog.json of the private folder of the person.`

const MAX_FILE = 4 * 1024 * 1024

type Key = { type: string; fingerprint: string }

async function keysOf(lines: readonly string[]): Promise<Key[]> {
  const keys: Key[] = []
  for (const line of lines)
    keys.push({ type: line.slice(0, line.indexOf(' ')), fingerprint: await fingerprint(readPublicKey(line).blob) })
  return keys
}

const devicesOf = (state: LogState) => state.entries.at(-1)!.entry.devices

async function describe(contact: Contact) {
  return {
    person: contact.person,
    name: contact.name,
    head: contact.state.head,
    entries: contact.state.entries.length,
    devices: await keysOf(devicesOf(contact.state)),
    suites: [...contact.state.entries.at(-1)!.entry.suites],
  }
}

const deviceLines = (keys: readonly Key[], mark = '') =>
  keys.map((key) => `  ${mark || 'Device'}  ${key.type}  ${key.fingerprint}`)

function readName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const name = value.trim()
  if (!name || name.length > 120 || hasControl(name))
    throw wrongUse('Give --name a name of 1 to 120 characters, with no control character.')
  return name
}

/** The key logs that the person names: in a file, or on a node for an ID. */
async function source(env: Env, args: Args, target: string): Promise<{ found: Signed[]; expected?: string }> {
  const person = args.text('person')
  if (person !== undefined && !PERSON.test(person))
    throw wrongUse('Give --person the ID of a person: keylog1: and 64 hex digits.')
  if (PERSON.test(target)) {
    if (person !== undefined && person !== target) throw wrongUse('The ID and --person name two different persons.')
    let address = args.text('node')
    if (address === undefined && hasIdentity(env.home)) address = (await loadIdentity(env.home)).config.nodes[0]
    if (address === undefined) throw wrongUse('Give the node that holds the key log with --node <address>.')
    try {
      address = nodeAddress(address)
    } catch (error) {
      throw wrongUse(reason(error))
    }
    const node = nodeClient(env.fetch, address)
    const what = `the key log of ${target}`
    const bytes = await node.download('/api/v1/identities/' + encodeURIComponent(target), what, MAX_FILE, 30_000)
    // Never print a parser error that could quote arbitrary text from a node.
    let answer: unknown
    try {
      answer = parseJson(text(bytes), 'answer of the node')
    } catch {
      throw new Failure(`The node did not send a key log of ${target}: its answer is not valid JSON.`)
    }
    await checkGuardianNotice(env, node, target, answer)
    try {
      return { found: logField(answer), expected: target }
    } catch (error) {
      if (error instanceof Failure) throw error
      throw new Failure(`The node did not send a key log of ${target}: ${plain(reason(error))}`)
    }
  }
  if (args.text('node') !== undefined) throw wrongUse('--node goes with an ID, not with a file.')
  const file = resolve(env.cwd, target)
  try {
    return {
      found: keyLogFile(readJson(file, MAX_FILE, 'key log file')),
      ...(person === undefined ? {} : { expected: person }),
    }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`${file} is not a key log file: ${plain(reason(error))}`)
  }
}

/** The line of each form: the head and the count, to compare with the person (docs/tooling/cli.md, 'Add a contact'). */
const headLine = (state: LogState) =>
  `Head ${state.head} (${state.entries.length} ${state.entries.length === 1 ? 'entry' : 'entries'}). ` +
  'Compare the head with the person on a channel that you trust.'

/** 'Approves: <id>' for each record that a new entry of a newer log anchors (from entry `from` on). */
const approvesLines = (state: LogState, from: number) =>
  state.entries.slice(from).flatMap((item) => (item.entry.anchors ?? []).map((anchor) => `Approves: ${anchor.id}`))

/** The entries of two copies of a log from the first entry where they differ, side by side. */
function differLines(old: LogState, next: LogState): string[] {
  let at = 0
  while (at < old.entries.length && old.entries[at]?.id === next.entries[at]?.id) at++
  return [
    `Your copy: ${old.entries.length} entries, head ${old.head}. The new copy: ${next.entries.length} entries, head ${next.head}.`,
    `The copies differ from entry ${at}:`,
    ...old.entries.slice(at).map((item, i) => `  yours  entry ${at + i}  ${item.id}`),
    ...next.entries.slice(at).map((item, i) => `  new    entry ${at + i}  ${item.id}`),
  ]
}

async function add(env: Env, args: Args, target: string): Promise<number> {
  const name = readName(args.text('name'))
  const replace = args.flag('replace')
  const head = args.text('head')
  if (head !== undefined && !replace) throw wrongUse('--head goes with --replace.')
  if (replace && (head === undefined || !PERSON.test(head)))
    throw wrongUse('Give --replace the head of the new copy with --head <entry ID>: keylog1: and 64 hex digits.')
  if (replace && args.text('person') === undefined)
    throw wrongUse('Give --replace the ID of the person with --person <ID>.')
  const { found, expected } = await source(env, args, target)
  const { log, state } = await checkedLog(found, 'The key log', env.home)
  if (expected !== undefined && state.person !== expected)
    throw new Failure(`This is the key log of ${state.person}, not of ${expected}. Nothing was changed.`)
  if (hasIdentity(env.home) && (await loadIdentity(env.home)).config.person === state.person)
    throw new Failure('This is your own key log. You are not a contact of yourself.')

  if (replace && state.head !== head)
    throw new Failure(
      `The head of this key log is ${state.head}, not ${head}. Compare the head with the person on a channel ` +
        'that you trust. Nothing was changed.',
    )
  const old = await contactRecord(env.home, state.person)
  const json = args.flag('json')
  if (!old) {
    if (expected === undefined)
      throw new Failure(
        `This file holds the key log of ${state.person}. You do not have this person yet. Ask the person for ` +
          'their ID on a channel that you trust, for example in person. Compare it with the ID above. Then run ' +
          'the command again with --person <ID>.',
      )
    if (name === undefined) throw wrongUse('Give a name for this person with --name <name>.')
    const contact: Contact = { person: state.person, name, log, state }
    saveContact(env.home, contact, env.now())
    // `verify --accept` adds no contact, so a person can be in logs.json only: --replace replaces that copy too.
    const files = replace ? await replaceBranchLogs(env.home, state.person, log) : 0
    const shown = await describe(contact)
    report(env.io, json, { ...shown, state: 'added', removed: [], ...(replace ? { logsFiles: files } : {}) }, [
      `${name} is a contact now: ${state.person}`,
      headLine(state),
      ...deviceLines(shown.devices),
      ...(files ? [`The new copy is also in ${files} ${files === 1 ? 'file' : 'files'} logs.json.`] : []),
    ])
    return 0
  }

  const relation = compareLogs(state, old.state)
  const known = old.name || old.person
  if (replace && (relation === 'behind' || relation === 'conflict')) {
    const contact: Contact = { person: state.person, name: name ?? old.name, log, state }
    if (!contact.name) throw wrongUse('Give a name for this person with --name <name>.')
    const lines = differLines(old.state, state)
    saveContact(env.home, contact, env.now(), name !== undefined)
    const files = await replaceBranchLogs(env.home, state.person, log)
    const shown = await describe(contact)
    report(env.io, json, { ...shown, state: 'replaced', removed: [], logsFiles: files }, [
      ...lines,
      `You replaced the key log of ${contact.name}. You trust the new copy from now on.`,
      headLine(state),
      ...(files ? [`The new copy is also in ${files} ${files === 1 ? 'file' : 'files'} logs.json.`] : []),
    ])
    return 0
  }
  if (relation === 'behind')
    throw new Failure(
      `This key log of ${known} is older than the one that you hold: ${state.entries.length} entries, and you ` +
        `hold ${old.state.entries.length}. An old log can bring back a key that the person removed. Nothing was changed.`,
    )
  if (relation !== 'same' && relation !== 'ahead')
    throw new Failure(
      `This key log of ${known} does not agree with the one that you hold. One person has one log: one of the ` +
        'two is not from this person, or a recovery key of this person was used twice. Do not accept a release ' +
        'of this person until they tell you, on a channel that you trust, which log is right. Nothing was changed.',
    )
  const contact: Contact = { person: state.person, name: name ?? old.name, log, state }
  if (!contact.name) throw wrongUse('Give a name for this person with --name <name>.')
  const shown = await describe(contact)
  if (relation === 'same') {
    if (contact.name !== old.name) saveContact(env.home, contact, env.now())
    report(env.io, json, { ...shown, state: 'same', removed: [] }, [
      `You hold this key log of ${contact.name} already: ${state.entries.length} entries.`,
      headLine(state),
    ])
    return 0
  }
  const now = devicesOf(state)
  const before = devicesOf(old.state)
  const removed = await keysOf(before.filter((line) => !now.includes(line)))
  const added = await keysOf(now.filter((line) => !before.includes(line)))
  const stayed = await keysOf(now.filter((line) => before.includes(line)))
  saveContact(env.home, contact, env.now(), name !== undefined)
  report(env.io, json, { ...shown, state: 'updated', removed }, [
    `${contact.name} changed their keys: the key log has ${state.entries.length} entries now, and you held ${old.state.entries.length}.`,
    headLine(state),
    ...approvesLines(state, old.state.entries.length),
    ...deviceLines(stayed, 'Keep  '),
    ...deviceLines(added, 'New   '),
    ...deviceLines(removed, 'Remove'),
    ...(removed.length
      ? ['From now on you accept a statement of a removed key only when the person kept it in the key log.']
      : []),
  ])
  return 0
}

async function list(env: Env, json: boolean): Promise<number> {
  const all = await listContacts(env.home)
  const shown = []
  const lines: string[] = []
  for (const item of all) {
    if ('problem' in item) {
      shown.push(item)
      lines.push(`${item.person}  This contact cannot be read: ${item.problem}`)
      continue
    }
    const one = await describe(item)
    shown.push(one)
    lines.push(`${one.name || '(no name)'}  ${one.person}  ${one.devices.length} keys  ${one.entries} entries`)
  }
  report(env.io, json, shown, lines.length ? lines : ['You have no contacts yet. Add one with xpscapes contact add.'])
  return all.some((item) => 'problem' in item) ? 1 : 0
}

async function show(env: Env, person: string, json: boolean): Promise<number> {
  if (!PERSON.test(person)) throw wrongUse('Give the ID of the person: keylog1: and 64 hex digits.')
  const contact = await contactRecord(env.home, person)
  if (!contact) throw new Failure(`${person} is not in your contacts.`)
  const shown = await describe(contact)
  report(env.io, json, shown, [
    `${shown.name || '(no name)'}  ${shown.person}`,
    `  Head  ${shown.head}  (${shown.entries} entries)`,
    ...deviceLines(shown.devices),
  ])
  return 0
}

export const run: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      person: { type: 'string' },
      name: { type: 'string' },
      node: { type: 'string' },
      replace: { type: 'boolean' },
      head: { type: 'string' },
    },
    { min: 1, max: 2 },
  )
  if (!args) return 0
  const [action, target] = args.positionals
  if (action === 'list' && target === undefined) return list(env, args.flag('json'))
  if (action === 'show' && target !== undefined) return show(env, target, args.flag('json'))
  if (action === 'add' && target !== undefined) return add(env, args, target)
  throw wrongUse(USAGE)
}
