// Pure zero-dependency Markdown AST parser for single-source docs and manifesto.
// Produces structured React-ready AST nodes without HTML injection.

export type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'code'; value: string }
  | { type: 'kbd'; value: string }
  | { type: 'break' }
  | { type: 'link'; href: string; external?: boolean; children: InlineNode[] }

export type TableAlign = 'left' | 'center' | 'right' | null

export type BlockNode =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; id?: string; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'callout'; kind: string; blocks: BlockNode[] }
  | { type: 'details'; summary: InlineNode[]; blocks: BlockNode[] }
  | { type: 'list'; ordered: boolean; items: InlineNode[][] }
  | { type: 'deflist'; items: { term: InlineNode[]; definition: InlineNode[] }[] }
  | { type: 'code'; lang?: string; title?: string; value: string }
  | { type: 'blockquote'; blocks: BlockNode[] }
  | { type: 'table'; headers: InlineNode[][]; alignments: TableAlign[]; rows: InlineNode[][][] }
  | { type: 'island'; name: string; props?: Record<string, string> }

export interface ParsedDocument {
  frontmatter: Record<string, string>
  blocks: BlockNode[]
}

const MAX_BLOCK_DEPTH = 16
const MAX_INLINE_DEPTH = 12

const ESCAPABLE = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '-', '.', '!', '<', '>', '|'])

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto'])

const ISLAND_RE = /^<!--\s*island:([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*?))?\s*-->$/
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/
const CONTAINER_OPEN_RE = /^:::([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+(.*))?$/
const CONTAINER_CLOSE_RE = /^:::\s*$/
const DETAILS_OPEN_RE = /^<details\s*>$/i
const DETAILS_INLINE_SUMMARY_RE = /^<details\s*>\s*<summary>([\s\S]*?)<\/summary>\s*$/i
const DETAILS_CLOSE_RE = /^<\/details>\s*$/i
const HEADING_RE = /^(#{1,4})\s+(.+?)\s*$/
const HEADING_ID_RE = /^(.*?)\s*\{#([a-zA-Z0-9][a-zA-Z0-9_-]*)\}\s*$/
const ORDERED_ITEM_RE = /^\d+\.\s+(.*)$/
const UNORDERED_ITEM_RE = /^[-*]\s+(.*)$/
const DEF_VALUE_RE = /^:\s+(.*)$/
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch)
}

export function isSafeHref(raw: string): boolean {
  const href = raw.trim()
  if (!href) return false
  for (let i = 0; i < href.length; i++) {
    const code = href.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  if (href.startsWith('#') || href.startsWith('/') || href.startsWith('./') || href.startsWith('../')) {
    return !href.startsWith('//')
  }
  const colon = href.indexOf(':')
  if (colon === -1) return true
  const slash = href.indexOf('/')
  const query = href.indexOf('?')
  const hash = href.indexOf('#')
  const firstDelimiter = [slash, query, hash].filter((n) => n !== -1).reduce((a, b) => Math.min(a, b), href.length)
  if (colon > firstDelimiter) return true
  const scheme = href.slice(0, colon).toLowerCase()
  return SAFE_SCHEMES.has(scheme)
}

function parseFrontmatter(lines: string[]): { frontmatter: Record<string, string>; startIndex: number } {
  const frontmatter: Record<string, string> = {}
  if (lines[0]?.trim() !== '---') return { frontmatter, startIndex: 0 }

  let endIndex = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') {
      endIndex = i
      break
    }
  }
  if (endIndex === -1) return { frontmatter, startIndex: 0 }

  for (let i = 1; i < endIndex; i++) {
    const raw = lines[i] ?? ''
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const key = trimmed.slice(0, colon).trim()
    let value = trimmed.slice(colon + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key) frontmatter[key] = value
  }
  return { frontmatter, startIndex: endIndex + 1 }
}

