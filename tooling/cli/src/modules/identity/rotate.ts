import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  KEYLOG_NAMESPACE,
  MAX_PROOF,
  RELEASE_NAMESPACE,
  XPSCAPES_APPLICATION,
  compareLogs,
  decodeRecord,
  encodeEntry,
  fingerprint,
  keyLine,
  readPublicKey,
  recordId,
  verifySignature,
  type LogState,
  type Signed,
} from '../../deps.ts'
import { localLogReader, logField } from './_repo/contacts.ts'
import { checkGuardianNotice } from '../contacts/guardian-notice.ts'
import { proofFromJson } from '../release/_schemas/proof.ts'
import { nodeClient } from '../publish/_services/node.ts'
import { readArgs, type Args } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { text } from '../shared/_domain/bytes.ts'
import { STATEMENT } from '../shared/_domain/shape.ts'
import { jsonText, parseJson, readJson, writeWhole } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { guardianNotice, rotationEntry } from './_domain/entry.ts'
import { readKeyFile, type KeyFile } from './_domain/keys.ts'
import { identityFiles, loadIdentity, readCheckpoint, saveKeyLog, type Identity } from './_repo/home.ts'
import { nodeAddress, readConfig, type IdentityConfig } from './_schemas/config.ts'
import { logFromJson, logToJson } from './_schemas/keylog.ts'
import { isHybrid, keyNotes, readDeviceArgs, readGuardianArgs, readRecoveryArgs } from './_services/key-args.ts'
import { signChecked } from './_services/signer.ts'

const USAGE = `xpscapes rotate --with <recovery key file> --key <file> --recovery <public key file> [options]
xpscapes rotate --send [--node <address>]
xpscapes rotate --fetch <address>

Changes the keys of your identity with a recovery key. Use it when a device is lost or stolen, or to add a new
device. Your ID stays the same: the command adds one entry to your key log.

  --with <file>          The recovery key that signs the change: one that the last entry of your key log named.
                         A device key can never change the log.
  --key <file>           Your hardware key after the change. You cannot add a removed key again.
  --backup <file>        A second hardware key after the change.
  --pq <file>            The hybrid post-quantum key file after the change.
  --recovery <file>      The PUBLIC key of the recovery key for the NEXT change. Use a new key: the one that
                         signs now is known from now on. A key that is or was a device key is refused.
                         You can give more than one. May be omitted only when guardians are set.
  --guardian <id>        Replace the social guardian list (give at least 2 keylog1:... IDs).
  --guardian-threshold <k>
                         How many guardians must agree to recover your identity (2 <= k <= guardians).
  --clear-guardians      Remove social guardian recovery from the next entry (requires --recovery).
  --keep-proofs <path>   A proof file, or a folder with proof files (*.proof.json; the command does not read
                         the folders in it). The command keeps the releases that a removed device of yours
                         signed. You can give more than one. A proof with no good signature of that device is
                         not kept. The entry holds one ID for each chain: a release keeps each release before
                         it in its chain. A reader then needs the proofs of the releases between, so keep each
                         releases folder whole. On a branch where this computer accepted a release (with
                         publish or verify --accept), the command keeps that release and the releases before
                         it, and no other release. Before the key signs, the command shows what it keeps and
                         what it does not keep, and why. A kept release with the number of another release on
                         one branch is refused.
  --keep <id>            The ID of one statement of a removed device that you keep (stmt1:...). The command
                         always keeps it.
  --keep-nothing         Keep no statement of the removed devices.
  --software             Accept a key file in place of a hardware key.
  --dry-run              Show the change. Sign nothing, write nothing and send nothing.
  --node <address>       A node that gets the new key log, with the nodes of your identity. You can give more
                         than one.
  --offline              Send the new key log to no node.
  --send                 Change nothing. Send the key log that you have to the nodes.
  --fetch <address>      Sign nothing. Take the copy of your key log that the node stores in place of the copy
                         on this computer. To check a guardian recovery, first add the guardians as contacts.
                         The command keeps your copy if it verifies a split reported by the node, or if the
                         two copies disagree about a guardian recovery.
                         For other conflicts, it lists and replaces all local entries from the first difference.
                         Approve those changes of owners again.

Name every device key that you want after the change. A device that you do not name is removed. Each device that
the change adds signs the entry once, before the recovery key, as at init: a hardware key asks for its PIN and a
touch. So an added device must be present: its public key alone cannot add it. A change that only removes devices
needs the recovery key alone. From then on a reader with your new key log refuses each statement of a removed
device, also an old release, unless this entry keeps it. So a thief of the device cannot sign in your name with an
old date. A reader with your old key log does not know of the change.

After the change the command sends the new key log to each node of your identity and to each --node, so that a
node stops accepting the removed device at once. --offline sends it to no node. Give your key log (the file
identity/keylog.json of your private folder) to each person who checks your releases: they add it with
xpscapes contact add.

Note on social guardians: guardians who agree can replace every key in your identity at once. The only defense
is your own recovery key used in time, which freezes the account on a fork.`

