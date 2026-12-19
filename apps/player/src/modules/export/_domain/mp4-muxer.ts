/**
 * Pure, zero-dependency ISO/IEC 14496-12 (ISO BMFF) MP4 muxer for H.264 (`avc1`/`avcC`)
 * and optional AAC-LC (`mp4a`/`esds`) tracks emitted by WebCodecs `VideoEncoder` / `AudioEncoder`.
 *
 * Writes fast-start (`ftyp` -> `moov` -> `mdat`) MP4s with exact 2-pass offset calculation,
 * automatic `co64` fallback above 4 GiB, and deterministic zero timestamps for byte-identical output.
 */

const MOVIE_TIMESCALE = 90_000
const VIDEO_TIMESCALE = 90_000
const AAC_FRAME_SAMPLES = 1024
const MAX_UINT32 = 0xffffffff

const AAC_SAMPLE_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350,
] as const

const UNITY_MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000] as const

export type Mp4VideoSample = {
  /** Encoded H.264 access unit bytes (AVCC 4-byte length-prefixed NALUs or Annex-B start-code NALUs). */
  readonly data: Uint8Array
  /** Presentation timestamp in microseconds. */
  readonly timestampUs: number
  /** Sample duration in microseconds (optional; inferred from next sample or `1e6 / fps`). */
  readonly durationUs?: number
  /** True for sync / IDR keyframes. */
  readonly isKey: boolean
}

export type Mp4AudioSample = {
  /** Encoded raw AAC-LC frame bytes. */
  readonly data: Uint8Array
  /** Presentation timestamp in microseconds. */
  readonly timestampUs: number
  /** Sample duration in microseconds (optional; defaults to `1024 / sampleRate * 1e6`). */
  readonly durationUs?: number
}

export type Mp4VideoTrackInput = {
  readonly width: number
  readonly height: number
  readonly fps: number
  /** AVCC `avcC` decoder configuration record bytes, or Annex-B SPS/PPS bytes. */
  readonly description?: Uint8Array
  readonly samples: readonly Mp4VideoSample[]
}

export type Mp4AudioTrackInput = {
  readonly sampleRate: number
  readonly channels: number
  /** Raw `AudioSpecificConfig` bytes (optional; synthesized for AAC-LC when omitted). */
  readonly description?: Uint8Array
  readonly samples: readonly Mp4AudioSample[]
}

export type Mp4MuxInput = {
  readonly video: Mp4VideoTrackInput
  readonly audio?: Mp4AudioTrackInput
  /** Forces 64-bit `co64` chunk offsets (primarily for deterministic unit testing). */
  readonly forceCo64?: boolean
}

// ------------------------------------------------------------------ binary helpers

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0
  for (const part of parts) total += part.byteLength
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function ascii4(tag: string): Uint8Array {
  if (tag.length !== 4) throw new Error(`ISO BMFF FourCC must be 4 characters, got "${tag}".`)
  return new Uint8Array([tag.charCodeAt(0), tag.charCodeAt(1), tag.charCodeAt(2), tag.charCodeAt(3)])
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let payloadSize = 0
  for (const part of payloads) payloadSize += part.byteLength
  const size = 8 + payloadSize
  const out = new Uint8Array(new ArrayBuffer(size))
  const view = new DataView(out.buffer)
  view.setUint32(0, size, false)
  out.set(ascii4(type), 4)
  let offset = 8
  for (const part of payloads) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(4)
  header[0] = version & 0xff
  header[1] = (flags >>> 16) & 0xff
  header[2] = (flags >>> 8) & 0xff
  header[3] = flags & 0xff
  return box(type, header, ...payloads)
}

function encodeDescriptorLength(length: number): Uint8Array {
  const bytes: number[] = []
  let remaining = length
  do {
    bytes.unshift(remaining & 0x7f)
    remaining >>>= 7
  } while (remaining > 0)
  for (let i = 0; i < bytes.length - 1; i += 1) {
    bytes[i] = bytes[i]! | 0x80
  }
  return new Uint8Array(bytes)
}

// ------------------------------------------------------------------ H.264 Annex-B / AVCC helpers

