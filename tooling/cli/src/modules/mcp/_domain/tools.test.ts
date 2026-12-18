import { describe, expect, it } from 'vitest'
import { MAX_TEXT, Refusal, TOOLS, checkCall } from './tools.ts'

const HASH = 'sha256:' + 'a'.repeat(64)

function refused(tool: string, args: Record<string, unknown>): string {
  try {
    checkCall(tool, args)
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal)
    return (error as Error).message
  }
  throw Error(`${tool} took ${JSON.stringify(args)}`)
}

describe('the tool list', () => {
  it('has a closed JSON Schema for each tool', () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      'scape_read',
      'scape_entry_read',
      'scape_entry_write',
      'scape_entry_edit',
      'scape_entry_delete',
      'scape_session_set',
      'scape_history',
      'scape_history_text',
      'scape_undo',
    ])
    for (const tool of TOOLS) {
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
      expect(tool.description.length).toBeGreaterThan(10)
      // Each tool is known to the check.
      expect(() => checkCall(tool.name, {})).not.toThrow(TypeError)
    }
  })
})

describe('checkCall', () => {
  it('takes good arguments', () => {
    expect(checkCall('scape_read', {})).toEqual({ tool: 'scape_read' })
    expect(checkCall('scape_entry_read', { name: 'scene/sky' })).toEqual({
      tool: 'scape_entry_read',
      name: 'scene/sky',
    })
    expect(checkCall('scape_entry_write', { name: 'tempo', text: '96' })).toEqual({
      tool: 'scape_entry_write',
      name: 'tempo',
      text: '96',
      create: false,
    })
    expect(
      checkCall('scape_entry_edit', {
        name: 'tempo',
        before: '96\n',
        after: '100',
        expected: { 'band/keys': ' tempo ' },
      }),
    ).toEqual({
      tool: 'scape_entry_edit',
      name: 'tempo',
      before: '96',
      after: '100',
      expected: { 'band/keys': 'tempo' },
    })
    expect(checkCall('scape_entry_edit', { name: 'tempo', before: '', after: '1' })).toMatchObject({ expected: {} })
    expect(checkCall('scape_session_set', { name: 'look/palette', value: null })).toEqual({
      tool: 'scape_session_set',
      name: 'look/palette',
      value: null,
    })
    expect(checkCall('scape_history', {})).toEqual({ tool: 'scape_history', limit: undefined, before: undefined })
    expect(checkCall('scape_history', { limit: 500, before: 3 })).toEqual({
      tool: 'scape_history',
      limit: 500,
      before: 3,
    })
    expect(checkCall('scape_history_text', { hash: HASH })).toEqual({ tool: 'scape_history_text', hash: HASH })
    expect(checkCall('scape_undo', { record: 1 })).toEqual({ tool: 'scape_undo', record: 1 })
    expect(checkCall('scape_entry_write', { name: 'a', text: 'x'.repeat(MAX_TEXT), create: true })).toMatchObject({
      create: true,
    })
  })

  it('refuses each bad argument with one sentence', () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['scape_read', { extra: 1 }, /has no argument "extra"/],
      ['scape_entry_read', {}, /needs the argument name/],
      ['scape_entry_read', { name: 'Scene' }, /lower case words/],
      ['scape_entry_read', { name: '../x' }, /lower case words/],
      ['scape_entry_read', { name: 'a/' }, /lower case words/],
      ['scape_entry_read', { name: 'a.pal' }, /lower case words/],
      ['scape_entry_read', { name: 7 }, /lower case words/],
      ['scape_entry_delete', { name: '' }, /lower case words/],
      ['scape_entry_write', { name: 'a' }, /needs the argument text/],
      ['scape_entry_write', { name: 'a', text: '   ' }, /not empty/],
      ['scape_entry_write', { name: 'a', text: 'x'.repeat(MAX_TEXT + 1) }, /65536/],
      ['scape_entry_write', { name: 'a', text: '\uD800' }, /valid Unicode/],
      ['scape_entry_write', { name: 'a', text: 5 }, /as a text/],
      ['scape_entry_write', { name: 'a', text: 'x', create: 'yes' }, /true or false/],
      ['scape_entry_write', { name: 'a', text: 'x', mode: 1 }, /has no argument "mode"/],
      ['scape_entry_edit', { name: 'a', after: 'x' }, /needs the argument before/],
      ['scape_entry_edit', { name: 'a', before: null, after: 'x' }, /before as a text/],
      ['scape_entry_edit', { name: 'a', before: 'x'.repeat(MAX_TEXT + 1), after: 'x' }, /before as a text/],
      ['scape_entry_edit', { name: 'a', before: 'x', after: '' }, /not empty/],
      ['scape_entry_edit', { name: 'a', before: 'x', after: 'y', expected: [] }, /expected as an object/],
      ['scape_entry_edit', { name: 'a', before: 'x', after: 'y', expected: null }, /expected as an object/],
      ['scape_entry_edit', { name: 'a', before: 'x', after: 'y', expected: { B: 'x' } }, /each name of expected/],
      ['scape_entry_edit', { name: 'a', before: 'x', after: 'y', expected: { b: 1 } }, /the text of b in expected/],
      ['scape_session_set', { name: 'scene' }, /needs the argument value/],
      ['scape_session_set', { name: 'look', value: 'a' }, /scene, look\/palette, look\/change/],
      ['scape_session_set', { name: 'scene', value: 'A b' }, /name of an entry, or null/],
      ['scape_session_set', { name: 'scene', value: 3 }, /name of an entry, or null/],
      ['scape_history', { limit: 0 }, /limit as a whole number from 1 to 500/],
      ['scape_history', { limit: 501 }, /limit/],
      ['scape_history', { limit: 1.5 }, /limit/],
      ['scape_history', { before: '3' }, /before as a whole number/],
      ['scape_history', { after: 3 }, /has no argument "after"/],
      ['scape_history_text', { hash: 'a'.repeat(64) }, /sha256:/],
      ['scape_history_text', { hash: HASH.toUpperCase() }, /sha256:/],
      ['scape_undo', { record: 0 }, /record as a whole number/],
      ['scape_undo', { record: '1' }, /record as a whole number/],
      ['scape_undo', { record: 2 ** 53 }, /record as a whole number/],
      ['nothing', {}, /There is no tool "nothing"/],
    ]
    for (const [tool, args, pattern] of cases)
      expect(refused(tool, args), JSON.stringify([tool, args])).toMatch(pattern)
  })

  it('keeps control characters of a key out of the sentence', () => {
    expect(refused('scape_read', { '\u001b[31mred': 1 })).not.toContain('\u001b')
    expect(refused('scape_read', JSON.parse('{"__proto__": 1}') as Record<string, unknown>)).toMatch(/__proto__/)
  })
})

