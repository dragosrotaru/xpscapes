import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { EXTENSION, FILE_TYPES, NAME, mediaKind, type Media } from '../_domain/media.ts'
import { header } from '../_domain/header.ts'
import { isPackedPath } from '../../package/_domain/package.ts'

export const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..', '..')
export const CONTENT = join(ROOT, 'content')
/** The live folder of this checkout: session words, the history of edits and the lock. Git ignores it. */
export const LIVE = join(ROOT, '.scape-live')

export function scapeTitle(source: string): string {
  return header(source).title
}
export function readScape(folder = ROOT) {
  return header(readFileSync(join(folder, 'scape.pal'), 'utf8'))
}
export function readTitle(folder = ROOT) {
  return readScape(folder).title
}

export { EXTENSION, FILE_TYPES, NAME } from '../_domain/media.ts'

/** Never follow a link from the editable folder into another part of the checkout. */
export function contentPath(root: string, file: string) {
  let path = root
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return
  for (const part of file.split('/')) {
    if (!part || part === '.' || part === '..' || part.includes('\\')) return
    path = join(path, part)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return
  }
  return path
}

/** The CLI, live server and tests use the same names and file types. */
export function readContent(root = CONTENT) {
  const texts: Record<string, string> = Object.create(null)
  const files = new Map<string, string>()
  const assets: string[] = []
  const media = new Map<string, Omit<Media, 'url'>>()
  if (lstatSync(root).isSymbolicLink()) throw Error('Choose a content folder without a symbolic link.')
  function visit(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) {
        if (NAME.test(item.name)) visit(path)
        continue
      }
      if (!item.isFile()) continue
      // The name rule of the package (`isPackedPath`): an extension is lower case, so `x.PAL` and `horn.WAV` are not
      // an entry or a media file, and a name has lower-case parts with no dot.
      const file = relative(root, path).split(sep).join('/')
      if (!isPackedPath('content/' + file)) continue
      const extension = extname(path)
      const name = file.slice(0, -extension.length)
      if (files.has(name)) throw Error('Two files use the name ' + name)
      files.set(name, path)
      if (extension === EXTENSION) texts[name] = readFileSync(path, 'utf8')
      else {
        const mime = FILE_TYPES[extension]!
        media.set(name, { kind: mediaKind(mime), mime })
        assets.push(name)
      }
    }
  }
  visit(root)
  return { texts, files, assets, media }
}
