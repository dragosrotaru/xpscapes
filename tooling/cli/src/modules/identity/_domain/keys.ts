import { KEY_TYPES, XPSCAPES_APPLICATION, isHardwareSuite, keyLine, readPublicKey, suiteInfo } from '../../../deps.ts'
import { text } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { readText } from '../../shared/_services/files.ts'

/** A key that `ssh-keygen` can sign with. The tool reads only its public part. */
export type KeyFile = {
  /** The file that `ssh-keygen` signs with: the key, or the handle of a key inside a hardware token. */
  path: string
  /** The `.pub` line with no comment: the form of the key in a key log. */
  line: string
  type: string
  /** True for a key inside a hardware token. Only such a key can prove a touch and a PIN. */
  hardware: boolean
  /** The application of a hardware key, as `ssh:xpscapes`. */
  application?: string
}

const MAX_PUBLIC_KEY = 16 * 1024

/** The length-prefixed fields of an SSH key blob. */
function fields(blob: Uint8Array): Uint8Array[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const out: Uint8Array[] = []
  for (let at = 0; at < blob.length;) {
    if (at + 4 > blob.length) throw Error('The key is cut short.')
    const size = view.getUint32(at)
    at += 4
    if (at + size > blob.length) throw Error('The key is cut short.')
    out.push(blob.subarray(at, at + size))
    at += size
  }
  return out
}

/** Reads one public key line. Gives its form for a key log and, for a hardware key, its application. */
export function readKeyLine(line: string, from: string): Omit<KeyFile, 'path'> {
  let type: string
  let clean: string
  let application: string | undefined
  try {
    const key = readPublicKey(line)
    type = key.type
    clean = keyLine(line)
    if (suiteInfo(type)?.requiresApplication === true) application = text(fields(key.blob).at(-1)!)
  } catch (error) {
    throw new Failure(`${from} is not a public key: ${reason(error)}`)
  }
  if (!(KEY_TYPES as readonly string[]).includes(type))
    throw new Failure(`${from} has the key type ${plain(type, 80)}. Use one of: ${KEY_TYPES.join(', ')}.`)
  const hardware = isHardwareSuite(type)
  if (hardware && application !== XPSCAPES_APPLICATION)
    throw new Failure(
      `${from} is a hardware key for the application ${plain(application ?? '', 80)}. The tool takes only a hardware key for the application ${XPSCAPES_APPLICATION}. Make one with ssh-keygen -O application=${XPSCAPES_APPLICATION}.`,
    )
  return { line: clean, type, hardware, ...(application === undefined ? {} : { application }) }
}

/** Reads the first key line of a `.pub` file. */
export function readPublicFile(path: string): Omit<KeyFile, 'path'> {
  const content = readText(path, MAX_PUBLIC_KEY, 'public key')
  const line = content.split(/\r?\n/).find((item) => item.trim() && !item.startsWith('#'))
  if (!line) throw new Failure(`${path} holds no public key.`)
  return readKeyLine(line, path)
}

/**
 * A key to sign with, from the path of the key file or of its `.pub` file. The public part must be in
 * `<key>.pub`, as `ssh-keygen` writes it.
 */
export function readKeyFile(path: string): KeyFile {
  const key = path.endsWith('.pub') ? path.slice(0, -'.pub'.length) : path
  return { path: key, ...readPublicFile(key + '.pub') }
}