/** A key log entry must stay small enough for a node to take it. */
const MAX_ENTRY_BYTES = 64 * 1024

const print = async (line: string) => fingerprint(readPublicKey(line).blob)

/** A release of a removed device that the change keeps, with a line that describes it. */
type Kept = {
  line: string
  file: string
  /** The place of a release in its chain. A statement that is not a release has none. */
  release?: { project: string; branch: string; sequence: number; previous: string | null }
}

/**
 * True when a removed device of this person signed the release: the signature is checked as a reader checks it.
 * A proof with no good signature is never kept. The entry lists only the last release of a chain, so such a
 * proof after the last release of the person would make each release of the chain depend on it.
 */
async function removedSigned(proof: ReturnType<typeof proofFromJson>, person: string, removed: readonly string[]) {
  for (const signature of proof.signatures) {
    if (signature.person !== person) continue
    try {
      const line = keyLine(signature.key)
      if (!removed.includes(line)) continue
      const policy = {
        namespace: RELEASE_NAMESPACE,
        key: readPublicKey(line).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      }
      if ((await verifySignature(signature.signature, proof.bytes, policy)).status === 'valid') return true
    } catch {
      // A key that cannot be read signed nothing.
    }
  }
  return false
}

/**
 * The releases in proof files that a removed device of this person signed (`kept`): the ID of each one, with a
 * line that describes it. `seen` holds each proof of the paths, also those of other signers: a kept release must
 * not have the number of another release. A thief of the device can sign a release too, so the person sees each
 * kept release.
 */
async function keptReleases(
  paths: readonly string[],
  person: string,
  removed: readonly string[],
): Promise<{ kept: Map<string, Kept>; seen: Map<string, Kept> }> {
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
  const kept = new Map<string, Kept>()
  const seen = new Map<string, Kept>()
  for (const file of files) {
    let proof: ReturnType<typeof proofFromJson>
    try {
      proof = proofFromJson(readJson(file, MAX_PROOF, 'proof'))
    } catch (error) {
      // The name of a file in a folder can hold a control character.
      if (error instanceof Failure) throw new Failure(plain(error.message, 2000))
      throw new Failure(`The proof at ${plain(file)} cannot be read: ${plain(reason(error))}`)
    }
    const id = await recordId('stmt1', proof.bytes)
    if (kept.has(id)) continue
    // Another file can hold the same bytes with no good signature, and come first. Each copy is checked, so
    // that such a copy cannot take a release out of `kept`. The file of a copy with a good signature is shown.
    const item = { ...describeRelease(proof.bytes), file }
    if (!seen.has(id)) seen.set(id, item)
    if (await removedSigned(proof, person, removed)) {
      seen.set(id, item)
      kept.set(id, item)
    }
  }
  return { kept, seen }
}

/** A line for a kept release, and its project, branch, number and the release before it. */
function describeRelease(bytes: Uint8Array): Omit<Kept, 'file'> {
  try {
    const release = decodeRecord(bytes) as Record<string, unknown>
    const { project, branch, sequence, previous } = release
    if (
      typeof project === 'string' &&
      typeof branch === 'string' &&
      Number.isSafeInteger(sequence) &&
      (previous === null || typeof previous === 'string')
    )
      return {
        line: `release ${String(sequence)} of ${plain(project, 80)} ${plain(branch, 80)}`,
        release: { project, branch, sequence: sequence as number, previous },
      }
  } catch {
    // Not a release record: the line says so.
  }
  return { line: 'a statement that is not a release' }
}

