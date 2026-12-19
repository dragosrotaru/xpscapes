import { describe, expect, it } from 'vitest'
import { encodeWavPcm16 } from './_domain/wav.ts'

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length))
}

describe('encodeWavPcm16', () => {
  it('writes an exact 44-byte RIFF/WAVE PCM 16-bit stereo header and interleaved LE samples', () => {
    const left = new Float32Array([0, 1, -1, 0.5])
    const right = new Float32Array([0, -1, 1, -0.5])
    const wav = encodeWavPcm16(left, right, 48_000)

    expect(wav.byteLength).toBe(44 + 4 * 4)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

    // RIFF header
    expect(readAscii(wav, 0, 4)).toBe('RIFF')
    expect(view.getUint32(4, true)).toBe(36 + 16)
    expect(readAscii(wav, 8, 4)).toBe('WAVE')

    // fmt sub-chunk
    expect(readAscii(wav, 12, 4)).toBe('fmt ')
    expect(view.getUint32(16, true)).toBe(16) // PCM fmt chunk size
    expect(view.getUint16(20, true)).toBe(1) // AudioFormat = PCM
    expect(view.getUint16(22, true)).toBe(2) // NumChannels = 2
    expect(view.getUint32(24, true)).toBe(48_000) // SampleRate
    expect(view.getUint32(28, true)).toBe(48_000 * 4) // ByteRate
    expect(view.getUint16(32, true)).toBe(4) // BlockAlign
    expect(view.getUint16(34, true)).toBe(16) // BitsPerSample

    // data sub-chunk
    expect(readAscii(wav, 36, 4)).toBe('data')
    expect(view.getUint32(40, true)).toBe(16)

    // Interleaved signed 16-bit LE samples: L0, R0, L1, R1, L2, R2, L3, R3
    const samples = Array.from({ length: 8 }, (_, i) => view.getInt16(44 + i * 2, true))
    expect(samples).toEqual([0, 0, 32767, -32768, -32768, 32767, 16384, -16384])
  })

  it('clamps out-of-range samples to [-1, 1] and maps NaN/Infinity to 0', () => {
    const left = new Float32Array([2.5, -3.2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    const right = new Float32Array([-1.001, 1.001, Number.NEGATIVE_INFINITY, Number.NaN, 0.25])
    const wav = encodeWavPcm16(left, right, 44_100)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

    expect(wav.byteLength).toBe(44 + 5 * 4)
    expect(view.getInt16(44, true)).toBe(32767)
    expect(view.getInt16(46, true)).toBe(-32768)
    expect(view.getInt16(48, true)).toBe(-32768)
    expect(view.getInt16(50, true)).toBe(32767)
    expect(view.getInt16(52, true)).toBe(0)
    expect(view.getInt16(54, true)).toBe(0)
    expect(view.getInt16(56, true)).toBe(0)
    expect(view.getInt16(58, true)).toBe(0)
    expect(view.getInt16(60, true)).toBe(0)
    expect(view.getInt16(62, true)).toBe(Math.round(0.25 * 32767))
  })

  it('encodes an empty 0-sample WAV cleanly with 44-byte header', () => {
    const empty = new Float32Array(0)
    const wav = encodeWavPcm16(empty, empty, 48_000)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    expect(wav.byteLength).toBe(44)
    expect(view.getUint32(4, true)).toBe(36)
    expect(view.getUint32(40, true)).toBe(0)
  })

  it('rejects mismatched channel lengths and invalid sample rates', () => {
    expect(() => encodeWavPcm16(new Float32Array(4), new Float32Array(5), 48_000)).toThrow(RangeError)
    expect(() => encodeWavPcm16(new Float32Array(4), new Float32Array(4), 0)).toThrow(RangeError)
    expect(() => encodeWavPcm16(new Float32Array(4), new Float32Array(4), -44_100)).toThrow(RangeError)
    expect(() => encodeWavPcm16(new Float32Array(4), new Float32Array(4), 48_000.5)).toThrow(RangeError)
    expect(() => encodeWavPcm16(new Float32Array(4), new Float32Array(4), Number.NaN)).toThrow(RangeError)
  })
})
