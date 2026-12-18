import { describe, expect, it } from 'vitest'
import {
  ARTNET_PACKET_BYTES,
  CHRISTIAAN_NYE_PATCH,
  MAX_BATCH_UNIVERSES,
  MAX_FRAME_BATCH_BYTES,
  SACN_PACKET_BYTES,
  decodeFrameBatch,
  encodeArtDmx,
  encodeFrameBatch,
  encodeSacn,
  formatDmxPatch,
  getLaserSafetyChannels,
  getPatchUniverses,
  inspectLasers,
  linearToDmxByte,
  parseDmxPatch,
  pixelBarChannelCount,
  renderBlankUniverses,
  renderDmxUniverses,
  type DmxPatch,
  type DmxRenderInput,
  type DmxSignals,
} from './index.ts'

const ACTIVE_SIGNALS: DmxSignals = {
  low: 0.85,
  mid: 0.62,
  high: 0.48,
  rms: 0.7,
  kick: 0.9,
  clap: 0.5,
  hat: 0.4,
  beat: 0.25,
  bar: 0.375,
  energy: 0.78,
  onset: 0.65,
}

const TEST_PALETTE: readonly [number, number, number][] = [
  [0.08, 0.02, 0.12],
  [0.6, 0.1, 0.25],
  [0.9, 0.45, 0.1],
  [1.0, 0.92, 0.65],
]

function makeInput(overrides?: {
  signals?: Partial<DmxSignals>
  fx?: Partial<DmxRenderInput['fx']>
  controls?: Partial<DmxRenderInput['controls']>
  palette?: DmxRenderInput['palette']
  timeSec?: number
  sceneValue?: number
}): DmxRenderInput {
  return {
    signals: { ...ACTIVE_SIGNALS, ...overrides?.signals },
    palette: overrides?.palette ?? TEST_PALETTE,
    fx: { strobe: false, blackout: false, rise: 0, drop: 0, ...overrides?.fx },
    controls: { dimmer: 1, dmxBlackout: false, laserArmed: false, ...overrides?.controls },
    ...(overrides?.timeSec === undefined ? {} : { timeSec: overrides.timeSec }),
    ...(overrides?.sceneValue === undefined ? {} : { sceneValue: overrides.sceneValue }),
  }
}

