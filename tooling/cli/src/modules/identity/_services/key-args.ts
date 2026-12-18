import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Args } from '../../shared/args.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { readKeyFile, readPublicFile, type KeyFile } from '../_domain/keys.ts'

/** The device keys that a person names on the command line, for a new identity and for a change of the key log. */
export type DeviceArgs = {
  primary: KeyFile
  backup?: KeyFile
  pq?: KeyFile
  /** In the order of the key log: the first hardware key, the second one, the hybrid key. */
  devices: KeyFile[]
}

const NO_RECOVERY = 'Give the public part of a recovery key with --recovery <file>.\n\n'

export const isHybrid = (key: { type: string }) => key.type === 'ssh-mldsa44-ed25519'

/**
 * Reads --key, --backup and --pq. A key file in the place of a hardware key is refused unless the person adds
 * --software: such a key can sign with no person present.
 */
export function readDeviceArgs(args: Args, cwd: string, usage: string): DeviceArgs {
  const at = (path: string) => resolve(cwd, path)
  const primaryPath = args.text('key')
  if (!primaryPath) throw new Failure('Give your key with --key <file>.\n\n' + usage, 2)
  // Each command that names devices also needs --recovery. A missing option is a wrong use before a file is read.
  if (!args.texts('recovery').length) throw new Failure(NO_RECOVERY + usage, 2)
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
  // One key twice would sign twice, and the key log refuses an entry that names one device key twice. Keys compare
  // as key lines: each key has one line. This runs before any key signs.
  const devices = [primary, ...(backup ? [backup] : []), ...(pq ? [pq] : [])]
  for (const [place, key] of devices.entries()) {
    const first = devices.findIndex((other) => other.line === key.line)
    if (first !== place)
      throw new Failure(
        `You gave one device key more than once: ${plain(devices[first]!.path)} and ${plain(key.path)} hold the ` +
          'same key. Give each device key once (--key, --backup, --pq). Nothing was signed.',
      )
  }
  return {
    primary,
    ...(backup ? { backup } : {}),
    ...(pq ? { pq } : {}),
    devices,
  }
}

/** The public keys that --recovery names, and what the tool found beside them on this computer. */
export type RecoveryArgs = {
  keys: Omit<KeyFile, 'path'>[]
  /** Private parts of key files that are on this computer. */
  exposed: string[]
  /** Handles of hardware keys. A handle cannot sign without the token. */
  handles: string[]
}

export function readRecoveryArgs(args: Args, cwd: string, usage: string): RecoveryArgs {
  if (!args.texts('recovery').length) throw new Failure(NO_RECOVERY + usage, 2)
  const exposed: string[] = []
  const handles: string[] = []
  const keys = args.texts('recovery').map((path) => {
    const file = resolve(cwd, path)
    const publicFile = file.endsWith('.pub') || !existsSync(file + '.pub') ? file : file + '.pub'
    const key = readPublicFile(publicFile)
    // `ssh-keygen` writes a second file beside the public part, with no `.pub`. For a key file it is the
    // private part. For a hardware key it is only a handle: it cannot sign without the token.
    const beside = publicFile.endsWith('.pub') ? publicFile.slice(0, -'.pub'.length) : undefined
    if (beside !== undefined && existsSync(beside)) (key.hardware ? handles : exposed).push(beside)
    return key
  })
  return { keys, exposed, handles }
}

/**
 * What the person must know about the recovery keys and the hybrid key before a key signs. `removesHybrid`: a
 * change of the key log removes the hybrid key that the person had.
 */
export function keyNotes(recovery: RecoveryArgs, pq: KeyFile | undefined, removesHybrid = false): string[] {
  return [
    ...recovery.exposed.map(
      (path) => `The private part of a recovery key is on this computer: ${path}. Move it to a safe place soon.`,
    ),
    ...recovery.handles.map(
      (path) =>
        `${path} is the handle of your hardware recovery key. It cannot sign without the token. ` +
        'Keep the token in a safe place, away from this computer.',
    ),
    pq
      ? 'The hybrid key (--pq) is a key file. It adds a post-quantum signature. It cannot prove that a person ' +
        'signed. Protect it with a passphrase.'
      : removesHybrid
        ? 'This change removes your hybrid key (--pq). A project whose policy asks for a post-quantum signature ' +
          'then gets no new release from you until a later change adds a hybrid key again.'
        : 'You gave no hybrid key (--pq): your releases will have no post-quantum signature.',
  ]
}
