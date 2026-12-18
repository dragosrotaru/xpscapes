export type DraftInfo = { id: string; name: string; size: number; savedAt: number }

const idPattern = /^sha256:[a-f0-9]{64}$/
export function vaultFilename(id: string) {
  if (!idPattern.test(id)) throw Error('Invalid package ID.')
  return 'scape-' + id.slice(7, 19) + '.scape'
}
export function checkVaultId(expected: string, pasted: string) {
  const id = pasted.trim()
  if (!id) return 'empty'
  if (!idPattern.test(id)) return 'invalid'
  return id === expected ? 'same' : 'different'
}

export function draftInfo(id: string, name: string, size: number, savedAt: number): DraftInfo {
  if (
    !idPattern.test(id) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    !Number.isSafeInteger(savedAt) ||
    savedAt <= 0 ||
    !Number.isFinite(new Date(savedAt).getTime())
  )
    throw Error('This draft has invalid file details.')
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 120 ||
    /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)
  )
    throw Error('Use a draft name on one line, up to 120 characters.')
  return { id, name: name.trim(), size, savedAt }
}

// A refresh can reveal a deletion in another tab. A listing alone cannot prove we
// saved or opened any of the other versions.
export function retainSaved(known: ReadonlySet<string>, rows: DraftInfo[]) {
  const listed = new Set(rows.map((row) => row.id))
  return new Set([...known].filter((id) => listed.has(id)))
}

// Never copy an inspection, file name, source URL, trust decision or proof into browser storage.
export function draftCopy(id: string, name: string, file: File, now: number) {
  const info = draftInfo(id, name, file.size, now)
  return { info, body: file.slice(0, file.size, 'application/octet-stream') }
}

export function reopenDraft(info: DraftInfo, body: unknown) {
  if (!(body instanceof Blob) || body.size !== info.size)
    throw Error('The saved package is missing or has changed. Try a downloaded copy.')
  // The normal inspection worker checks the manifest and every file against this pin before opening the editor.
  return {
    file: new File([body], 'draft.scape', { type: 'application/octet-stream' }),
    pin: info.id,
    restored: info.name,
  }
}
