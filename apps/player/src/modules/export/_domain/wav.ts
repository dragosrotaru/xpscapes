/**
 * Pure RIFF/WAVE PCM 16-bit stereo encoder (44-byte canonical header + interleaved signed 16-bit LE samples).
 */

const WAV_HEADER_BYTES = 44
const NUM_CHANNELS = 2
const BITS_PER_SAMPLE = 16
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8
const BLOCK_ALIGN = NUM_CHANNELS * BYTES_PER_SAMPLE
const MAX_RIFF_CHUNK_SIZE = 0xffffffff

function floatToPcm16(sample: number): number {
  if (!Number.isFinite(sample)) return 0
  const clamped = sample <= -1 ? -1 : sample >= 1 ? 1 : sample
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

/**
 * Encodes stereo `Float32Array` channels into a valid RIFF/WAVE 16-bit signed PCM buffer.
 * Clamps samples to `[-1, 1]` and maps non-finite values (`NaN`, `±Infinity`) to `0`.
 */
export function encodeWavPcm16(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  if (left.length !== right.length) {
    throw new RangeError(`Left (${left.length}) and right (${right.length}) channels must have the same length.`)
  }
  if (!Number.isFinite(sampleRate) || !Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 0xffffffff) {
    throw new RangeError('sampleRate must be a positive 32-bit integer.')
  }

  const sampleCount = left.length
  const dataSize = sampleCount * BLOCK_ALIGN
  const riffSize = 36 + dataSize
  if (riffSize > MAX_RIFF_CHUNK_SIZE) {
    throw new RangeError('WAV payload exceeds 4 GiB RIFF size limit.')
  }

  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataSize)
  const view = new DataView(buffer)

  // RIFF chunk descriptor
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, riffSize, true)
  writeAscii(view, 8, 'WAVE')

  // fmt sub-chunk (PCM = 1)
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, NUM_CHANNELS, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * BLOCK_ALIGN, true)
  view.setUint16(32, BLOCK_ALIGN, true)
  view.setUint16(34, BITS_PER_SAMPLE, true)

  // data sub-chunk
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = WAV_HEADER_BYTES
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(offset, floatToPcm16(left[i]!), true)
    view.setInt16(offset + 2, floatToPcm16(right[i]!), true)
    offset += BLOCK_ALIGN
  }

  return new Uint8Array(buffer)
}
