import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  KEYLOG_NAMESPACE,
  MAX_PROOF,
  decodeRecord,
  encodeEntry,
  fingerprint,
  keyLine,
  readPublicKey,
  recordId,
  verifyLog,
  type Signed,
} from '../../deps.ts'
import { proofFromJson } from '../release/_schemas/proof.ts'
import { nodeClient } from '../publish/_services/node.ts'
import { readArgs, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { STATEMENT } from '../shared/_domain/shape.ts'
import { jsonText, readJson, writeWhole } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { rotationEntry } from './_domain/entry.ts'
import { readKeyFile } from './_domain/keys.ts'
import { identityFiles, loadIdentity, type Identity } from './_repo/home.ts'
import { nodeAddress, readConfig, type IdentityConfig } from './_schemas/config.ts'
import { logFromJson, logToJson } from './_schemas/keylog.ts'
import { isHybrid, keyNotes, readDeviceArgs, readRecoveryArgs } from './_services/key-args.ts'
import { signChecked } from './_services/signer.ts'

const USAGE = `xpscapes rotate --with <recovery key file> --key <file> --recovery <public key file> [options]
xpscapes rotate --send [--node <address>]

Changes the keys of your identity with a recovery key. Use it when a device is lost or stolen, or to add a new
device. Your ID stays the same: the command adds one entry to your key log.

  --with <file>          The recovery key that signs the change: one that the last entry of your key log named.
                         Only this key signs. A device key can never change the log.
  --key <file>           Your hardware key after the change.
  --backup <file>        A second hardware key after the change.
  --pq <file>            The hybrid post-quantum key file after the change.
  --recovery <file>      The PUBLIC key of the recovery key for the NEXT change. Use a new key: the one that
                         signs now is known from now on. A key that is or was a device key is refused.
                         You can give more than one.
  --keep-proofs <path>   A proof file, or a folder with proof files (*.proof.json; the command does not read
                         the folders in it). The command keeps each of these releases that a removed device of
                         yours signed, and shows them before the key signs. You can give more than one.
  --keep <id>            The ID of one statement of a removed device that you keep (stmt1:...).
  --keep-nothing         Keep no statement of the removed devices.
  --software             Accept a key file in place of a hardware key.
  --dry-run              Show the change. Sign nothing, write nothing and send nothing.
  --node <address>       A node that gets the new key log, with the nodes of your identity. You can give more
                         than one.
  --offline              Send the new key log to no node.
  --send                 Change nothing. Send the key log that you have to the nodes.

Name every device key that you want after the change. A device that you do not name is removed. From then on a
reader with your new key log refuses each statement of a removed device, also an old release, unless this entry
keeps it. So a thief of the device cannot sign in your name with an old date. A reader with your old key log does
not know of the change.

After the change the command sends the new key log to each node of your identity and to each --node, so that a
node stops accepting the removed device at once. --offline sends it to no node. Give your key log (the file
identity/keylog.json of your private folder) to each person who checks your releases: they add it with
xpscapes contact add.`

/** A key log entry must stay small enough for a node to take it. */
const MAX_ENTRY_BYTES = 64 * 1024

const print = async (line: string) => fingerprint(readPublicKey(line).blob)

/**
 * The releases in proof files that a removed device of this person signed: the ID of each one, with a line that
 * describes it. The check of each signature is not needed here: to keep a statement that is not valid changes
 * nothing. But a thief of the device can sign a release too, so the person sees each kept release.
 */
async function keptReleases(
  paths: readonly string[],
  person: string,
  removed: readonly string[],
): Promise<Map<string, { line: string; slot?: string }>> {
  const files: string[] = []
  for (const path of paths) {
    // The person names this path: a link to a folder is followed. A link in the folder is refused below.
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) throw new Failure(`There is no proof file or folder at ${plain(path)}.`)
    if (stat.isDirectory()) {
      const found = readdirSync(path)
        .filter((name) => name.endsWith('.proof.json'))
        .toSorted()
        .map((name) => join(path, name))
      if (!found.length)
        throw new Failure(
          `There is no proof file (*.proof.json) in ${plain(path)}. Name the folder releases of your Scape.`,
        )
      files.push(...found)
    } else files.push(path)
  }
  const kept = new Map<string, { line: string; slot?: string }>()
  for (const file of files) {
    let proof: ReturnType<typeof proofFromJson>
    try {
      proof = proofFromJson(readJson(file, MAX_PROOF, 'proof'))
    } catch (error) {
      // The name of a file in a folder can hold a control character.
      if (error instanceof Failure) throw new Failure(plain(error.message, 2000))
      throw new Failure(`The proof at ${plain(file)} cannot be read: ${plain(reason(error))}`)
    }
    const mine = proof.signatures.some((signature) => {
      if (signature.person !== person) return false
      try {
        return removed.includes(keyLine(signature.key))
      } catch {
        return false
      }
    })
    if (mine) kept.set(await recordId('stmt1', proof.bytes), describeRelease(proof.bytes))
  }
  return kept
}

