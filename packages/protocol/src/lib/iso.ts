const ISO_TIME_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/

export function parseIsoMs(raw: unknown, field: string): { iso: string; ms: number } {
  if (typeof raw !== 'string' || !ISO_TIME_RE.test(raw)) {
    throw new Error(`Invalid ISO-8601 timestamp for ${field}.`)
  }
  const ms = Date.parse(raw)
  // Date.parse can silently move an invalid day into the following month.
  const day = raw.slice(0, 10)
  const date = new Date(day + 'T00:00:00Z')
  if (!Number.isFinite(ms) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error(`Unparseable timestamp for ${field}.`)
  }
  return { iso: raw, ms }
}