function isValidAvcc(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false
  let offset = 0
  let count = 0
  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) return false
    const len =
      ((bytes[offset]! << 24) >>> 0) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    if (len === 0 || offset + 4 + len > bytes.byteLength) return false
    offset += 4 + len
    count += 1
  }
  return count > 0 && offset === bytes.byteLength
}

function startsWithAnnexBStartCode(bytes: Uint8Array): boolean {
  return (
    (bytes.byteLength >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 1) ||
    (bytes.byteLength >= 3 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1)
  )
}

/** Returns true when `bytes` uses H.264 Annex-B start codes (`00 00 01` / `00 00 00 01`) rather than AVCC lengths. */
export function isAnnexB(bytes: Uint8Array): boolean {
  return startsWithAnnexBStartCode(bytes) && !isValidAvcc(bytes)
}

/** Splits an Annex-B H.264 byte stream into individual raw NAL units (without start codes). */
export function splitAnnexBNalus(bytes: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = []
  const n = bytes.byteLength
  let i = 0

  const startCodeLen = (pos: number): number => {
    if (pos + 3 < n && bytes[pos] === 0 && bytes[pos + 1] === 0 && bytes[pos + 2] === 0 && bytes[pos + 3] === 1) {
      return 4
    }
    if (pos + 2 < n && bytes[pos] === 0 && bytes[pos + 1] === 0 && bytes[pos + 2] === 1) {
      return 3
    }
    return 0
  }

  while (i < n) {
    const sc = startCodeLen(i)
    if (sc === 0) {
      i += 1
      continue
    }
    const naluStart = i + sc
    let next = naluStart
    while (next < n && startCodeLen(next) === 0) next += 1
    if (next > naluStart) {
      nalus.push(bytes.subarray(naluStart, next))
    }
    i = next
  }
  return nalus
}

/** Converts an Annex-B H.264 access unit into AVCC 4-byte big-endian length-prefixed NAL units. */
export function annexBToAvcc(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const nalus = splitAnnexBNalus(bytes)
  if (nalus.length === 0) {
    throw new Error('Annex-B H.264 buffer contains no NAL units.')
  }
  let total = 0
  for (const nalu of nalus) total += 4 + nalu.byteLength
  const out = new Uint8Array(new ArrayBuffer(total))
  const view = new DataView(out.buffer)
  let offset = 0
  for (const nalu of nalus) {
    view.setUint32(offset, nalu.byteLength, false)
    out.set(nalu, offset + 4)
    offset += 4 + nalu.byteLength
  }
  return out
}

/** Extracts SPS/PPS NAL units from Annex-B bytes and builds an ISO 14496-15 `avcC` configuration record. */
export function buildAvcCFromAnnexB(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const nalus = splitAnnexBNalus(bytes)
  const spsList: Uint8Array[] = []
  const ppsList: Uint8Array[] = []
  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue
    const type = nalu[0]! & 0x1f
    if (type === 7 && nalu.byteLength >= 4) spsList.push(nalu)
    else if (type === 8 && nalu.byteLength >= 1) ppsList.push(nalu)
  }
  if (spsList.length === 0 || ppsList.length === 0) return null

  const primarySps = spsList[0]!
  const spsCount = Math.min(31, spsList.length)
  const ppsCount = Math.min(255, ppsList.length)
  let size = 6 + 1
  for (let i = 0; i < spsCount; i += 1) size += 2 + spsList[i]!.byteLength
  for (let i = 0; i < ppsCount; i += 1) size += 2 + ppsList[i]!.byteLength

  const out = new Uint8Array(new ArrayBuffer(size))
  const view = new DataView(out.buffer)
  out[0] = 1 // configurationVersion
  out[1] = primarySps[1]! // AVCProfileIndication
  out[2] = primarySps[2]! // profile_compatibility
  out[3] = primarySps[3]! // AVCLevelIndication
  out[4] = 0xff // 6 reserved 1-bits + lengthSizeMinusOne = 3 (4-byte lengths)
  out[5] = 0xe0 | spsCount // 3 reserved 1-bits + numOfSequenceParameterSets
  let offset = 6
  for (let i = 0; i < spsCount; i += 1) {
    const sps = spsList[i]!
    view.setUint16(offset, sps.byteLength, false)
    out.set(sps, offset + 2)
    offset += 2 + sps.byteLength
  }
  out[offset] = ppsCount
  offset += 1
  for (let i = 0; i < ppsCount; i += 1) {
    const pps = ppsList[i]!
    view.setUint16(offset, pps.byteLength, false)
    out.set(pps, offset + 2)
    offset += 2 + pps.byteLength
  }
  return out
}

