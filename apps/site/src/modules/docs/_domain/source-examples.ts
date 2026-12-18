import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { sortListing, treeId } from '../../../../../../packages/protocol/src/modules/release/_domain/tree.ts'
import { defaults, iris, irisFiles } from './iris.ts'

// Build the lesson from the same Pal files as the downloadable example.
// The notes exist only in this tiny repository. No proof is created here.
export async function sourceExamples() {
  const encoder = new TextEncoder()
  async function ids(path: string, note: string, tempo = defaults.tempo) {
    const files = irisFiles(iris({ ...defaults, tempo }))
    const { id } = await pack(files)
    files.set(path, encoder.encode(note + '\n'))
    const entries = await Promise.all(
      [...files].map(async ([name, bytes]) => ({
        mode: '100644' as const,
        path: encoder.encode(name),
        sha256: new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        size: bytes.length,
      })),
    )
    return { package: id, source: await treeId(sortListing(entries)), path, note, tempo }
  }
  const name = 'README.md'
  const note = 'Listen with headphones.'
  return {
    original: await ids(name, note),
    notes: await ids(name, 'Listen on speakers.'),
    rename: await ids('NOTES.md', note),
    tempo: await ids(name, note, 144),
  }
}

export type SourceExamples = Awaited<ReturnType<typeof sourceExamples>>
