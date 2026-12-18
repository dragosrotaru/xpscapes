import { lstatSync } from 'node:fs'
import { MAX_BYTES, MAX_PROOF, borrow } from '../../../deps.ts'
import { TRANSFER_TIMEOUT, type Expression, type NodeClient } from '../../publish/_services/node.ts'
import { text } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { readLimited } from '../../shared/_services/files.ts'
import { packFolder } from '../../package/pack.ts'
import { isScape } from '../../scape/_repo/folder.ts'
import type { DynamicReference } from '../_domain/reference.ts'

/** Opens the source of a borrow and selects one entry with the shared reader. */

export type Part = Awaited<ReturnType<typeof borrow>>

/** How the person vouches for a package file: a pin, or a proof of the author with their own trust file. */
/**
 * How the person trusts a source: a pin, or a proof with the trust of the reader. `later` holds the proof texts of
 * the later releases of the branch in the folder of the proof, in any order (S1): scape-core finds each chain.
 */
export type Evidence = { pin: string } | { proof: string; trust: string; later?: readonly string[] }

/**
 * The source as bytes. A folder is packed in memory: its own manifest digest is the pin. A node gives the
 * package of an expression that the person named by its closure ID. `address` is the node, for messages.
 */
export type Source =
  | { kind: 'folder'; path: string; data: Uint8Array<ArrayBuffer>; pin: string }
  | { kind: 'file'; path: string; data: Uint8Array<ArrayBuffer> }
  | { kind: 'node'; address: string; data: Uint8Array<ArrayBuffer>; expression: Expression }

/** The name of a source in a message. */
export function sourceName(source: Source): string {
  return source.kind === 'node' ? `the node at ${source.address}` : source.path
}

export async function readSource(path: string): Promise<Source> {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) throw new Failure(`There is no source at ${path}. Give a .scape file or a Scape folder.`)
  if (stat.isDirectory()) {
    if (!isScape(path)) throw new Failure(`${path} is not a Scape folder. It needs scape.pal and content/.`)
    const packed = await packFolder(path)
    return { kind: 'folder', path, data: packed.data, pin: packed.id }
  }
  return { kind: 'file', path, data: readLimited(path, MAX_BYTES, 'package') }
}

/** The hex digits of an ID such as `sha256:<hex>` or `stmt1:<hex>`. */
const hexOf = (id: string) => id.slice(id.indexOf(':') + 1)

/**
 * Gets the record of an expression and the package that holds it from a node. With `proof`, it also gets the
 * release proof. Nothing here is trusted: the shared reader checks the bytes, and the caller compares the
 * closure ID.
 */
export async function readNode(
  node: NodeClient,
  id: string,
  proof: boolean,
): Promise<{ source: Extract<Source, { kind: 'node' }>; proof?: string }> {
  const expression = await node.expression(id)
  if (!expression) throw new Failure('The node has no expression with this ID.')
  const repo = '/api/v1/repos/' + encodeURIComponent(expression.repo)
  const data = await node.download(
    `${repo}/packages/${hexOf(expression.manifest)}.scape`,
    'the package',
    MAX_BYTES,
    TRANSFER_TIMEOUT,
  )
  const source = { kind: 'node' as const, address: node.address, data, expression }
  if (!proof) return { source }
  const bytes = await node.download(`${repo}/proofs/${hexOf(expression.release)}.proof.json`, 'the proof', MAX_PROOF)
  try {
    return { source, proof: text(bytes) }
  } catch {
    throw new Failure(`The node at ${node.address} sends a proof that is not UTF-8 text.`)
  }
}

/** Reads a proof or a trust file as text, with the cap of the proof reader. */
export function readEvidence(path: string, what: string): string {
  try {
    return text(readLimited(path, MAX_PROOF, what))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The ${what} at ${path} is not UTF-8 text.`)
  }
}

/** Selects the entry. `saved` is the last record of the same project, branch and entry, for a dynamic source. */
export async function selectPart(
  source: Source,
  entry: string,
  evidence: Evidence,
  saved?: DynamicReference,
): Promise<Part> {
  const from = 'pin' in evidence ? { pin: evidence.pin } : { ...evidence, ...(saved ? { saved } : {}) }
  try {
    return await borrow(source.data, entry, from)
  } catch (error) {
    // A reason can quote the source.
    throw new Failure(`${entry} cannot be borrowed from ${sourceName(source)}: ${plain(reason(error))}`)
  }
}
