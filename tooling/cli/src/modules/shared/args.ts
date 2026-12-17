import { parseArgs } from 'node:util'
import { wrongUse } from './_domain/failure.ts'
import type { Io } from './_services/io.ts'

export type Option = { type: 'string' | 'boolean'; multiple?: boolean; short?: string }
type Value = string | boolean | (string | boolean)[] | undefined

export type Args = {
  positionals: string[]
  /** The text of an option, or nothing when the person did not give it. */
  text: (name: string) => string | undefined
  /** Each text of an option that the person can give more than once. */
  texts: (name: string) => string[]
  flag: (name: string) => boolean
}

/**
 * Reads the arguments of one command. `--help` prints the usage and gives nothing: the command then stops with
 * exit code 0. An unknown option or a wrong number of names is a wrong use, with the usage as the message.
 */
export function readArgs(
  argv: readonly string[],
  io: Io,
  usage: string,
  options: Record<string, Option> = {},
  names: { min?: number; max?: number } = {},
): Args | undefined {
  let values: Record<string, Value>
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { ...options, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } },
      allowPositionals: true,
      strict: true,
    })
    values = parsed.values as Record<string, Value>
    positionals = parsed.positionals
  } catch (error) {
    throw wrongUse((error instanceof Error ? error.message : String(error)) + '\n' + usage)
  }
  if (values.help === true) {
    io.out(usage)
    return undefined
  }
  const { min = 0, max = 0 } = names
  if (positionals.length < min || positionals.length > max) throw wrongUse(usage)
  return {
    positionals,
    text: (name) => {
      const value = values[name]
      return typeof value === 'string' ? value : undefined
    },
    texts: (name) => {
      const value = values[name]
      const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
      return list.filter((item) => typeof item === 'string')
    },
    flag: (name) => values[name] === true,
  }
}

/** A whole number from an option, within limits. */
export function wholeNumber(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  const number = Number(value)
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max)
    throw wrongUse(`Give --${name} a whole number from ${min} to ${max}.`)
  return number
}
