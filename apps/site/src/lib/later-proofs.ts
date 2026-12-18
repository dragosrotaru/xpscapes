import { MAX_PROOF } from '../../../../packages/scape-core/src/modules/package/_domain/proof.ts'

// Keep the same limits as the companion. Check the whole selection before reading any bytes.
export const MAX_LATER_FILES = 1024
const MAX_TOTAL = 32 * 1024 * 1024
export async function readLaterProofs(files: readonly File[] = []) {
  if (!files.length) return undefined
  if (files.length > MAX_LATER_FILES) throw Error('Choose at most 1,024 later proofs.')
  let total = 0
  for (const file of files) {
    if (!file.size || file.size > MAX_PROOF) throw Error('Each later proof must be a nonempty file up to 2 MiB.')
    total += file.size
    if (total > MAX_TOTAL) throw Error('Choose up to 32 MiB of later proofs in total.')
  }
  const later = []
  for (const file of files) later.push(await file.text())
  return later
}
