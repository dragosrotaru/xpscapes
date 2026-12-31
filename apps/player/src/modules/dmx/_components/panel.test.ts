import { describe, expect, it } from 'vitest'
import { CHRISTIAAN_NYE_PATCH, renderBlankUniverses, renderDmxUniverses } from '@xpscapes/plugins/dmx'
import { EMPTY_DMX_PATCH, describeDmxPatch, isDmxPatchEmpty } from '../_domain/default-patch.ts'
import { drawDmxMonitor } from './panel.ts'

function createMockContext() {
  const fillRects: Array<{ fillStyle: string; x: number; y: number; w: number; h: number }> = []
  const arcs: Array<{ fillStyle: string; x: number; y: number; r: number }> = []
  const texts: string[] = []
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left' as CanvasTextAlign,
    textBaseline: 'alphabetic' as CanvasTextBaseline,
    fillRect(x: number, y: number, w: number, h: number) {
      fillRects.push({ fillStyle: this.fillStyle, x, y, w, h })
    },
    strokeRect() {},
    beginPath() {},
    arc(x: number, y: number, r: number) {
      arcs.push({ fillStyle: this.fillStyle, x, y, r })
    },
    fill() {},
    stroke() {},
    fillText(text: string) {
      texts.push(text)
    },
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fillRects, arcs, texts }
}

describe('drawDmxMonitor 168-zone live canvas renderer', () => {
  it('draws 4x40 bar pixels (160 zones), 8 PAR circles, and Laser LIVE badge when armed', () => {
    const universes = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, {
      signals: {
        low: 0.8,
        mid: 0.6,
        high: 0.5,
        rms: 0.7,
        kick: 0.9,
        clap: 0.4,
        hat: 0.3,
        beat: 0.25,
        bar: 0.5,
        energy: 0.8,
        onset: 0.6,
      },
      palette: [
        [0.1, 0.02, 0.1],
        [0.6, 0.1, 0.2],
        [0.9, 0.45, 0.1],
        [1, 0.9, 0.6],
      ],
      fx: { strobe: false, blackout: false, rise: 0, drop: 0 },
      controls: { dimmer: 1, dmxBlackout: false, laserArmed: true },
    })

    const mock = createMockContext()
    drawDmxMonitor(mock.ctx, 336, 138, CHRISTIAAN_NYE_PATCH, universes, {
      laserArmed: true,
      dmxBlackout: false,
    })

    // 4 bars (B1..B4) + 8 PARs (P1..P8) + LASER LIVE headline + P/C/M readout
    expect(mock.texts).toContain('B1')
    expect(mock.texts).toContain('B4')
    expect(mock.texts).toContain('P1')
    expect(mock.texts).toContain('P8')
    expect(mock.texts).toContain('LASER LIVE')

    // 160 RGB pixel fillRects (each with height 12 = barH - 2)
    const pixelRects = mock.fillRects.filter((r) => r.h === 12)
    expect(pixelRects).toHaveLength(160)
    expect(pixelRects.some((r) => r.fillStyle.startsWith('rgb('))).toBe(true)

    // 8 PAR main circles (radius 9) + 1 laser indicator dot (radius 4)
    const parCircles = mock.arcs.filter((a) => a.r === 9)
    expect(parCircles).toHaveLength(8)
    expect(mock.arcs.filter((a) => a.r === 4)).toHaveLength(1)
  })

  it('draws LASER SAFE and blackout banner when disarmed / blacked out', () => {
    const blank = renderBlankUniverses(CHRISTIAAN_NYE_PATCH)
    const mock = createMockContext()
    drawDmxMonitor(mock.ctx, 336, 138, CHRISTIAAN_NYE_PATCH, blank, {
      laserArmed: false,
      dmxBlackout: true,
    })

    expect(mock.texts).toContain('LASER SAFE')
    expect(mock.texts).toContain('DMX BLACKOUT ACTIVE')
  })

  it('defaults cleanly to an empty generic DMX universe with no hardcoded personal rig text', () => {
    expect(isDmxPatchEmpty(EMPTY_DMX_PATCH)).toBe(true)
    expect(describeDmxPatch(EMPTY_DMX_PATCH)).toContain('Empty universe')
    expect(describeDmxPatch(EMPTY_DMX_PATCH)).not.toContain('160 px')

    const mock = createMockContext()
    drawDmxMonitor(mock.ctx, 336, 138, EMPTY_DMX_PATCH, new Map(), {
      laserArmed: false,
      dmxBlackout: false,
    })
    expect(mock.texts).toContain('Empty DMX universe')
    expect(mock.texts).not.toContain('B1')
  })
})