/**
 * A kept release with the number of another release on one branch: one of them can be from a thief of the device.
 * The person chooses before the key signs. A chain also needs one release at each number. `kept` holds the IDs
 * that the entry keeps, `seen` each proof of the paths: also a release of a device that stays, or one that the
 * person names with --keep.
 */
function refuseTwins(kept: ReadonlySet<string>, seen: ReadonlyMap<string, Kept>): void {
  const slots = new Map<string, [string, Kept][]>()
  for (const [id, item] of seen) {
    if (!item.release) continue
    const slot = JSON.stringify([item.release.project, item.release.branch, item.release.sequence])
    slots.set(slot, [...(slots.get(slot) ?? []), [id, item]])
  }
  for (const twins of slots.values())
    if (twins.length > 1 && twins.some(([id]) => kept.has(id)))
      throw new Failure(
        [
          (twins.every(([id]) => kept.has(id))
            ? 'Two kept releases have the same number on one branch'
            : 'A kept release has the number of another release on one branch') +
            `: ${twins[0]![1].line}. One of them can be from a thief of your device. Nothing was signed.`,
          // The mark shows the choice of the rules of this command. The person decides.
          ...twins.map(
            ([id, item]) =>
              `  ${id}  ${plain(item.file, 400)}${kept.has(id) ? '  (the rules of this command keep this one)' : ''}`,
          ),
          'Choose the release that you keep. Leave the proof of the other one out of the folder. Or name the one ' +
            'that you keep with --keep <id>, and give no --keep-proofs for that folder.',
        ].join('\n'),
      )
}

/**
 * The last release of each chain. For each kept release the walk goes to the kept release that names it as the
 * release before (same project and branch, the next number), and on, to the last one. A reader that holds the
 * releases between proves by hashes that the last one keeps each release before it. The walk goes through kept
 * releases only: a release of another person or of a device that stays is never kept.
 */
function chainTips(kept: ReadonlyMap<string, Kept>): Map<string, string[]> {
  const next = new Map<string, string>()
  for (const [id, item] of kept) {
    const r = item.release
    if (!r?.previous) continue
    const before = kept.get(r.previous)?.release
    // Two releases with one number can both follow a release here. Each one still gets a tip, so `refuseTwins`
    // refuses them both after this.
    if (before && before.project === r.project && before.branch === r.branch && before.sequence + 1 === r.sequence)
      next.set(r.previous, id)
  }
  const tips = new Map<string, string[]>()
  for (const id of kept.keys()) {
    let tip = id
    // The number goes up at each step, so the walk ends.
    for (let step = next.get(tip); step !== undefined; step = next.get(tip)) tip = step
    tips.set(tip, [...(tips.get(tip) ?? []), id])
  }
  return tips
}

/**
 * The accepted release and each release that the proofs of the paths show before it: the walk follows
 * `previous` from the accepted ID. The ID is a hash of the bytes, so a proof with that ID is that release.
 */
function provablyBefore(accepted: string, seen: ReadonlyMap<string, Kept>): Set<string> {
  const reached = new Set([accepted])
  let at = seen.get(accepted)?.release
  // The number goes down at each step, so the walk ends.
  while (at?.previous) {
    const before = seen.get(at.previous)?.release
    if (!before || before.project !== at.project || before.branch !== at.branch) break
    if (before.sequence + 1 !== at.sequence) break
    reached.add(at.previous)
    at = before
  }
  return reached
}

/** A release of a removed device that the change does not keep. Each text is plain. */
type NotKept = { id: string; release: string; file: string; reason: string; how: string }
/** A release that this computer accepted and that no proof in the paths holds. */
type Absent = { id: string; release: string }

/**
 * The IDs that the entry keeps for the releases of `kept`, each with the releases that it keeps (`covered`).
 *
 * The tool cannot know who signed a release. It knows only the last release that this computer accepted for a
 * branch (with publish or verify --accept). On such a branch it keeps the accepted release and the releases that
 * the proofs show before it. A release after it, another release with its number, or a release that the proofs
 * do not connect to it can be from a thief of the device: the change does not keep it. A release that the person
 * names with --keep is always kept. On a branch with no accepted release it keeps the last release of each chain
 * (`unknown`), and the person checks it.
 */