describe('DMX schema & CHRISTIAAN_NYE_PATCH', () => {
  it('defines exact 4x121-ch bars (484 ch) + 8x3-ch PARs (24 ch) = 508 ch on Univ 1 and laser on Univ 2', () => {
    expect(CHRISTIAAN_NYE_PATCH.fps).toBe(35)
    expect(CHRISTIAAN_NYE_PATCH.pixelBars).toHaveLength(4)
    expect(CHRISTIAAN_NYE_PATCH.rgbPars).toHaveLength(8)
    expect(CHRISTIAAN_NYE_PATCH.lasers).toHaveLength(1)
    expect(CHRISTIAAN_NYE_PATCH.triggers).toHaveLength(1)

    const barAddresses = CHRISTIAAN_NYE_PATCH.pixelBars.map((b) => b.address)
    expect(barAddresses).toEqual([1, 122, 243, 364])
    const totalBarCh = CHRISTIAAN_NYE_PATCH.pixelBars.reduce((sum, b) => sum + pixelBarChannelCount(b), 0)
    expect(totalBarCh).toBe(484)

    const parAddresses = CHRISTIAAN_NYE_PATCH.rgbPars.map((p) => p.address)
    expect(parAddresses).toEqual([485, 488, 491, 494, 497, 500, 503, 506])
    expect(totalBarCh + CHRISTIAAN_NYE_PATCH.rgbPars.length * 3).toBe(508)

    const laser = CHRISTIAAN_NYE_PATCH.lasers[0]!
    expect(laser.universe).toBe(2)
    expect(laser.address).toBe(1)
    expect(laser.channels).toBe(12)
    expect(getPatchUniverses(CHRISTIAAN_NYE_PATCH)).toEqual([1, 2])
    expect(getLaserSafetyChannels(CHRISTIAAN_NYE_PATCH)).toEqual([{ universe: 2, channel: 1, offValue: 0 }])
  })

  it('round-trips CHRISTIAAN_NYE_PATCH through formatDmxPatch and parseDmxPatch', () => {
    const pal = formatDmxPatch(CHRISTIAAN_NYE_PATCH)
    const parsed = parseDmxPatch(pal)
    expect(parsed).toEqual(CHRISTIAAN_NYE_PATCH)
  })

  it('parses full dmx.pal grammar including comments, inline options, and optional laser intensity-ch', () => {
    const source = `
      ; NYE club patch
      (dmx
        (:fps 40)
        (:layout grid-4x40)
        (pixel-bar b1 :universe 1 :address 1 :pixels 40 :master last :master-value 200)
        (rgb-par p1 :universe 1 :address 122 :role highlight :band kick)
        (laser scan1
          :universe 2
          :address 1
          :channels 12
          :mode-ch 1
          :off-val 15
          :active-val 160
          :pattern-ch 2
          :patterns (10 25 40 60 80)
          :color-ch 3
          :colors (0 32 64 96 128)
          :intensity-ch 4
          :min-energy 0.25)
        (trigger qlc-scene :universe 2 :address 20 :source scene))
    `
    const parsed = parseDmxPatch(source)
    expect(parsed.fps).toBe(40)
    expect(parsed.layout).toBe('grid-4x40')
    expect(parsed.pixelBars[0]).toEqual({
      kind: 'pixel-bar',
      id: 'b1',
      universe: 1,
      address: 1,
      pixels: 40,
      master: 'last',
      masterValue: 200,
    })
    expect(parsed.lasers[0]?.offVal).toBe(15)
    expect(parsed.lasers[0]?.intensityCh).toBe(4)
    expect(parseDmxPatch(formatDmxPatch(parsed))).toEqual(parsed)
  })

  it('rejects channel collisions, out-of-range addresses, duplicate IDs, and bad laser channels', () => {
    expect(() =>
      parseDmxPatch(`(dmx
        (pixel-bar b1 :universe 1 :address 1 :pixels 40 :master first :master-value 255)
        (pixel-bar b2 :universe 1 :address 121 :pixels 40 :master first :master-value 255))`),
    ).toThrow(/overlap/i)

    expect(() =>
      parseDmxPatch(`(dmx (pixel-bar b1 :universe 1 :address 400 :pixels 40 :master first :master-value 255))`),
    ).toThrow(/512/)

    expect(() =>
      parseDmxPatch(`(dmx
        (rgb-par same :universe 1 :address 1 :role body :band low)
        (rgb-par same :universe 1 :address 4 :role accent :band mid))`),
    ).toThrow(/Duplicate/)

    expect(() =>
      parseDmxPatch(`(dmx
        (laser bad :universe 2 :address 1 :mode-ch 2 :pattern-ch 2 :patterns (10) :color-ch 3 :colors (32)))`),
    ).toThrow(/distinct/)
  })
})

