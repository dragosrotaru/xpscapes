#!/usr/bin/env node
/**
 * Deterministic zero-dependency Tauri v2 icon generator for XP SCAPES Vault.
 *
 * Renders the XP SCAPES Vault geometric emblem using exact brand tokens from
 * `apps/site/public/brand/tokens.json`:
 * - Carbon (#18191D) outer rounded squircle
 * - Graphite (#292B30) inner vault frame
 * - Acid green (#C1FF00) luminous portal ring and keyhole mark
 *
 * Outputs pure `node:zlib` PNGs, a multi-resolution Windows ICO (32/128/256),
 * and a macOS ICNS container (ic07/ic08/ic09) into `apps/vault/desktop/src-tauri/icons/`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const SCRIPTS_DIR = import.meta.dirname
export const DEFAULT_ICONS_DIR = resolve(SCRIPTS_DIR, '..', 'src-tauri', 'icons')

export const BRAND_COLORS = Object.freeze({
  carbon: [0x18, 0x19, 0x1d],
  graphite: [0x29, 0x2b, 0x30],
  acidGreen: [0xc1, 0xff, 0x00],
  acidGlow: [0xd8, 0xff, 0x5c],
  deepCarbon: [0x11, 0x12, 0x16],
  frameHighlight: [0x3c, 0x3f, 0x47],
})

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Precompute standard IEEE 802.3 CRC-32 lookup table for PNG chunks.
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC_TABLE[n] = c >>> 0
}

function crc32(buffers) {
  let c = 0xffffffff
  for (const buf of buffers) {
    for (let i = 0; i < buf.length; i += 1) {
      c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/** Encodes a raw RGBA byte buffer (width * height * 4) into a deterministic PNG buffer. */
export function encodePng(width, height, rgba) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${String(width)}x${String(height)}`)
  }
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA buffer length ${rgba.length} does not match ${width}x${height}x4`)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression: deflate
  ihdr[11] = 0 // filter method: adaptive
  ihdr[12] = 0 // interlace: none

  // Build scanlines with Sub filter (type 1) for compact, deterministic compression.
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    const srcStart = y * stride
    raw[rowStart] = 1 // Sub filter
    for (let i = 0; i < stride; i += 1) {
      const cur = rgba[srcStart + i]
      const left = i >= 4 ? rgba[srcStart + i - 4] : 0
      raw[rowStart + 1 + i] = (cur - left) & 0xff
    }
  }

  const compressed = deflateSync(raw, { level: 9 })
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Encodes PNG buffers into a multi-resolution Windows ICO container (PNG-in-ICO). */
export function encodeIco(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ICO container requires at least one image entry.')
  }

  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(entries.length, 4)

  const dirEntries = []
  let offset = 6 + entries.length * 16
  for (const { size, png } of entries) {
    if (!Number.isInteger(size) || size <= 0 || size > 256) {
      throw new Error(`Unsupported ICO entry size: ${String(size)}`)
    }
    const dimByte = size === 256 ? 0 : size
    const dir = Buffer.alloc(16)
    dir[0] = dimByte // bWidth (0 means 256)
    dir[1] = dimByte // bHeight (0 means 256)
    dir[2] = 0 // bColorCount
    dir[3] = 0 // bReserved
    dir.writeUInt16LE(1, 4) // wPlanes
    dir.writeUInt16LE(32, 6) // wBitCount
    dir.writeUInt32LE(png.length, 8) // dwBytesInRes
    dir.writeUInt32LE(offset, 12) // dwImageOffset
    dirEntries.push(dir)
    offset += png.length
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((entry) => entry.png)])
}

/** Encodes PNG buffers into a macOS ICNS container (`ic07`, `ic08`, `ic09`). */
export function encodeIcns(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ICNS container requires at least one icon entry.')
  }

  const chunks = entries.map(({ type, png }) => {
    if (typeof type !== 'string' || type.length !== 4) {
      throw new Error(`Invalid ICNS OSType: "${String(type)}"`)
    }
    const chunkHeader = Buffer.alloc(8)
    chunkHeader.write(type, 0, 4, 'ascii')
    chunkHeader.writeUInt32BE(8 + png.length, 4)
    return Buffer.concat([chunkHeader, png])
  })

  const totalLength = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(totalLength, 4)
  return Buffer.concat([fileHeader, ...chunks])
}

