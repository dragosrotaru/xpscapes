import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DesktopHttpError } from '../../../lib/security.ts'

export type DocIndexEntry = {
  readonly id: string
  readonly slug: string
  readonly section: 'manifesto' | 'guide'
  readonly order: number
  readonly label: string
  readonly title: string
  readonly eyebrow: string
}

export type DocDocument = DocIndexEntry & {
  readonly markdown: string
}

type IndexedDocSource = {
  readonly entry: DocIndexEntry
  readonly filePath: string
}

const MAX_DOC_BYTES = 512 * 1024
const GUIDE_FILE_RE = /^([0-9]{2})-([a-z0-9-]+)\.md$/
const SAFE_DOC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function readBoundedMarkdownFile(filePath: string): string | null {
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_DOC_BYTES) {
    return null
  }
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > MAX_DOC_BYTES) return null
    const bytes = readFileSync(fd)
    if (bytes.byteLength > MAX_DOC_BYTES) return null
    return UTF8_DECODER.decode(bytes)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized.trim() }
  }
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx < 0) {
    return { meta: {}, body: normalized.trim() }
  }
  const block = normalized.slice(4, endIdx)
  const meta: Record<string, string> = {}
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const val = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (key && val) meta[key] = val
  }
  return {
    meta,
    body: normalized.slice(endIdx + 5).trim(),
  }
}

/**
 * Serves single-source `docs/manifesto.md` and `docs/guide/*.md` directly from the workspace `docs/` folder.
 * Strictly allowlists known document IDs, refuses symlinks and traversal, and caps file reads at 512 KiB.
 */
export class DocsService {
  private readonly docsRoot: string
  private readonly guideDir: string

  constructor(repoRoot: string) {
    this.docsRoot = resolve(repoRoot, 'docs')
    this.guideDir = join(this.docsRoot, 'guide')
  }

  private buildIndex(): IndexedDocSource[] {
    const sources: IndexedDocSource[] = []

    const manifestoPath = join(this.docsRoot, 'manifesto.md')
    const manifestoRaw = readBoundedMarkdownFile(manifestoPath)
    if (manifestoRaw !== null) {
      const { meta } = parseFrontmatter(manifestoRaw)
      sources.push({
        filePath: manifestoPath,
        entry: {
          id: 'manifesto',
          slug: 'manifesto',
          section: 'manifesto',
          order: 0,
          label: meta.label ?? meta.title ?? 'Manifesto',
          title: meta.title ?? 'Manifesto',
          eyebrow: meta.eyebrow ?? 'Manifesto',
        },
      })
    }

    const guideStat = lstatSync(this.guideDir, { throwIfNoEntry: false })
    if (guideStat && !guideStat.isSymbolicLink() && guideStat.isDirectory()) {
      const files = readdirSync(this.guideDir)
        .filter((name) => GUIDE_FILE_RE.test(name))
        .toSorted()

      for (const fileName of files) {
        const match = GUIDE_FILE_RE.exec(fileName)
        if (!match) continue
        const num = Number(match[1])
        const shortSlug = match[2]!
        const canonicalId = `${match[1]}-${shortSlug}`
        const filePath = join(this.guideDir, fileName)
        const raw = readBoundedMarkdownFile(filePath)
        if (raw === null) continue
        const { meta } = parseFrontmatter(raw)
        const parsedOrder = meta.order ? Number(meta.order) : num
        sources.push({
          filePath,
          entry: {
            id: canonicalId,
            slug: meta.id ?? shortSlug,
            section: 'guide',
            order: Number.isFinite(parsedOrder) ? parsedOrder : num,
            label: meta.label ?? meta.title ?? shortSlug,
            title: meta.title ?? meta.label ?? shortSlug,
            eyebrow: `Guide · ${String(num).padStart(2, '0')}`,
          },
        })
      }
    }

    return sources
  }

  list(): readonly DocIndexEntry[] {
    return this.buildIndex().map((item) => item.entry)
  }

  read(rawId: string): DocDocument {
    const id = rawId.trim().toLowerCase()
    if (!SAFE_DOC_ID_RE.test(id)) {
      throw new DesktopHttpError(400, 'Invalid document identifier.')
    }
    const sources = this.buildIndex()
    const match = sources.find((item) => item.entry.id === id || item.entry.slug === id)
    if (!match) {
      throw new DesktopHttpError(404, `Document "${id}" was not found.`)
    }
    const raw = readBoundedMarkdownFile(match.filePath)
    if (raw === null) {
      throw new DesktopHttpError(404, `Document "${id}" could not be read safely.`)
    }
    const { body } = parseFrontmatter(raw)
    return {
      ...match.entry,
      markdown: body,
    }
  }
}
