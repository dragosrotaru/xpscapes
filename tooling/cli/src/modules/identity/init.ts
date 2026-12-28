import {
  GUARDIAN_CONSENT_WARNING,
  KEYLOG_NAMESPACE,
  encodeEntry,
  fingerprint,
  readPublicKey,
  verifyLog,
  type Signed,
} from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { hasControl, plain } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { inceptionEntry } from './_domain/entry.ts'
import { deviceKeys, hasIdentity, identityFiles, loadIdentity, saveIdentity } from './_repo/home.ts'
import { nodeAddress, readConfig, type IdentityConfig } from './_schemas/config.ts'
import { keyNotes, readDeviceArgs, readGuardianArgs, readRecoveryArgs } from './_services/key-args.ts'
import { signChecked } from './_services/signer.ts'

const USAGE = `xpscapes init --key <file> --recovery <public key file> [options]
xpscapes init --key <file> --guardian <keylog1:...> --guardian <keylog1:...> [--guardian-threshold <k>] [options]
xpscapes init --show [--json]

Makes your identity. Its ID is the hash of the first entry of your key log, so it depends on no host and no name.

  --key <file>                Your hardware key: the file that ssh-keygen made for it. Make it with
                              ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f <file>
  --backup <file>             A second hardware key that can also sign for you.
  --pq <file>                 A hybrid post-quantum key file (ssh-keygen -t mldsa44-ed25519 -f <file>).
  --recovery <file>           The PUBLIC key of a key that you keep away from this computer. Only this key can
                              change your key log later, for example after you lose a device. You can give more
                              than one. May be omitted only when --guardian is set.
  --guardian <keylog1:...>    A trusted person who can help recover your identity. Give at least 2.
  --guardian-threshold <k>    How many guardians must agree to recover your identity (2 <= k <= guardians).
  --label <text>              A name for you on this computer: 1 to 100 characters on one line.
  --node <address>            A node that you publish to. You can give more than one.
  --software                  Accept a key file in place of a hardware key. Such an identity cannot prove that a
                              person signed.
  --show                      Print the identity that this computer holds.

Each device key signs the first entry once. A hardware key asks for its PIN and a touch. The tool never sees a
key or a PIN, and the private folder ($XPSCAPES_HOME, or .xpscapes in your home folder) holds neither.

Note on social guardians: guardians who agree can replace every key in your identity at once. The only defense
is your own recovery key used in time, which freezes the account on a fork.`

const MAX_LABEL = 100

/** The reason why a text cannot be the label, or nothing when it can. */
function labelProblem(label: string): string | undefined {
  if (!label.trim()) return 'The label is empty.'
  if ([...label].length > MAX_LABEL) return `The label is longer than ${MAX_LABEL} characters.`
  if (hasControl(label)) return 'The label holds a line break or a control character.'
  return undefined
}

/** The label from --label. With no --label, the name of the user, or "me" when that name cannot be a label. */
function readLabel(given: string | undefined, user: string | undefined): string {
  if (given === undefined) return user !== undefined && !labelProblem(user) ? user : 'me'
  const problem = labelProblem(given)
  if (problem) throw wrongUse(`${problem} Give --label 1 to ${MAX_LABEL} characters on one line.`)
  return given
}

async function print(line: string): Promise<string> {
  return fingerprint(readPublicKey(line).blob)
}

async function show(env: Env, json: boolean): Promise<number> {
  const identity = await loadIdentity(env.home)
  const head = identity.state.entries.at(-1)!.entry
  const here = deviceKeys(identity)
  const devices = await Promise.all(
    head.devices.map(async (line) => ({
      type: line.slice(0, line.indexOf(' ')),
      fingerprint: await print(line),
      file: here.find((key) => key.line === line)?.path ?? null,
    })),
  )
  report(
    env.io,
    json,
    {
      person: identity.config.person,
      label: identity.config.label,
      head: identity.state.head,
      entries: identity.state.entries.length,
      suites: head.suites,
      devices,
      recoveryKeys: head.next.length,
      ...(head.guardians ? { guardians: head.guardians } : {}),
      nodes: identity.config.nodes,
    },
    [
      // The companion app writes the identity file too: its label and paths are printed plain.
      `${plain(identity.config.label)}  ${identity.config.person}`,
      `Key log: ${identity.state.entries.length} entries, head ${identity.state.head}`,
      ...devices.map(
        (d) =>
          `  Device  ${d.type}  ${d.fingerprint}  ${d.file === null ? '(its file is not on this computer)' : plain(d.file)}`,
      ),
      `  Recovery keys committed: ${head.next.length}`,
      ...(head.guardians
        ? [
            `  Guardians: ${head.guardians.threshold} of ${head.guardians.members.length} (${head.guardians.members.join(', ')})`,
          ]
        : []),
      ...identity.config.nodes.map((node) => `  Node  ${node}`),
    ],
  )
  return 0
}