/** A line for a kept release, and its project, branch and number: two kept releases in one slot are a warning. */
function describeRelease(bytes: Uint8Array): { line: string; slot?: string } {
  try {
    const release = decodeRecord(bytes) as Record<string, unknown>
    const { project, branch, sequence } = release
    if (typeof project === 'string' && typeof branch === 'string' && Number.isSafeInteger(sequence))
      return {
        line: `release ${String(sequence)} of ${plain(project, 80)} ${plain(branch, 80)}`,
        slot: JSON.stringify([project, branch, sequence]),
      }
  } catch {
    // Not a release record: the line says so.
  }
  return { line: 'a statement that is not a release' }
}

type Sent = { node: string; state: 'stored' | 'present' | 'refused' | 'failed'; reason?: string }

/**
 * Sends the key log to each node. A node that cannot be reached, or that holds another log, does not stop the
 * others: the result names each node with what it did.
 */
async function send(env: Env, identity: Identity, nodes: readonly string[]): Promise<Sent[]> {
  const sent: Sent[] = []
  for (const address of new Set(nodes)) {
    try {
      const node = nodeClient(env.fetch, address)
      if ((await node.identity(identity.config.person)) === identity.state.head) {
        sent.push({ node: address, state: 'present' })
        env.io.err(`${address} holds this key log already.`)
      } else if ((await node.register(logToJson(identity.log))) === 'stored') {
        sent.push({ node: address, state: 'stored' })
        env.io.err(`${address} holds your key log now.`)
      } else {
        sent.push({ node: address, state: 'refused' })
        env.io.err(
          `${address} holds a key log of you that is newer than this one or that does not agree with it. ` +
            'If you did not make that change, someone else used a recovery key of you.',
        )
      }
    } catch (error) {
      sent.push({ node: address, state: 'failed', reason: reason(error) })
      env.io.err(`${address} did not take the key log: ${reason(error)} Run xpscapes rotate --send later.`)
    }
  }
  return sent
}

/** The nodes of the identity and the nodes that the person names. */
function nodesOf(identity: Identity, args: Args): string[] {
  return [
    ...identity.config.nodes,
    ...args.texts('node').map((node) => {
      try {
        return nodeAddress(node)
      } catch (error) {
        throw wrongUse(reason(error))
      }
    }),
  ]
}

const NO_NODE =
  'Your identity names no node, so no node got the key log. Send it with xpscapes rotate --send --node <address>.'