function parseAttrs(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined
  const props: Record<string, string> = {}
  const re = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    const key = match[1]
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (key) props[key] = value
  }
  return Object.keys(props).length > 0 ? props : undefined
}

function parseFenceInfo(info: string): { lang?: string; title?: string } {
  const trimmed = info.trim()
  if (!trimmed) return {}

  let title: string | undefined
  let remainder = trimmed

  const dq = /\btitle="((?:[^"\\]|\\.)*)"/.exec(trimmed)
  if (dq) {
    title = (dq[1] ?? '').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    remainder = (trimmed.slice(0, dq.index) + trimmed.slice(dq.index + dq[0].length)).trim()
  } else {
    const sq = /\btitle='((?:[^'\\]|\\.)*)'/.exec(trimmed)
    if (sq) {
      title = (sq[1] ?? '').replace(/\\'/g, "'").replace(/\\\\/g, '\\')
      remainder = (trimmed.slice(0, sq.index) + trimmed.slice(sq.index + sq[0].length)).trim()
    }
  }

  const firstToken = remainder.split(/\s+/)[0] ?? ''
  const lang = /^[a-zA-Z0-9_+-]+$/.test(firstToken) ? firstToken : undefined

  return {
    ...(lang ? { lang } : {}),
    ...(title !== undefined ? { title } : {}),
  }
}

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const trimmed = line.trim()
  if (trimmed.length < minLen) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false
  }
  return true
}

function splitTableRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let inCode = 0

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (ch === '`') {
      let run = 1
      while (text[i + run] === '`') run++
      if (inCode === 0) inCode = run
      else if (inCode === run) inCode = 0
      current += text.slice(i, i + run)
      i += run - 1
      continue
    }
    if (ch === '|' && inCode === 0) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index]
  const sep = lines[index + 1]
  if (!header || !sep) return false
  if (!header.includes('|') || !sep.includes('|')) return false
  if (!TABLE_SEP_RE.test(sep)) return false
  const headerCells = splitTableRow(header)
  const sepCells = splitTableRow(sep)
  return headerCells.length > 0 && headerCells.length === sepCells.length
}