export const run: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, USAGE, {
    key: { type: 'string' },
    backup: { type: 'string' },
    pq: { type: 'string' },
    recovery: { type: 'string', multiple: true },
    guardian: { type: 'string', multiple: true },
    'guardian-threshold': { type: 'string' },
    label: { type: 'string' },
    node: { type: 'string', multiple: true },
    software: { type: 'boolean' },
    show: { type: 'boolean' },
  })
  if (!args) return 0
  if (args.flag('show')) return show(env, args.flag('json'))

  if (hasIdentity(env.home)) {
    const { config } = await loadIdentity(env.home)
    throw new Failure(
      `This computer holds an identity already: ${config.person}. This command never replaces it. ` +
        'Run xpscapes init --show to see it.',
    )
  }
  const guardians = readGuardianArgs(args)
  const { primary, backup, pq, devices } = readDeviceArgs(args, env.cwd, USAGE, {
    requireRecovery: guardians === undefined,
  })
  const recovered = readRecoveryArgs(args, env.cwd, USAGE, { required: guardians === undefined })
  const recovery = recovered.keys
  const nodes = args.texts('node').map((node) => {
    try {
      return nodeAddress(node)
    } catch (error) {
      throw new Failure(error instanceof Error ? error.message : String(error), 2)
    }
  })

  const label = readLabel(args.text('label'), env.vars.USER)
  const draft: IdentityConfig = {
    person: 'keylog1:' + '0'.repeat(64),
    label,
    primaryKeyPath: primary.path,
    ...(backup ? { backupKeyPath: backup.path } : {}),
    ...(pq ? { pqKeyPath: pq.path } : {}),
    nodes,
  }
  // The identity file is checked before the first signature, so that a refusal costs no touch and writes nothing.
  try {
    readConfig(draft)
  } catch (error) {
    throw wrongUse(`The identity cannot be saved with these arguments: ${reason(error)}`)
  }

  const entry = await inceptionEntry(
    devices.map((key) => key.line),
    recovery.map((key) => key.line),
    guardians ? { guardians } : undefined,
  )
  const bytes = encodeEntry(entry)

  env.io.err('You make a new identity with these keys.')
  for (const key of devices) env.io.err(`  Device    ${key.type}  ${await print(key.line)}  ${plain(key.path)}`)
  for (const key of recovery) env.io.err(`  Recovery  ${key.type}  ${await print(key.line)}`)
  if (guardians) {
    env.io.err(`  Guardians (${guardians.threshold} of ${guardians.members.length}):`)
    for (const member of guardians.members) env.io.err(`    ${member}`)
    env.io.err(`  Warning: ${GUARDIAN_CONSENT_WARNING}`)
  }
  for (const note of keyNotes(recovered, pq)) env.io.err(note)
  // The same early refusals as rotate: each device signs, so each must be on this computer, and a hardware key
  // needs a person at a terminal. A refusal here costs no touch and writes nothing.
  for (const key of devices)
    if (!env.signer.holds(key))
      throw new Failure(
        `The device key ${plain(key.path)} is not on this computer: only its public part is here. Each device ` +
          'of a new identity must be present and sign the first entry once. Give the file that ssh-keygen made ' +
          'for the key, not only its .pub file. Nothing was signed.',
      )
  for (const key of devices) {
    const refusal = env.signer.refusal?.(key)
    if (refusal !== undefined) throw new Failure(`${plain(key.path)}: ${refusal} Nothing was signed.`)
  }
  env.io.err('Keep each recovery key away from this computer. Each device now signs the first entry once.')

  const signatures: string[] = []
  for (const key of devices) signatures.push(await signChecked(env.signer, key, KEYLOG_NAMESPACE, bytes))
  const log: Signed[] = [{ bytes, signatures }]
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw new Failure(`The new key log does not pass its own check: ${result.reason}`)

  const config: IdentityConfig = { ...draft, person: result.state.person }
  saveIdentity(env.home, config, log)
  report(
    env.io,
    args.flag('json'),
    { person: config.person, head: result.state.head, label: config.label, suites: entry.suites, home: env.home },
    [
      `Your identity: ${config.person}`,
      `Stored in ${identityFiles(env.home).config}`,
      'Next: xpscapes new <folder> makes a Scape. xpscapes doctor checks this computer.',
    ],
  )
  return 0
}
