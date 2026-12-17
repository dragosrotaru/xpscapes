/** Where a command writes. A test gives its own, so nothing is printed. */
export type Io = {
  /** A line of the result. */
  out: (line: string) => void
  /** A line for the person: progress, a warning or a refusal. */
  err: (line: string) => void
}

export const processIo: Io = {
  out: (line) => void process.stdout.write(line + '\n'),
  err: (line) => void process.stderr.write(line + '\n'),
}

export function memoryIo(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = []
  const stderr: string[] = []
  return { stdout, stderr, out: (line) => void stdout.push(line), err: (line) => void stderr.push(line) }
}

/** Prints the result as JSON for a program, or as lines for a person. */
export function report(io: Io, json: boolean, value: unknown, lines: readonly string[]): void {
  if (json) io.out(JSON.stringify(value, null, 2))
  else for (const line of lines) io.out(line)
}