function parseTableAlignments(sepLine: string): TableAlign[] {
  return splitTableRow(sepLine).map((cell) => {
    const t = cell.trim()
    const left = t.startsWith(':')
    const right = t.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

function isSpecialBlockOpener(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  if (ISLAND_RE.test(trimmed)) return true
  if (trimmed.startsWith('<!--')) return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (CONTAINER_OPEN_RE.test(trimmed)) return true
  if (CONTAINER_CLOSE_RE.test(trimmed)) return true
  if (DETAILS_OPEN_RE.test(trimmed) || DETAILS_INLINE_SUMMARY_RE.test(trimmed) || DETAILS_CLOSE_RE.test(trimmed)) {
    return true
  }
  if (HEADING_RE.test(line)) return true
  if (trimmed.startsWith('>')) return true
  if (ORDERED_ITEM_RE.test(line) || UNORDERED_ITEM_RE.test(line)) return true
  return false
}

function isDefListStart(lines: string[], index: number): boolean {
  const term = lines[index]
  const def = lines[index + 1]
  if (!term || !def) return false
  if (isSpecialBlockOpener(term)) return false
  return DEF_VALUE_RE.test(def)
}

function extractSummary(lines: string[]): { summary: string; rest: string[] } {
  let idx = 0
  while (idx < lines.length && lines[idx]!.trim() === '') idx++
  const first = lines[idx]
  if (!first) return { summary: '', rest: [] }

  const single = /^<summary>([\s\S]*?)<\/summary>\s*$/i.exec(first.trim())
  if (single) {
    return { summary: (single[1] ?? '').trim(), rest: lines.slice(idx + 1) }
  }

  if (/^<summary>/i.test(first.trim())) {
    const collected = [first.trim().replace(/^<summary>/i, '')]
    for (let j = idx + 1; j < lines.length; j++) {
      const part = lines[j]!
      const closeIdx = part.toLowerCase().indexOf('</summary>')
      if (closeIdx !== -1) {
        collected.push(part.slice(0, closeIdx))
        const after = part.slice(closeIdx + '</summary>'.length).trim()
        const rest = after ? [after, ...lines.slice(j + 1)] : lines.slice(j + 1)
        return { summary: collected.join(' ').trim(), rest }
      }
      collected.push(part)
    }
  }

  return { summary: '', rest: lines.slice(idx) }
}

function parseBlocks(lines: string[], depth = 0): BlockNode[] {
  const blocks: BlockNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    // Skip blank lines
    if (!trimmed) {
      i++
      continue
    }

    // Island directive: <!-- island:Name key="val" -->
    const islandMatch = ISLAND_RE.exec(trimmed)
    if (islandMatch) {
      const name = islandMatch[1]!
      const props = parseAttrs(islandMatch[2])
      blocks.push({ type: 'island', name, ...(props ? { props } : {}) })
      i++
      continue
    }

    // Non-island HTML comments (single-line or multi-line)
    if (trimmed.startsWith('<!--')) {
      if (trimmed.includes('-->')) {
        i++
        continue
      }
      i++
      while (i < lines.length && !lines[i]!.includes('-->')) i++
      if (i < lines.length) i++
      continue
    }

    // Fenced code blocks
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const fence = fenceMatch[1]!
      const fenceChar = fence[0]!
      const fenceLen = fence.length
      const { lang, title } = parseFenceInfo(fenceMatch[2] ?? '')
      const codeLines: string[] = []
      i++
      while (i < lines.length && !isFenceClose(lines[i]!, fenceChar, fenceLen)) {
        codeLines.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      blocks.push({
        type: 'code',
        ...(lang ? { lang } : {}),
        ...(title !== undefined ? { title } : {}),
        value: codeLines.join('\n'),
      })
      continue
    }

    // Container blocks (:::lead, :::compare, :::details Summary, etc.)
    const containerMatch = CONTAINER_OPEN_RE.exec(trimmed)
    if (containerMatch) {
      const kind = containerMatch[1]!
      const header = (containerMatch[2] ?? '').trim()
      const inner: string[] = []
      let nesting = 1
      let inFence: { char: string; len: number } | null = null
      i++
      while (i < lines.length && nesting > 0) {
        const cur = lines[i]!
        const curTrim = cur.trim()
        if (inFence) {
          if (isFenceClose(cur, inFence.char, inFence.len)) inFence = null
          inner.push(cur)
          i++
          continue
        }
        const innerFence = FENCE_OPEN_RE.exec(cur)
        if (innerFence) {
          inFence = { char: innerFence[1]![0]!, len: innerFence[1]!.length }
          inner.push(cur)
          i++
          continue
        }
        if (CONTAINER_OPEN_RE.test(curTrim)) {
          nesting++
          inner.push(cur)
        } else if (CONTAINER_CLOSE_RE.test(curTrim)) {
          nesting--
          if (nesting > 0) inner.push(cur)
        } else {
          inner.push(cur)
        }
        i++
      }
      const childBlocks = depth < MAX_BLOCK_DEPTH ? parseBlocks(inner, depth + 1) : []
      if (kind === 'details') {
        blocks.push({ type: 'details', summary: parseInline(header), blocks: childBlocks })
      } else {
        blocks.push({ type: 'callout', kind, blocks: childBlocks })
      }
      continue
    }

    // Native HTML <details><summary>...</summary>...</details>
    const inlineDetails = DETAILS_INLINE_SUMMARY_RE.exec(trimmed)
    if (DETAILS_OPEN_RE.test(trimmed) || inlineDetails) {
      const inner: string[] = []
      let nesting = 1
      let inFence: { char: string; len: number } | null = null
      i++
      while (i < lines.length && nesting > 0) {
        const cur = lines[i]!
        const curTrim = cur.trim()
        if (inFence) {
          if (isFenceClose(cur, inFence.char, inFence.len)) inFence = null
          inner.push(cur)
          i++
          continue
        }
        const innerFence = FENCE_OPEN_RE.exec(cur)
        if (innerFence) {
          inFence = { char: innerFence[1]![0]!, len: innerFence[1]!.length }
          inner.push(cur)
          i++
          continue
        }
        if (DETAILS_OPEN_RE.test(curTrim) || DETAILS_INLINE_SUMMARY_RE.test(curTrim)) {
          nesting++
          inner.push(cur)
        } else if (DETAILS_CLOSE_RE.test(curTrim)) {
          nesting--
          if (nesting > 0) inner.push(cur)
        } else {
          inner.push(cur)
        }
        i++
      }
      const extracted = inlineDetails
        ? { summary: (inlineDetails[1] ?? '').trim(), rest: inner }
        : extractSummary(inner)
      const childBlocks = depth < MAX_BLOCK_DEPTH ? parseBlocks(extracted.rest, depth + 1) : []
      blocks.push({ type: 'details', summary: parseInline(extracted.summary), blocks: childBlocks })
      continue
    }

    // Headings (# .. #### with optional {#anchor-id})
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4
      let content = headingMatch[2]!.replace(/\s+#+\s*$/, '').trim()
      let id: string | undefined
      const idMatch = HEADING_ID_RE.exec(content)
      if (idMatch) {
        content = idMatch[1]!.trim()
        id = idMatch[2]
      }
      blocks.push({
        type: 'heading',
        level,
        ...(id ? { id } : {}),
        children: parseInline(content),
      })
      i++
      continue
    }

    // Blockquotes
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i++
      }
      const childBlocks = depth < MAX_BLOCK_DEPTH ? parseBlocks(quoteLines, depth + 1) : []
      blocks.push({ type: 'blockquote', blocks: childBlocks })
      continue
    }

    // Pipe tables
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!).map((cell) => parseInline(cell))
      const alignments = parseTableAlignments(lines[i + 1]!)
      const rows: InlineNode[][][] = []
      i += 2
      while (i < lines.length) {
        const rowLine = lines[i]!
        if (!rowLine.trim() || !rowLine.includes('|') || isSpecialBlockOpener(rowLine)) break
        const rawCells = splitTableRow(rowLine)
        const normalized: InlineNode[][] = []
        for (let c = 0; c < headers.length; c++) {
          normalized.push(parseInline(rawCells[c] ?? ''))
        }
        rows.push(normalized)
        i++
      }
      blocks.push({ type: 'table', headers, alignments, rows })
      continue
    }

    // Ordered and unordered lists
    const orderedMatch = ORDERED_ITEM_RE.exec(line)
    const unorderedMatch = orderedMatch ? null : UNORDERED_ITEM_RE.exec(line)
    if (orderedMatch || unorderedMatch) {
      const ordered = Boolean(orderedMatch)
      const itemRe = ordered ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE
      const items: InlineNode[][] = []

      while (i < lines.length) {
        const cur = lines[i]!
        const m = itemRe.exec(cur)
        if (!m) break
        const itemLines = [m[1]!.trim()]
        i++
        while (i < lines.length) {
          const next = lines[i]!
          if (!next.trim()) break
          if (isSpecialBlockOpener(next) || isTableStart(lines, i) || isDefListStart(lines, i)) break
          itemLines.push(next.trim())
          i++
        }
        items.push(parseInline(itemLines.join('\n')))

        // Allow one blank line between items of the same list kind
        if (i < lines.length && lines[i]!.trim() === '' && i + 1 < lines.length && itemRe.test(lines[i + 1]!)) {
          i++
        }
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }

    // Definition lists (Term\n: Definition)
    if (isDefListStart(lines, i)) {
      const items: { term: InlineNode[]; definition: InlineNode[] }[] = []
      while (i < lines.length && isDefListStart(lines, i)) {
        const term = parseInline(lines[i]!.trim())
        const defMatch = DEF_VALUE_RE.exec(lines[i + 1]!)
        const defLines = [defMatch ? defMatch[1]!.trim() : '']
        i += 2
        while (i < lines.length) {
          const next = lines[i]!
          if (!next.trim()) break
          if (isSpecialBlockOpener(next) || isTableStart(lines, i) || isDefListStart(lines, i)) break
          defLines.push(next.trim())
          i++
        }
        items.push({ term, definition: parseInline(defLines.join('\n')) })

        // Allow blank lines between consecutive definition entries
        let look = i
        while (look < lines.length && lines[look]!.trim() === '') look++
        if (isDefListStart(lines, look)) {
          i = look
        } else {
          break
        }
      }
      blocks.push({ type: 'deflist', items })
      continue
    }

    // Orphaned stray closing markers (e.g. malformed `:::` or `</details>`) — avoid infinite loop
    if (CONTAINER_CLOSE_RE.test(trimmed) || DETAILS_CLOSE_RE.test(trimmed)) {
      blocks.push({ type: 'paragraph', children: parseInline(trimmed) })
      i++
      continue
    }

    // Paragraph
    const paraLines: string[] = [line.trim()]
    i++
    while (i < lines.length) {
      const next = lines[i]!
      if (!next.trim()) break
      if (isSpecialBlockOpener(next) || isTableStart(lines, i) || isDefListStart(lines, i)) break
      paraLines.push(next.trim())
      i++
    }
    blocks.push({ type: 'paragraph', children: parseInline(paraLines.join('\n')) })
  }

  return blocks
}

