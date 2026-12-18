import { NAME, SESSION_NAMES, type SessionName } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'
import type { Tool } from './protocol.ts'

/** A refusal of a tool call: one plain sentence for the caller. The call changed nothing. */
export class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

/** The longest text of an entry, in UTF-16 units: the limit of the history. */
export const MAX_TEXT = 64 * 1024
const HASH = /^sha256:[0-9a-f]{64}$/
const HISTORY_LIMIT = 500

const NAME_SCHEMA = {
  type: 'string',
  pattern: NAME.source,
  description: 'The name of the entry: lower case words with / between them, with no extension. Example: scene/sky',
}
// The pattern needs one character that is not white space: the text after trim must not be empty.
const TEXT_SCHEMA = { type: 'string', minLength: 1, maxLength: MAX_TEXT, pattern: '\\S' }

function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

export const TOOLS: readonly Tool[] = [
  {
    name: 'scape_read',
    description:
      'Read the whole Scape: the title, the language, the text of each entry, the names of the media files, the session words and the fault of each entry that does not read.',
    inputSchema: schema({}),
  },
  {
    name: 'scape_entry_read',
    description: 'Read the text of one entry.',
    inputSchema: schema({ name: NAME_SCHEMA }, ['name']),
  },
  {
    name: 'scape_entry_write',
    description:
      'Write the whole text of one entry. With create true, the call refuses when the entry exists. The result gives the fault of the entry after the write, or null.',
    inputSchema: schema({ name: NAME_SCHEMA, text: TEXT_SCHEMA, create: { type: 'boolean' } }, ['name', 'text']),
  },
  {
    name: 'scape_entry_edit',
    description:
      'Replace the text of one entry only when its text is still before, and each entry of expected still has its text. On a conflict the refusal gives the text now, so you can try again.',
    inputSchema: schema(
      {
        name: NAME_SCHEMA,
        before: { type: 'string', maxLength: MAX_TEXT },
        after: TEXT_SCHEMA,
        expected: {
          type: 'object',
          description: 'Other entries that must have these texts now: name to text.',
          propertyNames: { type: 'string', pattern: NAME.source },
          additionalProperties: { type: 'string', maxLength: MAX_TEXT },
        },
      },
      ['name', 'before', 'after'],
    ),
  },
  {
    name: 'scape_entry_delete',
    description: 'Remove the file of one entry.',
    inputSchema: schema({ name: NAME_SCHEMA }, ['name']),
  },
  {
    name: 'scape_session_set',
    description:
      'Set a session word of the playback (the scene, the palette or the change of the look) to the name of an entry. A value of null clears the word.',
    inputSchema: schema(
      {
        name: { type: 'string', enum: [...SESSION_NAMES] },
        value: { type: ['string', 'null'], pattern: NAME.source },
      },
      ['name', 'value'],
    ),
  },
  {
    name: 'scape_history',
    description:
      'List the records of the history of edits, oldest first, with no texts: the last limit records (default 50) with a number below before.',
    inputSchema: schema({
      limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT },
      before: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    }),
  },
  {
    name: 'scape_history_text',
    description: 'Read the text that a hash of a history record names.',
    inputSchema: schema({ hash: { type: 'string', pattern: HASH.source } }, ['hash']),
  },
  {
    name: 'scape_undo',
    description:
      'Take back one record of the history with a new edit. The entry gets its text from before that record. An undo of an undo is a redo.',
    inputSchema: schema({ record: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, ['record']),
  },
]

export type Call =
  | { tool: 'scape_read' }
  | { tool: 'scape_entry_read'; name: string }
  | { tool: 'scape_entry_write'; name: string; text: string; create: boolean }
  | { tool: 'scape_entry_edit'; name: string; before: string; after: string; expected: Record<string, string> }
  | { tool: 'scape_entry_delete'; name: string }
  | { tool: 'scape_session_set'; name: SessionName; value: string | null }
  | { tool: 'scape_history'; limit?: number; before?: number }
  | { tool: 'scape_history_text'; hash: string }
  | { tool: 'scape_undo'; record: number }

const TEXT_RULE = 'Give a text that is not empty, has at most 65536 characters and is valid Unicode.'