describe('DMX rendering, layouts, gamma, and laser safety invariants', () => {
  it('applies LED gamma pow(c, 1/2.0)', () => {
    expect(linearToDmxByte(0)).toBe(0)
    expect(linearToDmxByte(0.25)).toBe(128)
    expect(linearToDmxByte(1)).toBe(255)
    expect(linearToDmxByte(-0.5)).toBe(0)
    expect(linearToDmxByte(2.5)).toBe(255)
  })

  it('populates all 4x121-ch bars (1..484) and 8x3-ch PARs (485..508) on Univ 1 and leaves 509..512 at 0', () => {
    const universes = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput())
    const u1 = universes.get(1)!
    const u2 = universes.get(2)!
    expect(u1.byteLength).toBe(512)
    expect(u2.byteLength).toBe(512)

    // Master channels for bar1..bar4 (1-based: 1, 122, 243, 364 => 0-based: 0, 121, 242, 363)
    expect(u1[0]).toBe(255)
    expect(u1[121]).toBe(255)
    expect(u1[242]).toBe(255)
    expect(u1[363]).toBe(255)

    // Every pixel bar has lit pixels
    for (const bar of CHRISTIAAN_NYE_PATCH.pixelBars) {
      const pixelStart = bar.address // master is at bar.address - 1
      let sum = 0
      for (let i = 0; i < bar.pixels * 3; i++) sum += u1[pixelStart + i]!
      expect(sum).toBeGreaterThan(0)
    }

    // All 8 PARs (485..508 => 0-based 484..507) have non-zero RGB
    for (const par of CHRISTIAAN_NYE_PATCH.rgbPars) {
      const base = par.address - 1
      expect(u1[base]! + u1[base + 1]! + u1[base + 2]!).toBeGreaterThan(0)
    }

    // Spare channels 509..512 (0-based 508..511) remain 0
    expect([...u1.subarray(508, 512)]).toEqual([0, 0, 0, 0])

    // QLC+ kick trigger at Universe 2 channel 20 (0-based index 19)
    expect(u2[19]).toBe(Math.round(ACTIVE_SIGNALS.kick * 255))
  })

  it('produces distinct bar patterns across strip-160, grid-4x40, and zones-4 layouts', () => {
    const strip = renderDmxUniverses(
      CHRISTIAAN_NYE_PATCH,
      makeInput({ controls: { layoutOverride: 'strip-160' } }),
    ).get(1)!
    const grid = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ controls: { layoutOverride: 'grid-4x40' } })).get(
      1,
    )!
    const zones = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ controls: { layoutOverride: 'zones-4' } })).get(
      1,
    )!

    expect(strip.subarray(0, 484)).not.toEqual(grid.subarray(0, 484))
    expect(strip.subarray(0, 484)).not.toEqual(zones.subarray(0, 484))
    expect(grid.subarray(0, 484)).not.toEqual(zones.subarray(0, 484))

    // In zones-4, every pixel within bar1 must share the exact same RGB value
    const b1r = zones[1]!
    const b1g = zones[2]!
    const b1b = zones[3]!
    for (let px = 0; px < 40; px++) {
      expect(zones[1 + px * 3]).toBe(b1r)
      expect(zones[1 + px * 3 + 1]).toBe(b1g)
      expect(zones[1 + px * 3 + 2]).toBe(b1b)
    }
    // While bar1 and bar3 (different zones) differ
    const b3Start = CHRISTIAAN_NYE_PATCH.pixelBars[2]!.address
    expect([zones[b3Start], zones[b3Start + 1], zones[b3Start + 2]]).not.toEqual([b1r, b1g, b1b])

    // In strip-160, pixels along bar1 vary (not uniform)
    const firstPx = [strip[1], strip[2], strip[3]]
    const midPx = [strip[1 + 20 * 3], strip[1 + 20 * 3 + 1], strip[1 + 20 * 3 + 2]]
    expect(firstPx).not.toEqual(midPx)
  })

  it('accepts Float32Array(16) VisualDriver palettes and respects dimmer, strobe, and blackout', () => {
    const f32 = new Float32Array([0.05, 0.02, 0.1, 1, 0.5, 0.1, 0.2, 1, 0.9, 0.5, 0.1, 1, 1.0, 0.95, 0.8, 1])
    const full = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ palette: f32, controls: { dimmer: 1 } })).get(1)!
    const half = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ palette: f32, controls: { dimmer: 0.25 } })).get(
      1,
    )!
    // LED gamma sqrt(0.25) = 0.5, so dimmed values are ~half of full
    expect(half[484]!).toBeLessThan(full[484]!)

    const strobeOn = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ fx: { strobe: true }, timeSec: 0 })).get(1)!
    const strobeOff = renderDmxUniverses(
      CHRISTIAAN_NYE_PATCH,
      makeInput({ fx: { strobe: true }, timeSec: 1 / 14 + 0.001 }),
    ).get(1)!
    expect(strobeOn[1]!).toBeGreaterThan(240)
    expect(strobeOff[1]!).toBe(0)

    const black = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ controls: { dmxBlackout: true } }))
    expect(black.get(1)!.every((b) => b === 0)).toBe(true)
  })

  it('STRICT LASER SAFETY: hard-blanks with offVal when disarmed, blackout, dmxBlackout, dimmer=0, or low energy', () => {
    const customPatch: DmxPatch = parseDmxPatch(`(dmx
      (laser safe-laser
        :universe 2
        :address 10
        :channels 12
        :mode-ch 1
        :off-val 17
        :active-val 192
        :pattern-ch 2
        :patterns (12 34 56)
        :color-ch 3
        :colors (20 40 60)
        :intensity-ch 4
        :min-energy 0.2))`)

    const cases: DmxRenderInput[] = [
      makeInput({ controls: { laserArmed: false } }),
      makeInput({ controls: { laserArmed: true }, fx: { blackout: true } }),
      makeInput({ controls: { laserArmed: true, dmxBlackout: true } }),
      makeInput({ controls: { laserArmed: true, dimmer: 0 } }),
      makeInput({ controls: { laserArmed: true }, signals: { energy: 0.19 } }),
      makeInput({ controls: { laserArmed: true }, signals: { energy: Number.NaN } }),
    ]

    for (const input of cases) {
      const u2 = renderDmxUniverses(customPatch, input).get(2)!
      // address 10 => 0-based index 9 (modeCh=1 -> 9, patternCh=2 -> 10, colorCh=3 -> 11, intensityCh=4 -> 12)
      expect(u2[9]).toBe(17)
      expect(u2[10]).toBe(0)
      expect(u2[11]).toBe(0)
      expect(u2[12]).toBe(0)
      const [status] = inspectLasers(customPatch, new Map([[2, u2]]))
      expect(status?.active).toBe(false)
    }

    // renderBlankUniverses also explicitly writes offVal
    const blank = renderBlankUniverses(customPatch).get(2)!
    expect(blank[9]).toBe(17)
    expect(blank[10]).toBe(0)
    expect(blank[11]).toBe(0)
    expect(blank[12]).toBe(0)
  })

  it('STRICT LASER SAFETY: when armed and active, emits ONLY allowlisted pattern/color values', () => {
    const laser = CHRISTIAAN_NYE_PATCH.lasers[0]!
    const allowedPatterns = new Set(laser.patterns)
    const allowedColors = new Set(laser.colors)
    const seenPatterns = new Set<number>()
    const seenColors = new Set<number>()

    for (let step = 0; step < 120; step++) {
      const u2 = renderDmxUniverses(
        CHRISTIAAN_NYE_PATCH,
        makeInput({
          controls: { laserArmed: true, dimmer: 1 },
          signals: {
            energy: 0.18 + (step % 10) * 0.08,
            bar: (step % 20) / 20,
            beat: (step % 8) / 8,
            kick: step % 4 === 0 ? 1 : 0.1,
            onset: step % 3 === 0 ? 0.9 : 0.1,
            high: (step % 5) / 5,
            low: ((step + 2) % 5) / 5,
          },
          fx: { drop: step % 7 === 0 ? 1 : 0 },
        }),
      ).get(2)!

      expect(u2[0]).toBe(laser.activeVal)
      expect(allowedPatterns.has(u2[1]!)).toBe(true)
      expect(allowedColors.has(u2[2]!)).toBe(true)
      // Remaining channels inside the 12-ch footprint remain strictly 0 (no raw sweeping)
      expect([...u2.subarray(3, 12)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0])
      seenPatterns.add(u2[1]!)
      seenColors.add(u2[2]!)
    }

    expect(seenPatterns.size).toBeGreaterThan(1)
    expect(seenColors.size).toBeGreaterThan(1)
  })
})

