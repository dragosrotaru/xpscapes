import { DMX_UNIVERSE_CHANNELS } from './schema.ts'

/** Standard UDP port for Art-Net 4. */
export const ARTNET_PORT = 6454
/** Exact wire length of an Art-Net 4 OpDmx (`0x5000`) 512-channel packet. */
export const ARTNET_PACKET_BYTES = 530

/** Standard UDP port for ANSI E1.31 sACN. */
export const SACN_PORT = 5568
/** Exact wire length of an ANSI E1.31 sACN 512-channel Data Packet. */
export const SACN_PACKET_BYTES = 638

/** Maximum universes carried in a single browser->bridge frame batch. */
export const MAX_BATCH_UNIVERSES = 16
/** Maximum byte size of a valid encoded frame batch: 6-byte header + 16 * (4 + 512). */
export const MAX_FRAME_BATCH_BYTES = 6 + MAX_BATCH_UNIVERSES * (4 + DMX_UNIVERSE_CHANNELS)

const ARTNET_HEADER = new Uint8Array([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00]) // "Art-Net\0"
const ACN_PACKET_ID = new Uint8Array([0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00]) // "ASC-E1.17\0\0\0"
const BATCH_MAGIC = new Uint8Array([0x58, 0x44, 0x4d, 0x58]) // "XDMX"
const BATCH_VERSION = 1
const utf8 = new TextEncoder()

/**
 * Encodes a 512-channel Art-Net 4 OpDmx (`0x5000`) UDP payload (exact 530 bytes).
 *
 * - `universeZeroBased`: 15-bit Art-Net Port-Address (`0..32767`), encoded little-endian at bytes 14..15.
 * - `sequence`: 8-bit packet sequence (`0..255`).
 * - `dmx512`: up to 512 channel bytes (shorter arrays are zero-padded; >512 throws).
 */
export function encodeArtDmx(universeZeroBased: number, sequence: number, dmx512: Uint8Array): Uint8Array {
  if (!Number.isInteger(universeZeroBased) || universeZeroBased < 0 || universeZeroBased > 32767) {
    throw new RangeError(`Art-Net universe must be an integer in 0..32767 (got ${universeZeroBased}).`)
  }
  if (dmx512.byteLength > DMX_UNIVERSE_CHANNELS) {
    throw new RangeError(`DMX buffer exceeds 512 bytes (got ${dmx512.byteLength}).`)
  }

  const packet = new Uint8Array(ARTNET_PACKET_BYTES)
  packet.set(ARTNET_HEADER, 0)
  // OpCode = 0x5000 (OpOutput / OpDmx), little-endian
  packet[8] = 0x00
  packet[9] = 0x50
  // ProtVer = 14 (0x000e), big-endian
  packet[10] = 0x00
  packet[11] = 0x0e
  // Sequence & Physical
  packet[12] = sequence & 0xff
  packet[13] = 0x00
  // Port-Address (SubUni low byte, Net high 7 bits), little-endian
  packet[14] = universeZeroBased & 0xff
  packet[15] = (universeZeroBased >> 8) & 0x7f
  // DMX Length = 512 (0x0200), big-endian
  packet[16] = 0x02
  packet[17] = 0x00
  // 512 DMX512 channel slots at bytes 18..529
  packet.set(dmx512, 18)
  return packet
}

/**
 * Encodes a 512-channel ANSI E1.31 sACN Data Packet (exact 638 bytes).
 *
 * - `universeOneBased`: 1-based sACN universe (`1..63999`), big-endian at bytes 113..114.
 * - `sequence`: 8-bit packet sequence (`0..255`).
 * - `dmx512`: up to 512 channel bytes (shorter arrays are zero-padded; >512 throws).
 * - `cid`: 16-byte Component Identifier (UUID).
 * - `sourceName`: optional UTF-8 source name (truncated to <= 63 bytes, null-terminated).
 */
