#!/usr/bin/env node
/**
 * The program that a person runs. All the work is in [[main.ts]], which the tests call directly. This file
 * changes two things of the process before any other module loads, so it loads the other modules with import().
 */

import type { Env } from './modules/shared/_domain/env.ts'

/**
 * Node 24 prints an ExperimentalWarning on the first use of ML-DSA and of ML-KEM. The tool uses them on purpose
 * to check a post-quantum signature, so these two warnings tell the person nothing. Every other warning prints.
 */
const PQ_WARNING = /^The ML-(?:DSA|KEM)-\d+ Web Crypto API algorithm is an experimental feature\b/
const emitWarning = process.emitWarning

function isPqWarning(warning: unknown, kind: unknown): boolean {
  const type =
    warning instanceof Error
      ? warning.name
      : typeof kind === 'string'
        ? kind
        : typeof kind === 'object' && kind !== null
          ? (kind as { type?: unknown }).type
          : undefined
  const message = warning instanceof Error ? warning.message : String(warning)
  return type === 'ExperimentalWarning' && PQ_WARNING.test(message)
}

process.emitWarning = function (warning: string | Error, ...rest: unknown[]): void {
  if (!isPqWarning(warning, rest[0])) Reflect.apply(emitWarning, process, [warning, ...rest])
} as typeof process.emitWarning

// A reader can close the pipe early, as in `xpscapes doctor --json | head -1`. Then the lines after that go
// nowhere. The command does not stop between two steps, and its exit code stays the same.
for (const stream of [process.stdout, process.stderr])
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })

const { start } = await import('./main.ts')
const { processEnv } = await import('./modules/shared/_services/process-env.ts')

// A function: a refusal while it reads the surroundings, such as a relative XPSCAPES_HOME, is a plain message.
const makeEnv: () => Env = processEnv
process.exitCode = await start(process.argv.slice(2), makeEnv)
