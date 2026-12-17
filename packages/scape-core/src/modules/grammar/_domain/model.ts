import type { Language } from '../../lisp/_domain/parse.ts'
import { check, grammar, MAX_RESPONSE_BYTES, type Target } from './grammar.ts'

export type Request = {
  prompt: string
  schema: ReturnType<typeof grammar>['schema']
  language: Language
  target: Target
}
export type Model = { respond(request: Request): Promise<string> }

/** A local inference function that returns one JSON document. */
export function complete(infer: (request: Request) => Promise<string>): Model {
  return { respond: infer }
}

/** A local inference process that streams UTF-8. Stop reading before a large reply fills memory. */
export function stream(infer: (request: Request) => AsyncIterable<Uint8Array>): Model {
  return complete(async (request) => {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let remaining = MAX_RESPONSE_BYTES
    let raw = ''
    for await (const chunk of infer(request)) {
      remaining -= chunk.byteLength
      if (remaining < 0) throw Error('Model response exceeds the size limit.')
      raw += decoder.decode(chunk, { stream: true })
    }
    return raw + decoder.decode()
  })
}

/** A checked proposal. The person who receives it decides whether to write the entry. */
export async function generate(model: Model, prompt: string, target: Target, language: Language) {
  const { schema } = grammar(target, language)
  const raw = await model.respond({ prompt, target, language, schema })
  return check(raw, target, language)
}