/** Refuses each argument that the tool does not know, and each required argument that is missing. */
function fields(tool: string, args: Record<string, unknown>, required: string[], optional: string[] = []) {
  for (const key of Object.keys(args))
    if (!required.includes(key) && !optional.includes(key))
      throw new Refusal(`${tool} has no argument ${JSON.stringify(plain(key, 40))}.`)
  for (const key of required) if (!Object.hasOwn(args, key)) throw new Refusal(`${tool} needs the argument ${key}.`)
}

export function entryName(value: unknown, argument = 'name'): string {
  if (typeof value !== 'string' || !NAME.test(value))
    throw new Refusal(
      `Give ${argument} as lower case words with / between them and no extension, for example scene/sky.`,
    )
  return value
}

function entryText(value: unknown, argument: string): string {
  if (typeof value !== 'string') throw new Refusal(`Give ${argument} as a text. ${TEXT_RULE}`)
  // The limit counts the text as given, as maxLength of the schema does, also its white space.
  if (value.length > MAX_TEXT || !value.trim() || !value.isWellFormed())
    throw new Refusal(`The ${argument} cannot be written. ${TEXT_RULE}`)
  return value
}

/** A text to compare with the text of an entry. The store compares trimmed texts. */
function comparedText(value: unknown, argument: string): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT)
    throw new Refusal(`Give ${argument} as a text of at most 65536 characters.`)
  return value.trim()
}

function whole(value: unknown, argument: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Refusal(`Give ${argument} as a whole number from 1 to ${max}.`)
  return value
}

/** Checks the arguments of one call. The JSON Schema of the tool says the same, but a client can skip it. */
export function checkCall(tool: string, args: Record<string, unknown>): Call {
  switch (tool) {
    case 'scape_read':
      fields(tool, args, [])
      return { tool }
    case 'scape_entry_read':
    case 'scape_entry_delete':
      fields(tool, args, ['name'])
      return { tool, name: entryName(args.name) }
    case 'scape_entry_write': {
      fields(tool, args, ['name', 'text'], ['create'])
      if (args.create !== undefined && typeof args.create !== 'boolean')
        throw new Refusal('Give create as true or false.')
      return { tool, name: entryName(args.name), text: entryText(args.text, 'text'), create: args.create === true }
    }
    case 'scape_entry_edit': {
      fields(tool, args, ['name', 'before', 'after'], ['expected'])
      const expected: Record<string, string> = {}
      if (args.expected !== undefined) {
        const given = args.expected
        if (given === null || typeof given !== 'object' || Array.isArray(given))
          throw new Refusal('Give expected as an object from entry names to their texts.')
        for (const [key, value] of Object.entries(given)) {
          const name = entryName(key, 'each name of expected')
          expected[name] = comparedText(value, `the text of ${name} in expected`)
        }
      }
      return {
        tool,
        name: entryName(args.name),
        before: comparedText(args.before, 'before'),
        after: entryText(args.after, 'after'),
        expected,
      }
    }
    case 'scape_session_set': {
      fields(tool, args, ['name', 'value'])
      const { name, value } = args
      if (typeof name !== 'string' || !(SESSION_NAMES as readonly string[]).includes(name))
        throw new Refusal(`Give name as one of the session words: ${SESSION_NAMES.join(', ')}.`)
      if (value !== null && (typeof value !== 'string' || !NAME.test(value)))
        throw new Refusal('Give value as the name of an entry, or null to clear the word.')
      return { tool, name: name as SessionName, value }
    }
    case 'scape_history': {
      fields(tool, args, [], ['limit', 'before'])
      return {
        tool,
        limit: args.limit === undefined ? undefined : whole(args.limit, 'limit', HISTORY_LIMIT),
        before: args.before === undefined ? undefined : whole(args.before, 'before'),
      }
    }
    case 'scape_history_text': {
      fields(tool, args, ['hash'])
      if (typeof args.hash !== 'string' || !HASH.test(args.hash))
        throw new Refusal('Give hash as sha256: and 64 lower case hex digits, as a history record shows it.')
      return { tool, hash: args.hash }
    }
    case 'scape_undo':
      fields(tool, args, ['record'])
      return { tool, record: whole(args.record, 'record') }
    default:
      throw new Refusal(`There is no tool ${JSON.stringify(plain(tool, 40))}.`)
  }
}
