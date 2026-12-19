import { describe, expect, it, vi } from 'vitest'
import {
  buildCachedPalSystemPrefix,
  parseEditBatchResponse,
  recommendedThinkingLevel,
  type ScapeAiTask,
  type ThinkingLevel,
} from './_domain/prompt-prefix.ts'
import {
  buildGeminiInteractionsRequest,
  callGeminiHelium,
  callLocalOpenAiModel,
  extractGeminiInteractionText,
  GEMINI_HELIUM_MODEL,
  GEMINI_INTERACTIONS_ENDPOINT,
  runModelTurn,
} from './_services/helium-client.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('prompt-prefix & thinking-level router', () => {
  it('routes every ScapeAiTask to its exact Gemini Helium thinking level', () => {
    const expected: Record<ScapeAiTask, ThinkingLevel> = {
      'live-direct': 'minimal',
      variant: 'low',
      edit: 'medium',
      compose: 'high',
      audit: 'xhigh',
    }
    for (const [task, level] of Object.entries(expected) as [ScapeAiTask, ThinkingLevel][]) {
      expect(recommendedThinkingLevel(task)).toBe(level)
    }
  })

  it('builds a static, immutable Pal v2 cached prefix >= 16,500 chars grounded in real ops, layers, and voices', () => {
    const a = buildCachedPalSystemPrefix()
    const b = buildCachedPalSystemPrefix()
    expect(a).toBe(b)
    expect(new TextEncoder().encode(a).byteLength).toBeGreaterThanOrEqual(16_500)

    // Verify real Pal v2 operators, layers, voices, and contract sections are grounded.
    for (const token of [
      '`sd-circle`',
      '`pulse-wave`',
      '`remap`',
      '`smin`',
      '`oculus`',
      '`stars`',
      '`ribbons`',
      '`grid`',
      '`text`',
      '`rhodes`',
      '`growl`',
      '`acid`',
      '`arp`',
      'ProposedEdit',
      'stop: true',
    ]) {
      expect(a).toContain(token)
    }
  })

  it('parses bare JSON objects, raw arrays, and fenced ```json blocks while rejecting oversized or malformed replies', () => {
    const fromObj = parseEditBatchResponse(
      JSON.stringify({
        summary: 'Brighten oculus',
        edits: [{ kind: 'write', name: 'tempo', text: '124' }],
      }),
    )
    expect(fromObj).toEqual([{ kind: 'write', name: 'tempo', text: '124' }])

    const fromArray = parseEditBatchResponse(
      '```json\n[{"kind":"delete","name":"control/old"},{"kind":"session","name":"look/change","value":"melt"}]\n```',
    )
    expect(fromArray).toEqual([
      { kind: 'delete', name: 'control/old' },
      { kind: 'session', name: 'look/change', value: 'melt' },
    ])

    expect(() => parseEditBatchResponse('not json')).toThrow(/JSON/i)
    expect(() => parseEditBatchResponse('{"edits":[{"kind":"write","name":"tempo"}]}')).toThrow(/write/i)
    expect(() => parseEditBatchResponse('{"edits":[{"kind":"session","name":"bad","value":"x"}]}')).toThrow(/session/i)
    expect(() => parseEditBatchResponse(' '.repeat(129 * 1024))).toThrow(/limit/i)
  })
})

describe('buildGeminiInteractionsRequest & extractGeminiInteractionText', () => {
  it('builds exact Interactions API JSON with zero deprecated sampling fields (no temperature/top_p/top_k)', () => {
    const req = buildGeminiInteractionsRequest({
      input: 'Warm up the palette',
      thinkingLevel: 'minimal',
      previousInteractionId: 'int_prev_123',
    })

    expect(req.model).toBe(GEMINI_HELIUM_MODEL)
    expect(req.system_instruction).toBe(buildCachedPalSystemPrefix())
    expect(req.input).toBe('Warm up the palette')
    expect(req.generation_config).toEqual({
      thinking_level: 'minimal',
      thinking_summaries: 'auto',
    })
    expect(req.previous_interaction_id).toBe('int_prev_123')

    const serialized = JSON.stringify(req)
    expect(serialized).not.toContain('"temperature"')
    expect(serialized).not.toContain('"top_p"')
    expect(serialized).not.toContain('"top_k"')
  })

  it('extracts text, thinkingSummary, and interactionId from outputs array and output_text fallback', () => {
    const fromOutputs = extractGeminiInteractionText({
      id: 'int_001',
      outputs: [
        { type: 'thought', summary: 'Checking shader slot budget.' },
        { type: 'text', text: '{"edits":[{"kind":"write","name":"tempo","text":"118"}]}' },
      ],
    })
    expect(fromOutputs).toEqual({
      text: '{"edits":[{"kind":"write","name":"tempo","text":"118"}]}',
      thinkingSummary: 'Checking shader slot budget.',
      interactionId: 'int_001',
    })

    const fromFallback = extractGeminiInteractionText({
      id: 'int_002',
      output_text: '{"edits":[]}',
    })
    expect(fromFallback).toEqual({
      text: '{"edits":[]}',
      interactionId: 'int_002',
    })

    expect(() => extractGeminiInteractionText({ id: 'int_empty', outputs: [] })).toThrow(/no output text/i)
  })
})

