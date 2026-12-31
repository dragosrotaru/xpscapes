import type { DmxPatch } from '@xpscapes/plugins/dmx'

/**
 * Clean empty DMX universe used as the default lighting state until the person defines `content/dmx.pal`
 * or explicitly loads an opt-in sample preset.
 */
export const EMPTY_DMX_PATCH: DmxPatch = {
  fps: 35,
  layout: 'strip-160',
  pixelBars: [],
  rgbPars: [],
  lasers: [],
  triggers: [],
}

/** True when a DMX patch has zero configured fixtures across all universes. */
export function isDmxPatchEmpty(patch: DmxPatch): boolean {
  return (
    patch.pixelBars.length === 0 &&
    patch.rgbPars.length === 0 &&
    patch.lasers.length === 0 &&
    patch.triggers.length === 0
  )
}

/** Builds a dynamic, generic fixture count summary for the Studio DMX panel status line. */
export function describeDmxPatch(patch: DmxPatch): string {
  if (isDmxPatchEmpty(patch)) return 'Empty universe · add dmx.pal or load a sample patch'
  const parts: string[] = []
  const totalPixels = patch.pixelBars.reduce((sum, bar) => sum + bar.pixels, 0)
  if (totalPixels > 0) parts.push(`${totalPixels} px`)
  if (patch.rgbPars.length > 0) parts.push(`${patch.rgbPars.length} PAR`)
  if (patch.lasers.length > 0) {
    const laserUniverses = [...new Set(patch.lasers.map((l) => `U${l.universe}`))].join(',')
    parts.push(`${patch.lasers.length} laser (${laserUniverses})`)
  }
  if (patch.triggers.length > 0) parts.push(`${patch.triggers.length} trigger`)
  return parts.join(' · ')
}
