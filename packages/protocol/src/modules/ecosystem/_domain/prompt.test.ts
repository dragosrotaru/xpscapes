import { describe, expect, it } from 'vitest'
import { encodeRecord } from '../../release/_domain/record.ts'
import { derivePackageId } from './pkg.ts'
import {
  MAX_PROMPT_RECORD_BYTES,
  MAX_PROMPT_TEXT_LEN,
  PROMPT_VISIBILITIES,
  derivePromptId,
  encodePromptBody,
  readPromptBody,
  type PromptRecord,
} from './prompt.ts'

const AUTHOR = 'keylog1:' + 'a'.repeat(64)
const REL = 'stmt1:' + 'b'.repeat(64)
const MANIFEST = 'sha256:' + 'c'.repeat(64)
const PKG = 'pkg1:' + 'd'.repeat(64)
const NOW = new Date('2026-12-01T00:00:00.000Z')

function samplePrompt(patch: Partial<PromptRecord> = {}): PromptRecord {
  return {
    v: 1,
    kind: 'prompt',
    author: AUTHOR,
    title: 'Warm dub chord rig',
    text: 'Build a dub techno chord stabs voice.\nMap TX-6 fader 1 to filter cutoff and fader 2 to tape feedback.',
    tags: ['dub', 'tx6'],
    skills: ['@teenage/tx6-rig'],
    packages: ['@xpscapes/tape-delay', PKG],
    attachment: {
      release: REL,
      manifest: MANIFEST,
      project: 'dub-chords',
      branch: 'scape/dub-chords',
      title: 'Dub Chords',
      slug: 'dub-chords',
    },
    visibility: 'venue',
    issued: '2026-12-01T00:00:00.000Z',
    ...patch,
  }
}

describe('Signed PromptRecord (xpscapes-prompt@1)', () => {
  it('encodes, decodes, preserves multiline LF text, and derives domain-separated prompt1: IDs', async () => {
    for (const visibility of PROMPT_VISIBILITIES) {
      const prompt = samplePrompt({ visibility })
      const bytes = encodePromptBody(prompt)
      const decoded = readPromptBody(bytes, NOW)
      expect(decoded).toEqual(prompt)
      // Strict canonical round-trip byte-for-byte
      expect(encodePromptBody(decoded)).toEqual(bytes)
    }

    const bytes = encodePromptBody(samplePrompt())
    const promptId = await derivePromptId(bytes)
    expect(promptId).toMatch(/^prompt1:[0-9a-f]{64}$/)
    // Domain separation from pkg1:
    const pkgId = await derivePackageId(bytes)
    expect(promptId.slice('prompt1:'.length)).not.toBe(pkgId.slice('pkg1:'.length))
  })

  it('supports minimal prompt with only required fields', () => {
    const minimal: PromptRecord = {
      v: 1,
      kind: 'prompt',
      author: AUTHOR,
      text: 'Make a gentle rain shader with soft bells.',
      visibility: 'private',
      issued: '2026-12-01T00:00:00.000Z',
    }
    const bytes = encodePromptBody(minimal)
    expect(readPromptBody(bytes, NOW)).toEqual(minimal)
  })

  it('rejects bidi/control injection, CRLF, NUL, oversized payloads, invalid refs, and unknown fields', () => {
    expect(() => encodePromptBody(samplePrompt({ text: '   \n  ' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ text: 'a'.repeat(MAX_PROMPT_TEXT_LEN + 1) }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ text: 'line1\r\nline2' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ text: 'nul\u0000byte' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ text: 'bidi\u202eoverride' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ title: 'bad\ntitle' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ title: ' padded ' }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ skills: ['not-a-ref'] }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ packages: ['@xpscapes/a', '@xpscapes/a'] }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ tags: ['dup', 'dup'] }))).toThrow()
    expect(() => encodePromptBody(samplePrompt({ tags: Array.from({ length: 13 }, (_, i) => `tag-${i}`) }))).toThrow()

    // Unknown field in csexp1 record
    const extraBytes = encodeRecord({ ...samplePrompt(), extra: 'no' } as never)
    expect(() => readPromptBody(extraBytes, NOW)).toThrow()

    // Future timestamp beyond 15m skew
    const futureBytes = encodePromptBody(samplePrompt({ issued: '2026-12-01T00:16:00.000Z' }))
    expect(() => readPromptBody(futureBytes, NOW)).toThrow()

    // Oversize before decode
    expect(() => readPromptBody(new Uint8Array(MAX_PROMPT_RECORD_BYTES + 1))).toThrow()
  })
})
