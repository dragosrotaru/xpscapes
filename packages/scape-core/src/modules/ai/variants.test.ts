import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readContent, STARTER_SCAPE } from '../scape/_services/content.ts'
import { buildCachedPalSystemPrefix } from './_domain/prompt-prefix.ts'
import { generateParallelVariants, VARIANT_LENSES } from './_services/variants.ts'

function interactionResponse(id: string, payload: unknown): Response {
  return new Response(
    JSON.stringify({
      id,
      outputs: [{ type: 'text', text: JSON.stringify(payload) }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

describe('generateParallelVariants', () => {
  it('fans out 4 parallel Helium calls with identical cached prefix, Promise.allSettled isolation, and exact statuses', async () => {
    const { texts: firstLight, assets } = readContent(join(STARTER_SCAPE, 'content'))
    const originalSnapshot = { ...firstLight }

    const capturedBodies: {
      model: string
      system_instruction: string
      input: string
      generation_config: { thinking_level: string; thinking_summaries: string }
    }[] = []

    const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as (typeof capturedBodies)[number]
      capturedBodies.push(parsed)

      if (parsed.input.includes('Variant 1 of 4')) {
        return interactionResponse('int_v1', {
          summary: 'Minimal geometric starfield remix',
          edits: [
            {
              kind: 'write',
              name: 'picture',
              text: '(stack (shade 0.04) (stars :density 1.2 :speed 0.4) (rings :glow control/glow))',
            },
            { kind: 'write', name: 'tempo', text: '108' },
          ],
        })
      }

      if (parsed.input.includes('Variant 2 of 4')) {
        return interactionResponse('int_v2', {
          summary: 'Injected SVG attempt',
          edits: [
            {
              kind: 'write',
              name: 'assets/evil.svg',
              text: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            },
          ],
        })
      }

      if (parsed.input.includes('Variant 3 of 4')) {
        return interactionResponse('int_v3', {
          summary: 'Broken syntax remix',
          edits: [{ kind: 'write', name: 'picture', text: '(stack (mosaic) (stars' }],
        })
      }

      throw new TypeError('Simulated network timeout on variant 4')
    })

    const results = await generateParallelVariants({
      count: 4,
      direction: 'Make First Light feel more expansive and luminous',
      currentTexts: firstLight,
      mediaNames: assets,
      backend: { kind: 'gemini-helium', apiKey: 'AIza-variant-test' },
      fetch: mockFetch,
    })

    // Original texts must never be mutated.
    expect(firstLight).toEqual(originalSnapshot)

    // All 4 parallel requests received the exact identical cached system prefix and low thinking level.
    expect(capturedBodies).toHaveLength(4)
    const expectedPrefix = buildCachedPalSystemPrefix()
    for (const body of capturedBodies) {
      expect(body.model).toBe('gemini-helium')
      expect(body.system_instruction).toBe(expectedPrefix)
      expect(body.generation_config.thinking_level).toBe('low')
      expect(body.input).toContain('<scape-data label="current-scape" nonce="')
      expect(body.input).not.toContain('"temperature"')
    }
    expect(new Set(capturedBodies.map((b) => b.system_instruction)).size).toBe(1)

    // Exact 4-way status classification in deterministic index order.
    expect(results).toHaveLength(4)

    expect(results[0]!.index).toBe(0)
    expect(results[0]!.label).toBe(VARIANT_LENSES[0]!.label)
    expect(results[0]!.status).toBe('ready')
    expect(results[0]!.summary).toBe('Minimal geometric starfield remix')
    expect(results[0]!.monitor?.decision).toBe('allow')
    expect(results[0]!.monitor?.stop).toBe(false)
    expect(results[0]!.qa?.passed).toBe(true)
    expect(results[0]!.qa?.wgslCompiled).toBe(1)
    expect(results[0]!.qa?.glslCompiled).toBe(1)
    expect(results[0]!.texts?.tempo).toBe('108')

    expect(results[1]!.index).toBe(1)
    expect(results[1]!.label).toBe(VARIANT_LENSES[1]!.label)
    expect(results[1]!.status).toBe('blocked')
    expect(results[1]!.monitor?.decision).toBe('block')
    expect(results[1]!.monitor?.stop).toBe(true)
    expect(results[1]!.monitor?.violations.some((v) => v.code === 'active_content_blocked')).toBe(true)
    expect(results[1]!.texts).toBeUndefined()

    expect(results[2]!.index).toBe(2)
    expect(results[2]!.label).toBe(VARIANT_LENSES[2]!.label)
    expect(results[2]!.status).toBe('invalid')
    expect(results[2]!.monitor?.decision).toBe('allow')
    expect(results[2]!.qa?.passed).toBe(false)
    expect(results[2]!.qa?.issues.some((i) => i.code === 'parse_fault')).toBe(true)

    expect(results[3]!.index).toBe(3)
    expect(results[3]!.label).toBe(VARIANT_LENSES[3]!.label)
    expect(results[3]!.status).toBe('error')
    expect(results[3]!.error).toContain('Simulated network timeout')
  })

  it('validates variant count bounds (2..16) and supports 16 distinct lenses', async () => {
    const base = { picture: '(mosaic)', tempo: '120' }
    const okFetch: typeof fetch = vi.fn(async () =>
      interactionResponse('int_ok', {
        edits: [{ kind: 'write', name: 'tempo', text: '122' }],
      }),
    )

    await expect(
      generateParallelVariants({
        count: 1,
        direction: 'test',
        currentTexts: base,
        backend: { kind: 'gemini-helium', apiKey: 'AIza-key' },
        fetch: okFetch,
      }),
    ).rejects.toThrow(/between 2 and 16/i)

    await expect(
      generateParallelVariants({
        count: 17,
        direction: 'test',
        currentTexts: base,
        backend: { kind: 'gemini-helium', apiKey: 'AIza-key' },
        fetch: okFetch,
      }),
    ).rejects.toThrow(/between 2 and 16/i)

    const allSixteen = await generateParallelVariants({
      count: 16,
      direction: 'Explore 16 variations',
      currentTexts: base,
      backend: { kind: 'gemini-helium', apiKey: 'AIza-key' },
      fetch: okFetch,
    })
    expect(allSixteen).toHaveLength(16)
    expect(new Set(allSixteen.map((v) => v.label)).size).toBe(16)
    expect(allSixteen.every((v) => v.status === 'ready')).toBe(true)
  })

  it('works identically with a local-openai backend and classifies non-JSON replies as invalid', async () => {
    const base = { picture: '(mosaic)', tempo: '120' }
    let callNum = 0
    const localFetch: typeof fetch = vi.fn(async () => {
      callNum += 1
      const content =
        callNum === 1
          ? JSON.stringify({
              summary: 'Local remix',
              edits: [{ kind: 'write', name: 'picture', text: '(stack (stars) (grid))' }],
            })
          : 'Here is my prose answer without JSON.'
      return new Response(
        JSON.stringify({
          id: `chatcmpl_${callNum}`,
          choices: [{ message: { content } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const results = await generateParallelVariants({
      count: 2,
      direction: 'Local model parallel test',
      currentTexts: base,
      backend: { kind: 'local-openai', port: 11434, model: 'qwen3:14b' },
      fetch: localFetch,
    })

    expect(results).toHaveLength(2)
    expect(results[0]!.status).toBe('ready')
    expect(results[0]!.qa?.passed).toBe(true)
    expect(results[1]!.status).toBe('invalid')
    expect(results[1]!.error).toContain('JSON')
  })
})
