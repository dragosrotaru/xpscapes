/**
 * A refusal with a message for a person and the exit code of the command.
 * 1: the command did not do its work. 2: the command line is wrong. 3: the check has no answer yet.
 */
export class Failure extends Error {
  // A plain field: Node runs this file with type stripping, which cannot read a parameter property.
  readonly exit: number
  constructor(message: string, exit = 1) {
    super(message)
    this.name = 'Failure'
    this.exit = exit
  }
}

export const EXIT = { ok: 0, failed: 1, usage: 2, unknown: 3 } as const

export function wrongUse(message: string): Failure {
  return new Failure(message, EXIT.usage)
}

/** The text of any thrown value, for a message. */
export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