/** Synthesizes an ISO 14496-3 `AudioSpecificConfig` for AAC-LC (`audioObjectType = 2`). */
export function buildAacAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array<ArrayBuffer> {
  const objectType = 2 // AAC-LC
  const freqIndex = AAC_SAMPLE_RATES.indexOf(sampleRate as (typeof AAC_SAMPLE_RATES)[number])
  const chConfig = channels & 0x0f

  if (freqIndex >= 0) {
    const out = new Uint8Array(new ArrayBuffer(2))
    out[0] = (objectType << 3) | (freqIndex >>> 1)
    out[1] = ((freqIndex & 1) << 7) | (chConfig << 3)
    return out
  }

  // Explicit 24-bit samplingFrequency (freqIndex = 0x0f): 5 + 4 + 24 + 4 + 3 = 40 bits (5 bytes)
  const out = new Uint8Array(new ArrayBuffer(5))
  out[0] = (objectType << 3) | 0x07
  out[1] = 0x80 | ((sampleRate >>> 17) & 0x7f)
  out[2] = (sampleRate >>> 9) & 0xff
  out[3] = (sampleRate >>> 1) & 0xff
  out[4] = ((sampleRate & 1) << 7) | (chConfig << 3)
  return out
}

// ------------------------------------------------------------------ ISO BMFF box builders

function buildFtyp(): Uint8Array<ArrayBuffer> {
  const minor = new Uint8Array(4)
  new DataView(minor.buffer).setUint32(0, 512, false)
  return box('ftyp', ascii4('isom'), minor, ascii4('isom'), ascii4('iso2'), ascii4('avc1'), ascii4('mp41'))
}

function buildMvhd(duration: number, nextTrackId: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(96)
  const view = new DataView(body.buffer)
  view.setUint32(0, 0, false) // creation_time
  view.setUint32(4, 0, false) // modification_time
  view.setUint32(8, MOVIE_TIMESCALE, false) // timescale
  view.setUint32(12, Math.min(MAX_UINT32, Math.max(0, Math.round(duration))), false) // duration
  view.setInt32(16, 0x00010000, false) // rate = 1.0
  view.setInt16(20, 0x0100, false) // volume = 1.0
  // 22..31 reserved (10 bytes of 0)
  for (let i = 0; i < UNITY_MATRIX.length; i += 1) {
    view.setUint32(32 + i * 4, UNITY_MATRIX[i]!, false)
  }
  // 68..91 pre_defined (24 bytes of 0)
  view.setUint32(92, nextTrackId, false)
  return fullBox('mvhd', 0, 0, body)
}

function buildTkhd(
  trackId: number,
  durationInMovieTimescale: number,
  options: { width: number; height: number; isAudio: boolean },
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(80)
  const view = new DataView(body.buffer)
  view.setUint32(0, 0, false) // creation_time
  view.setUint32(4, 0, false) // modification_time
  view.setUint32(8, trackId, false)
  view.setUint32(12, 0, false) // reserved
  view.setUint32(16, Math.min(MAX_UINT32, Math.max(0, Math.round(durationInMovieTimescale))), false)
  // 20..27 reserved (8 bytes)
  view.setInt16(28, 0, false) // layer
  view.setInt16(30, options.isAudio ? 1 : 0, false) // alternate_group
  view.setInt16(32, options.isAudio ? 0x0100 : 0, false) // volume
  view.setUint16(34, 0, false) // reserved
  for (let i = 0; i < UNITY_MATRIX.length; i += 1) {
    view.setUint32(36 + i * 4, UNITY_MATRIX[i]!, false)
  }
  view.setUint32(72, options.isAudio ? 0 : (options.width << 16) >>> 0, false)
  view.setUint32(76, options.isAudio ? 0 : (options.height << 16) >>> 0, false)
  // flags = 0x000003 (track_enabled | track_in_movie)
  return fullBox('tkhd', 0, 0x000003, body)
}

