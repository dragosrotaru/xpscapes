import type { Logger } from 'vite'

/** A logger for Vite that keeps its warnings and errors, so that the caller decides what the person sees. */
export function keepingLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const logged = new WeakSet<object>()
  const logger: Logger & { lines: string[] } = {
    lines,
    hasWarned: false,
    info: () => undefined,
    warn(message) {
      logger.hasWarned = true
      lines.push(message)
    },
    warnOnce(message) {
      if (!lines.includes(message)) logger.warn(message)
    },
    error(message, options) {
      if (options?.error) logged.add(options.error)
      lines.push(message)
    },
    clearScreen: () => undefined,
    hasErrorLogged: (error) => logged.has(error),
  }
  return logger
}

/** The first line of a message from Vite. Its later lines show source code. */
export const firstLine = (message: string) => message.trim().split('\n')[0]!.trim()