describe('Art-Net 4, sACN E1.31, and FrameBatch binary codecs', () => {
  it('encodes exact 530-byte Art-Net 4 OpDmx (0x5000) packets', () => {
    const dmx = new Uint8Array(512)
    dmx[0] = 255
    dmx[121] = 128
    dmx[511] = 42

    const pkt = encodeArtDmx(0x0102, 77, dmx)
    expect(pkt.byteLength).toBe(ARTNET_PACKET_BYTES)
    expect(ARTNET_PACKET_BYTES).toBe(530)
    // "Art-Net\0"
    expect(new TextDecoder().decode(pkt.subarray(0, 8))).toBe('Art-Net\0')
    // OpCode 0x5000 little-endian
    expect(pkt[8]).toBe(0x00)
    expect(pkt[9]).toBe(0x50)
    // ProtVer 14 big-endian
    expect(pkt[10]).toBe(0x00)
    expect(pkt[11]).toBe(0x0e)
    // Sequence & Physical
    expect(pkt[12]).toBe(77)
    expect(pkt[13]).toBe(0)
    // Port-Address 0x0102 little-endian: SubUni=0x02, Net=0x01
    expect(pkt[14]).toBe(0x02)
    expect(pkt[15]).toBe(0x01)
    // DMX Length 512 big-endian
    expect(pkt[16]).toBe(0x02)
    expect(pkt[17]).toBe(0x00)
    // DMX slots
    expect(pkt[18]).toBe(255)
    expect(pkt[18 + 121]).toBe(128)
    expect(pkt[18 + 511]).toBe(42)

    expect(() => encodeArtDmx(-1, 1, dmx)).toThrow(RangeError)
    expect(() => encodeArtDmx(32768, 1, dmx)).toThrow(RangeError)
    expect(() => encodeArtDmx(0, 1, new Uint8Array(513))).toThrow(RangeError)
  })

  it('encodes exact 638-byte ANSI E1.31 sACN Data Packets with valid Root/Framing/DMP lengths', () => {
    const dmx = new Uint8Array(512)
    dmx[0] = 200
    dmx[507] = 99
    dmx[511] = 11
    const cid = new Uint8Array(16)
    for (let i = 0; i < 16; i++) cid[i] = i + 1

    const pkt = encodeSacn(2, 145, dmx, cid, 'XP Rave Bridge')
    const view = new DataView(pkt.buffer)
    expect(pkt.byteLength).toBe(SACN_PACKET_BYTES)
    expect(SACN_PACKET_BYTES).toBe(638)

    // Root Layer
    expect(view.getUint16(0, false)).toBe(0x0010)
    expect(view.getUint16(2, false)).toBe(0x0000)
    expect(new TextDecoder().decode(pkt.subarray(4, 16))).toBe('ASC-E1.17\0\0\0')
    expect(view.getUint16(16, false)).toBe(0x726e) // 0x7000 | 622
    expect(view.getUint32(18, false)).toBe(0x00000004)
    expect([...pkt.subarray(22, 38)]).toEqual([...cid])

    // Framing Layer
    expect(view.getUint16(38, false)).toBe(0x7258) // 0x7000 | 600
    expect(view.getUint32(40, false)).toBe(0x00000002)
    expect(new TextDecoder().decode(pkt.subarray(44, 58))).toBe('XP Rave Bridge')
    expect(pkt[107]).toBe(0) // guaranteed null terminator
    expect(pkt[108]).toBe(100) // priority
    expect(view.getUint16(109, false)).toBe(0) // sync
    expect(pkt[111]).toBe(145) // sequence
    expect(pkt[112]).toBe(0) // options
    expect(view.getUint16(113, false)).toBe(2) // universe 2

    // DMP Layer
    expect(view.getUint16(115, false)).toBe(0x720b) // 0x7000 | 523
    expect(pkt[117]).toBe(0x02) // VECTOR_DMP_SET_PROPERTY
    expect(pkt[118]).toBe(0xa1) // address & data type
    expect(view.getUint16(119, false)).toBe(0x0000)
    expect(view.getUint16(121, false)).toBe(0x0001)
    expect(view.getUint16(123, false)).toBe(513) // start code + 512 channels
    expect(pkt[125]).toBe(0x00) // DMX start code
    expect(pkt[126]).toBe(200)
    expect(pkt[126 + 507]).toBe(99)
    expect(pkt[126 + 511]).toBe(11)

    expect(() => encodeSacn(0, 1, dmx, cid)).toThrow(RangeError)
    expect(() => encodeSacn(64000, 1, dmx, cid)).toThrow(RangeError)
    expect(() => encodeSacn(1, 1, dmx, new Uint8Array(15))).toThrow(RangeError)
    expect(() => encodeSacn(1, 1, new Uint8Array(513), cid)).toThrow(RangeError)
  })

  it('round-trips encodeFrameBatch / decodeFrameBatch and enforces strict bounds against fuzz inputs', () => {
    const rendered = renderDmxUniverses(CHRISTIAAN_NYE_PATCH, makeInput({ controls: { laserArmed: true } }))
    const encoded = encodeFrameBatch(rendered)
    const decoded = decodeFrameBatch(encoded)

    expect([...decoded.keys()]).toEqual([1, 2])
    expect(decoded.get(1)).toEqual(rendered.get(1))
    expect(decoded.get(2)).toEqual(rendered.get(2))

    // Max 16 universes succeeds
    const maxMap = new Map<number, Uint8Array>()
    for (let u = 1; u <= MAX_BATCH_UNIVERSES; u++) {
      const buf = new Uint8Array(512)
      buf[0] = u
      maxMap.set(u, buf)
    }
    const maxBatch = encodeFrameBatch(maxMap)
    expect(maxBatch.byteLength).toBe(MAX_FRAME_BATCH_BYTES)
    expect(decodeFrameBatch(maxBatch).size).toBe(MAX_BATCH_UNIVERSES)

    // 17 universes rejected on encode
    maxMap.set(17, new Uint8Array(512))
    expect(() => encodeFrameBatch(maxMap)).toThrow(RangeError)

    // Fuzz & malformed byte rejections on decode
    expect(() => decodeFrameBatch(new Uint8Array(0))).toThrow(RangeError)
    expect(() => decodeFrameBatch(new Uint8Array(5))).toThrow(RangeError)
    expect(() => decodeFrameBatch(new Uint8Array(MAX_FRAME_BATCH_BYTES + 1))).toThrow(RangeError)

    // Bad magic
    const badMagic = encoded.slice()
    badMagic[0] = 0x00
    expect(() => decodeFrameBatch(badMagic)).toThrow(RangeError)

    // Bad version
    const badVersion = encoded.slice()
    badVersion[4] = 99
    expect(() => decodeFrameBatch(badVersion)).toThrow(RangeError)

    // Claim > 16 universes
    const tooMany = new Uint8Array([0x58, 0x44, 0x4d, 0x58, 1, 17])
    expect(() => decodeFrameBatch(tooMany)).toThrow(RangeError)

    // Payload length > 512
    const over512 = new Uint8Array([0x58, 0x44, 0x4d, 0x58, 1, 1, 0, 1, 0x02, 0x01])
    expect(() => decodeFrameBatch(over512)).toThrow(RangeError)

    // Duplicate universe
    const dup = new Uint8Array([0x58, 0x44, 0x4d, 0x58, 1, 2, 0, 1, 0, 0, 0, 1, 0, 0])
    expect(() => decodeFrameBatch(dup)).toThrow(RangeError)

    // Universe 0
    const univ0 = new Uint8Array([0x58, 0x44, 0x4d, 0x58, 1, 1, 0, 0, 0, 0])
    expect(() => decodeFrameBatch(univ0)).toThrow(RangeError)

    // Truncated payload
    expect(() => decodeFrameBatch(encoded.subarray(0, encoded.byteLength - 5))).toThrow(RangeError)

    // Trailing byte
    const trailing = new Uint8Array(encoded.byteLength + 1)
    trailing.set(encoded, 0)
    expect(() => decodeFrameBatch(trailing)).toThrow(RangeError)
  })
})
