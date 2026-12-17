import { unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { readScore } from '../_domain/score.ts'
import { validate, type Story } from '../_domain/tools.ts'

export function linkFor(story: Story, guided = false) {
  return (
    location.origin + '/#story=' + encodeURIComponent(JSON.stringify(validate(story))) + (guided ? '&guided=1' : '')
  )
}

export function fromLink(hash: string) {
  if (!hash.startsWith('#story=')) return
  if (hash.length > 65536) throw Error('Story link too long.')
  const [raw, mode] = hash.slice(7).split('&')
  const story = validate(JSON.parse(decodeURIComponent(raw!)))
  return { story, guided: (mode === 'guided=1' || mode === 'memory=1') && story.scenes.length === 4 }
}

// Only import a score and bounded mix values. The trusted template supplies all code and media.
export async function importDraft(file: File, controls: readonly { name: string }[]) {
  if (file.name.toLowerCase().endsWith('.json')) {
    if (file.size > 65536) throw Error('Choose a story file under 64 KB.')
    return { story: validate(JSON.parse(await file.text())), index: 0, mix: [], guided: false }
  }
  if (file.size > 4 * 1024 * 1024) return
  const { files } = await unpack(new Uint8Array(await file.arrayBuffer()))
  const bytes = files.get('content/story.pal')
  if (!bytes) return
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const result = readScore(decoder.decode(bytes))
  const mix = controls.flatMap(({ name }) => {
    if (name.startsWith('control/')) return []
    const raw = files.get('content/' + name + '.pal')
    if (!raw) return []
    const value = Number(decoder.decode(raw))
    return Number.isFinite(value) && value >= 0 && value <= 1 ? [{ name, value }] : []
  })
  return { ...result, mix }
}