function buildMdhd(timescale: number, duration: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(20)
  const view = new DataView(body.buffer)
  view.setUint32(0, 0, false) // creation_time
  view.setUint32(4, 0, false) // modification_time
  view.setUint32(8, timescale, false)
  view.setUint32(12, Math.min(MAX_UINT32, Math.max(0, Math.round(duration))), false)
  view.setUint16(16, 0x55c4, false) // language = 'und'
  view.setUint16(18, 0, false) // pre_defined
  return fullBox('mdhd', 0, 0, body)
}

function buildHdlr(handlerType: 'vide' | 'soun', name: string): Uint8Array<ArrayBuffer> {
  const nameBytes = new Uint8Array(name.length + 1)
  for (let i = 0; i < name.length; i += 1) nameBytes[i] = name.charCodeAt(i)
  nameBytes[name.length] = 0
  const body = new Uint8Array(20 + nameBytes.byteLength)
  body.set(ascii4(handlerType), 4)
  body.set(nameBytes, 20)
  return fullBox('hdlr', 0, 0, body)
}

function buildVmhd(): Uint8Array<ArrayBuffer> {
  return fullBox('vmhd', 0, 1, new Uint8Array(8))
}

function buildSmhd(): Uint8Array<ArrayBuffer> {
  return fullBox('smhd', 0, 0, new Uint8Array(4))
}

function buildDinf(): Uint8Array<ArrayBuffer> {
  const url = fullBox('url ', 0, 1) // self-contained data reference
  const entryCount = new Uint8Array(4)
  new DataView(entryCount.buffer).setUint32(0, 1, false)
  const dref = fullBox('dref', 0, 0, entryCount, url)
  return box('dinf', dref)
}

function buildVideoStsd(width: number, height: number, avcC: Uint8Array): Uint8Array<ArrayBuffer> {
  const entryBody = new Uint8Array(78)
  const view = new DataView(entryBody.buffer)
  view.setUint16(6, 1, false) // data_reference_index
  view.setUint16(24, width, false)
  view.setUint16(26, height, false)
  view.setUint32(28, 0x00480000, false) // horizresolution = 72 dpi
  view.setUint32(32, 0x00480000, false) // vertresolution = 72 dpi
  view.setUint16(40, 1, false) // frame_count
  // 42..73 compressorname (32 bytes of 0)
  view.setUint16(74, 0x0018, false) // depth = 24
  view.setInt16(76, -1, false) // pre_defined = -1

  const avc1 = box('avc1', entryBody, box('avcC', avcC))
  const count = new Uint8Array(4)
  new DataView(count.buffer).setUint32(0, 1, false)
  return fullBox('stsd', 0, 0, count, avc1)
}

function buildEsds(audioSpecificConfig: Uint8Array, maxBitrate: number, avgBitrate: number): Uint8Array<ArrayBuffer> {
  const dsiLen = encodeDescriptorLength(audioSpecificConfig.byteLength)
  const dsi = concatBytes([new Uint8Array([0x05]), dsiLen, audioSpecificConfig])

  const dcdHeader = new Uint8Array(13)
  const dcdView = new DataView(dcdHeader.buffer)
  dcdHeader[0] = 0x40 // objectTypeIndication: Audio ISO/IEC 14496-3 (AAC)
  dcdHeader[1] = 0x15 // streamType = 5 (Audio) << 2 | upStream = 0 | reserved = 1
  // bufferSizeDB = 0 (bytes 2..4)
  dcdView.setUint32(5, Math.min(MAX_UINT32, Math.max(1, Math.round(maxBitrate))), false)
  dcdView.setUint32(9, Math.min(MAX_UINT32, Math.max(1, Math.round(avgBitrate))), false)
  const dcdPayload = concatBytes([dcdHeader, dsi])
  const dcd = concatBytes([new Uint8Array([0x04]), encodeDescriptorLength(dcdPayload.byteLength), dcdPayload])

  const sl = new Uint8Array([0x06, 0x01, 0x02])
  const esHeader = new Uint8Array([0x00, 0x02, 0x00]) // ES_ID = 2, flags = 0
  const esPayload = concatBytes([esHeader, dcd, sl])
  const esDescriptor = concatBytes([new Uint8Array([0x03]), encodeDescriptorLength(esPayload.byteLength), esPayload])

  return fullBox('esds', 0, 0, esDescriptor)
}

