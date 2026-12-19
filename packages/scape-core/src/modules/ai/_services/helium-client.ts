import { BodyTooLarge, NodeHttpError, readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import {
  buildCachedPalSystemPrefix,
  recommendedThinkingLevel,
  THINKING_LEVELS,
  type ScapeAiTask,
  type ThinkingLevel,
} from '../_domain/prompt-prefix.ts'

/**
 * Interoperable AI model client:
 * - Native Google Gemini Helium (`gemini-helium`) via the Interactions API (`/v1beta/interactions`)
 * - Local OpenAI-compatible loopback adapter (`http://127.0.0.1:<port>/v1/chat/completions`)
 * Zero external npm dependencies; runs identically in Browser and Node 24+.
 */

export const GEMINI_HELIUM_MODEL = 'gemini-helium'
export const GEMINI_INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions'
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024

const VALID_THINKING_LEVELS = new Set<string>(THINKING_LEVELS)

export type ModelTurnResult = {
  readonly text: string
  readonly thinkingSummary?: string
  readonly interactionId?: string
}

export type GeminiInteractionsRequestInput = {
  readonly input: string
  readonly systemInstruction?: string
  readonly model?: string
  readonly thinkingLevel?: ThinkingLevel
  readonly thinkingSummaries?: 'auto' | 'none'
  readonly previousInteractionId?: string
}

export type GeminiInteractionsRequestBody = {
  readonly model: string
  readonly system_instruction: string
  readonly input: string
  readonly generation_config: {
    readonly thinking_level: ThinkingLevel
    readonly thinking_summaries: 'auto' | 'none'
  }
  readonly previous_interaction_id?: string
}

export type GeminiHeliumCallOptions = GeminiInteractionsRequestInput & {
  readonly apiKey: string
  readonly endpoint?: string
  readonly maxResponseBytes?: number
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
}

export type LocalOpenAiCallOptions = {
  readonly port: number | string
  readonly model: string
  readonly input: string
  readonly systemInstruction?: string
  readonly maxResponseBytes?: number
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
}

export type ModelBackend =
  | {
      readonly kind: 'gemini-helium'
      readonly apiKey: string
      readonly model?: string
      readonly thinkingLevel?: ThinkingLevel
      readonly thinkingSummaries?: 'auto' | 'none'
      readonly previousInteractionId?: string
      readonly endpoint?: string
      readonly maxResponseBytes?: number
      readonly fetch?: typeof fetch
    }
  | {
      readonly kind: 'local-openai'
      readonly port: number | string
      readonly model: string
      readonly maxResponseBytes?: number
      readonly fetch?: typeof fetch
    }

export type ModelTurnPrompt = {
  readonly input: string
  readonly systemInstruction?: string
  readonly task?: ScapeAiTask
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly maxResponseBytes?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function assertPositiveByteLimit(maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Response byte limit must be a positive safe integer.')
  }
  return maxBytes
}

function validateGeminiEndpoint(endpoint: string): string {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (error) {
    throw new Error('Invalid Gemini Interactions endpoint URL.', { cause: error })
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Gemini Interactions endpoint must use https:.')
  }
  if (parsed.searchParams.has('key') || parsed.searchParams.has('api_key')) {
    throw new Error('Gemini API keys must be sent in the x-goog-api-key header, never in query parameters.')
  }
  return parsed.toString()
}

function validateLocalPort(port: number | string): number {
  const raw = typeof port === 'number' ? String(port) : port.trim()
  if (!/^\d{1,5}$/.test(raw)) {
    throw new Error('Local model port must be an integer between 1 and 65535.')
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 1 || num > 65535) {
    throw new Error('Local model port must be an integer between 1 and 65535.')
  }
  return num
}

/**
 * Builds the exact Google Gen AI Interactions API payload for Gemini Helium.
 * Never emits deprecated `temperature`, `top_p`, or `top_k` sampling fields.
 */
export function buildGeminiInteractionsRequest(input: GeminiInteractionsRequestInput): GeminiInteractionsRequestBody {
  if (typeof input.input !== 'string' || input.input.trim().length === 0) {
    throw new Error('Interaction input must be a non-empty string.')
  }
  const model = (input.model ?? GEMINI_HELIUM_MODEL).trim()
  if (model.length === 0) {
    throw new Error('Model name must be non-empty.')
  }
  const thinkingLevel = input.thinkingLevel ?? 'medium'
  if (!VALID_THINKING_LEVELS.has(thinkingLevel)) {
    throw new Error(`Unsupported thinking_level "${String(thinkingLevel)}".`)
  }
  const thinkingSummaries = input.thinkingSummaries ?? 'auto'
  if (thinkingSummaries !== 'auto' && thinkingSummaries !== 'none') {
    throw new Error(`Unsupported thinking_summaries "${String(thinkingSummaries)}".`)
  }
  const systemInstruction = input.systemInstruction ?? buildCachedPalSystemPrefix()
  const prevId = input.previousInteractionId?.trim()

  const body: GeminiInteractionsRequestBody = {
    model,
    system_instruction: systemInstruction,
    input: input.input,
    generation_config: {
      thinking_level: thinkingLevel,
      thinking_summaries: thinkingSummaries,
    },
    ...(prevId ? { previous_interaction_id: prevId } : {}),
  }
  return body
}

function collectPartsText(parts: readonly unknown[], textOut: string[], thoughtOut: string[]): void {
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (part.thought === true && typeof part.text === 'string' && part.text.trim().length > 0) {
      thoughtOut.push(part.text)
    } else if (part.type === 'thought') {
      if (typeof part.summary === 'string' && part.summary.trim().length > 0) {
        thoughtOut.push(part.summary)
      } else if (Array.isArray(part.summary)) {
        for (const item of part.summary) {
          if (isRecord(item) && typeof item.text === 'string' && item.text.trim().length > 0) {
            thoughtOut.push(item.text)
          }
        }
      } else if (typeof part.text === 'string' && part.text.trim().length > 0) {
        thoughtOut.push(part.text)
      }
    } else if (typeof part.text === 'string' && part.text.length > 0) {
      textOut.push(part.text)
    }
  }
}

