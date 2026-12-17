import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MAX_RESPONSE_BYTES } from './grammar.ts'
import { complete, type Request } from './model.ts'

type Field = { name: string } & ({ choices: string[] } | { minimum: number; maximum: number })
type Inference = (input: { prompt: string; fields: Field[] }) => Promise<unknown>
type Rule = Request['schema']['$defs'][string]

/** The model receives only the prompt and field constraints. No shell or inherited credentials. */
const inferOnDevice: Inference = async (input) => {
  if (process.platform !== 'darwin') throw Error('The on-device Apple model needs a Mac.')
  const file = fileURLToPath(new URL('./apple.swift', import.meta.url))
  const raw = execFileSync('/usr/bin/swift', [file], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: MAX_RESPONSE_BYTES,
  })
  return JSON.parse(raw)
}

function choices(rule: Rule | undefined) {
  if (!rule || !('anyOf' in rule)) throw Error('Missing alternatives in the Scape grammar.')
  return rule.anyOf
}
function properties(rule: Rule | undefined) {
  if (!rule || !('type' in rule) || rule.type !== 'object') throw Error('Missing fields in the Scape grammar.')
  return rule.properties
}
function names(rule: Rule | undefined) {
  if (!rule || !('enum' in rule)) throw Error('Missing names in the Scape grammar.')
  return rule.enum
}

/** Project a small part of the JSON Schema onto two required fields for guided generation. */
function fields({ target, schema }: Request): Field[] {
  if (target === 'synth') {
    const list = properties(schema).oscillators
    if (!list || !('type' in list) || list.type !== 'array') throw Error('Missing oscillator list.')
    const osc = properties(list.items)
    const level = properties(osc.options).level
    if (!level || !('type' in level) || level.type !== 'number') throw Error('Missing oscillator level.')
    return [
      { name: 'wave', choices: names(osc.wave) },
      { name: 'level', minimum: level.minimum, maximum: level.maximum },
    ]
  }
  const symbols = names(choices(schema.$defs.atom).find((rule) => 'enum' in rule))
  if (target === 'picture') {
    const layers = choices(schema.$defs.layer).flatMap((rule) => {
      const layer = properties(rule)
      return layer.amount ? names(layer.layer) : []
    })
    return [
      { name: 'layer', choices: layers },
      { name: 'amount', choices: symbols },
    ]
  }
  const ops = choices(schema.$defs.n1).flatMap((rule) =>
    'type' in rule && rule.type === 'array' && rule.minItems === 2 && rule.maxItems === 2
      ? names(rule.prefixItems?.[0])
      : [],
  )
  return [
    { name: 'operation', choices: ops },
    { name: 'signal', choices: symbols },
  ]
}

export function appleModel(infer: Inference = inferOnDevice) {
  return complete(async (request) => {
    const constraints = fields(request)
    const raw = await infer({ prompt: request.prompt, fields: constraints })
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== constraints.length)
      throw Error('Unexpected model fields.')
    const result = raw as Record<string, unknown>
    for (const field of constraints) {
      const value = result[field.name]
      const valid =
        'choices' in field
          ? typeof value === 'string' && field.choices.includes(value)
          : typeof value === 'number' && value >= field.minimum && value <= field.maximum
      if (!valid) throw Error('Unexpected model value for ' + field.name + '.')
    }
    if (request.target === 'number') return JSON.stringify([result.operation, result.signal])
    if (request.target === 'picture') return JSON.stringify([result])
    return JSON.stringify({ oscillators: [{ wave: result.wave, options: { level: result.level } }] })
  })
}
