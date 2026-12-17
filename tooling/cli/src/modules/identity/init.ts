import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { KEYLOG_NAMESPACE, encodeEntry, fingerprint, readPublicKey, verifyLog, type Signed } from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { hasControl } from '../shared/_domain/plain.ts'
import { report } from '../shared/_services/io.ts'
import { inceptionEntry } from './_domain/entry.ts'
import { readKeyFile, readPublicFile, type KeyFile } from './_domain/keys.ts'
import { deviceKeys, hasIdentity, identityFiles, loadIdentity, saveIdentity } from './_repo/home.ts'
import { nodeAddress, readConfig, type IdentityConfig } from './_schemas/config.ts'
import { signChecked } from './_services/signer.ts'

const USAGE = `xpscapes init --key <file> --recovery <public key file> [options]
xpscapes init --show [--json]

Makes your identity. Its ID is the hash of the first entry of your key log, so it depends on no host and no name.

  --key <file>        Your hardware key: the file that ssh-keygen made for it. Make it with
                      ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f <file>
  --backup <file>     A second hardware key that can also sign for you.
  --pq <file>         A hybrid post-quantum key file (ssh-keygen -t mldsa44-ed25519 -f <file>).
  --recovery <file>   The PUBLIC key of a key that you keep away from this computer. Only this key can change
                      your key log later, for example after you lose a device. You can give more than one.
  --label <text>      A name for you on this computer: 1 to 100 characters on one line.
  --node <address>    A node that you publish to. You can give more than one.
  --software          Accept a key file in place of a hardware key. Such an identity cannot prove that a
                      person signed.
  --show              Print the identity that this computer holds.

Each device key signs the first entry once. A hardware key asks for its PIN and a touch. The tool never sees a
key or a PIN, and the private folder ($XPSCAPES_HOME, or .xpscapes in your home folder) holds neither.`

const isHybrid = (key: { type: string }) => key.type.startsWith('ssh-mldsa44-ed25519')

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
      nodes: identity.config.nodes,
    },
    [
      `${identity.config.label}  ${identity.config.person}`,
      `Key log: ${identity.state.entries.length} entries, head ${identity.state.head}`,
      ...devices.map((d) => `  Device  ${d.type}  ${d.fingerprint}  ${d.file ?? '(its file is not on this computer)'}`),
      `  Recovery keys committed: ${head.next.length}`,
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
  const at = (path: string) => resolve(env.cwd, path)
  const primaryPath = args.text('key')
  if (!primaryPath) throw new Failure('Give your key with --key <file>.\n\n' + USAGE, 2)
  if (!args.texts('recovery').length)
    throw new Failure('Give the public part of a recovery key with --recovery <file>.\n\n' + USAGE, 2)
  const software = args.flag('software')

  const primary = readKeyFile(at(primaryPath))
  const backupPath = args.text('backup')
  const backup = backupPath ? readKeyFile(at(backupPath)) : undefined
  for (const key of [primary, backup])
    if (key && !key.hardware && !software)
      throw new Failure(
        `${key.path} is a key file, not a hardware key. A key file can sign with no person present. ` +
          'Use a hardware key, or add --software to accept this.',
      )
  const pqPath = args.text('pq')
  const pq = pqPath ? readKeyFile(at(pqPath)) : undefined
  if (pq && !isHybrid(pq))
    throw new Failure(`${pq.path} has the type ${pq.type}. Give --pq a hybrid key: ssh-keygen -t mldsa44-ed25519.`)

  const exposed: string[] = []
  const recovery = args.texts('recovery').map((path) => {
    const file = at(path)
    const publicFile = file.endsWith('.pub') || !existsSync(file + '.pub') ? file : file + '.pub'
    const key = readPublicFile(publicFile)
    // `ssh-keygen` writes the private part beside the public part, with no `.pub`.
    if (publicFile.endsWith('.pub') && existsSync(publicFile.slice(0, -'.pub'.length)))
      exposed.push(publicFile.slice(0, -'.pub'.length))
    return key
  })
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

  const devices: KeyFile[] = [primary, ...(backup ? [backup] : []), ...(pq ? [pq] : [])]
  const entry = await inceptionEntry(
    devices.map((key) => key.line),
    recovery.map((key) => key.line),
  )
  const bytes = encodeEntry(entry)

  env.io.err('You make a new identity with these keys.')
  for (const key of devices) env.io.err(`  Device    ${key.type}  ${await print(key.line)}  ${key.path}`)
  for (const key of recovery) env.io.err(`  Recovery  ${key.type}  ${await print(key.line)}`)
  for (const path of exposed)
    env.io.err(`The private part of a recovery key is on this computer: ${path}. Move it to a safe place soon.`)
  env.io.err('Keep each recovery key away from this computer. Each device now signs the first entry once.')
  if (!pq) env.io.err('You gave no hybrid key (--pq): your releases will have no post-quantum signature.')
  else
    env.io.err(
      'The hybrid key (--pq) is a key file. It adds a post-quantum signature. It cannot prove that a person ' +
        'signed. Protect it with a passphrase.',
    )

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
