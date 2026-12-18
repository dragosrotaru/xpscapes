import { isAbsolute } from 'node:path'
import { nodeOrigin } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON, list, matching, record, string } from '../../shared/_domain/shape.ts'

/**
 * `identity/config.json` in the private folder. It holds no secret: only the ID of the person, a label, and
 * where the key files are. The companion app reads and writes the same file.
 */
export type IdentityConfig = {
  person: string
  label: string
  /** The first hardware key: the handle file that `ssh-keygen` made. Its public part is in `<path>.pub`. */
  primaryKeyPath: string
  /** A second hardware key that is also a device. It is never the recovery key. */
  backupKeyPath?: string
  /** The hybrid post-quantum key file. */
  pqKeyPath?: string
  /** The nodes that the person publishes to, as origins: `https://` and a host, with no path. */
  nodes: string[]
}

function keyPath(input: unknown, name: string): string {
  const path = string(input, name)
  if (!isAbsolute(path)) throw Error(`${name} must be a full path.`)
  return path
}

/**
 * The origin of a node: the shared rule of the protocol package. An address with a path is refused: the origin of
 * a node never has a path, and a node that a person names with a path never passes the origin check of publish.
 */
export function nodeAddress(input: unknown): string {
  const value = string(input, 'A node')
  try {
    return nodeOrigin(value)
  } catch (error) {
    throw Error(`${plain(value, 200)}: ${(error as Error).message}`, { cause: error })
  }
}

/**
 * A node of the identity file. A bad address, for example one with a path, gets a message that names the file and
 * the address and says what to change. The tool does not change the file itself: a path can name another node.
 */
function configNode(input: unknown): string {
  if (typeof input !== 'string' || !input.length)
    throw Error('The list "nodes" of identity/config.json has a value that is not a text. Change it in that file.')
  try {
    return nodeAddress(input)
  } catch (error) {
    const shared = (error as Error).cause instanceof Error ? ((error as Error).cause as Error) : (error as Error)
    throw Error(
      `The list "nodes" of identity/config.json has the address ${plain(input, 200)}. ${shared.message} ` +
        'Change the address in that file.',
      { cause: error },
    )
  }
}

export function readConfig(input: unknown): IdentityConfig {
  const c = record(input, ['person', 'label', 'primaryKeyPath', 'nodes'], ['backupKeyPath', 'pqKeyPath'])
  return {
    person: matching(c.person, 'person', PERSON),
    label: string(c.label, 'label', 200),
    primaryKeyPath: keyPath(c.primaryKeyPath, 'primaryKeyPath'),
    ...(c.backupKeyPath === undefined ? {} : { backupKeyPath: keyPath(c.backupKeyPath, 'backupKeyPath') }),
    ...(c.pqKeyPath === undefined ? {} : { pqKeyPath: keyPath(c.pqKeyPath, 'pqKeyPath') }),
    nodes: list(c.nodes, 'nodes', 16).map(configNode),
  }
}
