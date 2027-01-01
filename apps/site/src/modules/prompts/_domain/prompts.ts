import {
  PKG_TAG_RE,
  isSafeMultilineText,
  isSafeSingleLineText,
  parsePackageRef,
} from '../../../../../../packages/protocol/src/modules/ecosystem/_domain/pkg.ts'
import {
  MAX_PROMPT_SKILLS,
  MAX_PROMPT_TAGS,
  MAX_PROMPT_TEXT_LEN,
  PROMPT_VISIBILITIES,
  type PromptVisibility,
} from '../../../../../../packages/protocol/src/modules/ecosystem/_domain/prompt.ts'
import { sanitizeNodeOrigin } from '../../explore/_domain/scape-route.ts'
import type { Venue } from '../../explore/_services/venues.ts'

export const MAX_TRY_URL_PROMPT_LEN = 1800
export const MAX_TRY_URL_TITLE_LEN = 120
export const MAX_TRY_URL_SKILLS = 8
export const LOCAL_NOTEBOOK_STORAGE_KEY = 'xpscapes:prompt-notebook:v1'
export const MAX_LOCAL_NOTEBOOK_ITEMS = 64

const VISIBILITY_SET: ReadonlySet<string> = new Set(PROMPT_VISIBILITIES)
const CONTROL_OR_BIDI_RE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu
const SAFE_SKILL_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export type PromptAttachmentView = {
  readonly slug?: string
  readonly title?: string
  readonly release?: string
  readonly manifest?: string
}

export type SitePromptItem = {
  readonly id: string
  readonly title?: string
  readonly text: string
  readonly tags: readonly string[]
  readonly skills: readonly string[]
  readonly packages: readonly string[]
  readonly attachment?: PromptAttachmentView
  readonly visibility: PromptVisibility
  readonly authorLabel: string
  readonly authorId?: string
  readonly channelTitle?: string
  readonly venueId?: string
  readonly issued: string
  readonly source: 'venue' | 'node' | 'local'
}

export type TryPromptPayload = {
  readonly prompt: string
  readonly title?: string
  readonly skills: readonly string[]
}

function cleanSingleLine(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(CONTROL_OR_BIDI_RE, '').trim().normalize('NFC').slice(0, maxLen)
  if (!cleaned || !isSafeSingleLineText(cleaned)) return undefined
  return cleaned
}

function cleanMultiline(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.replace(/\r\n?/g, '\n')
  const stripped = normalized
    .split('\n')
    .map((line) => line.replace(CONTROL_OR_BIDI_RE, ''))
    .join('\n')
    .trim()
    .normalize('NFC')
    .slice(0, maxLen)
  if (!stripped || !isSafeMultilineText(stripped)) return undefined
  return stripped
}

function sanitizeSkillRef(raw: string): string | undefined {
  const trimmed = raw.replace(CONTROL_OR_BIDI_RE, '').trim().normalize('NFC')
  if (!trimmed || trimmed.length > 160) return undefined
  try {
    parsePackageRef(trimmed)
    return trimmed
  } catch {
    if (SAFE_SKILL_SLUG_RE.test(trimmed)) return trimmed
    return undefined
  }
}

export function sanitizeSkillList(raw: unknown, max = MAX_PROMPT_SKILLS): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = sanitizeSkillRef(item)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

export function sanitizeTagList(raw: unknown, max = MAX_PROMPT_TAGS): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\s]+/) : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const normalized = item
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!normalized || !PKG_TAG_RE.test(normalized) || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
    if (out.length >= max) break
  }
  return out
}

/**
 * Builds the 1-click "Try from scratch" Sandbox URL with strictly bounded & sanitized query params.
 */
export function buildTryPromptHref(input: {
  readonly prompt: string
  readonly title?: string
  readonly skills?: readonly string[]
}): string {
  const prompt = cleanMultiline(input.prompt, MAX_TRY_URL_PROMPT_LEN)
  if (!prompt) return '/sandbox'
  const params = new URLSearchParams()
  params.set('try', '1')
  params.set('prompt', prompt)
  const title = cleanSingleLine(input.title, MAX_TRY_URL_TITLE_LEN)
  if (title) params.set('title', title)
  const skills = sanitizeSkillList(input.skills ?? [], MAX_TRY_URL_SKILLS)
  if (skills.length > 0) params.set('skills', skills.join(','))
  return `/sandbox?${params.toString()}`
}