export const run: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, USAGE, {
    with: { type: 'string' },
    key: { type: 'string' },
    backup: { type: 'string' },
    pq: { type: 'string' },
    recovery: { type: 'string', multiple: true },
    'keep-proofs': { type: 'string', multiple: true },
    keep: { type: 'string', multiple: true },
    'keep-nothing': { type: 'boolean' },
    software: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    node: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
    send: { type: 'boolean' },
  })
  if (!args) return 0
  const identity = await loadIdentity(env.home)
  const person = identity.config.person
  if (args.flag('offline') && (args.flag('send') || args.texts('node').length))
    throw wrongUse('--offline does not go with --send or --node.')
  const nodes = nodesOf(identity, args)
  if (args.flag('send')) {
    for (const name of ['with', 'key', 'backup', 'pq', 'recovery', 'keep', 'keep-proofs'])
      if (args.texts(name).length) throw wrongUse(`--send changes nothing: it does not go with --${name}.`)
    for (const name of ['keep-nothing', 'software', 'dry-run'])
      if (args.flag(name)) throw wrongUse(`--send changes nothing: it does not go with --${name}.`)
    if (!nodes.length) throw wrongUse('Give the node that gets your key log with --node <address>.')
    const sent = await send(env, identity, nodes)
    report(env.io, args.flag('json'), { person, head: identity.state.head, sent }, [
      `Head ${identity.state.head}`,
      ...sent.map((item) => `${item.node}  ${item.state}`),
    ])
    return sent.every((item) => item.state === 'stored' || item.state === 'present') ? 0 : 1
  }
  const before = identity.state.entries.at(-1)!

  const withPath = args.text('with')
  if (!withPath) throw wrongUse('Give the recovery key that signs the change with --with <file>.\n\n' + USAGE)
  const recoveryKey = readKeyFile(resolve(env.cwd, withPath))
  const { primary, backup, pq, devices } = readDeviceArgs(args, env.cwd, USAGE)
  const next = readRecoveryArgs(args, env.cwd, USAGE)
  for (const id of args.texts('keep'))
    if (!STATEMENT.test(id)) throw wrongUse('Give --keep the ID of a statement: stmt1: and 64 hex digits.')

  const lines = devices.map((key) => key.line)
  const removed = before.entry.devices.filter((line) => !lines.includes(line))
  const added = lines.filter((line) => !before.entry.devices.includes(line))
  const keepNothing = args.flag('keep-nothing')
  const asked = args.texts('keep').length > 0 || args.texts('keep-proofs').length > 0
  if (keepNothing && asked) throw wrongUse('Give --keep-nothing alone, or name what you keep.')
  // An option to keep shows that the person wants to remove a device. Did they name that device again by mistake?
  if (!removed.length && (keepNothing || asked))
    throw wrongUse(
      'This change removes no device key, so it keeps nothing. To remove a device, do not name its key. ' +
        'Otherwise leave out --keep, --keep-proofs and --keep-nothing.',
    )
  if (removed.length && !asked && !keepNothing)
    throw new Failure(
      'This change removes a device key. A reader then refuses each release that this device signed, unless the ' +
        'change keeps it. Name your proofs with --keep-proofs <folder>, or add --keep-nothing.',
    )
  // A device can be stolen. A thief who holds a key that is, or was, a device must never change the log.
  const devicesEver = new Set(identity.state.entries.flatMap((item) => item.entry.devices))
  if (next.keys.some((key) => devicesEver.has(key.line)))
    throw new Failure(
      'A recovery key cannot be a device key, also not a device key that you remove or removed. A thief of the ' +
        'device could then change your key log. Use a separate key and keep it in a safe place.',
    )
  const described = removed.length
    ? await keptReleases(
        args.texts('keep-proofs').map((path) => resolve(env.cwd, path)),
        person,
        removed,
      )
    : new Map<string, { line: string; slot?: string }>()
  const retain = removed.length ? [...args.texts('keep'), ...described.keys()] : []

  const entry = await rotationEntry(
    before,
    recoveryKey.line,
    lines,
    next.keys.map((key) => key.line),
    retain,
  )
  const bytes = encodeEntry(entry)
  if (bytes.byteLength > MAX_ENTRY_BYTES)
    throw new Failure(
      `The new entry is larger than ${MAX_ENTRY_BYTES / 1024} KiB, the most that a node takes. It keeps ` +
        `${entry.retain.length} statements and names ${entry.next.length} next recovery keys. Keep fewer.`,
    )
  // The key log must stay readable for this tool, the companion app and a node.
  try {
    logFromJson(logToJson([...identity.log, { bytes, signatures: ['-'] }]))
  } catch (error) {
    throw new Failure(
      `Your key log cannot take one more entry: ${reason(error)} It has ${identity.log.length} entries. ` +
        'Nothing was signed.',
    )
  }
  const config: IdentityConfig = {
    person,
    label: identity.config.label,
    primaryKeyPath: primary.path,
    ...(backup ? { backupKeyPath: backup.path } : {}),
    ...(pq ? { pqKeyPath: pq.path } : {}),
    nodes: identity.config.nodes,
  }
  // The identity file is checked before the signature, so that a refusal costs no touch and writes nothing.
  try {
    readConfig(config)
  } catch (error) {
    throw wrongUse(`The identity cannot be saved with these arguments: ${reason(error)}`)
  }

  env.io.err(`You change the keys of ${person}. This is entry ${entry.seq} of your key log.`)
  for (const key of devices)
    env.io.err(
      `  ${added.includes(key.line) ? 'Add   ' : 'Keep  '}  ${key.type}  ${await print(key.line)}  ${key.path}`,
    )
  for (const line of removed) env.io.err(`  Remove  ${line.slice(0, line.indexOf(' '))}  ${await print(line)}`)
  for (const key of next.keys) env.io.err(`  Next recovery  ${key.type}  ${await print(key.line)}`)
  if (removed.length) {
    env.io.err(`  Statements of removed devices that you keep: ${entry.retain.length}`)
    for (const id of entry.retain) env.io.err(`    Keep  ${described.get(id)?.line ?? 'a statement'}  ${id}`)
    const slots = [...described.values()].flatMap((item) => (item.slot === undefined ? [] : [item.slot]))
    if (new Set(slots).size !== slots.length)
      env.io.err(
        'Two kept releases have the same number on one branch. One of them can be from a thief of your device. ' +
          'Keep only your own releases: name them with --keep <id>.',
      )
  }
  if (next.keys.some((key) => key.line === recoveryKey.line))
    env.io.err(
      'The recovery key that signs now stays your recovery key. Its public part is known from now on, so the ' +
        'key log no longer hides it. A new recovery key is safer.',
    )
  const removesHybrid = !pq && before.entry.devices.some((line) => isHybrid({ type: line.slice(0, line.indexOf(' ')) }))
  for (const note of keyNotes(next, pq, removesHybrid)) env.io.err(note)
  const summary = {
    person,
    entries: identity.state.entries.length + 1,
    added: added.length,
    removed: removed.length,
    kept: entry.retain,
    suites: entry.suites,
  }
  if (args.flag('dry-run')) {
    report(env.io, args.flag('json'), { ...summary, head: identity.state.head, dryRun: true }, [
      'This was a dry run. Nothing was signed and nothing was written.',
    ])
    return 0
  }
  env.io.err(`The recovery key ${recoveryKey.path} now signs the change.`)

  const signature = await signChecked(env.signer, recoveryKey, KEYLOG_NAMESPACE, bytes)
  const log: Signed[] = [...identity.log, { bytes, signatures: [signature] }]
  const result = await verifyLog(log)
  if (result.status !== 'valid' || result.state.person !== person)
    throw new Failure(
      `The new key log does not pass its own check: ${result.status === 'valid' ? 'another person' : result.reason}. Nothing was written.`,
    )
  // The identity file first, then the key log. When the process stops between the two writes, the key log is
  // still the old one: the same command with the same recovery key then finishes the change.
  const files = identityFiles(env.home)
  writeWhole(files.config, jsonText(readConfig(config)))
  writeWhole(files.keylog, jsonText(logToJson(log)))
  // The change is made. From here on a fault is a warning: the person can send the key log again.
  const sent = args.flag('offline') ? [] : await send(env, { config, log, state: result.state }, nodes)
  if (args.flag('offline')) env.io.err('No node got the key log. Send it with xpscapes rotate --send.')
  else if (!nodes.length) env.io.err(NO_NODE)
  report(env.io, args.flag('json'), { ...summary, head: result.state.head, keylog: files.keylog, sent }, [
    `Your key log has ${result.state.entries.length} entries now. Head ${result.state.head}`,
    `Added ${added.length} device keys, removed ${removed.length}, kept ${entry.retain.length} statements.`,
    `Give the file ${files.keylog} to each person who checks your releases. They add it with ` +
      'xpscapes contact add.',
  ])
  return 0
}