/**
 * A small JSON Schema validator for the keywords that the tool schemas use. It counts the length of a text in
 * code points, as JSON Schema does, and it reads a pattern with the `u` flag, as Ajv does.
 */
function valid(schema: Record<string, unknown>, value: unknown): boolean {
  const known = [
    'type',
    'properties',
    'required',
    'additionalProperties',
    'propertyNames',
    'pattern',
    'minLength',
    'maxLength',
    'minimum',
    'maximum',
    'enum',
    'description',
  ]
  for (const key of Object.keys(schema)) if (!known.includes(key)) throw Error('unknown keyword ' + key)
  const types = schema.type === undefined ? [] : ([] as unknown[]).concat(schema.type)
  const kind =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : typeof value === 'number'
          ? Number.isInteger(value)
            ? 'integer'
            : 'number'
          : typeof value
  if (types.length && !types.some((type) => type === kind || (type === 'number' && kind === 'integer'))) return false
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
  if (typeof value === 'string') {
    const length = [...value].length
    if (typeof schema.minLength === 'number' && length < schema.minLength) return false
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) return false
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) return false
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false
    if (typeof schema.maximum === 'number' && value > schema.maximum) return false
  }
  if (kind === 'object') {
    const object = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    for (const key of (schema.required ?? []) as string[]) if (!Object.hasOwn(object, key)) return false
    for (const [key, item] of Object.entries(object)) {
      if (schema.propertyNames && !valid(schema.propertyNames as Record<string, unknown>, key)) return false
      if (Object.hasOwn(properties, key)) {
        if (!valid(properties[key]!, item)) return false
      } else if (schema.additionalProperties === false) return false
      else if (typeof schema.additionalProperties === 'object') {
        if (!valid(schema.additionalProperties as Record<string, unknown>, item)) return false
      }
    }
  }
  return true
}