function chooseKept(
  home: string,
  kept: ReadonlyMap<string, Kept>,
  seen: ReadonlyMap<string, Kept>,
  named: ReadonlySet<string>,
): { covered: Map<string, string[]>; unknown: Set<string>; notKept: NotKept[]; absent: Absent[] } {
  const covered = new Map<string, string[]>()
  const unknown = new Set<string>()
  const notKept: NotKept[] = []
  const absent: Absent[] = []
  const branches = new Map<string, Map<string, Kept>>()
  for (const [id, item] of kept) {
    if (!item.release) {
      covered.set(id, [id])
      continue
    }
    const slot = JSON.stringify([item.release.project, item.release.branch])
    branches.set(slot, (branches.get(slot) ?? new Map<string, Kept>()).set(id, item))
  }
  for (const group of branches.values()) {
    const { project, branch } = group.values().next().value!.release!
    let checkpoint: ReturnType<typeof readCheckpoint>
    try {
      checkpoint = readCheckpoint(home, project, branch)
    } catch (error) {
      throw new Failure(`${plain(reason(error), 2000)} Nothing was signed.`)
    }
    if (!checkpoint) {
      for (const [tip, ids] of chainTips(group)) {
        covered.set(tip, ids)
        unknown.add(tip)
      }
      continue
    }
    // The tool cannot see who signed a release that it does not hold. The person gets a line for it.
    if (!seen.has(checkpoint.id) && !named.has(checkpoint.id))
      absent.push({
        id: checkpoint.id,
        release: `release ${checkpoint.sequence} of ${plain(project, 80)} ${plain(branch, 80)}`,
      })
    const before = provablyBefore(checkpoint.id, seen)
    const chain: string[] = []
    for (const [id, item] of group) {
      if (before.has(id)) chain.push(id)
      // The entry lists each ID that the person names.
      else if (!named.has(id)) notKept.push(notKeptItem(id, item, checkpoint.sequence))
    }
    // Each release of `chain` is on the walk from the accepted release, so the highest one keeps the others.
    const tip = chain.toSorted((a, b) => group.get(b)!.release!.sequence - group.get(a)!.release!.sequence)[0]
    if (tip) covered.set(tip, chain)
  }
  // A named ID also keeps each release before it in its chain, also one after the accepted release. Such a
  // release is kept: it is not in `notKept`.
  const through = new Set<string>()
  for (const id of named) {
    const reach = [...provablyBefore(id, seen)].filter((item) => item !== id && kept.has(item))
    if (!reach.length) continue
    covered.set(id, [...new Set([...(covered.get(id) ?? [id]), ...reach])])
    for (const item of reach) through.add(item)
  }
  return { covered, unknown, notKept: notKept.filter((item) => !through.has(item.id)), absent }
}

function notKeptItem(id: string, item: Kept, accepted: number): NotKept {
  const sequence = item.release!.sequence
  const file = plain(item.file, 400)
  const where = `release ${accepted}, the last release of this branch that this computer accepted`
  if (sequence > accepted)
    return {
      id,
      release: item.line,
      file,
      reason: `This release comes after ${where}.`,
      how: `If you made it, accept it first with xpscapes verify <package> --proof ${file} --accept, or name it with --keep ${id}.`,
    }
  if (sequence === accepted)
    return {
      id,
      release: item.line,
      file,
      reason: `This computer accepted another release ${accepted} of this branch.`,
      how: `If you made this release, name it with --keep ${id}.`,
    }
  return {
    id,
    release: item.line,
    file,
    reason:
      `The proofs in the paths do not show that this release comes before ${where}: it is on a side chain, or ` +
      'a proof between them is missing.',
    how: `Add the missing proofs to the paths, or name it with --keep ${id}.`,
  }
}

const NO_CHECKPOINT =
  'This computer has no record of a release of this branch that you accepted. Check that this is the last ' +
  'release that YOU made.'