function skipCodeSpan(text: string, start: number): number {
  let ticks = 0
  while (text[start + ticks] === '`') ticks++
  let j = start + ticks
  while (j < text.length) {
    if (text[j] === '`') {
      let run = 0
      while (text[j + run] === '`') run++
      if (run === ticks) return j + run
      j += run
      continue
    }
    j++
  }
  return start + ticks
}

function findMatchingBracket(text: string, openIndex: number): number {
  let depth = 0
  let i = openIndex
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (ch === '`') {
      i = skipCodeSpan(text, i)
      continue
    }
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

function parseLinkDestination(text: string, openParen: number): { href: string; endIndex: number } | null {
  let i = openParen + 1
  while (i < text.length && text[i] === ' ') i++
  if (i >= text.length) return null

  if (text[i] === '<') {
    const closeAngle = text.indexOf('>', i + 1)
    if (closeAngle === -1) return null
    let after = closeAngle + 1
    while (after < text.length && text[after] === ' ') after++
    if (text[after] !== ')') return null
    return { href: text.slice(i + 1, closeAngle).trim(), endIndex: after }
  }

  let depth = 0
  const start = i
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      if (depth === 0) {
        return { href: text.slice(start, i).trim(), endIndex: i }
      }
      depth--
    } else if (/\s/.test(ch)) {
      // Allow optional trailing whitespace before ')'
      let look = i
      while (look < text.length && /\s/.test(text[look]!)) look++
      if (text[look] === ')') {
        return { href: text.slice(start, i).trim(), endIndex: look }
      }
      return null
    }
    i++
  }
  return null
}

