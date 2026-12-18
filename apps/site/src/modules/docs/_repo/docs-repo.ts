import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inlineToText, parseMarkdown, type BlockNode, type InlineNode } from '../_domain/markdown.ts'

export interface ManifestoDoc {
  title: string
  eyebrow: string
  heading: InlineNode[]
  blocks: BlockNode[]
}

export interface GuideChapter {
  filename: string
  id: string
  order: number
  label: string
  title: string
  blocks: BlockNode[]
}

export function resolveDocsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'docs'),
    path.resolve(process.cwd(), '../../docs'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../docs'),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'manifesto.md'))) return dir
  }
  throw new Error(`Could not locate docs/ directory (checked: ${candidates.join(', ')})`)
}

export function loadManifesto(): ManifestoDoc {
  const docsDir = resolveDocsDir()
  const raw = readFileSync(path.join(docsDir, 'manifesto.md'), 'utf8')
  const { frontmatter, blocks } = parseMarkdown(raw)
  const first = blocks[0]
  if (!first || first.type !== 'heading' || first.level !== 1) {
    throw new Error('docs/manifesto.md must start with a level-1 heading')
  }
  return {
    title: frontmatter.title || 'Manifesto',
    eyebrow: frontmatter.eyebrow || 'Manifesto',
    heading: first.children,
    blocks: blocks.slice(1),
  }
}

export function loadGuideChapters(): GuideChapter[] {
  const guideDir = path.join(resolveDocsDir(), 'guide')
  const files = readdirSync(guideDir)
    .filter((name) => name.endsWith('.md'))
    .toSorted()

  const chapters: GuideChapter[] = []
  for (const filename of files) {
    const raw = readFileSync(path.join(guideDir, filename), 'utf8')
    const { frontmatter, blocks } = parseMarkdown(raw)
    const id = frontmatter.id?.trim()
    const label = frontmatter.label?.trim()
    const title = frontmatter.title?.trim()
    const order = Number(frontmatter.order)

    if (!id || !label || !title || !Number.isInteger(order) || order < 1) {
      throw new Error(`Invalid frontmatter in docs/guide/${filename}: requires id, order, label, and title`)
    }

    let bodyBlocks = blocks
    const first = blocks[0]
    if (first && first.type === 'heading' && first.level === 1) {
      const headingText = inlineToText(first.children).trim()
      if (headingText !== title) {
        throw new Error(
          `Heading mismatch in docs/guide/${filename}: frontmatter title "${title}" !== "# ${headingText}"`,
        )
      }
      bodyBlocks = blocks.slice(1)
    }

    chapters.push({
      filename,
      id,
      order,
      label,
      title,
      blocks: bodyBlocks,
    })
  }

  return chapters.toSorted((a, b) => a.order - b.order)
}