function clamp01(value) {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function coverage(sdf, px) {
  return clamp01(0.5 - sdf / px)
}

function sdRoundedBox(x, y, bx, by, r) {
  const qx = Math.abs(x) - bx + r
  const qy = Math.abs(y) - by + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

function sdCircle(x, y, cx, cy, r) {
  return Math.hypot(x - cx, y - cy) - r
}

function sdTrapezoidY(x, y, yTop, yBottom, halfTop, halfBottom) {
  const h = (yBottom - yTop) * 0.5
  const yc = (yTop + yBottom) * 0.5
  const px = Math.abs(x)
  const py = y - yc

  const capHalf = py < 0 ? halfTop : halfBottom
  const ax = px - Math.min(px, capHalf)
  const ay = Math.abs(py) - h
  const dCapSq = ax * ax + ay * ay

  const ex = halfBottom - halfTop
  const ey = 2 * h
  const dx = px - halfTop
  const dy = py + h
  const t = clamp01((dx * ex + dy * ey) / (ex * ex + ey * ey))
  const sx = px - (halfTop + t * ex)
  const sy = py - (-h + t * ey)
  const dEdgeSq = sx * sx + sy * sy

  const spanWidth = halfTop + clamp01((py + h) / (2 * h)) * (halfBottom - halfTop)
  const inside = py >= -h && py <= h && px <= spanWidth
  return (inside ? -1 : 1) * Math.sqrt(Math.min(dEdgeSq, dCapSq))
}

function blendOver(dst, color, alpha) {
  if (alpha <= 0) return
  const a = clamp01(alpha)
  const inv = 1 - a
  dst[0] = dst[0] * inv + color[0] * a
  dst[1] = dst[1] * inv + color[1] * a
  dst[2] = dst[2] * inv + color[2] * a
}

/**
 * Deterministically renders the XP SCAPES Vault emblem into an RGBA Uint8Array of
 * `size * size * 4` bytes.
 */
export function renderVaultIconRgba(size) {
  const rgba = new Uint8Array(size * size * 4)
  const px = 2 / size
  const [carbonR, carbonG, carbonB] = BRAND_COLORS.carbon
  const pixel = [0, 0, 0]

  for (let y = 0; y < size; y += 1) {
    const v = ((y + 0.5) / size) * 2 - 1
    for (let x = 0; x < size; x += 1) {
      const u = ((x + 0.5) / size) * 2 - 1

      // 1. Carbon (#18191D) outer rounded squircle (macOS/Windows dock-balanced footprint).
      const dOuter = sdRoundedBox(u, v, 0.88, 0.88, 0.36)
      const outerAlpha = coverage(dOuter, px)
      const idx = (y * size + x) * 4

      if (outerAlpha <= 0) {
        rgba[idx] = 0
        rgba[idx + 1] = 0
        rgba[idx + 2] = 0
        rgba[idx + 3] = 0
        continue
      }

      // Subtle vertical studio shading while keeping Carbon (#18191D) as the base tone.
      const shade = (0.5 - v * 0.5) * 6 - 3
      pixel[0] = carbonR + shade
      pixel[1] = carbonG + shade
      pixel[2] = carbonB + shade * 1.1

      // Crisp outer hairline bevel in Graphite so the dark squircle stays defined on dark docks.
      const dOuterRim = Math.abs(dOuter + 0.018) - 0.014
      const rimAlpha = coverage(dOuterRim, px) * (0.35 + (0.5 - v * 0.5) * 0.35)
      blendOver(pixel, BRAND_COLORS.frameHighlight, rimAlpha)

      // 2. Graphite (#292B30) inner vault frame with recessed Carbon chamber.
      const dFrameOuter = sdRoundedBox(u, v, 0.69, 0.69, 0.24)
      const dFrameInner = sdRoundedBox(u, v, 0.555, 0.555, 0.165)
      const dFrame = Math.max(dFrameOuter, -dFrameInner)
      const frameAlpha = coverage(dFrame, px)
      blendOver(pixel, BRAND_COLORS.graphite, frameAlpha)

      // Subtle machined top-edge highlight on the Graphite vault frame.
      const dFrameBevel = Math.abs(dFrameOuter + 0.012) - 0.01
      const frameBevelAlpha = coverage(dFrameBevel, px) * clamp01(0.45 - v * 0.45) * 0.55
      blendOver(pixel, BRAND_COLORS.frameHighlight, frameBevelAlpha)

      // Four geometric vault alignment ticks centered on the Graphite frame walls.
      const tickX = sdRoundedBox(Math.abs(u) - 0.622, v, 0.036, 0.018, 0.008)
      const tickY = sdRoundedBox(u, Math.abs(v) - 0.622, 0.018, 0.036, 0.008)
      const dTicks = Math.min(tickX, tickY)
      blendOver(pixel, BRAND_COLORS.deepCarbon, coverage(dTicks, px) * 0.7)

      // Recessed inner vault cavity tint.
      const innerAlpha = coverage(dFrameInner, px)
      if (innerAlpha > 0) {
        blendOver(pixel, BRAND_COLORS.deepCarbon, innerAlpha * 0.42)

        // 3. Luminous Acid green (#C1FF00) portal aura inside the vault chamber.
        const r = Math.hypot(u, v)
        const ringAura = Math.exp(-(((r - 0.365) / 0.155) ** 2)) * 0.22
        const centerAura = Math.exp(-((r / 0.34) ** 2)) * 0.09
        blendOver(pixel, BRAND_COLORS.acidGreen, (ringAura + centerAura) * innerAlpha)
      }

      // 4. Acid green (#C1FF00) luminous portal ring.
      const dRing = Math.abs(Math.hypot(u, v) - 0.365) - 0.048
      const ringAlpha = coverage(dRing, px)
      blendOver(pixel, BRAND_COLORS.acidGreen, ringAlpha)

      // Subtle upper-arc phosphor sheen along the portal ring.
      if (ringAlpha > 0) {
        const dRingCore = Math.abs(Math.hypot(u, v) - 0.365) - 0.018
        const sheen = coverage(dRingCore, px) * clamp01(0.45 - v * 0.65) * 0.28
        blendOver(pixel, BRAND_COLORS.acidGlow, sheen)
      }

      // 5. Acid green (#C1FF00) precision keyhole mark inside the portal.
      const dKeyHead = sdCircle(u, v, 0, -0.068, 0.104)
      const dKeyStem = sdTrapezoidY(u, v, -0.015, 0.205, 0.048, 0.088)
      const dKeyhole = Math.min(dKeyHead, dKeyStem)
      const keyholeAlpha = coverage(dKeyhole, px)
      blendOver(pixel, BRAND_COLORS.acidGreen, keyholeAlpha)

      rgba[idx] = Math.round(Math.max(0, Math.min(255, pixel[0])))
      rgba[idx + 1] = Math.round(Math.max(0, Math.min(255, pixel[1])))
      rgba[idx + 2] = Math.round(Math.max(0, Math.min(255, pixel[2])))
      rgba[idx + 3] = Math.round(outerAlpha * 255)
    }
  }

  return rgba
}

/**
 * Generates all required Tauri v2 PNG, ICO, and ICNS icon assets into `outDir`.
 */
export function generateIcons(outDir = DEFAULT_ICONS_DIR) {
  const targetDir = resolve(outDir)
  mkdirSync(targetDir, { recursive: true })

  const png32 = encodePng(32, 32, renderVaultIconRgba(32))
  const png128 = encodePng(128, 128, renderVaultIconRgba(128))
  const png256 = encodePng(256, 256, renderVaultIconRgba(256))
  const png512 = encodePng(512, 512, renderVaultIconRgba(512))

  const ico = encodeIco([
    { size: 32, png: png32 },
    { size: 128, png: png128 },
    { size: 256, png: png256 },
  ])

  const icns = encodeIcns([
    { type: 'ic07', png: png128 },
    { type: 'ic08', png: png256 },
    { type: 'ic09', png: png512 },
  ])

  const files = [
    ['32x32.png', png32],
    ['128x128.png', png128],
    ['128x128@2x.png', png256],
    ['icon.png', png512],
    ['icon.ico', ico],
    ['icon.icns', icns],
  ]

  const written = []
  for (const [name, data] of files) {
    const filePath = join(targetDir, name)
    writeFileSync(filePath, data)
    written.push({ name, path: filePath, bytes: data.length })
  }

  return { outDir: targetDir, files: written }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const outArg = process.argv[2]
  const result = generateIcons(outArg ? resolve(outArg) : DEFAULT_ICONS_DIR)
  const lines = result.files.map((entry) => `${entry.name}: ${entry.bytes} bytes`)
  process.stdout.write(`Generated ${result.files.length} XP SCAPES Vault icon assets in ${result.outDir}\n`)
  process.stdout.write(`${lines.join('\n')}\n`)
}
