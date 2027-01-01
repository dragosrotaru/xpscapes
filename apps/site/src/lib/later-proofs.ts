import {
  MAX_PROOF,
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
} from '../../../../packages/scape-core/src/modules/package/_domain/proof.ts'

// Keep the same limits as the XP Scapes App. Check the whole selection before reading any bytes.
export const MAX_LATER_FILES = MAX_LATER_PROOFS
export function checkLaterProofs(files: readonly File[] = []) {
  if (files.length > MAX_LATER_FILES) throw Error('Choose at most 1,024 later proofs.')
  let total = 0
  for (const file of files) {
    if (!file.size || file.size > MAX_PROOF) throw Error('Each later proof must be a nonempty file up to 2 MiB.')
    total += file.size
    if (total > MAX_LATER_TOTAL) throw Error('Choose up to 32 MiB of later proofs in total.')
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export async function readLaterProofs(files: readonly File[] = []) {
  if (!files.length) return undefined
  checkLaterProofs(files)
  const later: string[] = []
  let total = 0
  for (const file of files) {
    const raw = new Uint8Array(await file.arrayBuffer())
    if (!raw.byteLength || raw.byteLength > MAX_PROOF)
      throw Error('Each later proof must be a nonempty file up to 2 MiB.')
    total += raw.byteLength
    if (total > MAX_LATER_TOTAL) throw Error('Choose up to 32 MiB of later proofs in total.')
    try {
      later.push(UTF8.decode(raw))
    } catch {
      throw Error('Choose readable UTF-8 files for later proofs.')
    }
  }
  return later
}

// A selected file can move before the next check. Keep the other files usable.
export async function readOptionalBytes(file: File) {
  try {
    return new Uint8Array(await file.arrayBuffer())
  } catch {
    return null
  }
}
