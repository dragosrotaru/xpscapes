/** Four-class Scape file inventory separating declarative entries, media, author notes and executable programs. */
import { lstatSync, readdirSync } from 'node:fs'
import { basename, extname, join, relative, sep } from 'node:path'

export type FileClass = 'entry' | 'media' | 'author' | 'program'

export interface ScapeInventory {
  entry: string[]
  media: string[]
  author: string[]
  program: string[]
  hasProgram: boolean
}

const MEDIA_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.gif',
  '.glb',
  '.obj',
  '.stl',
  '.wav',
  '.mp3',
  '.ogg',
  '.flac',
  '.m4a',
  '.mp4',
  '.webm',
])

const SAFE_CONTENT_AUTHOR_EXTENSIONS = new Set(['.md', '.txt', '.json', '.csv', '.yml', '.yaml'])
const SAFE_CONTENT_AUTHOR_NAMES = new Set(['license', 'readme'])

function normalizePath(filePath: string): string | null {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/')) return null
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return null
  return normalized
}

/**
 * Classify one repository-relative path into a Scape file class, or `null` if it belongs to shared repository code.
 *
 * Security rule: any file under `public/screens/` or `harness/screens/`, and any non-entry, non-media,
 * non-allowlisted-doc file under `content/` fails closed into `'program'`.
 */
export function classifyScapeFile(filePath: string): FileClass | null {
  const path = normalizePath(filePath)
  if (!path) return null

  if (path === 'scape.pal') return 'entry'
  if (path.startsWith('public/screens/') || path.startsWith('harness/screens/')) return 'program'
  if (path.startsWith('author/')) return 'author'
  if (!path.startsWith('content/')) return null

  const ext = extname(path).toLowerCase()
  if (ext === '.pal') return 'entry'
  if (MEDIA_EXTENSIONS.has(ext)) return 'media'
  const base = basename(path).toLowerCase()
  if (SAFE_CONTENT_AUTHOR_EXTENSIONS.has(ext) || SAFE_CONTENT_AUTHOR_NAMES.has(base)) return 'author'
  return 'program'
}

export function classifyScapeFiles(paths: Iterable<string>): ScapeInventory {
  const entry: string[] = []
  const media: string[] = []
  const author: string[] = []
  const program: string[] = []

  for (const raw of paths) {
    const normalized = normalizePath(raw)
    if (!normalized) continue
    const kind = classifyScapeFile(normalized)
    if (kind === 'entry') entry.push(normalized)
    else if (kind === 'media') media.push(normalized)
    else if (kind === 'author') author.push(normalized)
    else if (kind === 'program') program.push(normalized)
  }

  entry.sort()
  media.sort()
  author.sort()
  program.sort()
  return { entry, media, author, program, hasProgram: program.length > 0 }
}

const SCAPE_ROOTS = ['content', 'author', 'public/screens', 'harness/screens']

/** Walk a Scape checkout directory without following symlinks and return its 4-class inventory. */
export function inventoryDirectory(rootDir: string): ScapeInventory {
  const found: string[] = []

  const scapeFile = join(rootDir, 'scape.pal')
  const scapeStat = lstatSync(scapeFile, { throwIfNoEntry: false })
  if (scapeStat?.isFile() && !scapeStat.isSymbolicLink()) found.push('scape.pal')

  function walk(dir: string) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name)
      const itemStat = lstatSync(full, { throwIfNoEntry: false })
      if (!itemStat || itemStat.isSymbolicLink()) continue
      if (itemStat.isDirectory()) walk(full)
      else if (itemStat.isFile()) found.push(relative(rootDir, full).split(sep).join('/'))
    }
  }

  for (const sub of SCAPE_ROOTS) walk(join(rootDir, sub))
  return classifyScapeFiles(found)
}
