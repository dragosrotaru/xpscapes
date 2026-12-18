import { CLOSURE_ID } from '../../../deps.ts'
import { plain } from './plain.ts'

/** Small checks for the fields of a JSON file. Each one throws a plain `Error` with a short reason. */

export function record(input: unknown, required: readonly string[], optional: readonly string[] = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('An object is needed.')
  for (const key of required) if (!Object.hasOwn(input, key)) throw Error(`The field ${key} is missing.`)
  for (const key of Object.keys(input))
    if (!required.includes(key) && !optional.includes(key)) throw Error(`The field ${plain(key, 40)} is not known.`)
  return input as Record<string, unknown>
}

export function string(input: unknown, name: string, max = 4096): string {
  if (typeof input !== 'string' || !input.length || input.length > max) throw Error(`${name} must be a text.`)
  return input
}

export function matching(input: unknown, name: string, pattern: RegExp, max = 512): string {
  const value = string(input, name, max)
  if (!pattern.test(value)) throw Error(`${name} does not have the right form.`)
  return value
}

export function whole(input: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max)
    throw Error(`${name} must be a whole number.`)
  return input
}

export function list(input: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw Error(`${name} must be a list of at most ${max} items.`)
  return input
}

export const PERSON = /^keylog1:[0-9a-f]{64}$/
export const STATEMENT = /^stmt1:[0-9a-f]{64}$/
export const MANIFEST = /^sha256:[0-9a-f]{64}$/
export const POLICY = /^policy1:[0-9a-f]{64}$/
/** A part ID: `closure2:` and 64 hex digits. */
export const CLOSURE = CLOSURE_ID
