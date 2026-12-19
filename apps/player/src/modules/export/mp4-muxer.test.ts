import { describe, expect, it } from 'vitest'
import {
  annexBToAvcc,
  buildAacAudioSpecificConfig,
  buildAvcCFromAnnexB,
  isAnnexB,
  muxMp4,
  type Mp4AudioSample,
  type Mp4VideoSample,
} from './_domain/mp4-muxer.ts'

type ParsedBox = {
  type: string
  offset: number
  size: number
  headerSize: number
  payload: Uint8Array
  children: ParsedBox[]
}

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl'])

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

/** Recursive ISO/IEC 14496-12 box parser used to verify structural and byte-offset compliance. */
function parseBoxes(bytes: Uint8Array, start = 0, end = bytes.byteLength): ParsedBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: ParsedBox[] = []
  let pos = start

  while (pos < end) {
    expect(pos + 8).toBeLessThanOrEqual(end)
    const rawSize = view.getUint32(pos, false)
    const type = readAscii(bytes, pos + 4, 4)
    let size = rawSize
    let headerSize = 8
    if (rawSize === 1) {
      size = Number(view.getBigUint64(pos + 8, false))
      headerSize = 16
    } else if (rawSize === 0) {
      size = end - pos
    }
    expect(size).toBeGreaterThanOrEqual(headerSize)
    expect(pos + size).toBeLessThanOrEqual(end)

    const payloadStart = pos + headerSize
    const payloadEnd = pos + size
    const payload = bytes.subarray(payloadStart, payloadEnd)

    let children: ParsedBox[] = []
    if (CONTAINER_BOXES.has(type)) {
      children = parseBoxes(bytes, payloadStart, payloadEnd)
    } else if (type === 'dref' || type === 'stsd') {
      // FullBox header (4 bytes) + entry_count (4 bytes) before child sample/reference boxes.
      children = parseBoxes(bytes, payloadStart + 8, payloadEnd)
    } else if (type === 'avc1') {
      // VisualSampleEntry fixed fields = 78 bytes before child boxes (`avcC`).
      children = parseBoxes(bytes, payloadStart + 78, payloadEnd)
    } else if (type === 'mp4a') {
      // AudioSampleEntry fixed fields = 28 bytes before child boxes (`esds`).
      children = parseBoxes(bytes, payloadStart + 28, payloadEnd)
    }

    out.push({ type, offset: pos, size, headerSize, payload, children })
    pos += size
  }
  expect(pos).toBe(end)
  return out
}

function child(parent: ParsedBox, type: string): ParsedBox {
  const found = parent.children.find((b) => b.type === type)
  expect(found, `Expected child box "${type}" inside "${parent.type}"`).toBeDefined()
  return found!
}

function makeAvccSample(naluBody: readonly number[]): Uint8Array {
  const out = new Uint8Array(4 + naluBody.length)
  new DataView(out.buffer).setUint32(0, naluBody.length, false)
  out.set(naluBody, 4)
  return out
}

// Valid minimal H.264 High Profile L4.0 SPS/PPS avcC record.
const SAMPLE_SPS = new Uint8Array([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10])
const SAMPLE_PPS = new Uint8Array([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0])
const SAMPLE_AVCC = new Uint8Array([
  0x01, // configurationVersion
  0x64, // High profile
  0x00, // profile_compatibility
  0x28, // Level 4.0
  0xff, // lengthSizeMinusOne = 3
  0xe1, // 1 SPS
  0x00,
  SAMPLE_SPS.length,
  ...SAMPLE_SPS,
  0x01, // 1 PPS
  0x00,
  SAMPLE_PPS.length,
  ...SAMPLE_PPS,
])

