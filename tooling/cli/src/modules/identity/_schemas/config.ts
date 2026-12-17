import { isAbsolute } from 'node:path'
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
  /** The nodes that the person publishes to, as `https://` addresses. */
  nodes: string[]
}

function keyPath(input: unknown, name: string): string {
  const path = string(input, name)
  if (!isAbsolute(path)) throw Error(`${name} must be a full path.`)
  return path
}

export function nodeAddress(input: unknown): string {
  const value = string(input, 'A node', 2048)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw Error(`${value} is not an address.`)
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    throw Error(`${value} must use https. Plain http is for this computer only.`)
  if (url.username || url.password || url.search || url.hash) throw Error(`${value} must be a plain address.`)
  return url.origin + url.pathname.replace(/\/+$/, '')
}

export function readConfig(input: unknown): IdentityConfig {
  const c = record(input, ['person', 'label', 'primaryKeyPath', 'nodes'], ['backupKeyPath', 'pqKeyPath'])
  return {
    person: matching(c.person, 'person', PERSON),
    label: string(c.label, 'label', 200),
    primaryKeyPath: keyPath(c.primaryKeyPath, 'primaryKeyPath'),
    ...(c.backupKeyPath === undefined ? {} : { backupKeyPath: keyPath(c.backupKeyPath, 'backupKeyPath') }),
    ...(c.pqKeyPath === undefined ? {} : { pqKeyPath: keyPath(c.pqKeyPath, 'pqKeyPath') }),
    nodes: list(c.nodes, 'nodes', 16).map(nodeAddress),
  }
}
