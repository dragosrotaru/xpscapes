import { existsSync } from 'node:fs'
import { anchoredFile } from '../../identity/_repo/home.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { STATEMENT, list, matching, record, whole } from '../../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../../shared/_services/files.ts'

/**
 * `releases/<p>/<b>/anchored.json` in the private folder (docs/tooling/cli.md, 'The steps', step 4): each change and
 * resolve that `xpscapes owners approve` anchored on this machine.
 *
 *   { "anchored": [ { "kind": "change" | "resolve", "version": <n>, "id": "stmt1:..." } ] }
 *
 * A memory of this machine only: the key log is the proof of an approval. `owners drop <id>` reads it when the
 * owners file is gone. At most 4 096 items; the oldest go first when a write would hold more.
 */

export type AnchoredItem = { kind: 'change' | 'resolve'; version: number; id: string }

export const MAX_ANCHORED = 4096
/** 4 096 items of about 120 bytes. */
const MAX_FILE = 1024 * 1024

function item(input: unknown): AnchoredItem {
  const o = record(input, ['kind', 'version', 'id'])
  if (o.kind !== 'change' && o.kind !== 'resolve') throw Error('The field kind is not change or resolve.')
  return { kind: o.kind, version: whole(o.version, 'version', 2), id: matching(o.id, 'id', STATEMENT) }
}

export function readAnchored(home: string, project: string, branch: string): AnchoredItem[] {
  const path = anchoredFile(home, project, branch)
  if (!existsSync(path)) return []
  try {
    return list(record(readJson(path, MAX_FILE, 'anchored file'), ['anchored']).anchored, 'anchored', MAX_ANCHORED).map(
      item,
    )
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The file ${path} cannot be read: ${reason(error)}`)
  }
}

/** Adds the items that the file does not hold yet, each ID once, in the order of the anchors. */
export function addAnchored(home: string, project: string, branch: string, items: readonly AnchoredItem[]): void {
  const held = readAnchored(home, project, branch)
  const ids = new Set(held.map((one) => one.id))
  const all = [...held, ...items.filter((one) => !ids.has(one.id)).map(item)]
  privateDir(home)
  writeWhole(anchoredFile(home, project, branch), jsonText({ anchored: all.slice(-MAX_ANCHORED) }))
}
