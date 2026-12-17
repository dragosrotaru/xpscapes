import {
  FILE_TYPES,
  NAME,
  mediaKind,
  type MediaKind,
} from '../../../../../../packages/scape-core/src/modules/scape/_domain/media.ts'

export const mediaTypes = Object.keys(FILE_TYPES).join(',')

export function mediaEntry(fileName: string, name: string) {
  const dot = fileName.lastIndexOf('.')
  const ext = dot > 0 ? fileName.slice(dot).toLowerCase() : ''
  if (!Object.hasOwn(FILE_TYPES, ext)) throw Error('Choose an image, sound, video or 3D model in a supported format.')
  if (!NAME.test(name) || name.length > 500)
    throw Error('Use a media name like assets/bell without the file extension.')
  return { path: 'content/' + name + ext, kind: mediaKind(FILE_TYPES[ext]!) }
}

// A suggested entry name. The original file name need not travel with the Scape.
export function mediaName(fileName: string) {
  const slug = fileName
    .replace(/\.[^.]*$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 96)
    .replace(/^-|-$/g, '')
  return 'assets/' + (slug || 'media')
}

export function mediaExample(kind: MediaKind, name: string) {
  if (kind === 'sound') return { name: 'play/' + name.split('/').at(-1), text: '(sample ' + name + ' :level 0.3)' }
  const layer = '(' + kind + ' ' + name + (kind === 'model' ? ' :turn (* 0.25 time)' : '') + ')'
  return { name: 'picture', text: '(stack ' + layer + ')', layer }
}
