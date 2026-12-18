/**
 * The one rule for the address of a node. A node is a single origin: a scheme, a host and a port. A signature
 * and a release name this origin, so each program must read an address in the same way.
 */

export const MAX_NODE_ADDRESS = 2048

/** Hosts that can use plain http. They are this computer only. */
const LOCAL_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]']

/** A space, a backslash, a control character or an invisible format character. */
const BAD_CHARACTER = /[\s\\\p{Cc}\p{Cf}]/u

/** A scheme, "//", a host part with no "/", and at most one "/". Group 1 is the host part, group 2 the path. */
const RAW_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)(\/.*)?$/i

/** An IPv4 host as the URL parser writes it. */
const IPV4 = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/

export type NodeOriginOptions = {
  /**
   * Take plain http for each host. Only a node uses this, for its own address on a network that its operator
   * trusts (a home network, or behind a proxy that adds TLS). A client never sets it: a client takes plain
   * http for this computer only.
   */
  allowPlainHttp?: boolean
}

/**
 * Returns the origin of a node address: the scheme and the host in lower case, and the port when it is not the
 * default port. The origin has no trailing slash. Throws an Error with a short reason when the address is not
 * valid. An address with a path is not valid: the origin of a node never has a path.
 */
export function nodeOrigin(input: string, options: NodeOriginOptions = {}): string {
  if (typeof input !== 'string' || !input.length) throw Error('The node address is empty.')
  if (input.length > MAX_NODE_ADDRESS) throw Error(`The node address has more than ${MAX_NODE_ADDRESS} characters.`)
  if (BAD_CHARACTER.test(input)) throw Error('The node address has a space, a backslash or a control character.')
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw Error('The node address is not a full address. Give an address such as https://node.example.org.')
  }
  // "host." and "host" are the same host, but they are two origins: a signature names only one of them.
  if (url.hostname.endsWith('.'))
    throw Error(
      'The host of the node address must not end with a dot. Give the address: ' +
        `${url.protocol}//${url.hostname.slice(0, -1)}${url.port ? ':' + url.port : ''}.`,
    )
  // Only an own property counts: a value that an object inherits must not open plain http for each caller.
  const asked = options !== null && typeof options === 'object' && Object.hasOwn(options, 'allowPlainHttp')
  const plain =
    url.protocol === 'http:' && ((asked && options.allowPlainHttp === true) || LOCAL_HOSTS.includes(url.hostname))
  if (url.protocol !== 'https:' && !plain)
    throw Error('The node address must use https. Plain http is only for localhost, 127.0.0.1 and [::1].')
  if (url.username || url.password) throw Error('The node address must not have a user name or a password.')
  if (url.search || url.hash || input.includes('?') || input.includes('#'))
    throw Error('The node address must not have a query ("?") or a fragment ("#").')
  // The URL parser repairs some texts ("https:host", "https:///host", "/./"). The raw text must already be clean.
  const raw = RAW_ADDRESS.exec(input)
  if (!raw) throw Error('The node address must have "//" and a host after the scheme, as in https://node.example.org.')
  const authority = raw[1]!
  const path = raw[2]
  if (url.pathname !== '/' || (path !== undefined && path !== '/'))
    throw Error(`The node address must not have a path. Give the address with no path: ${url.origin}.`)
  // With no path, no query and no fragment, an "@" can only end an empty user name.
  if (authority.includes('@')) throw Error('The node address must not have a user name or a password.')
  if (authority.includes('%')) throw Error('The host of the node address must not have a "%".')
  if (url.port === '0') throw Error('The node address must not use port 0.')
  // The URL parser reads "127.1", "0x7f.1", "2130706433" and "010.1.1.1" (octal: 8.1.1.1) as IPv4 hosts.
  if (IPV4.test(url.hostname) && authority.replace(/:[0-9]*$/, '').toLowerCase() !== url.hostname)
    throw Error(
      'The IPv4 host of the node address must be four decimal numbers with no leading zero. ' +
        `The URL parser reads this text as ${url.origin}.`,
    )
  return url.origin
}

/** True when both addresses are valid and give the same origin. False in each other case. It never throws. */
export function sameNodeOrigin(a: string, b: string, options: NodeOriginOptions = {}): boolean {
  try {
    return nodeOrigin(a, options) === nodeOrigin(b, options)
  } catch {
    return false
  }
}
