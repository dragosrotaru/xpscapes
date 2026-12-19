import type { Media, MediaKind } from '@xpscapes/scape-core/scape/media'
import { memorySource, type Snapshot } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from '../../studio/live/env.ts'

const MEDIA_KINDS: readonly MediaKind[] = ['image', 'model', 'video', 'sound']
const SESSION_WORDS = ['scene', 'look/change', 'look/palette'] as const

export type ClonedEnv = {
  readonly env: LiveEnv
  dispose(): void
}

function canSnapshot(env: LiveEnv): boolean {
  return (
    typeof env.snapshot === 'function' &&
    typeof env.fileNames === 'function' &&
    typeof env.media === 'function' &&
    env.version !== undefined
  )
}

/**
 * Creates an isolated in-memory clone of `env` so offline export can advance song journeys,
 * auto-scene transitions, and zeroed A/V delay without mutating live Studio/Viewer state or `document.title`.
 */
export async function cloneLiveEnv(env: LiveEnv): Promise<ClonedEnv> {
  if (!canSnapshot(env)) {
    return { env, dispose() {} }
  }

  const texts = env.snapshot()
  const media: Record<string, Media> = {}
  for (const name of env.fileNames()) {
    for (const kind of MEDIA_KINDS) {
      const file = env.media(name, kind)
      if (file) {
        media[name] = file
        break
      }
    }
  }

  const session: Record<string, string> = {}
  for (const key of SESSION_WORDS) {
    const word = env.word(key, '')
    if (word !== '' && word !== (texts[key]?.trim() ?? '')) {
      session[key] = word
    }
  }

  const snapshot: Snapshot = {
    title: env.title,
    language: env.version.language,
    requires: env.version.requires,
    used: env.version.used,
    texts,
    media,
    session,
  }

  const savedTitle = typeof document !== 'undefined' ? document.title : null
  try {
    const cloned = await LiveEnv.connect(memorySource(snapshot))
    return {
      env: cloned,
      dispose() {
        cloned.close()
      },
    }
  } finally {
    if (savedTitle !== null && typeof document !== 'undefined') {
      document.title = savedTitle
    }
  }
}