function findClosingDelimiter(text: string, start: number, delim: string): number {
  const len = delim.length
  const ch = delim[0]!
  let i = start

  while (i <= text.length - len) {
    const cur = text[i]!
    if (cur === '\\' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (cur === '`') {
      i = skipCodeSpan(text, i)
      continue
    }
    if (cur === '[') {
      const closeBracket = findMatchingBracket(text, i)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(text, closeBracket + 1)
        if (dest) {
          i = dest.endIndex + 1
          continue
        }
      }
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1]
      const next = text[i + len]
      const validBoundary =
        prev !== undefined && !/\s/.test(prev) && (ch !== '_' || !isWordChar(next)) && (len !== 1 || next !== ch)
      if (validBoundary && i > start) {
        // For single delimiter, ensure we didn't land on the second char of a double delimiter
        if (len === 1 && prev === ch) {
          i++
          continue
        }
        return i
      }
    }
    i++
  }
  return -1
}

function pushText(nodes: InlineNode[], value: string): void {
  if (!value) return
  const last = nodes[nodes.length - 1]
  if (last && last.type === 'text') {
    last.value += value
  } else {
    nodes.push({ type: 'text', value })
  }
}

export function parseInline(input: string, depth = 0): InlineNode[] {
  const nodes: InlineNode[] = []
  let i = 0

  while (i < input.length) {
    const ch = input[i]!

    // Hard line break (`\` followed by `\n`) or soft newline -> space
    if (ch === '\\' && input[i + 1] === '\n') {
      nodes.push({ type: 'break' })
      i += 2
      continue
    }
    if (ch === '\n') {
      pushText(nodes, ' ')
      i++
      continue
    }

    // Backslash escape
    if (ch === '\\' && i + 1 < input.length && ESCAPABLE.has(input[i + 1]!)) {
      pushText(nodes, input[i + 1]!)
      i += 2
      continue
    }

    // Inline code span
    if (ch === '`') {
      let ticks = 0
      while (input[i + ticks] === '`') ticks++
      let j = i + ticks
      let close = -1
      while (j < input.length) {
        if (input[j] === '`') {
          let run = 0
          while (input[j + run] === '`') run++
          if (run === ticks) {
            close = j
            break
          }
          j += run
          continue
        }
        j++
      }
      if (close !== -1) {
        let code = input.slice(i + ticks, close).replace(/\n/g, ' ')
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        nodes.push({ type: 'code', value: code })
        i = close + ticks
        continue
      }
      pushText(nodes, '`'.repeat(ticks))
      i += ticks
      continue
    }

    // Safe inline tags: <br /> and <kbd>...</kbd>
    if (ch === '<') {
      const slice = input.slice(i)
      const brMatch = /^<br\s*\/?>/i.exec(slice)
      if (brMatch) {
        nodes.push({ type: 'break' })
        i += brMatch[0].length
        continue
      }
      const kbdMatch = /^<kbd>([^<\n]+)<\/kbd>/i.exec(slice)
      if (kbdMatch) {
        nodes.push({ type: 'kbd', value: kbdMatch[1]! })
        i += kbdMatch[0].length
        continue
      }
      pushText(nodes, '<')
      i++
      continue
    }

    // Links: [label](href) with optional {external} or {target="_blank"}
    if (ch === '[') {
      const closeBracket = findMatchingBracket(input, i)
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(input, closeBracket + 1)
        if (dest) {
          const label = input.slice(i + 1, closeBracket)
          let end = dest.endIndex + 1
          let external = false
          const attrSlice = input.slice(end)
          const extMatch = /^\{(?:external|target=["']?_blank["']?)\}/.exec(attrSlice)
          if (extMatch) {
            external = true
            end += extMatch[0].length
          }
          const children =
            depth < MAX_INLINE_DEPTH ? parseInline(label, depth + 1) : [{ type: 'text' as const, value: label }]
          if (isSafeHref(dest.href)) {
            nodes.push({
              type: 'link',
              href: dest.href,
              ...(external ? { external: true } : {}),
              children,
            })
          } else {
            for (const child of children) nodes.push(child)
          }
          i = end
          continue
        }
      }
      pushText(nodes, '[')
      i++
      continue
    }

    // Triple emphasis ***...***
    if (depth < MAX_INLINE_DEPTH && input.startsWith('***', i) && input[i + 3] && !/\s/.test(input[i + 3]!)) {
      const close = findClosingDelimiter(input, i + 3, '***')
      if (close !== -1) {
        const inner = input.slice(i + 3, close)
        nodes.push({
          type: 'strong',
          children: [{ type: 'em', children: parseInline(inner, depth + 1) }],
        })
        i = close + 3
        continue
      }
    }

    // Strong (**...** or __...__)
    if (
      depth < MAX_INLINE_DEPTH &&
      (input.startsWith('**', i) || (input.startsWith('__', i) && !isWordChar(input[i - 1])))
    ) {
      const delim = input.slice(i, i + 2)
      if (input[i + 2] && !/\s/.test(input[i + 2]!)) {
        const close = findClosingDelimiter(input, i + 2, delim)
        if (close !== -1) {
          const inner = input.slice(i + 2, close)
          nodes.push({ type: 'strong', children: parseInline(inner, depth + 1) })
          i = close + 2
          continue
        }
      }
      pushText(nodes, delim)
      i += 2
      continue
    }

    // Emphasis (*...* or _..._)
    if (depth < MAX_INLINE_DEPTH && (ch === '*' || (ch === '_' && !isWordChar(input[i - 1])))) {
      if (input[i + 1] && !/\s/.test(input[i + 1]!) && input[i + 1] !== ch) {
        const close = findClosingDelimiter(input, i + 1, ch)
        if (close !== -1) {
          const inner = input.slice(i + 1, close)
          nodes.push({ type: 'em', children: parseInline(inner, depth + 1) })
          i = close + 1
          continue
        }
      }
      pushText(nodes, ch)
      i++
      continue
    }

    // Plain character
    pushText(nodes, ch)
    i++
  }

  return nodes
}

export function parseMarkdown(source: string): ParsedDocument {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const { frontmatter, startIndex } = parseFrontmatter(lines)
  const blocks = parseBlocks(lines.slice(startIndex))
  return { frontmatter, blocks }
}

export function inlineToText(nodes: InlineNode[]): string {
  let out = ''
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'code':
      case 'kbd':
        out += node.value
        break
      case 'break':
        out += '\n'
        break
      case 'strong':
      case 'em':
      case 'link':
        out += inlineToText(node.children)
        break
    }
  }
  return out
}