/**
 * Robustly extracts output text, optional `thinkingSummary`, and optional `interactionId`
 * from a Google Gen AI Interactions API JSON response (`outputs` array or `output_text`).
 */
export function extractGeminiInteractionText(responseJson: unknown): ModelTurnResult {
  if (!isRecord(responseJson)) {
    throw new Error('Gemini Interactions response must be a JSON object.')
  }

  const interactionId =
    typeof responseJson.id === 'string' && responseJson.id.trim().length > 0 ? responseJson.id.trim() : undefined

  const textChunks: string[] = []
  const thoughtChunks: string[] = []

  if (typeof responseJson.thinking_summary === 'string' && responseJson.thinking_summary.trim().length > 0) {
    thoughtChunks.push(responseJson.thinking_summary.trim())
  }

  if (Array.isArray(responseJson.outputs)) {
    for (const item of responseJson.outputs) {
      if (!isRecord(item)) continue
      if (item.type === 'thought' || item.thought === true) {
        collectPartsText([item], textChunks, thoughtChunks)
        continue
      }
      if (item.type === 'text' && typeof item.text === 'string') {
        textChunks.push(item.text)
        continue
      }
      if (isRecord(item.content) && Array.isArray(item.content.parts)) {
        collectPartsText(item.content.parts, textChunks, thoughtChunks)
        continue
      }
      if (Array.isArray(item.parts)) {
        collectPartsText(item.parts, textChunks, thoughtChunks)
        continue
      }
      if (typeof item.text === 'string') {
        textChunks.push(item.text)
      }
    }
  }

  let text = textChunks.join('')
  if (text.trim().length === 0 && typeof responseJson.output_text === 'string') {
    text = responseJson.output_text
  }

  if (text.trim().length === 0) {
    throw new Error('Gemini Interactions response contained no output text.')
  }

  const thinkingSummary = thoughtChunks.length > 0 ? thoughtChunks.join('\n').trim() : undefined

  return {
    text,
    ...(thinkingSummary ? { thinkingSummary } : {}),
    ...(interactionId ? { interactionId } : {}),
  }
}

/**
 * Sends a single turn to Google's Gemini Helium Interactions API using BYOK `x-goog-api-key`
 * header authentication, strict Fetch security defaults, and bounded response reading.
 */
export async function callGeminiHelium(options: GeminiHeliumCallOptions): Promise<ModelTurnResult> {
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''
  if (apiKey.length === 0 || /\p{Cc}/u.test(apiKey)) {
    throw new Error('A valid Gemini API key is required for Gemini Helium calls.')
  }
  const endpoint = validateGeminiEndpoint(options.endpoint ?? GEMINI_INTERACTIONS_ENDPOINT)
  const maxBytes = assertPositiveByteLimit(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES)
  const fetchFn = options.fetch ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('No fetch implementation is available.')
  }

  options.signal?.throwIfAborted()
  const payload = buildGeminiInteractionsRequest(options)

  const response = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    ...(options.signal ? { signal: options.signal } : {}),
  })

  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readBoundedBytes(response, maxBytes)
  } catch (error) {
    options.signal?.throwIfAborted()
    if (error instanceof BodyTooLarge) {
      throw new Error(`Gemini Helium response exceeded the ${maxBytes}-byte limit.`, { cause: error })
    }
    if (error instanceof NodeHttpError) {
      throw new Error(`Gemini Helium returned HTTP ${error.status}.`, { cause: error })
    }
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch (error) {
    throw new Error('Gemini Helium returned invalid JSON.', { cause: error })
  }

  return extractGeminiInteractionText(parsed)
}

