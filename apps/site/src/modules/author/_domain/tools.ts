const worlds = ['stone', 'flood', 'ark', 'signal', 'bloom'] as const

export type Scene = {
  title: string
  line: string
  world: (typeof worlds)[number]
  tempo: number
  light: number
  space: number
  pulse: number
  melody: number[]
}

export type Story = { title: string; scenes: Scene[] }

const limit = 8
const steps = 16
const singleLine = /^(?=.*\S)[^\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]+$/u

function text(maxLength: number, description: string) {
  return { type: 'string', minLength: 1, maxLength, pattern: '\\S', description }
}

function object(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object' as const, properties, required, additionalProperties: false }
}

const title = text(48, 'A short, nonblank title on one line.')
const index = {
  type: 'integer',
  minimum: 0,
  maximum: limit - 1,
  description: 'Zero-based position in the current story.',
}
const macro = { type: 'number', minimum: 0, maximum: 1 }
const sceneFields = {
  title,
  line: text(
    180,
    'One nonblank line of narrative for this scene. Use plain text without line breaks or control characters.',
  ),
  world: { type: 'string', enum: worlds, description: 'The visual world of this scene.' },
  tempo: { type: 'integer', minimum: 50, maximum: 170, description: 'Tempo in beats per minute.' },
  light: { ...macro, description: 'Light intensity from 0 to 1.' },
  space: { ...macro, description: 'Amount of reverberation from 0 to 1.' },
  pulse: { ...macro, description: 'Rhythm intensity from 0 to 1.' },
  melody: {
    type: 'array',
    minItems: steps,
    maxItems: steps,
    items: { type: 'integer', minimum: -1, maximum: 14 },
    description: 'Exactly 16 steps in order. Use -1 for a rest and 0 through 14 for scale degrees. Zero plays a note.',
  },
}
const storyFields = {
  title,
  scenes: {
    type: 'array',
    minItems: 1,
    maxItems: limit,
    items: object(sceneFields),
    description: 'Scenes in playback order.',
  },
}
const editFields = { index, ...sceneFields }
const moveFields = { index, to: { ...index, description: 'Final zero-based position after the move.' } }

export const tools = [
  {
    name: 'scape_read',
    description:
      'Read the current Mirage draft, including every scene and melody. Use this first to find scene positions before editing.',
    inputSchema: object({}),
  },
  {
    name: 'scape_create',
    description:
      'Replace the Mirage draft. Supply a title and complete scenes using the Mirage schema. Use scape_edit to keep existing scenes.',
    inputSchema: object(storyFields),
  },
  {
    name: 'scape_edit',
    description:
      'Update one Mirage scene by zero-based index. Pass changed fields alongside index. Omitted fields stay unchanged. Supply all 16 steps to replace a melody.',
    inputSchema: { ...object(editFields, ['index']), minProperties: 2 },
  },
  {
    name: 'scape_append',
    description:
      'Append a complete scene to this Mirage draft. Pass its fields directly. The Mirage editor accepts up to eight scenes.',
    inputSchema: object(sceneFields),
  },
  {
    name: 'scape_remove',
    description: 'Delete a Mirage scene by zero-based index. At least one scene must remain.',
    inputSchema: object({ index }),
  },
  {
    name: 'scape_move',
    description:
      'Move the Mirage scene at "index" into position "to". Both positions start at zero. Other scenes keep their relative order.',
    inputSchema: object(moveFields),
  },
]

// Both callers supply data. Reject getters and hidden properties instead of evaluating them.
function dataAt(input: object, key: string, path: string): unknown {
  const property = Object.getOwnPropertyDescriptor(input, key)
  if (!property?.enumerable || !Object.hasOwn(property, 'value')) throw Error(path + ' must be plain data.')
  return property.value
}

function fields(input: unknown, allowed: object, path: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input)))
    throw Error(path + ' must be a plain object.')
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !Object.hasOwn(allowed, key)) throw Error(path + ' contains an unknown field.')
    result[key] = dataAt(input, key, path + '.' + key)
  }
  return result
}

function list(input: unknown, min: number, max: number, path: string) {
  if (
    !Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    input.length < min ||
    input.length > max ||
    Reflect.ownKeys(input).length !== input.length + 1
  )
    throw Error(path + ' must contain ' + (min === max ? min : min + ' to ' + max) + ' items.')
  return Array.from({ length: input.length }, (_, i) => dataAt(input, String(i), path + '[' + i + ']'))
}

function line(input: unknown, max: number, path: string) {
  if (typeof input !== 'string' || input.length > 2 * max || !singleLine.test(input) || [...input].length > max)
    throw Error(path + ' must be a single nonblank line of up to ' + max + ' characters without controls.')
  return input
}

function number(input: unknown, range: { type: string; minimum: number; maximum: number }, path: string) {
  if (
    typeof input !== 'number' ||
    !Number.isFinite(input) ||
    input < range.minimum ||
    input > range.maximum ||
    (range.type === 'integer' && !Number.isInteger(input))
  ) {
    const kind = range.type === 'integer' ? 'an integer' : 'a number'
    throw Error(`${path} must be ${kind} from ${range.minimum} to ${range.maximum}.`)
  }
  return input
}

function scene(input: unknown, path: string): Scene {
  const data = fields(input, sceneFields, path)
  const world = worlds.find((name) => name === data.world)
  if (!world) throw Error(path + '.world must be one of ' + worlds.join(', ') + '.')
  return {
    title: line(data.title, title.maxLength, path + '.title'),
    line: line(data.line, sceneFields.line.maxLength, path + '.line'),
    world,
    tempo: number(data.tempo, sceneFields.tempo, path + '.tempo'),
    light: number(data.light, macro, path + '.light'),
    space: number(data.space, macro, path + '.space'),
    pulse: number(data.pulse, macro, path + '.pulse'),
    melody: list(data.melody, steps, steps, path + '.melody').map((note, i) =>
      number(note, sceneFields.melody.items, path + '.melody[' + i + ']'),
    ),
  }
}

export function validate(input: unknown): Story {
  const data = fields(input, storyFields, 'Story')
  return {
    title: line(data.title, title.maxLength, 'Story title'),
    scenes: list(data.scenes, 1, limit, 'Scenes').map((item, i) => scene(item, 'Scene ' + i)),
  }
}

export function callTool(story: Story, name: string, args: unknown): Story {
  if (name === 'scape_create') return validate(args)
  const copy = validate(story)
  const scenes = copy.scenes
  const position = (value: unknown, field: string) => number(value, { ...index, maximum: scenes.length - 1 }, field)
  switch (name) {
    case 'scape_read':
      fields(args, {}, name)
      break
    case 'scape_append':
      if (scenes.length === limit) throw Error('The story already has eight scenes.')
      scenes.push(scene(args, 'New scene'))
      break
    case 'scape_edit': {
      const { index: at, ...patch } = fields(args, editFields, name)
      const i = position(at, 'index')
      if (!Object.keys(patch).length) throw Error('Include at least one scene field to change.')
      scenes[i] = scene({ ...scenes[i], ...patch }, 'Scene ' + i)
      break
    }
    case 'scape_remove': {
      const i = position(fields(args, { index }, name).index, 'index')
      if (scenes.length === 1) throw Error('Keep at least one scene.')
      scenes.splice(i, 1)
      break
    }
    case 'scape_move': {
      const move = fields(args, moveFields, name)
      const from = position(move.index, 'index')
      const to = position(move.to, 'to')
      const [item] = scenes.splice(from, 1)
      scenes.splice(to, 0, item!)
      break
    }
    default:
      throw Error('Unknown Scape tool.')
  }
  return copy
}