export function collectIslands(blocks: BlockNode[]): string[] {
  const names: string[] = []
  const walk = (list: BlockNode[]): void => {
    for (const block of list) {
      if (block.type === 'island') names.push(block.name)
      else if (block.type === 'callout' || block.type === 'details' || block.type === 'blockquote') walk(block.blocks)
    }
  }
  walk(blocks)
  return names
}

export function collectHeadingIds(blocks: BlockNode[]): string[] {
  const ids: string[] = []
  const walk = (list: BlockNode[]): void => {
    for (const block of list) {
      if (block.type === 'heading' && block.id) ids.push(block.id)
      else if (block.type === 'callout' || block.type === 'details' || block.type === 'blockquote') walk(block.blocks)
    }
  }
  walk(blocks)
  return ids
}

export function collectLinks(blocks: BlockNode[]): { href: string; external: boolean }[] {
  const links: { href: string; external: boolean }[] = []
  const walkInline = (nodes: InlineNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'link') {
        links.push({ href: node.href, external: Boolean(node.external) })
        walkInline(node.children)
      } else if (node.type === 'strong' || node.type === 'em') {
        walkInline(node.children)
      }
    }
  }
  const walkBlocks = (list: BlockNode[]): void => {
    for (const block of list) {
      switch (block.type) {
        case 'heading':
        case 'paragraph':
          walkInline(block.children)
          break
        case 'callout':
        case 'blockquote':
          walkBlocks(block.blocks)
          break
        case 'details':
          walkInline(block.summary)
          walkBlocks(block.blocks)
          break
        case 'list':
          for (const item of block.items) walkInline(item)
          break
        case 'deflist':
          for (const item of block.items) {
            walkInline(item.term)
            walkInline(item.definition)
          }
          break
        case 'table':
          for (const h of block.headers) walkInline(h)
          for (const row of block.rows) {
            for (const cell of row) walkInline(cell)
          }
          break
        case 'code':
        case 'island':
          break
      }
    }
  }
  walkBlocks(blocks)
  return links
}
