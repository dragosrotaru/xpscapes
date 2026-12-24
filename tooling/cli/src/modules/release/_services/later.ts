import { lstatSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
  MAX_PROOF,
  MAX_RELEASE_BYTES,
  checkWithLater,
  decodeRecord,
  laterChains,
  recordId,
  type LogState,
  type ReleaseCheck,
  type ReleaseSignature,
} from '../../../deps.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { readText } from '../../shared/_services/files.ts'
import { proofFromJson } from '../_schemas/proof.ts'

/**
 * The proofs of later releases in the folder of a proof, as TEXTS for the one walk of scape-core (`keptChains`,
 * through `openRelease`). This file only reads files: it walks no chain.
 *
 * A device removal that keeps a later release keeps each release before it in its chain. So a reader with the
 * folder `releases/` verifies an old release after a device change with no extra option.
 */

/** The command looks at no more proof files of one folder than this. */
export const MAX_FOLDER_PROOFS = 4096

/** It reads no more bytes of proof files of one folder than this, together. */
export const MAX_FOLDER_BYTES = 64 * 1024 * 1024

/** The project, the branch and the number of a release record, or nothing for a record that is not a release. */
function place(bytes: Uint8Array): { project: string; branch: string; sequence: number } | undefined {
  if (bytes.byteLength > MAX_RELEASE_BYTES) return undefined
  const record = decodeRecord(bytes) as Record<string, unknown>
  const { kind, project, branch, sequence } = record
  if (kind !== 'release' || typeof project !== 'string' || typeof branch !== 'string') return undefined
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence)) return undefined
  return { project, branch, sequence }
}

/**
 * The proof texts of the folder of `proofFile` that can follow the release `bytes`: the proofs of a release of the
 * same project and branch with a higher number. Each one is a plain file (no link) of at most 2 MiB. The order
 * does not matter to `openRelease`; this list has the lowest numbers first.
 *
 * Limits of `openRelease` (docs/packages/protocol/policy-change.md), so that `openRelease` never refuses the list: at
 * most MAX_LATER_PROOFS texts and MAX_LATER_TOTAL characters together. When the folder holds more, the list keeps the
 * releases right after this one: a kept chain starts there. A kept release more than MAX_LATER_PROOFS releases later
 * cannot keep this one (a limit). The folder itself: at most MAX_FOLDER_PROOFS files are looked at (by name) and
 * MAX_FOLDER_BYTES are read; a file past that is left out. Nothing of this list is trusted: `openRelease` checks each
 * chain by hashes.
 */
export async function laterProofs(proofFile: string, bytes: Uint8Array): Promise<string[]> {
  let start: ReturnType<typeof place>
  try {
    start = place(bytes)
  } catch {
    return []
  }
  if (!start) return []
  const folder = dirname(proofFile)
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return []
  }
  const found: { sequence: number; id: string; text: string }[] = []
  const seen = new Set<string>()
  let read = 0
  for (const name of names
    .filter((item) => item.endsWith('.proof.json'))
    .toSorted()
    .slice(0, MAX_FOLDER_PROOFS)) {
    try {
      const path = join(folder, name)
      // lstat: a link is not a plain file, so the command never follows it. `readText` refuses a link again.
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_PROOF) continue
      if (read + stat.size > MAX_FOLDER_BYTES) break
      read += stat.size
      const text = readText(path, MAX_PROOF, 'proof')
      const proof = proofFromJson(JSON.parse(text))
      const at = place(proof.bytes)
      if (!at || at.project !== start.project || at.branch !== start.branch || at.sequence <= start.sequence) continue
      const id = await recordId('stmt1', proof.bytes)
      if (seen.has(id)) continue
      seen.add(id)
      found.push({ sequence: at.sequence, id, text })
    } catch {
      // Not a proof of a release: the folder can hold other files.
    }
  }
  const texts: string[] = []
  let total = 0
  for (const item of found.toSorted((a, b) => a.sequence - b.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (texts.length >= MAX_LATER_PROOFS || total + item.text.length > MAX_LATER_TOTAL) break
    total += item.text.length
    texts.push(item.text)
  }
  return texts
}

/**
 * The check of a release with the proofs of the later releases in the folder of its proof: the one rule of
 * scape-core (`checkWithLater`) decides which check gives the answer, and `later` is the chain of that answer.
 * Each command that checks a release in a folder (`sign --proof`, `publish`) uses it, so that it gives the answer
 * of `openRelease`. More chains than scape-core takes is a plain refusal: nothing signs.
 */
export async function withLater(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  texts: readonly string[],
  check: (later?: Uint8Array[]) => Promise<ReleaseCheck>,
): Promise<{ answer: ReleaseCheck; later?: Uint8Array[] }> {
  // Only a limit of the chains gets the text about the folder: an error of a check goes on as it is.
  let failed: { error: unknown } | undefined
  try {
    const { answer, chain } = await checkWithLater(bytes, signatures, logs, texts, async (kept) => {
      try {
        return await check(kept?.map((item) => item.bytes))
      } catch (error) {
        failed = { error }
        throw error
      }
    })
    return chain ? { answer, later: chain.map((item) => item.bytes) } : { answer }
  } catch (error) {
    if (failed) throw failed.error
    throw new Failure(`${plain(reason(error), 300)} Move the proofs that do not belong out of the folder.`)
  }
}

/**
 * The chains of later releases with which `withLater` can give the answer for these signatures, as record bytes, in
 * the order of scape-core (`laterChains`): `undefined` is the check with no chain. Empty when the proofs of the
 * folder do not pass the limits of scape-core: then no chain is known.
 */
export async function chainsOf(
  bytes: Uint8Array,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  texts: readonly string[],
): Promise<(Uint8Array[] | undefined)[]> {
  try {
    return (await laterChains(bytes, signatures, logs, texts)).map((chain) => chain?.map((item) => item.bytes))
  } catch {
    return []
  }
}