/**
 * Parses and sanitizes `?prompt=&title=&skills=` on `/sandbox` mount.
 * Returns `null` when no valid prompt text is present.
 */
export function parseTryPromptParams(search: string): TryPromptPayload | null {
  const params = new URLSearchParams(search)
  const rawPrompt = params.get('prompt') ?? params.get('try')
  if (!rawPrompt) return null
  // Ignore bare `?try=1` when `prompt` is absent.
  if (!params.get('prompt') && (rawPrompt === '1' || rawPrompt === 'true')) return null
  const prompt = cleanMultiline(rawPrompt, MAX_TRY_URL_PROMPT_LEN)
  if (!prompt) return null
  const title = cleanSingleLine(params.get('title'), MAX_TRY_URL_TITLE_LEN)
  const skills = sanitizeSkillList(params.get('skills') ?? '', MAX_TRY_URL_SKILLS)
  return {
    prompt,
    ...(title ? { title } : {}),
    skills,
  }
}

export type LocalPromptDraftInput = {
  readonly title?: string
  readonly text: string
  readonly tags?: string | readonly string[]
  readonly skills?: string | readonly string[]
}

export function validateLocalPromptDraft(
  input: LocalPromptDraftInput,
): { readonly ok: true; readonly item: SitePromptItem } | { readonly ok: false; readonly error: string } {
  const rawText = typeof input.text === 'string' ? input.text.replace(/\r\n?/g, '\n').trim().normalize('NFC') : ''
  if (!rawText) {
    return { ok: false, error: 'Write a prompt before saving to your notebook.' }
  }
  if (rawText.length > MAX_PROMPT_TEXT_LEN) {
    return { ok: false, error: `Prompt must be ${MAX_PROMPT_TEXT_LEN} characters or fewer.` }
  }
  if (!isSafeMultilineText(rawText)) {
    return { ok: false, error: 'Prompt contains unsupported control or formatting characters.' }
  }

  let title: string | undefined
  if (typeof input.title === 'string' && input.title.trim()) {
    const t = input.title.trim().normalize('NFC')
    if (t.length > MAX_TRY_URL_TITLE_LEN || !isSafeSingleLineText(t)) {
      return { ok: false, error: `Title must be 1..${MAX_TRY_URL_TITLE_LEN} safe single-line characters.` }
    }
    title = t
  }

  const tags = sanitizeTagList(input.tags ?? [], MAX_PROMPT_TAGS)
  const skills = sanitizeSkillList(input.skills ?? [], MAX_PROMPT_SKILLS)

  const now = new Date().toISOString()
  const rand = Math.random().toString(36).slice(2, 10)
  return {
    ok: true,
    item: {
      id: `local-${Date.now().toString(36)}-${rand}`,
      ...(title ? { title } : {}),
      text: rawText,
      tags,
      skills,
      packages: [],
      visibility: 'private',
      authorLabel: 'You (this browser)',
      issued: now,
      source: 'local',
    },
  }
}

export function parseStoredNotebook(rawJson: string | null): SitePromptItem[] {
  if (!rawJson) return []
  try {
    const parsed = JSON.parse(rawJson) as unknown
    if (!Array.isArray(parsed)) return []
    const out: SitePromptItem[] = []
    for (const entry of parsed.slice(0, MAX_LOCAL_NOTEBOOK_ITEMS)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const obj = entry as Record<string, unknown>
      const id = cleanSingleLine(obj.id, 80)
      const text = cleanMultiline(obj.text, MAX_PROMPT_TEXT_LEN)
      if (!id || !text) continue
      const title = cleanSingleLine(obj.title, MAX_TRY_URL_TITLE_LEN)
      const issued = cleanSingleLine(obj.issued, 64) ?? new Date().toISOString()
      out.push({
        id,
        ...(title ? { title } : {}),
        text,
        tags: sanitizeTagList(obj.tags, MAX_PROMPT_TAGS),
        skills: sanitizeSkillList(obj.skills, MAX_PROMPT_SKILLS),
        packages: sanitizeSkillList(obj.packages, MAX_PROMPT_SKILLS),
        visibility: 'private',
        authorLabel: 'You (this browser)',
        issued,
        source: 'local',
      })
    }
    return out
  } catch {
    return []
  }
}

