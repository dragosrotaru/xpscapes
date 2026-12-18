/** The listing is untrusted. It only says what the person chose. */
export type Selection = { id: string; manifest: string; project: string; branch: string; sequence: number }
export function isSelection(value: unknown): value is Selection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    Object.keys(row).length === 5 &&
    typeof row.id === 'string' &&
    /^stmt1:[a-f0-9]{64}$/.test(row.id) &&
    typeof row.manifest === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(row.manifest) &&
    typeof row.sequence === 'number' &&
    Number.isSafeInteger(row.sequence) &&
    row.sequence >= 0 &&
    [row.project, row.branch].every(
      (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 512 && !/[\p{Cc}\p{Bidi_Control}]/u.test(v),
    )
  )
}
export function matchesSelection(
  expected: Selection,
  opened: {
    project: string
    branch: string
    release: { id: string; sequence: number }
    item: { id: string }
  },
) {
  return (
    expected.id === opened.release.id &&
    expected.manifest === opened.item.id &&
    expected.project === opened.project &&
    expected.branch === opened.branch &&
    expected.sequence === opened.release.sequence
  )
}
