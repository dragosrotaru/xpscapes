import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_PROOF,
  decodeRecord,
  recordId,
  staleCheckpoint,
  type Need,
  type OwnerPolicy,
  type Step,
  type Walk,
  type WalkCheckpoint,
} from '../../../deps.ts'
import type { Identity } from '../../identity/_repo/home.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import { repoName } from '../../publish/_domain/request.ts'
import { decodeOwners, readHistory, type History } from '../../owners/_repo/history.ts'
import { policyOf } from '../../owners/_services/folder.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { MANIFEST } from '../../shared/_domain/shape.ts'
import { proofFromJson, type Trust } from '../_schemas/proof.ts'
import { folderTrust, ignoredText, type FolderTrust, type NodeOffer } from './trust.ts'

/**
 * The trust of a reader of a release after a change of owners (docs/tooling/cli.md, 'After the change'): the
 * owners files of a Scape folder, the private files, a `--trust` file and one answer of a node, merged (rule L1 of
 * docs/packages/protocol/policy-change.md), and the walk from the first policy. `verify`, `sign`, `publish` and
 * `borrow` use it. It holds no walk of its own: `folderTrust` runs `followPolicy`.
 */

export type ReaderSources = {
  /** The Scape folder whose `releases/owners-*.json` the reader reads, or nothing. */
  root: string | undefined
  identity: Identity | undefined
  project: string
  branch: string
  first: OwnerPolicy
  trust?: Trust
  checkpoint: WalkCheckpoint | undefined
  node?: NodeOffer
}

export type Reader = { history: History; folder: FolderTrust }

const NO_HISTORY: History = { entries: [], problems: [] }

/** Reads the owners files of the folder and runs the trust (rule L1) and the walk. */
export async function readerTrust(env: Env, o: ReaderSources): Promise<Reader> {
  const history = o.root === undefined ? NO_HISTORY : await readHistory(o.root, o.project, o.branch)
  const folder = await folderTrust({
    home: env.home,
    identity: o.identity,
    project: o.project,
    branch: o.branch,
    first: o.first,
    history,
    ...(o.trust ? { trust: o.trust } : {}),
    ...(o.node ? { node: o.node } : {}),
    checkpoint: o.checkpoint ?? null,
  })
  return { history, folder }
}

/** The name of a contact, or nothing: for the need lines. */
export const contactNamer = (folder: FolderTrust) => (person: string) => folder.names.get(person)

/** The number of left-out persons that `verify` names one by one. */
const SHOWN_LEFT_OUT = 16

/**
 * One line for each person whose key log a node left out of its answer of `GET /owners` because the answer was
 * full (policy-change.md, 'Read a branch'): the name of a contact, else the ID, and the command that gets the log from
 * the person. A name is a text of a file, so each line passes through `plain()`. A node can leave out up to 1,040
 * persons: the lines name the first 16, then one line gives the number of the others, so that the terminal stays
 * readable.
 */
export function leftOutLines(folder: FolderTrust, offer: NodeOffer | undefined): string[] {
  const all = offer?.logsLeftOut ?? []
  const lines = all
    .slice(0, SHOWN_LEFT_OUT)
    .map((person) =>
      plain(
        `The node left out the key log of ${folder.names.get(person) || person}: its answer was full. Get it from ` +
          `the person: xpscapes contact add ${person} --node <address> --name <name>.`,
        2000,
      ),
    )
  if (all.length > SHOWN_LEFT_OUT) lines.push(`and ${all.length - SHOWN_LEFT_OUT} more persons.`)
  return lines
}

/**
 * The needs that the reader shows as need lines. A person with two offered copies of a key log and no trusted
 * copy has no log here: the `forked` text of rule L1 names the commands, and the caller shows it in place of the need
 * of that key log.
 */
export function shownNeeds(needs: readonly Need[], folder: FolderTrust): Need[] {
  const lost = new Set(folder.forked.filter((fork) => !fork.kept).map((fork) => fork.person))
  return needs.filter((need) => need.kind !== 'keylog' || !lost.has(need.person))
}