describe('muxMp4', () => {
  it('writes spec-compliant ftyp, moov (vide + soun), and mdat with byte-exact stco + stsz payload recovery', () => {
    const videoPayloads = [
      makeAvccSample([0x65, 0x88, 0x84, 0x01, 0xaa, 0xbb]),
      makeAvccSample([0x41, 0x9a, 0x02, 0xcc]),
      makeAvccSample([0x41, 0x9a, 0x03, 0xdd, 0xee]),
      makeAvccSample([0x65, 0x88, 0x84, 0x04, 0xff]),
    ]
    const videoSamples: Mp4VideoSample[] = videoPayloads.map((data, i) => ({
      data,
      timestampUs: Math.round((i * 1_000_000) / 30),
      durationUs: Math.round(1_000_000 / 30),
      isKey: i === 0 || i === 3,
    }))

    const audioPayloads = [
      new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]),
      new Uint8Array([0x21, 0x11, 0x05, 0x70, 0x9d, 0x2d, 0x01]),
      new Uint8Array([0x21, 0x12, 0x06, 0x80, 0xae]),
    ]
    const audioSamples: Mp4AudioSample[] = audioPayloads.map((data, i) => ({
      data,
      timestampUs: Math.round((i * 1024 * 1_000_000) / 48_000),
      durationUs: Math.round((1024 * 1_000_000) / 48_000),
    }))
    const customAsc = new Uint8Array([0x11, 0x90])

    const mp4 = muxMp4({
      video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: videoSamples },
      audio: { sampleRate: 48_000, channels: 2, description: customAsc, samples: audioSamples },
    })

    const topBoxes = parseBoxes(mp4)
    expect(topBoxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat'])

    // Verify `ftyp`
    const ftyp = topBoxes[0]!
    const ftypView = new DataView(ftyp.payload.buffer, ftyp.payload.byteOffset, ftyp.payload.byteLength)
    expect(readAscii(ftyp.payload, 0, 4)).toBe('isom')
    expect(ftypView.getUint32(4, false)).toBe(512)
    expect([
      readAscii(ftyp.payload, 8, 4),
      readAscii(ftyp.payload, 12, 4),
      readAscii(ftyp.payload, 16, 4),
      readAscii(ftyp.payload, 20, 4),
    ]).toEqual(['isom', 'iso2', 'avc1', 'mp41'])

    // Verify `moov` -> `mvhd` + 2 `trak`s
    const moov = topBoxes[1]!
    const mdat = topBoxes[2]!
    const mvhd = child(moov, 'mvhd')
    const mvhdView = new DataView(mvhd.payload.buffer, mvhd.payload.byteOffset, mvhd.payload.byteLength)
    expect(mvhdView.getUint32(12, false)).toBe(90_000) // movie timescale
    expect(mvhdView.getUint32(16, false)).toBe(12_000) // 4 frames @ 30fps = 4 * 3000 = 12000 ticks
    expect(mvhdView.getUint32(96, false)).toBe(3) // next_track_ID

    const traks = moov.children.filter((b) => b.type === 'trak')
    expect(traks).toHaveLength(2)

    // Verify Video `trak`
    const videoTrak = traks[0]!
    const vTkhd = child(videoTrak, 'tkhd')
    const vTkhdView = new DataView(vTkhd.payload.buffer, vTkhd.payload.byteOffset, vTkhd.payload.byteLength)
    expect(vTkhdView.getUint32(0, false)).toBe(0x00000003) // version 0, flags 3
    expect(vTkhdView.getUint32(12, false)).toBe(1) // track_ID = 1
    expect(vTkhdView.getUint32(76, false) >>> 16).toBe(1280)
    expect(vTkhdView.getUint32(80, false) >>> 16).toBe(720)

    const vMdia = child(videoTrak, 'mdia')
    const vMdhd = child(vMdia, 'mdhd')
    const vMdhdView = new DataView(vMdhd.payload.buffer, vMdhd.payload.byteOffset, vMdhd.payload.byteLength)
    expect(vMdhdView.getUint32(12, false)).toBe(90_000)
    expect(vMdhdView.getUint32(16, false)).toBe(12_000)

    const vHdlr = child(vMdia, 'hdlr')
    expect(readAscii(vHdlr.payload, 8, 4)).toBe('vide')

    const vMinf = child(vMdia, 'minf')
    expect(child(vMinf, 'vmhd').payload[3]).toBe(1)
    const vDinf = child(vMinf, 'dinf')
    const vUrl = child(child(vDinf, 'dref'), 'url ')
    expect(vUrl.payload[3]).toBe(1) // self-contained flag

    const vStbl = child(vMinf, 'stbl')
    const avc1 = child(child(vStbl, 'stsd'), 'avc1')
    const avc1View = new DataView(avc1.payload.buffer, avc1.payload.byteOffset, avc1.payload.byteLength)
    expect(avc1View.getUint16(24, false)).toBe(1280)
    expect(avc1View.getUint16(26, false)).toBe(720)
    expect(child(avc1, 'avcC').payload).toEqual(SAMPLE_AVCC)

    // `stts`: 1 run of 4 samples × 3000 ticks
    const vStts = child(vStbl, 'stts')
    const vSttsView = new DataView(vStts.payload.buffer, vStts.payload.byteOffset, vStts.payload.byteLength)
    expect(vSttsView.getUint32(4, false)).toBe(1)
    expect(vSttsView.getUint32(8, false)).toBe(4)
    expect(vSttsView.getUint32(12, false)).toBe(3000)

    // `stss`: 1-based sync sample indices [1, 4]
    const vStss = child(vStbl, 'stss')
    const vStssView = new DataView(vStss.payload.buffer, vStss.payload.byteOffset, vStss.payload.byteLength)
    expect(vStssView.getUint32(4, false)).toBe(2)
    expect(vStssView.getUint32(8, false)).toBe(1)
    expect(vStssView.getUint32(12, false)).toBe(4)

    // Byte-exact video payload recovery via `stco` + `stsz`
    const vStsz = child(vStbl, 'stsz')
    const vStszView = new DataView(vStsz.payload.buffer, vStsz.payload.byteOffset, vStsz.payload.byteLength)
    const vStco = child(vStbl, 'stco')
    const vStcoView = new DataView(vStco.payload.buffer, vStco.payload.byteOffset, vStco.payload.byteLength)
    expect(vStszView.getUint32(8, false)).toBe(videoPayloads.length)
    expect(vStcoView.getUint32(4, false)).toBe(videoPayloads.length)

    for (let i = 0; i < videoPayloads.length; i += 1) {
      const sampleOffset = vStcoView.getUint32(8 + i * 4, false)
      const sampleSize = vStszView.getUint32(12 + i * 4, false)
      expect(sampleOffset).toBeGreaterThanOrEqual(mdat.offset + mdat.headerSize)
      expect(sampleOffset + sampleSize).toBeLessThanOrEqual(mdat.offset + mdat.size)
      expect(mp4.subarray(sampleOffset, sampleOffset + sampleSize)).toEqual(videoPayloads[i])
    }

    // Verify Audio `trak`
    const audioTrak = traks[1]!
    const aMdia = child(audioTrak, 'mdia')
    const aMdhd = child(aMdia, 'mdhd')
    const aMdhdView = new DataView(aMdhd.payload.buffer, aMdhd.payload.byteOffset, aMdhd.payload.byteLength)
    expect(aMdhdView.getUint32(12, false)).toBe(48_000)
    expect(aMdhdView.getUint32(16, false)).toBe(3 * 1024)
    expect(readAscii(child(aMdia, 'hdlr').payload, 8, 4)).toBe('soun')

    const aMinf = child(aMdia, 'minf')
    expect(child(aMinf, 'smhd').payload.byteLength).toBe(8)
    const aStbl = child(aMinf, 'stbl')
    const mp4a = child(child(aStbl, 'stsd'), 'mp4a')
    const mp4aView = new DataView(mp4a.payload.buffer, mp4a.payload.byteOffset, mp4a.payload.byteLength)
    expect(mp4aView.getUint16(16, false)).toBe(2) // stereo
    expect(mp4aView.getUint16(18, false)).toBe(16) // sample size
    expect(mp4aView.getUint32(24, false) >>> 16).toBe(48_000)

    const esds = child(mp4a, 'esds')
    // FullBox version/flags (4 bytes) + ES_Descriptor (tag 0x03) containing tags 0x04, 0x05 + ASC, 0x06
    expect(esds.payload[4]).toBe(0x03)
    const dsiIndex = esds.payload.indexOf(0x05, 8)
    expect(dsiIndex).toBeGreaterThan(8)
    expect(esds.payload[dsiIndex + 1]).toBe(2)
    expect(esds.payload.subarray(dsiIndex + 2, dsiIndex + 4)).toEqual(customAsc)

    // Byte-exact audio payload recovery via `stco` + `stsz`
    const aStsz = child(aStbl, 'stsz')
    const aStszView = new DataView(aStsz.payload.buffer, aStsz.payload.byteOffset, aStsz.payload.byteLength)
    const aStco = child(aStbl, 'stco')
    const aStcoView = new DataView(aStco.payload.buffer, aStco.payload.byteOffset, aStco.payload.byteLength)
    for (let i = 0; i < audioPayloads.length; i += 1) {
      const sampleOffset = aStcoView.getUint32(8 + i * 4, false)
      const sampleSize = aStszView.getUint32(12 + i * 4, false)
      expect(mp4.subarray(sampleOffset, sampleOffset + sampleSize)).toEqual(audioPayloads[i])
    }

    // Determinism check: identical inputs produce byte-identical MP4s.
    const mp4Repeat = muxMp4({
      video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: videoSamples },
      audio: { sampleRate: 48_000, channels: 2, description: customAsc, samples: audioSamples },
    })
    expect(mp4Repeat).toEqual(mp4)
  })

  it('supports video-only mode without an audio track and synthesizes AAC ASC when omitted', () => {
    const sample = makeAvccSample([0x65, 0x01, 0x02, 0x03])
    const videoOnly = muxMp4({
      video: {
        width: 1080,
        height: 1080,
        fps: 60,
        description: SAMPLE_AVCC,
        samples: [{ data: sample, timestampUs: 0, isKey: true }],
      },
    })

    const boxes = parseBoxes(videoOnly)
    const moov = boxes[1]!
    expect(moov.children.filter((b) => b.type === 'trak')).toHaveLength(1)
    const mvhd = child(moov, 'mvhd')
    expect(new DataView(mvhd.payload.buffer, mvhd.payload.byteOffset).getUint32(96, false)).toBe(2)

    // Verify synthesized AudioSpecificConfig for 48 kHz, 44.1 kHz, and non-table rates.
    expect(buildAacAudioSpecificConfig(48_000, 2)).toEqual(new Uint8Array([0x11, 0x90]))
    expect(buildAacAudioSpecificConfig(44_100, 2)).toEqual(new Uint8Array([0x12, 0x10]))
    expect(buildAacAudioSpecificConfig(20_000, 2).byteLength).toBe(5)

    // Muxing audio without `description` embeds synthesized ASC inside `esds`.
    const withSynthAsc = muxMp4({
      video: {
        width: 720,
        height: 1280,
        fps: 24,
        description: SAMPLE_AVCC,
        samples: [{ data: sample, timestampUs: 0, isKey: true }],
      },
      audio: {
        sampleRate: 44_100,
        channels: 2,
        samples: [{ data: new Uint8Array([0xaa, 0xbb, 0xcc]), timestampUs: 0 }],
      },
    })
    const audioTrak = parseBoxes(withSynthAsc)[1]!.children.filter((b) => b.type === 'trak')[1]!
    const esds = child(child(child(child(child(audioTrak, 'mdia'), 'minf'), 'stbl'), 'stsd'), 'mp4a')
    const esdsBox = child(esds, 'esds')
    const idx = esdsBox.payload.indexOf(0x05, 8)
    expect(esdsBox.payload.subarray(idx + 2, idx + 4)).toEqual(new Uint8Array([0x12, 0x10]))
  })

  it('converts Annex-B H.264 NAL units and extracts avcC when description is Annex-B or omitted', () => {
    const idrBody = new Uint8Array([0x65, 0x88, 0x11, 0x22, 0x33])
    const annexBKeyframe = new Uint8Array([
      0x00,
      0x00,
      0x00,
      0x01,
      ...SAMPLE_SPS,
      0x00,
      0x00,
      0x01,
      ...SAMPLE_PPS,
      0x00,
      0x00,
      0x00,
      0x01,
      ...idrBody,
    ])
    const nonIdrBody = new Uint8Array([0x41, 0x9a, 0x44, 0x55])
    const annexBDelta = new Uint8Array([0x00, 0x00, 0x01, ...nonIdrBody])

    expect(isAnnexB(annexBKeyframe)).toBe(true)
    expect(isAnnexB(makeAvccSample([0x65, 0x88, 0x11]))).toBe(false)
    expect(buildAvcCFromAnnexB(annexBKeyframe)).toEqual(SAMPLE_AVCC)

    const expectedKeyAvcc = annexBToAvcc(annexBKeyframe)
    const expectedDeltaAvcc = annexBToAvcc(annexBDelta)

    const mp4 = muxMp4({
      video: {
        width: 1280,
        height: 720,
        fps: 30,
        samples: [
          { data: annexBKeyframe, timestampUs: 0, isKey: true },
          { data: annexBDelta, timestampUs: 33_333, isKey: false },
        ],
      },
    })

    const vStbl = child(child(child(parseBoxes(mp4)[1]!.children[1]!, 'mdia'), 'minf'), 'stbl')
    const avcC = child(child(child(vStbl, 'stsd'), 'avc1'), 'avcC')
    expect(avcC.payload).toEqual(SAMPLE_AVCC)

    const stsz = child(vStbl, 'stsz')
    const stco = child(vStbl, 'stco')
    const stszView = new DataView(stsz.payload.buffer, stsz.payload.byteOffset)
    const stcoView = new DataView(stco.payload.buffer, stco.payload.byteOffset)

    const off0 = stcoView.getUint32(8, false)
    const len0 = stszView.getUint32(12, false)
    expect(mp4.subarray(off0, off0 + len0)).toEqual(expectedKeyAvcc)

    const off1 = stcoView.getUint32(12, false)
    const len1 = stszView.getUint32(16, false)
    expect(mp4.subarray(off1, off1 + len1)).toEqual(expectedDeltaAvcc)
  })

  it('supports 64-bit co64 chunk offsets with exact payload recovery', () => {
    const frame0 = makeAvccSample([0x65, 0xaa, 0xbb, 0xcc])
    const frame1 = makeAvccSample([0x41, 0xdd, 0xee])
    const mp4 = muxMp4({
      forceCo64: true,
      video: {
        width: 1280,
        height: 720,
        fps: 30,
        description: SAMPLE_AVCC,
        samples: [
          { data: frame0, timestampUs: 0, isKey: true },
          { data: frame1, timestampUs: 33_333, isKey: false },
        ],
      },
    })

    const vStbl = child(child(child(parseBoxes(mp4)[1]!.children[1]!, 'mdia'), 'minf'), 'stbl')
    expect(vStbl.children.some((b) => b.type === 'stco')).toBe(false)
    const co64 = child(vStbl, 'co64')
    const co64View = new DataView(co64.payload.buffer, co64.payload.byteOffset)
    expect(co64View.getUint32(4, false)).toBe(2)

    const off0 = Number(co64View.getBigUint64(8, false))
    const off1 = Number(co64View.getBigUint64(16, false))
    expect(mp4.subarray(off0, off0 + frame0.byteLength)).toEqual(frame0)
    expect(mp4.subarray(off1, off1 + frame1.byteLength)).toEqual(frame1)
  })

  it('rejects malformed inputs cleanly', () => {
    const validSample: Mp4VideoSample = { data: makeAvccSample([0x65, 0x01, 0x02]), timestampUs: 0, isKey: true }

    // 0 video samples
    expect(() =>
      muxMp4({ video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [] } }),
    ).toThrow(RangeError)

    // Invalid dimensions
    expect(() =>
      muxMp4({ video: { width: 0, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [validSample] } }),
    ).toThrow(RangeError)
    expect(() =>
      muxMp4({ video: { width: 1280, height: -1, fps: 30, description: SAMPLE_AVCC, samples: [validSample] } }),
    ).toThrow(RangeError)
    expect(() =>
      muxMp4({ video: { width: 1280.5, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [validSample] } }),
    ).toThrow(RangeError)

    // Non-positive fps
    expect(() =>
      muxMp4({ video: { width: 1280, height: 720, fps: 0, description: SAMPLE_AVCC, samples: [validSample] } }),
    ).toThrow(RangeError)
    expect(() =>
      muxMp4({ video: { width: 1280, height: 720, fps: -30, description: SAMPLE_AVCC, samples: [validSample] } }),
    ).toThrow(RangeError)

    // Missing avcC with AVCC sample (no Annex-B SPS/PPS)
    expect(() => muxMp4({ video: { width: 1280, height: 720, fps: 30, samples: [validSample] } })).toThrow(/avcC/i)

    // Malformed avcC
    expect(() =>
      muxMp4({
        video: {
          width: 1280,
          height: 720,
          fps: 30,
          description: new Uint8Array([0x02, 0x64]),
          samples: [validSample],
        },
      }),
    ).toThrow(/avcC/i)

    // Invalid audio sampleRate / channels / empty samples
    expect(() =>
      muxMp4({
        video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [validSample] },
        audio: { sampleRate: 0, channels: 2, samples: [{ data: new Uint8Array([1]), timestampUs: 0 }] },
      }),
    ).toThrow(RangeError)
    expect(() =>
      muxMp4({
        video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [validSample] },
        audio: { sampleRate: 48_000, channels: 0, samples: [{ data: new Uint8Array([1]), timestampUs: 0 }] },
      }),
    ).toThrow(RangeError)
    expect(() =>
      muxMp4({
        video: { width: 1280, height: 720, fps: 30, description: SAMPLE_AVCC, samples: [validSample] },
        audio: { sampleRate: 48_000, channels: 2, samples: [] },
      }),
    ).toThrow(RangeError)
  })
})