export type Sent = { node: string; state: 'stored' | 'present' | 'refused' | 'failed'; reason?: string }

/**
 * Sends the key log to each node. A node that cannot be reached, or that holds another log, does not stop the
 * others: the result names each node with what it did.
 */
export async function send(env: Env, identity: Identity, nodes: readonly string[]): Promise<Sent[]> {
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

/** A key log answer of a node is at most this size. */
const MAX_LOG_ANSWER = 4 * 1024 * 1024

/**
 * `rotate --fetch <node>` (docs/tooling/cli.md, 'A second copy of a key log'): the copy of the own key log that the
 * node stores replaces the local copy when it continues the local copy (`ahead`) or differs from it (`conflict`, the
 * case that `owners approve` refuses). Keep the local copy if the conflict involves a guardian recovery.
 * For other conflicts the command lists the entries it will replace. It signs nothing.
 */
async function fetchLog(env: Env, args: Args, identity: Identity): Promise<number> {
  for (const name of [
    'with',
    'key',
    'backup',
    'pq',
    'recovery',
    'guardian',
    'guardian-threshold',
    'keep',
    'keep-proofs',
    'node',
  ])
    if (args.texts(name).length) throw wrongUse(`--fetch signs nothing: it does not go with --${name}.`)
  for (const name of ['keep-nothing', 'clear-guardians', 'software', 'dry-run', 'offline', 'send'])
    if (args.flag(name)) throw wrongUse(`--fetch signs nothing: it does not go with --${name}.`)
  let address: string
  try {
    address = nodeAddress(args.text('fetch')!)
  } catch (error) {
    throw wrongUse(reason(error))
  }
  const person = identity.config.person
  const node = nodeClient(env.fetch, address)
  const what = `your key log on ${address}`
  const bytes = await node.download('/api/v1/identities/' + encodeURIComponent(person), what, MAX_LOG_ANSWER, 30_000)
  let found: Signed[]
  // Check any reported split against the signed histories before replacing the local copy.
  const answer = parseJson(text(bytes), `answer of ${address}`)
  await checkGuardianNotice(env, node, person, answer)
  try {
    found = logField(answer)
  } catch (error) {
    throw new Failure(`The node did not send a key log: ${plain(reason(error))}. Nothing changed.`)
  }
  const checked = await localLogReader(env.home)(found)
  if (checked.status === 'cannot-verify')
    throw new Failure(
      `This computer cannot check the key log on ${address}: ${plain(checked.reason)}. Nothing changed.`,
      EXIT.unknown,
    )
  if (checked.status !== 'valid')
    throw new Failure(`The key log on ${address} is not valid: ${plain(checked.reason)}. Nothing changed.`)
  const theirs = checked.state
  const mine = identity.state
  const relation = compareLogs(theirs, mine)
  if (relation === 'other-person')
    throw new Failure(`${address} sent the key log of another person. Nothing changed. Do not trust this node.`)
  if (relation === 'same') {
    report(env.io, args.flag('json'), { person, head: mine.head, node: address, changed: false, lost: [] }, [
      `${address} holds the same key log as this computer. Nothing changed.`,
    ])
    return 0
  }
  if (relation === 'behind')
    throw new Failure(
      `${address} holds an older copy of your key log (${theirs.entries.length} entries; you have ` +
        `${mine.entries.length}). Nothing changed. Send yours: xpscapes rotate --send --node ${address}`,
    )
  // `ahead` or `conflict`: the first entry where the two copies differ. For `ahead` nothing is lost.
  let at = 0
  while (at < mine.entries.length && mine.entries[at]!.id === theirs.entries[at]?.id) at++
  // The node may have seen only one side. A guardian recovery in the shared prefix is not a conflict.
  if (
    relation === 'conflict' &&
    [mine, theirs].some((state) => state.entries.slice(at).some(({ entry }) => entry.kind === 'guardian-rotation'))
  )
    throw new Failure(
      `A guardian recovery conflicts with another signed change at entry ${at}. Check both histories with your guardians. Nothing changed.`,
    )
  const lost = mine.entries.slice(at).map(({ id, entry }) => ({
    entry: entry.seq,
    id,
    approves: (entry.anchors ?? []).map((item) => item.id),
  }))
  if (lost.length) {
    env.io.err(`Your key log on this computer differs from the copy of ${address} from entry ${at}.`)
    env.io.err(`These ${lost.length} entries of this computer are lost:`)
    for (const item of lost) {
      env.io.err(`  Entry ${item.entry}  ${item.id}`)
      for (const id of item.approves) env.io.err(`    Approves ${id}`)
    }
  }
  saveKeyLog(env.home, found)
  report(
    env.io,
    args.flag('json'),
    { person, head: theirs.head, node: address, changed: true, entries: theirs.entries.length, lost },
    [
      `Your key log has ${theirs.entries.length} entries now, the copy of ${address}. Head ${theirs.head}`,
      ...(lost.some((item) => item.approves.length)
        ? ['Approve again each change of owners that a lost entry approved: xpscapes owners approve <file>.']
        : []),
    ],
  )
  return 0
}

/**
 * The recovery key signs the bytes of a new entry, then each device key that the entry adds (`added`, in the order
 * of the devices of the entry): a reader needs the proof that the person holds each new device. The longer log
 * must pass the check of a reader. It writes nothing: the caller stores the log with `saveKeyLog` and sends it with
 * `send`. `xpscapes owners approve` uses the same steps, with no added device.
 */
export async function signEntry(
  env: Env,
  identity: Identity,
  key: KeyFile,
  bytes: Uint8Array,
  added: readonly KeyFile[],
): Promise<{ log: Signed[]; state: LogState }> {
  // The added devices sign first and the recovery key last: a person uses the recovery key least, so a device that
  // fails must not cost its touch. The stored order stays [recovery key, added devices in the order of the entry].
  const devices: string[] = []
  for (const device of added) devices.push(await signChecked(env.signer, device, KEYLOG_NAMESPACE, bytes))
  const signatures = [await signChecked(env.signer, key, KEYLOG_NAMESPACE, bytes), ...devices]
  const log: Signed[] = [...identity.log, { bytes, signatures }]
  const result = await localLogReader(env.home)(log)
  if (result.status === 'cannot-verify')
    throw new Failure(
      `This computer cannot check the new key log: ${plain(result.reason)}. Nothing was written.`,
      EXIT.unknown,
    )
  if (result.status !== 'valid' || result.state.person !== identity.config.person)
    throw new Failure(
      `The new key log does not pass its own check: ${result.status === 'valid' ? 'another person' : plain(result.reason)}. Nothing was written.`,
    )
  return { log, state: result.state }
}

export const run: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, USAGE, {
    with: { type: 'string' },
    key: { type: 'string' },
    backup: { type: 'string' },
    pq: { type: 'string' },
    recovery: { type: 'string', multiple: true },
    guardian: { type: 'string', multiple: true },
    'guardian-threshold': { type: 'string' },
    'clear-guardians': { type: 'boolean' },
    'keep-proofs': { type: 'string', multiple: true },
    keep: { type: 'string', multiple: true },
    'keep-nothing': { type: 'boolean' },
    software: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    node: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
    send: { type: 'boolean' },
    fetch: { type: 'string' },
  })
  if (!args) return 0
  const identity = await loadIdentity(env.home)
  const person = identity.config.person
  if (args.text('fetch') !== undefined) return fetchLog(env, args, identity)
  if (args.flag('offline') && (args.flag('send') || args.texts('node').length))
    throw wrongUse('--offline does not go with --send or --node.')
  const nodes = nodesOf(identity, args)
  if (args.flag('send')) {
    for (const name of [
      'with',
      'key',
      'backup',
      'pq',
      'recovery',
      'guardian',
      'guardian-threshold',
      'keep',
      'keep-proofs',
    ])
      if (args.texts(name).length) throw wrongUse(`--send changes nothing: it does not go with --${name}.`)
    for (const name of ['keep-nothing', 'clear-guardians', 'software', 'dry-run'])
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

  const clearGuardians = args.flag('clear-guardians')
  if (clearGuardians && (args.texts('guardian').length || args.text('guardian-threshold') !== undefined))
    throw wrongUse('--clear-guardians does not go with --guardian or --guardian-threshold.')
  const givenGuardians = readGuardianArgs(args, person)
  const guardiansOption = clearGuardians ? null : givenGuardians
  const effectiveGuardians = clearGuardians ? undefined : (givenGuardians ?? before.entry.guardians)

  const withPath = args.text('with')
  if (!withPath) throw wrongUse('Give the recovery key that signs the change with --with <file>.\n\n' + USAGE)
  const recoveryKey = readKeyFile(resolve(env.cwd, withPath))
  const { primary, backup, pq, devices } = readDeviceArgs(args, env.cwd, USAGE, {
    requireRecovery: effectiveGuardians === undefined,
  })
  const next = readRecoveryArgs(args, env.cwd, USAGE, { required: effectiveGuardians === undefined })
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
  if (added.some((line) => devicesEver.has(line)))
    throw new Failure(
      'A device key that an earlier entry removed cannot be added again. Use a new device key. Nothing was signed.',
    )
  if (next.keys.some((key) => devicesEver.has(key.line)))
    throw new Failure(
      'A recovery key cannot be a device key, also not a device key that you remove or removed. A thief of the ' +
        'device could then change your key log. Use a separate key and keep it in a safe place.',
    )
  // The other direction: a key that changed the log is known. A reader refuses it as a device key.
  const revealed = new Set(
    identity.state.entries.flatMap((item) => (item.entry.reveals ?? []).map((key) => keyLine(key))),
  )
  if (lines.some((line) => revealed.has(line)))
    throw new Failure(
      'A key that changed your key log before cannot be a device key. Its public part is known. Use another key ' +
        'for the device. Nothing was signed.',
    )
  // Each added device signs the entry. A device that this computer cannot sign with is refused before any key signs.
  const addedKeys = devices.filter((key) => added.includes(key.line))
  for (const key of addedKeys)
    if (!env.signer.holds(key))
      throw new Failure(
        `The device key ${plain(key.path)} is not on this computer: only its public part is here. A device that ` +
          'the change adds must be present and sign the entry once. Give the file that ssh-keygen made for the ' +
          'key, not only its .pub file. Nothing was signed.',
      )
  // The recovery key signs last, so a recovery key that cannot sign would cost the touch of each added device.
  if (!env.signer.holds(recoveryKey))
    throw new Failure(
      `The recovery key ${plain(recoveryKey.path)} is not on this computer: only its public part is here. It signs ` +
        'the change. Give the file that ssh-keygen made for the key, not only its .pub file. Nothing was signed.',
    )
  const { kept: described, seen } = removed.length
    ? await keptReleases(
        args.texts('keep-proofs').map((path) => resolve(env.cwd, path)),
        person,
        removed,
      )
    : { kept: new Map<string, Kept>(), seen: new Map<string, Kept>() }
  const { covered, unknown, notKept, absent } = chooseKept(env.home, described, seen, new Set(args.texts('keep')))
  // Each release that the entry keeps, also through a later kept ID. Two releases after the accepted one with one
  // number are not kept: each is shown below. `chainTips` gives each release of a chain with twins a tip, so twins
  // on a branch with no accepted release are in this set.
  refuseTwins(new Set([...[...covered.values()].flat(), ...args.texts('keep')]), seen)
  const entry = await rotationEntry(
    before,
    recoveryKey.line,
    lines,
    next.keys.map((key) => key.line),
    removed.length ? [...args.texts('keep'), ...covered.keys()] : [],
    guardiansOption !== undefined ? { guardians: guardiansOption } : undefined,
  )
  const bytes = encodeEntry(entry)
  if (bytes.byteLength > MAX_ENTRY_BYTES)
    throw new Failure(
      `The new entry is larger than ${MAX_ENTRY_BYTES / 1024} KiB, the most that a node takes. It keeps ` +
        `${entry.retain.length} statements and names ${entry.next.length} next recovery keys. Keep fewer.`,
    )
  const listed = new Set(entry.retain)
  // The releases before a kept ID in its chain that the entry does not list.
  const earlier = (id: string) => (covered.get(id) ?? []).filter((item) => !listed.has(item)).length
  // A release can be before two kept IDs: it counts once.
  const chained = new Set(entry.retain.flatMap((id) => covered.get(id) ?? []).filter((item) => !listed.has(item))).size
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
      `  ${added.includes(key.line) ? 'Add   ' : 'Keep  '}  ${key.type}  ${await print(key.line)}  ${plain(key.path)}`,
    )
  for (const line of removed) env.io.err(`  Remove  ${line.slice(0, line.indexOf(' '))}  ${await print(line)}`)
  if (entry.guardians) env.io.err(guardianNotice(entry.guardians, givenGuardians !== undefined))
  else if (clearGuardians && before.entry.guardians) env.io.err('Social guardian recovery is cleared in this entry.')
  for (const key of next.keys) env.io.err(`  Next recovery  ${key.type}  ${await print(key.line)}`)
  if (removed.length) {
    env.io.err(`  Statements of removed devices that you keep: ${entry.retain.length + chained}`)
    for (const id of entry.retain) {
      const count = earlier(id)
      const chain = count ? `, and the ${count} releases before it in its chain` : ''
      const item = described.get(id) ?? seen.get(id)
      env.io.err(`    Keep  ${item?.line ?? 'a statement'}${chain}  ${id}`)
      if (unknown.has(id)) env.io.err(`          ${NO_CHECKPOINT}`)
    }
    if (chained)
      env.io.err(
        '  A reader accepts a release before a kept release only with the proofs of the releases between. ' +
          'Keep each releases folder whole.',
      )
    if (notKept.length) {
      env.io.err(`  Releases of removed devices that you do not keep: ${notKept.length}`)
      for (const item of notKept) {
        env.io.err(`    Do not keep  ${item.release}  ${item.id}`)
        env.io.err(`          ${item.file}`)
        env.io.err(`          ${item.reason}`)
        env.io.err(`          ${item.how}`)
      }
    }
    for (const item of absent) {
      env.io.err(`  The paths hold no proof of ${item.release}, which this computer accepted  ${item.id}`)
      env.io.err(
        '          If a removed device signed it, readers refuse it after this change. Add the folder of its ' +
          `proof to --keep-proofs, or name it with --keep ${item.id}.`,
      )
    }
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
    chained,
    notKept: notKept.map((item) => ({ id: item.id, release: item.release, reason: item.reason })),
    acceptedWithNoProof: absent,
    suites: entry.suites,
  }
  if (args.flag('dry-run')) {
    report(env.io, args.flag('json'), { ...summary, head: identity.state.head, dryRun: true }, [
      'This was a dry run. Nothing was signed and nothing was written.',
    ])
    return 0
  }
  // A key that the signer refuses before it asks it is refused here, before the first key signs.
  for (const item of [recoveryKey, ...addedKeys]) {
    const refusal = env.signer.refusal?.(item)
    if (refusal !== undefined) throw new Failure(`${plain(item.path)}: ${refusal} Nothing was signed.`)
  }
  if (addedKeys.length) env.io.err('Each added device now signs the entry once.')
  env.io.err(`${addedKeys.length ? 'Then the' : 'The'} recovery key ${plain(recoveryKey.path)} signs the change.`)

  const { log, state } = await signEntry(env, identity, recoveryKey, bytes, addedKeys)
  // The identity file first, then the key log. When the process stops between the two writes, the key log is
  // still the old one: the same command with the same recovery key then finishes the change.
  const files = identityFiles(env.home)
  writeWhole(files.config, jsonText(readConfig(config)))
  saveKeyLog(env.home, log)
  // The change is made. From here on a fault is a warning: the person can send the key log again.
  const sent = args.flag('offline') ? [] : await send(env, { config, log, state }, nodes)
  if (args.flag('offline')) env.io.err('No node got the key log. Send it with xpscapes rotate --send.')
  else if (!nodes.length) env.io.err(NO_NODE)
  report(env.io, args.flag('json'), { ...summary, head: state.head, keylog: files.keylog, sent }, [
    `Your key log has ${state.entries.length} entries now. Head ${state.head}`,
    `Added ${added.length} device keys, removed ${removed.length}, kept ${entry.retain.length + chained} statements.`,
    `Give the file ${files.keylog} to each person who checks your releases. They add it with ` +
      'xpscapes contact add.',
  ])
  return 0
}