/** The needs of a walk: those of a `cannot-verify` answer, or the pending needs of a valid walk. */
export function walkNeeds(walk: Walk) {
  if (walk.status === 'cannot-verify') return walk.need
  if (walk.status === 'valid') return walk.pending
  return []
}

/**
 * The changes of owners and the logs that one node holds for the branch (`GET /owners`), as an OFFER. Nothing
 * when the node holds no such repository or branch (404). A node that cannot answer gives a warning only: the
 * answer of the reader stays as it is.
 */
export async function askNode(env: Env, address: string, repo: string, branch: string): Promise<NodeOffer | undefined> {
  try {
    const found = await nodeClient(env.fetch, address).owners(repoName(repo), branch)
    return (
      found && {
        source: `the node ${address}`,
        changes: found.changes,
        logs: found.logs,
        logsLeftOut: found.logsLeftOut,
      }
    )
  } catch (error) {
    env.io.err(`Warning: the tool cannot get the changes of owners from the node ${address}: ${plain(reason(error))}`)
    return undefined
  }
}

/**
 * Prints the texts of the merge (rule L1, `mergeTrust`): each copy of a key log that differs, and the number of offered
 * records that it did not take. A text holds a source and a name, so it passes through `plain()`.
 */
export function printForked(env: Env, folder: FolderTrust): void {
  for (const fork of folder.forked) env.io.err(plain(fork.reason, 2000))
  const ignored = ignoredText(folder)
  if (ignored) env.io.err(plain(ignored))
}

/**
 * Where `xpscapes verify --reset` goes back to: the `reset` of a walk at step 5, or the `reset` of row 7 of
 * `verifyRelease` on a valid walk (`staleCheckpoint` of the protocol: one rule). `undefined` when the walk asks for no
 * reset; `null` to go back to no release (a cut at release 0). This reads the steps that the walk gave; it walks
 * nothing.
 */
export function resetTarget(walk: Walk, checkpoint: WalkCheckpoint | undefined): WalkCheckpoint | null | undefined {
  if (!checkpoint) return undefined
  if (walk.status === 'cannot-verify') return walk.reset
  if (walk.status !== 'valid') return undefined
  return staleCheckpoint(walk.steps, checkpoint)?.reset
}

/**
 * The ID of the policy of the step whose change is `rotation`: the first policy for null, else the next policy of
 * the change with that ID that the reader holds for this project and branch. Nothing when the reader holds no
 * such change.
 */
export async function policyAt(
  folder: FolderTrust,
  rotation: string | null,
  steps: readonly Step[] = [],
): Promise<string | undefined> {
  if (rotation === null) return folder.first.id
  const onPath = steps.find((step) => step.rotation === rotation)
  if (onPath) return onPath.policy.id
  for (const bytes of folder.records) {
    if ((await recordId('stmt1', bytes)) !== rotation) continue
    const decoded = decodeOwners(bytes)
    if (decoded.kind !== 'change') continue
    if (decoded.record.project !== folder.project || decoded.record.branch !== folder.branch) continue
    return policyOf(decoded.record).id
  }
  return undefined
}

/** At most this number of proof files is read to find one release. */
const MAX_PROOFS = 4096

/**
 * The manifest of the release `id` from a proof in `releases/` of the folder. The ID is the hash of the record,
 * so a proof whose record has this ID holds the fields of that release; no signature is needed to read them.
 */
export async function manifestOf(root: string | undefined, id: string): Promise<string | undefined> {
  if (root === undefined) return undefined
  const folder = join(root, 'releases')
  if (!existsSync(folder)) return undefined
  const names = readdirSync(folder)
    .filter((name) => name.endsWith('.proof.json'))
    .toSorted()
    .slice(0, MAX_PROOFS)
  for (const name of names) {
    try {
      const path = join(folder, name)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_PROOF) continue
      const { bytes } = proofFromJson(JSON.parse(readFileSync(path, 'utf8')))
      if ((await recordId('stmt1', bytes)) !== id) continue
      const manifest = (decodeRecord(bytes) as Record<string, unknown>).manifest
      if (typeof manifest === 'string' && MANIFEST.test(manifest)) return manifest
    } catch {
      // Not a proof of a release.
    }
  }
  return undefined
}