function extractLocalOpenAiResult(responseJson: unknown): ModelTurnResult {
  if (!isRecord(responseJson)) {
    throw new Error('Local OpenAI response must be a JSON object.')
  }
  const interactionId =
    typeof responseJson.id === 'string' && responseJson.id.trim().length > 0 ? responseJson.id.trim() : undefined

  const choices = responseJson.choices
  if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) {
    throw new Error('Local OpenAI response contained no choices.')
  }
  const message = choices[0].message
  if (!isRecord(message)) {
    throw new Error('Local OpenAI response choice contained no message.')
  }

  let text = ''
  if (typeof message.content === 'string') {
    text = message.content
  } else if (Array.isArray(message.content)) {
    const parts: string[] = []
    for (const part of message.content) {
      if (isRecord(part) && typeof part.text === 'string') parts.push(part.text)
    }
    text = parts.join('')
  }

  if (text.trim().length === 0) {
    throw new Error('Local OpenAI response contained no message content.')
  }

  const rawThought =
    typeof message.reasoning_content === 'string'
      ? message.reasoning_content.trim()
      : typeof message.reasoning === 'string'
        ? message.reasoning.trim()
        : ''

  return {
    text,
    ...(rawThought.length > 0 ? { thinkingSummary: rawThought } : {}),
    ...(interactionId ? { interactionId } : {}),
  }
}

/**
 * Interoperable adapter for local OpenAI-compatible servers (`http://127.0.0.1:<port>/v1/chat/completions`,
 * such as Ollama, LM Studio, vLLM, or llama.cpp) returning the identical `ModelTurnResult` shape.
 */
export async function callLocalOpenAiModel(options: LocalOpenAiCallOptions): Promise<ModelTurnResult> {
  const port = validateLocalPort(options.port)
  const model = typeof options.model === 'string' ? options.model.trim() : ''
  if (model.length === 0) {
    throw new Error('Local model name must be non-empty.')
  }
  if (typeof options.input !== 'string' || options.input.trim().length === 0) {
    throw new Error('Prompt input must be a non-empty string.')
  }
  const maxBytes = assertPositiveByteLimit(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES)
  const fetchFn = options.fetch ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('No fetch implementation is available.')
  }

  options.signal?.throwIfAborted()
  const systemInstruction = options.systemInstruction ?? buildCachedPalSystemPrefix()

  const response = await fetchFn(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: options.input },
      ],
    }),
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    ...(options.signal ? { signal: options.signal } : {}),
  })

  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readBoundedBytes(response, maxBytes)
  } catch (error) {
    options.signal?.throwIfAborted()
    if (error instanceof BodyTooLarge) {
      throw new Error(`Local model response exceeded the ${maxBytes}-byte limit.`, { cause: error })
    }
    if (error instanceof NodeHttpError) {
      throw new Error(`Local model returned HTTP ${error.status}.`, { cause: error })
    }
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch (error) {
    throw new Error('Local model returned invalid JSON.', { cause: error })
  }

  return extractLocalOpenAiResult(parsed)
}

/**
 * Unified model-agnostic turn runner supporting both Gemini Helium (`gemini-helium`)
 * and local OpenAI-compatible models (`local-openai`) with identical result structure.
 */
export async function runModelTurn(backend: ModelBackend, prompt: string | ModelTurnPrompt): Promise<ModelTurnResult> {
  const opts: ModelTurnPrompt = typeof prompt === 'string' ? { input: prompt } : prompt
  const fetchFn = opts.fetch ?? backend.fetch
  const maxResponseBytes = opts.maxResponseBytes ?? backend.maxResponseBytes

  if (backend.kind === 'gemini-helium') {
    const thinkingLevel = backend.thinkingLevel ?? (opts.task ? recommendedThinkingLevel(opts.task) : 'medium')
    return callGeminiHelium({
      apiKey: backend.apiKey,
      input: opts.input,
      ...(opts.systemInstruction !== undefined ? { systemInstruction: opts.systemInstruction } : {}),
      ...(backend.model !== undefined ? { model: backend.model } : {}),
      thinkingLevel,
      ...(backend.thinkingSummaries !== undefined ? { thinkingSummaries: backend.thinkingSummaries } : {}),
      ...(backend.previousInteractionId !== undefined ? { previousInteractionId: backend.previousInteractionId } : {}),
      ...(backend.endpoint !== undefined ? { endpoint: backend.endpoint } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
    })
  }

  if (backend.kind === 'local-openai') {
    return callLocalOpenAiModel({
      port: backend.port,
      model: backend.model,
      input: opts.input,
      ...(opts.systemInstruction !== undefined ? { systemInstruction: opts.systemInstruction } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
    })
  }

  throw new Error(`Unsupported model backend kind "${String((backend as { kind?: unknown }).kind)}".`)
}