function accepted(tool: string, args: Record<string, unknown>): boolean {
  try {
    checkCall(tool, args)
    return true
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return false
  }
}

describe('the JSON Schema of each tool', () => {
  it('accepts exactly what checkCall accepts', () => {
    // Texts in the Basic Multilingual Plane only: JSON Schema counts code points, the store counts UTF-16 units.
    const texts: unknown[] = [
      'x',
      '',
      '   ',
      '\n\t',
      ' (circle 1) ',
      'a'.repeat(MAX_TEXT),
      'a'.repeat(MAX_TEXT + 1),
      ' ' + 'a'.repeat(MAX_TEXT),
      'a'.repeat(MAX_TEXT) + '\n',
      ' '.repeat(MAX_TEXT + 1),
      ' x﻿',
      '　',
      5,
      null,
      true,
      [],
      {},
    ]
    const names: unknown[] = ['tempo', 'scene/sky', '../x', 'a/../b', 'Tempo', 'tempo.pal', '', 'a//b', 'sky', 7, null]
    const numbers: unknown[] = [0, 1, 1.5, 2, 500, 501, -1, Number.MAX_SAFE_INTEGER, 2 ** 53, 1e300, '1', null, true]
    const hashes: unknown[] = ['sha256:' + 'a'.repeat(64), 'sha256:' + 'A'.repeat(64), 'a'.repeat(64), 'sha256:', 1]
    const cases: [string, Record<string, unknown>][] = [
      ['scape_read', {}],
      ['scape_read', { x: 1 }],
      ['scape_entry_write', { name: 'tempo' }],
      ['scape_entry_write', { text: 'x' }],
      ['scape_entry_write', { name: 'tempo', text: 'x', create: true }],
      ['scape_entry_write', { name: 'tempo', text: 'x', create: null }],
      ['scape_entry_write', { name: 'tempo', text: 'x', extra: 1 }],
      ['scape_entry_edit', { name: 'tempo', before: 'x' }],
      ['scape_entry_edit', { name: 'tempo', before: '', after: 'y', expected: {} }],
      ['scape_entry_edit', { name: 'tempo', before: '', after: 'y', expected: null }],
      ['scape_entry_edit', { name: 'tempo', before: '', after: 'y', expected: [] }],
      ['scape_session_set', { name: 'scene' }],
      ['scape_history', { limit: 1, extra: 1 }],
      ['scape_undo', {}],
    ]
    for (const name of names) {
      cases.push(['scape_entry_read', { name }], ['scape_entry_delete', { name }])
      cases.push(['scape_entry_write', { name, text: 'x' }])
      cases.push(['scape_entry_edit', { name: 'tempo', before: '', after: 'y', expected: { [String(name)]: 'x' } }])
      cases.push(['scape_session_set', { name: 'scene', value: name }], ['scape_session_set', { name, value: null }])
    }
    for (const text of texts) {
      cases.push(['scape_entry_write', { name: 'tempo', text }])
      cases.push(['scape_entry_edit', { name: 'tempo', before: text, after: 'y' }])
      cases.push(['scape_entry_edit', { name: 'tempo', before: '', after: text }])
      cases.push(['scape_entry_edit', { name: 'tempo', before: '', after: 'y', expected: { tempo: text } }])
    }
    for (const number of numbers) {
      cases.push(['scape_history', { limit: number }], ['scape_history', { before: number }])
      cases.push(['scape_undo', { record: number }])
    }
    for (const hash of hashes) cases.push(['scape_history_text', { hash }])
    const schemas = new Map(TOOLS.map((tool) => [tool.name, tool.inputSchema]))
    const differ: string[] = []
    for (const [tool, args] of cases)
      if (valid(schemas.get(tool)!, args) !== accepted(tool, args))
        differ.push(`${tool} ${JSON.stringify(args).slice(0, 60)}: schema ${valid(schemas.get(tool)!, args)}`)
    expect(differ).toEqual([])
  })
})
