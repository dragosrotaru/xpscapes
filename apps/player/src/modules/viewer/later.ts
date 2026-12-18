import { MAX_LATER_PROOFS, MAX_LATER_TOTAL, MAX_PROOF } from '@xpscapes/scape-core/proof'

/**
 * The plain text for a choice of proofs of later releases that breaks a limit of `openRelease`, from the sizes
 * that the browser gives. The page checks it before it reads one file. Undefined when no limit breaks.
 */
export function laterFilesProblem(sizes: readonly number[]): string | undefined {
  if (sizes.length > MAX_LATER_PROOFS) return `Select at most ${MAX_LATER_PROOFS} proofs of later releases.`
  if (sizes.some((size) => size > MAX_PROOF)) return 'Select proofs of later releases under 2 MiB each.'
  if (sizes.reduce((sum, size) => sum + size, 0) > MAX_LATER_TOTAL)
    return 'Select proofs of later releases under 32 MiB together.'
  return undefined
}

/**
 * True when the page is the top window. The site shows the viewer in a frame that cannot download, so the page
 * shows the button that saves a file only in the top window.
 */
export function canDownload(view: { parent: unknown }): boolean {
  return view.parent === view
}
