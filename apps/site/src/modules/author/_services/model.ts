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
  if (!response.ok || !response.body)
    throw Error('The model returned ' + response.status + '. Check the model name and tool support.')
  const reader = response.body.getReader()
  let size = 0,
    body = ''
  const decoder = new TextDecoder()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw Error('The model reply exceeded 64 KB. Ask for a smaller change.')
    }
    body += decoder.decode(value, { stream: true })
  }
  let message
  try {
    message = JSON.parse(body + decoder.decode())?.choices?.[0]?.message
  } catch {
    throw Error('The local model did not return a valid chat response.')
  }
  if (message?.tool_calls?.length) return JSON.stringify(message.tool_calls)
  if (typeof message?.content === 'string') return message.content
  throw Error('No reply arrived. Use a model that supports tool calls.')
}