function buildAudioStsd(
  sampleRate: number,
  channels: number,
  audioSpecificConfig: Uint8Array,
  maxBitrate: number,
  avgBitrate: number,
): Uint8Array<ArrayBuffer> {
  const entryBody = new Uint8Array(28)
  const view = new DataView(entryBody.buffer)
  view.setUint16(6, 1, false) // data_reference_index
  view.setUint16(16, channels, false)
  view.setUint16(18, 16, false) // samplesize = 16
  view.setUint32(24, ((sampleRate & 0xffff) << 16) >>> 0, false) // 16.16 fixed-point sample rate

  const mp4a = box('mp4a', entryBody, buildEsds(audioSpecificConfig, maxBitrate, avgBitrate))
  const count = new Uint8Array(4)
  new DataView(count.buffer).setUint32(0, 1, false)
  return fullBox('stsd', 0, 0, count, mp4a)
}

function buildStts(deltas: readonly number[]): Uint8Array<ArrayBuffer> {
  const runs: { count: number; delta: number }[] = []
  for (const delta of deltas) {
    const prev = runs[runs.length - 1]
    if (prev && prev.delta === delta) prev.count += 1
    else runs.push({ count: 1, delta })
  }
  const body = new Uint8Array(4 + runs.length * 8)
  const view = new DataView(body.buffer)
  view.setUint32(0, runs.length, false)
  let offset = 4
  for (const run of runs) {
    view.setUint32(offset, run.count, false)
    view.setUint32(offset + 4, run.delta, false)
    offset += 8
  }
  return fullBox('stts', 0, 0, body)
}

function buildStss(syncSamplesOneBased: readonly number[]): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(4 + syncSamplesOneBased.length * 4)
  const view = new DataView(body.buffer)
  view.setUint32(0, syncSamplesOneBased.length, false)
  for (let i = 0; i < syncSamplesOneBased.length; i += 1) {
    view.setUint32(4 + i * 4, syncSamplesOneBased[i]!, false)
  }
  return fullBox('stss', 0, 0, body)
}

function buildStscOnePerChunk(): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(16)
  const view = new DataView(body.buffer)
  view.setUint32(0, 1, false) // entry_count = 1
  view.setUint32(4, 1, false) // first_chunk = 1
  view.setUint32(8, 1, false) // samples_per_chunk = 1
  view.setUint32(12, 1, false) // sample_description_index = 1
  return fullBox('stsc', 0, 0, body)
}

function buildStsz(sizes: readonly number[]): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(8 + sizes.length * 4)
  const view = new DataView(body.buffer)
  view.setUint32(0, 0, false) // variable sample_size
  view.setUint32(4, sizes.length, false)
  for (let i = 0; i < sizes.length; i += 1) {
    view.setUint32(8 + i * 4, sizes[i]!, false)
  }
  return fullBox('stsz', 0, 0, body)
}

function buildChunkOffsets(offsets: readonly number[], useCo64: boolean): Uint8Array<ArrayBuffer> {
  if (!useCo64) {
    const body = new Uint8Array(4 + offsets.length * 4)
    const view = new DataView(body.buffer)
    view.setUint32(0, offsets.length, false)
    for (let i = 0; i < offsets.length; i += 1) {
      view.setUint32(4 + i * 4, offsets[i]!, false)
    }
    return fullBox('stco', 0, 0, body)
  }
  const body = new Uint8Array(4 + offsets.length * 8)
  const view = new DataView(body.buffer)
  view.setUint32(0, offsets.length, false)
  for (let i = 0; i < offsets.length; i += 1) {
    const val = BigInt(offsets[i]!)
    view.setBigUint64(4 + i * 8, val, false)
  }
  return fullBox('co64', 0, 0, body)
}

