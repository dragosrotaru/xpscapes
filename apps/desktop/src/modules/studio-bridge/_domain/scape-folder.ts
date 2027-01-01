import { header } from '@xpscapes/scape-core/scape/header'
import type { ScapeInventory } from '@xpscapes/scape-core/scape/inventory'

export type ScapeFolderSummary = {
  readonly path: string
  readonly title: string
  readonly language: number
  readonly entryCount: number
  readonly mediaCount: number
  readonly hasRig: boolean
  readonly valid: boolean
  readonly error?: string
}

/** Pure domain parser turning a folder's `scape.pal` text and file inventory into a Studio summary. */
export function summarizeScapeFolder(
  folderPath: string,
  scapePalText: string | null,
  inventory: ScapeInventory | null,
): ScapeFolderSummary {
  if (scapePalText === null || inventory === null) {
    return {
      path: folderPath,
      title: folderPath.split(/[/\\]/).filter(Boolean).at(-1) ?? folderPath,
      language: 2,
      entryCount: 0,
      mediaCount: 0,
      hasRig: false,
      valid: false,
      error: 'Folder does not contain a scape.pal header.',
    }
  }
  try {
    const parsed = header(scapePalText)
    const entryCount = inventory.entry.filter((p) => p !== 'scape.pal').length
    const hasRig = inventory.entry.includes('content/rig.pal')
    return {
      path: folderPath,
      title: parsed.title,
      language: parsed.language,
      entryCount,
      mediaCount: inventory.media.length,
      hasRig,
      valid: true,
    }
  } catch (error) {
    return {
      path: folderPath,
      title: folderPath.split(/[/\\]/).filter(Boolean).at(-1) ?? folderPath,
      language: 2,
      entryCount: 0,
      mediaCount: 0,
      hasRig: false,
      valid: false,
      error: error instanceof Error ? error.message : 'Invalid scape.pal header.',
    }
  }
}
