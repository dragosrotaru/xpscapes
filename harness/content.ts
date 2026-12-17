import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { mediaKind, type Media } from './src/live/media.ts'
import { isList, isText, parse } from './src/lisp/parse.ts'

export const ROOT = join(import.meta.dirname, '..')
export const CONTENT = join(ROOT, 'content')

export function scapeTitle(source: string): string {
  const form = parse(source)
  if (!isList(form) || form.length !== 2 || form[0] !== 'scape' || !isText(form[1]!) || !form[1].text.trim())
    throw new Error('Use (scape "Name") in scape.pal.')
  return form[1].text.trim()
}

export function readTitle(folder = ROOT) {
  return scapeTitle(readFileSync(join(folder, 'scape.pal'), 'utf8'))
}

export const EXTENSION = '.pal'
/** The image, 3D model, sound and video files that are entries, with the type that the browser needs. */
export const FILE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}
/** Lower-case words with `/` between them. This also keeps a name inside the folder. */
export const NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/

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
      const extension = extname(path).toLowerCase()
      if (extension !== EXTENSION && !Object.hasOwn(FILE_TYPES, extension)) continue
      const name = relative(root, path).split(sep).join('/').slice(0, -extension.length)
      if (!NAME.test(name)) continue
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