function buildVideoTrack(params: {
  width: number
  height: number
  avcC: Uint8Array
  deltas: readonly number[]
  duration: number
  syncSamples: readonly number[]
  sizes: readonly number[]
  offsets: readonly number[]
  useCo64: boolean
}): Uint8Array<ArrayBuffer> {
  const stbl = box(
    'stbl',
    buildVideoStsd(params.width, params.height, params.avcC),
    buildStts(params.deltas),
    buildStss(params.syncSamples),
    buildStscOnePerChunk(),
    buildStsz(params.sizes),
    buildChunkOffsets(params.offsets, params.useCo64),
  )
  const minf = box('minf', buildVmhd(), buildDinf(), stbl)
  const mdia = box('mdia', buildMdhd(VIDEO_TIMESCALE, params.duration), buildHdlr('vide', 'VideoHandler'), minf)
  const tkhd = buildTkhd(1, params.duration, { width: params.width, height: params.height, isAudio: false })
  return box('trak', tkhd, mdia)
}

function buildAudioTrack(params: {
  sampleRate: number
  channels: number
  audioSpecificConfig: Uint8Array
  deltas: readonly number[]
  duration: number
  durationInMovieTimescale: number
  sizes: readonly number[]
  offsets: readonly number[]
  maxBitrate: number
  avgBitrate: number
  useCo64: boolean
}): Uint8Array<ArrayBuffer> {
  const stbl = box(
    'stbl',
    buildAudioStsd(
      params.sampleRate,
      params.channels,
      params.audioSpecificConfig,
      params.maxBitrate,
      params.avgBitrate,
    ),
    buildStts(params.deltas),
    buildStscOnePerChunk(),
    buildStsz(params.sizes),
    buildChunkOffsets(params.offsets, params.useCo64),
  )
  const minf = box('minf', buildSmhd(), buildDinf(), stbl)
  const mdia = box('mdia', buildMdhd(params.sampleRate, params.duration), buildHdlr('soun', 'SoundHandler'), minf)
  const tkhd = buildTkhd(2, params.durationInMovieTimescale, { width: 0, height: 0, isAudio: true })
  return box('trak', tkhd, mdia)
}

function resolveAvcC(description: Uint8Array | undefined, samples: readonly Mp4VideoSample[]): Uint8Array {
  if (description && description.byteLength > 0) {
    if (isAnnexB(description)) {
      const built = buildAvcCFromAnnexB(description)
      if (!built) throw new Error('Video Annex-B description does not contain valid SPS and PPS NAL units.')
      return built
    }
    if (description.byteLength < 7 || description[0] !== 1) {
      throw new Error('Video avcC decoder description is malformed (expected configurationVersion = 1, >= 7 bytes).')
    }
    return description
  }

  for (const sample of samples) {
    if (isAnnexB(sample.data)) {
      const built = buildAvcCFromAnnexB(sample.data)
      if (built) return built
    }
  }

  throw new Error('Video track requires an avcC decoder description (or Annex-B SPS/PPS NAL units).')
}

function computeDeltas(
  samples: readonly { readonly timestampUs: number; readonly durationUs?: number }[],
  timescale: number,
  defaultDelta: number,
): { deltas: number[]; duration: number } {
  const deltas: number[] = []
  let total = 0
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!
    let delta: number
    if (sample.durationUs !== undefined && Number.isFinite(sample.durationUs) && sample.durationUs > 0) {
      delta = Math.max(1, Math.round((sample.durationUs * timescale) / 1_000_000))
    } else if (i + 1 < samples.length && samples[i + 1]!.timestampUs > sample.timestampUs) {
      delta = Math.max(1, Math.round(((samples[i + 1]!.timestampUs - sample.timestampUs) * timescale) / 1_000_000))
    } else {
      delta = Math.max(1, defaultDelta)
    }
    deltas.push(delta)
    total += delta
  }
  return { deltas, duration: total }
}

/**
 * Muxes encoded H.264 video (and optional AAC-LC audio) samples into a standalone ISO BMFF `.mp4` buffer.
 * Supports both AVCC (`avc: { format: 'avc' }`) and Annex-B H.264 payloads.
 */
