import {
  NodeHttpError,
  readBoundedBytes,
} from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'
import {
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../../../../../packages/scape-core/src/modules/ai/_domain/prompt-prefix.ts'
import { callGeminiHelium } from '../../../../../../packages/scape-core/src/modules/ai/_services/helium-client.ts'

export { THINKING_LEVELS, type ThinkingLevel }

const limit = 64 * 1024

type BrowserModel = {
  availability: () => Promise<string>
  create: (options: { signal: AbortSignal }) => Promise<{
    prompt: (text: string, options: { signal: AbortSignal; responseConstraint: unknown }) => Promise<string>
    destroy: () => void
  }>
}
export function browserModel() {
  return (globalThis as typeof globalThis & { LanguageModel?: BrowserModel }).LanguageModel
}
export async function browserReply(prompt: string, responseConstraint: unknown, signal: AbortSignal) {
  const model = browserModel()
  if (!model || (await model.availability()) !== 'available')
    throw Error('No installed browser model is ready. Choose another AI.')
  const session = await model.create({ signal })
  try {
    return await session.prompt(prompt, { signal, responseConstraint })
  } finally {
    session.destroy()
  }
}

type ModelTool = { name: string; description: string; inputSchema: unknown }
export async function localReply(
  port: string,
  model: string,
  instructions: string,
  prompt: string,
  tools: readonly ModelTool[],
  signal: AbortSignal,
) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !model.trim())
    throw Error('Choose a local port and a model name.')
  const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model.trim(),
      stream: false,
      messages: [
        { role: 'system', content: instructions },
        { role: 'user', content: prompt },
      ],
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function',
        function: { name, description, parameters: inputSchema },
      })),
    }),
  })
  let bytes
  try {
    bytes = await readBoundedBytes(response, limit)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof NodeHttpError)
      throw Error('The model returned ' + error.status + '. Check the model name and tool support.', { cause: error })
    throw Error('Could not read the local model reply. The limit is 64 KB. Try a smaller change.', { cause: error })
  }
  let message
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.choices?.[0]?.message
  } catch {
    throw Error('The local model did not return a valid chat response.')
  }
  if (message?.tool_calls?.length) return JSON.stringify(message.tool_calls)
  if (typeof message?.content === 'string') return message.content
  throw Error('No reply arrived. Use a model that supports tool calls.')
}

export async function geminiReply(
  apiKey: string,
  instructions: string,
  prompt: string,
  thinkingLevel: ThinkingLevel,
  signal: AbortSignal,
) {
  const key = apiKey.trim()
  if (!key) throw Error('Enter your Gemini API key.')
  const result = await callGeminiHelium({
    apiKey: key,
    systemInstruction: instructions,
    input: prompt,
    thinkingLevel,
    thinkingSummaries: 'auto',
    signal,
  })
  return result.text
}