describe('callGeminiHelium, callLocalOpenAiModel & runModelTurn', () => {
  it('calls exact Gemini Interactions URL with x-goog-api-key header, strict fetch options, and bounded bytes', async () => {
    const captured: { url: string; init?: RequestInit }[] = []
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      captured.push({ url: String(input), init })
      return jsonResponse({
        id: 'int_live_42',
        outputs: [
          { type: 'thought', summary: 'Routing minimal thinking.' },
          { type: 'text', text: '{"edits":[{"kind":"write","name":"tempo","text":"128"}]}' },
        ],
      })
    })

    const controller = new AbortController()
    const result = await callGeminiHelium({
      apiKey: 'AIza-test-secret-key',
      input: 'Boost tempo to 128',
      thinkingLevel: 'minimal',
      signal: controller.signal,
      fetch: mockFetch,
    })

    expect(result).toEqual({
      text: '{"edits":[{"kind":"write","name":"tempo","text":"128"}]}',
      thinkingSummary: 'Routing minimal thinking.',
      interactionId: 'int_live_42',
    })
    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toBe(GEMINI_INTERACTIONS_ENDPOINT)
    expect(captured[0]!.url).not.toContain('AIza-test-secret-key')
    expect(captured[0]!.url).not.toContain('key=')

    const init = captured[0]!.init!
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('error')
    expect(init.referrerPolicy).toBe('no-referrer')
    expect(init.signal).toBe(controller.signal)
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-test-secret-key')

    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body.model).toBe('gemini-helium')
    expect(body.generation_config).toEqual({ thinking_level: 'minimal', thinking_summaries: 'auto' })
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('top_k')
  })

  it('rejects API keys in endpoint query params and never leaks apiKey on HTTP errors', async () => {
    const secret = 'AIza-never-leak-this-token'
    const errorFetch: typeof fetch = vi.fn(async () => new Response('unauthorized', { status: 401 }))

    await expect(
      callGeminiHelium({
        apiKey: secret,
        input: 'hi',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions?key=bad',
        fetch: errorFetch,
      }),
    ).rejects.toThrow(/x-goog-api-key/i)

    let caughtMessage = ''
    try {
      await callGeminiHelium({
        apiKey: secret,
        input: 'hi',
        fetch: errorFetch,
      })
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(caughtMessage).toContain('HTTP 401')
    expect(caughtMessage).not.toContain(secret)
  })

  it('rejects oversized responses exceeding maxResponseBytes', async () => {
    const hugeFetch: typeof fetch = vi.fn(async () =>
      jsonResponse({
        id: 'int_big',
        output_text: 'x'.repeat(2048),
      }),
    )

    await expect(
      callGeminiHelium({
        apiKey: 'AIza-test-key',
        input: 'test',
        maxResponseBytes: 256,
        fetch: hugeFetch,
      }),
    ).rejects.toThrow(/256-byte limit/i)
  })

  it('provides exact ModelTurnResult parity between local-openai and gemini-helium via runModelTurn', async () => {
    let localUrl = ''
    let localInit: RequestInit | undefined
    const localFetch: typeof fetch = vi.fn(async (input, init) => {
      localUrl = String(input)
      localInit = init
      return jsonResponse({
        id: 'chatcmpl_local_9',
        choices: [
          {
            message: {
              content: '{"edits":[{"kind":"write","name":"tempo","text":"110"}]}',
              reasoning_content: 'Local reasoning summary.',
            },
          },
        ],
      })
    })

    const localDirect = await callLocalOpenAiModel({
      port: 11434,
      model: 'qwen3:14b',
      input: 'Slow down slightly',
      fetch: localFetch,
    })

    expect(localUrl).toBe('http://127.0.0.1:11434/v1/chat/completions')
    expect(localInit?.credentials).toBe('omit')
    expect(localInit?.redirect).toBe('error')
    expect(localInit?.referrerPolicy).toBe('no-referrer')
    expect(localDirect).toEqual({
      text: '{"edits":[{"kind":"write","name":"tempo","text":"110"}]}',
      thinkingSummary: 'Local reasoning summary.',
      interactionId: 'chatcmpl_local_9',
    })

    const unifiedLocal = await runModelTurn(
      { kind: 'local-openai', port: '11434', model: 'qwen3:14b', fetch: localFetch },
      { input: 'Slow down slightly', task: 'edit' },
    )
    expect(unifiedLocal).toEqual(localDirect)

    let heliumLevel = ''
    const heliumFetch: typeof fetch = vi.fn(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { generation_config: { thinking_level: string } }
      heliumLevel = parsed.generation_config.thinking_level
      return jsonResponse({
        id: 'int_unified',
        output_text: '{"edits":[{"kind":"write","name":"tempo","text":"110"}]}',
      })
    })

    const unifiedHelium = await runModelTurn(
      { kind: 'gemini-helium', apiKey: 'AIza-key', fetch: heliumFetch },
      { input: 'Audit full scape', task: 'audit' },
    )
    expect(heliumLevel).toBe('xhigh')
    expect(unifiedHelium.text).toBe(unifiedLocal.text)
    expect(unifiedHelium.interactionId).toBe('int_unified')

    await expect(callLocalOpenAiModel({ port: 99999, model: 'test', input: 'hi', fetch: localFetch })).rejects.toThrow(
      /port/i,
    )
  })
})