export function muxMp4(input: Mp4MuxInput): Uint8Array<ArrayBuffer> {
  const { video, audio } = input
  if (!video) throw new RangeError('MP4 muxing requires a video track.')
  if (!Number.isInteger(video.width) || video.width <= 0 || video.width > 0xffff) {
    throw new RangeError(`Invalid video width: ${video.width}.`)
  }
  if (!Number.isInteger(video.height) || video.height <= 0 || video.height > 0xffff) {
    throw new RangeError(`Invalid video height: ${video.height}.`)
  }
  if (!Number.isFinite(video.fps) || video.fps <= 0) {
    throw new RangeError(`Invalid video fps: ${video.fps}.`)
  }
  if (video.samples.length === 0) {
    throw new RangeError('Video track must contain at least one sample.')
  }
  for (let i = 0; i < video.samples.length; i += 1) {
    const sample = video.samples[i]!
    if (!Number.isFinite(sample.timestampUs)) {
      throw new RangeError(`Video sample ${i} has a non-finite timestamp.`)
    }
    if (sample.data.byteLength === 0) {
      throw new RangeError(`Video sample ${i} is empty.`)
    }
  }

  const avcC = resolveAvcC(video.description, video.samples)
  const videoPayloads: Uint8Array[] = video.samples.map((sample) =>
    isAnnexB(sample.data) ? annexBToAvcc(sample.data) : sample.data,
  )
  const videoSizes = videoPayloads.map((buf) => buf.byteLength)
  const defaultVideoDelta = Math.max(1, Math.round(VIDEO_TIMESCALE / video.fps))
  const videoTiming = computeDeltas(video.samples, VIDEO_TIMESCALE, defaultVideoDelta)
  const syncSamples: number[] = []
  for (let i = 0; i < video.samples.length; i += 1) {
    if (video.samples[i]!.isKey) syncSamples.push(i + 1)
  }

  let audioConfig:
    | {
        sampleRate: number
        channels: number
        asc: Uint8Array
        payloads: Uint8Array[]
        sizes: number[]
        deltas: number[]
        duration: number
        durationInMovieTimescale: number
        maxBitrate: number
        avgBitrate: number
      }
    | undefined

  if (audio) {
    if (!Number.isInteger(audio.sampleRate) || audio.sampleRate <= 0) {
      throw new RangeError(`Invalid audio sampleRate: ${audio.sampleRate}.`)
    }
    if (!Number.isInteger(audio.channels) || audio.channels <= 0 || audio.channels > 8) {
      throw new RangeError(`Invalid audio channel count: ${audio.channels}.`)
    }
    if (audio.samples.length === 0) {
      throw new RangeError('Audio track must contain at least one sample when provided.')
    }
    for (let i = 0; i < audio.samples.length; i += 1) {
      const sample = audio.samples[i]!
      if (!Number.isFinite(sample.timestampUs)) {
        throw new RangeError(`Audio sample ${i} has a non-finite timestamp.`)
      }
      if (sample.data.byteLength === 0) {
        throw new RangeError(`Audio sample ${i} is empty.`)
      }
    }
    const asc =
      audio.description && audio.description.byteLength > 0
        ? audio.description
        : buildAacAudioSpecificConfig(audio.sampleRate, audio.channels)
    const payloads = audio.samples.map((s) => s.data)
    const sizes = payloads.map((buf) => buf.byteLength)
    const audioTiming = computeDeltas(audio.samples, audio.sampleRate, AAC_FRAME_SAMPLES)
    const durationSec = Math.max(1e-6, audioTiming.duration / audio.sampleRate)
    let totalAudioBytes = 0
    let maxFrameBytes = 0
    for (const size of sizes) {
      totalAudioBytes += size
      if (size > maxFrameBytes) maxFrameBytes = size
    }
    const avgBitrate = Math.round((totalAudioBytes * 8) / durationSec)
    const maxBitrate = Math.max(avgBitrate, Math.round((maxFrameBytes * 8 * audio.sampleRate) / AAC_FRAME_SAMPLES))
    const durationInMovieTimescale = Math.max(
      1,
      Math.round((audioTiming.duration * MOVIE_TIMESCALE) / audio.sampleRate),
    )

    audioConfig = {
      sampleRate: audio.sampleRate,
      channels: audio.channels,
      asc,
      payloads,
      sizes,
      deltas: audioTiming.deltas,
      duration: audioTiming.duration,
      durationInMovieTimescale,
      maxBitrate,
      avgBitrate,
    }
  }

  // Interleave video and audio sample payloads inside `mdat` in presentation-timestamp order.
  const mdatPayloads: Uint8Array[] = []
  const videoRelOffsets: number[] = Array.from({ length: videoPayloads.length }, () => 0)
  const audioRelOffsets: number[] = audioConfig ? Array.from({ length: audioConfig.payloads.length }, () => 0) : []
  let relOffset = 0
  let vi = 0
  let ai = 0
  const audioSamples = audio?.samples ?? []

  while (vi < videoPayloads.length || ai < audioSamples.length) {
    const takeVideo =
      ai >= audioSamples.length ||
      (vi < videoPayloads.length && video.samples[vi]!.timestampUs <= audioSamples[ai]!.timestampUs)
    if (takeVideo) {
      videoRelOffsets[vi] = relOffset
      const chunk = videoPayloads[vi]!
      mdatPayloads.push(chunk)
      relOffset += chunk.byteLength
      vi += 1
    } else {
      audioRelOffsets[ai] = relOffset
      const chunk = audioConfig!.payloads[ai]!
      mdatPayloads.push(chunk)
      relOffset += chunk.byteLength
      ai += 1
    }
  }

  const totalMdatPayloadBytes = relOffset
  const useLargeMdat = totalMdatPayloadBytes + 8 > MAX_UINT32
  const mdatHeaderSize = useLargeMdat ? 16 : 8

  const movieDuration = audioConfig
    ? Math.max(videoTiming.duration, audioConfig.durationInMovieTimescale)
    : videoTiming.duration

  const ftyp = buildFtyp()

  const buildMoov = (baseOffset: number, useCo64: boolean): Uint8Array<ArrayBuffer> => {
    const videoOffsets = videoRelOffsets.map((rel) => baseOffset + rel)
    const videoTrak = buildVideoTrack({
      width: video.width,
      height: video.height,
      avcC,
      deltas: videoTiming.deltas,
      duration: videoTiming.duration,
      syncSamples,
      sizes: videoSizes,
      offsets: videoOffsets,
      useCo64,
    })

    const children: Uint8Array[] = [buildMvhd(movieDuration, audioConfig ? 3 : 2), videoTrak]
    if (audioConfig) {
      const audioOffsets = audioRelOffsets.map((rel) => baseOffset + rel)
      children.push(
        buildAudioTrack({
          sampleRate: audioConfig.sampleRate,
          channels: audioConfig.channels,
          audioSpecificConfig: audioConfig.asc,
          deltas: audioConfig.deltas,
          duration: audioConfig.duration,
          durationInMovieTimescale: audioConfig.durationInMovieTimescale,
          sizes: audioConfig.sizes,
          offsets: audioOffsets,
          maxBitrate: audioConfig.maxBitrate,
          avgBitrate: audioConfig.avgBitrate,
          useCo64,
        }),
      )
    }
    return box('moov', ...children)
  }

  // Pass 1: measure exact `moov` byte length and determine whether 64-bit `co64` offsets are required.
  let useCo64 = Boolean(input.forceCo64)
  let moovPass1 = buildMoov(0, useCo64)
  let mdatDataOffset = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize
  if (!useCo64 && mdatDataOffset + totalMdatPayloadBytes > MAX_UINT32) {
    useCo64 = true
    moovPass1 = buildMoov(0, true)
    mdatDataOffset = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize
  }

  // Pass 2: build `moov` with exact absolute byte offsets pointing verbatim into `mdat`.
  const moov = buildMoov(mdatDataOffset, useCo64)
  if (moov.byteLength !== moovPass1.byteLength) {
    throw new Error('Internal MP4 muxer error: moov size changed between offset passes.')
  }

  const mdatHeader = new Uint8Array(mdatHeaderSize)
  const mdatView = new DataView(mdatHeader.buffer)
  if (useLargeMdat) {
    mdatView.setUint32(0, 1, false)
    mdatHeader.set(ascii4('mdat'), 4)
    mdatView.setBigUint64(8, BigInt(totalMdatPayloadBytes + 16), false)
  } else {
    mdatView.setUint32(0, totalMdatPayloadBytes + 8, false)
    mdatHeader.set(ascii4('mdat'), 4)
  }

  return concatBytes([ftyp, moov, mdatHeader, ...mdatPayloads])
}