function shortAuthor(id: string): string {
  return id.length > 22 ? `${id.slice(0, 15)}…${id.slice(-4)}` : id
}

export function sanitizeNodePrompt(raw: unknown): SitePromptItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const record =
    obj.record && typeof obj.record === 'object' && !Array.isArray(obj.record)
      ? (obj.record as Record<string, unknown>)
      : obj

  const text = cleanMultiline(record.text, MAX_PROMPT_TEXT_LEN)
  if (!text) return null
  const id = cleanSingleLine(obj.prompt ?? obj.id ?? record.id, 80) ?? `prompt-${text.slice(0, 24)}`
  const title = cleanSingleLine(record.title, MAX_TRY_URL_TITLE_LEN)
  const authorId = cleanSingleLine(record.author ?? obj.author, 80)
  const rawVis = record.visibility ?? obj.visibility
  const visibility: PromptVisibility =
    typeof rawVis === 'string' && VISIBILITY_SET.has(rawVis) ? (rawVis as PromptVisibility) : 'venue'
  const issued = cleanSingleLine(record.issued ?? obj.issued, 64) ?? ''

  let attachment: PromptAttachmentView | undefined
  if (record.attachment && typeof record.attachment === 'object' && !Array.isArray(record.attachment)) {
    const a = record.attachment as Record<string, unknown>
    const slug = cleanSingleLine(a.slug, 64)
    const aTitle = cleanSingleLine(a.title, 120)
    const release = cleanSingleLine(a.release, 80)
    const manifest = cleanSingleLine(a.manifest, 80)
    if (slug || release || manifest) {
      attachment = {
        ...(slug ? { slug } : {}),
        ...(aTitle ? { title: aTitle } : {}),
        ...(release ? { release } : {}),
        ...(manifest ? { manifest } : {}),
      }
    }
  }

  return {
    id,
    ...(title ? { title } : {}),
    text,
    tags: sanitizeTagList(record.tags, MAX_PROMPT_TAGS),
    skills: sanitizeSkillList(record.skills, MAX_PROMPT_SKILLS),
    packages: sanitizeSkillList(record.packages, MAX_PROMPT_SKILLS),
    ...(attachment ? { attachment } : {}),
    visibility,
    authorLabel: authorId ? shortAuthor(authorId) : 'Channel Author',
    ...(authorId ? { authorId } : {}),
    issued,
    source: 'node',
  }
}

export function venueItemsToPrompts(venues: readonly Venue[]): SitePromptItem[] {
  const out: SitePromptItem[] = []
  for (const venue of venues) {
    for (const item of venue.items) {
      if (item.kind !== 'prompt') continue
      const text = cleanMultiline(item.note ?? item.title ?? item.project, MAX_PROMPT_TEXT_LEN)
      if (!text) continue
      out.push({
        id: `${venue.id}:${item.release}`,
        ...(item.title ? { title: item.title } : {}),
        text,
        tags: sanitizeTagList(item.tags ?? (item.topic ? [item.topic] : []), MAX_PROMPT_TAGS),
        skills: [],
        packages: [],
        visibility: 'venue',
        authorLabel: shortAuthor(item.author),
        authorId: item.author,
        channelTitle: venue.title,
        venueId: venue.id,
        issued: venue.expires,
        source: 'venue',
      })
    }
  }
  return out
}

export type ParsedPromptsQuery = {
  readonly query: string
  readonly node: ReturnType<typeof sanitizeNodeOrigin>
}

export function parsePromptsQueryParams(search: string): ParsedPromptsQuery {
  const params = new URLSearchParams(search)
  const rawQ = params.get('q') ?? ''
  const query = rawQ.replace(CONTROL_OR_BIDI_RE, '').trim().slice(0, 120)
  const node = sanitizeNodeOrigin(params.get('node'))
  return { query, node }
}

export function filterPrompts(
  items: readonly SitePromptItem[],
  filter: { readonly query?: string; readonly tag?: string | null },
): SitePromptItem[] {
  const needle = (filter.query ?? '').trim().toLowerCase()
  const tag = filter.tag?.trim().toLowerCase() || null
  return items.filter((item) => {
    if (tag && !item.tags.includes(tag)) return false
    if (!needle) return true
    const haystack = [item.title ?? '', item.text, item.channelTitle ?? '', ...item.tags, ...item.skills]
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  })
}