export function encodeSacn(
  universeOneBased: number,
  sequence: number,
  dmx512: Uint8Array,
  cid: Uint8Array,
  sourceName = 'XP Scapes DMX',
): Uint8Array {
  if (!Number.isInteger(universeOneBased) || universeOneBased < 1 || universeOneBased > 63999) {
    throw new RangeError(`sACN universe must be an integer in 1..63999 (got ${universeOneBased}).`)
  }
  if (cid.byteLength !== 16) {
    throw new RangeError(`sACN CID must be exactly 16 bytes (got ${cid.byteLength}).`)
  }
  if (dmx512.byteLength > DMX_UNIVERSE_CHANNELS) {
    throw new RangeError(`DMX buffer exceeds 512 bytes (got ${dmx512.byteLength}).`)
  }

  const packet = new Uint8Array(SACN_PACKET_BYTES)
  const view = new DataView(packet.buffer)

  // --- Root Layer (bytes 0..37) ---
  view.setUint16(0, 0x0010, false) // Preamble Size = 16
  view.setUint16(2, 0x0000, false) // Post-amble Size = 0
  packet.set(ACN_PACKET_ID, 4) // ACN Packet Identifier ("ASC-E1.17\0\0\0")
  view.setUint16(16, 0x7000 | (SACN_PACKET_BYTES - 16), false) // Flags (0x7) + Length (622 = 0x26e)
  view.setUint32(18, 0x00000004, false) // VECTOR_ROOT_E131_DATA
  packet.set(cid, 22) // 16-byte CID (bytes 22..37)

  // --- Framing Layer (bytes 38..114) ---
  view.setUint16(38, 0x7000 | (SACN_PACKET_BYTES - 38), false) // Flags (0x7) + Length (600 = 0x258)
  view.setUint32(40, 0x00000002, false) // VECTOR_E131_DATA_PACKET
  const encodedName = utf8.encode(sourceName)
  packet.set(encodedName.subarray(0, 63), 44) // Source Name (64 bytes, null-terminated at byte <= 107)
  packet[108] = 100 // Priority (default 100)
  view.setUint16(109, 0x0000, false) // Synchronization Address = 0
  packet[111] = sequence & 0xff // Sequence Number
  packet[112] = 0x00 // Options
  view.setUint16(113, universeOneBased, false) // Universe (1..63999, big-endian)

  // --- DMP Layer (bytes 115..637) ---
  view.setUint16(115, 0x7000 | (SACN_PACKET_BYTES - 115), false) // Flags (0x7) + Length (523 = 0x20b)
  packet[117] = 0x02 // VECTOR_DMP_SET_PROPERTY
  packet[118] = 0xa1 // Address Type & Data Type
  view.setUint16(119, 0x0000, false) // First Property Address
  view.setUint16(121, 0x0001, false) // Address Increment
  view.setUint16(123, DMX_UNIVERSE_CHANNELS + 1, false) // Property Value Count = 513 (start code + 512)
  packet[125] = 0x00 // DMX Start Code = 0x00
  packet.set(dmx512, 126) // 512 DMX512 channel slots at bytes 126..637

  return packet
}

/**
 * Encodes a map of 1-based DMX universes into a compact, strictly bounded binary batch
 * for transport from the browser studio to the local Node DMX bridge (`PUT /live/dmx/frames`).
 */
export function encodeFrameBatch(universes: ReadonlyMap<number, Uint8Array>): Uint8Array {
  if (universes.size > MAX_BATCH_UNIVERSES) {
    throw new RangeError(`Frame batch supports at most ${MAX_BATCH_UNIVERSES} universes (got ${universes.size}).`)
  }

  const entries = [...universes.entries()].toSorted((a, b) => a[0] - b[0])
  let totalBytes = 6
  for (const [universe, data] of entries) {
    if (!Number.isInteger(universe) || universe < 1 || universe > 32768) {
      throw new RangeError(`Batch universe must be an integer in 1..32768 (got ${universe}).`)
    }
    if (data.byteLength > DMX_UNIVERSE_CHANNELS) {
      throw new RangeError(`Universe ${universe} exceeds 512 bytes (got ${data.byteLength}).`)
    }
    totalBytes += 4 + data.byteLength
  }

  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer)
  out.set(BATCH_MAGIC, 0)
  out[4] = BATCH_VERSION
  out[5] = entries.length

  let offset = 6
  for (const [universe, data] of entries) {
    view.setUint16(offset, universe, false)
    view.setUint16(offset + 2, data.byteLength, false)
    out.set(data, offset + 4)
    offset += 4 + data.byteLength
  }

  return out
}

/**
 * Decodes and strictly validates a binary DMX frame batch into 1-based 512-byte universe maps.
 * Rejects bad headers, >16 universes, >512 bytes per universe, duplicate universes, and trailing bytes.
 */
export function decodeFrameBatch(bytes: Uint8Array): Map<number, Uint8Array> {
  if (bytes.byteLength < 6 || bytes.byteLength > MAX_FRAME_BATCH_BYTES) {
    throw new RangeError(`Invalid frame batch length ${bytes.byteLength} (expected 6..${MAX_FRAME_BATCH_BYTES}).`)
  }
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== BATCH_MAGIC[i]) {
      throw new RangeError('Invalid frame batch magic header.')
    }
  }
  if (bytes[4] !== BATCH_VERSION) {
    throw new RangeError(`Unsupported frame batch version ${bytes[4]}.`)
  }

  const count = bytes[5]!
  if (count > MAX_BATCH_UNIVERSES) {
    throw new RangeError(`Frame batch universe count ${count} exceeds limit ${MAX_BATCH_UNIVERSES}.`)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const result = new Map<number, Uint8Array>()
  let offset = 6

  for (let i = 0; i < count; i++) {
    if (offset + 4 > bytes.byteLength) {
      throw new RangeError(`Truncated frame batch header at entry ${i}.`)
    }
    const universe = view.getUint16(offset, false)
    const length = view.getUint16(offset + 2, false)
    offset += 4

    if (universe < 1 || universe > 32768) {
      throw new RangeError(`Invalid universe ${universe} at entry ${i}.`)
    }
    if (result.has(universe)) {
      throw new RangeError(`Duplicate universe ${universe} in frame batch.`)
    }
    if (length > DMX_UNIVERSE_CHANNELS) {
      throw new RangeError(`Universe ${universe} length ${length} exceeds 512 bytes.`)
    }
    if (offset + length > bytes.byteLength) {
      throw new RangeError(`Truncated DMX payload for universe ${universe}.`)
    }

    const dmx = new Uint8Array(DMX_UNIVERSE_CHANNELS)
    dmx.set(bytes.subarray(offset, offset + length), 0)
    result.set(universe, dmx)
    offset += length
  }

  if (offset !== bytes.byteLength) {
    throw new RangeError(`Frame batch has ${bytes.byteLength - offset} unexpected trailing bytes.`)
  }

  return result
}
