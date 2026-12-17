import { parse, type Ast, type Language } from '../../lisp/_domain/parse.ts'
import { evalNumber } from '../../lisp/_domain/eval.ts'
import { compilePicture } from '../../lisp/_domain/compile.ts'
import { compatibility, playerProfile } from '../../scape/_domain/capabilities.ts'
import { contract } from '../../scape/_domain/header.ts'
import { digest, playback, unpack } from '../../package/_domain/package.ts'

export type Job = {
  data: Uint8Array<ArrayBuffer>
  manifest: string
  entry: string
  signals?: Record<string, number>
}
export type Result = { manifest: string; language: Language; entry: string } & (
  | { value: number; shader?: never }
  | { shader: string; value?: never }
)
export interface Space {
  run(job: Job): Promise<Result>
}

/** Runs declarative entries only. No Git credentials, host paths or program entry points are part of a job. */
export const localSpace: Space = {
  async run({ data, manifest, entry, signals = {} }) {
    if (!manifest) throw Error('Supply the expected manifest digest.')
    const item = await unpack(data, manifest)
    const { snapshot, close } = playback(item)
    try {
      const version = contract(snapshot)
      const { language } = version
      const { missing } = compatibility(version, playerProfile('full'))
      if (missing.length) throw Error('Missing capabilities: ' + missing.join(', '))
      const cache = new Map<string, Ast>()
      function lookup(name: string) {
        const text = snapshot.texts[name]
        if (text === undefined) return
        if (!cache.has(name)) cache.set(name, parse(text, { language }))
        return cache.get(name)
      }
      const form = lookup(entry)
      if (form === undefined) throw Error('Unknown entry: ' + entry)
      const info = { manifest, language, entry }
      if (entry === 'picture' || entry.startsWith('scene/')) {
        const picture = compilePicture(
          form,
          {
            lookup,
            isImage: (name) => snapshot.media[name]?.kind === 'image',
            isModel: (name) => snapshot.media[name]?.kind === 'model',
            isVideo: (name) => snapshot.media[name]?.kind === 'video',
            isWord: (name) => Object.hasOwn(signals, name),
          },
          [],
          [],
        )
        return { ...info, shader: await digest(new TextEncoder().encode(picture.wgsl)) }
      }
      const value = evalNumber(form, { lookup, signals })
      if (!Number.isFinite(value)) throw Error('The result must be a finite number.')
      return { ...info, value }
    } finally {
      close()
    }
  },
}
