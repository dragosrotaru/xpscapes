/**
 * Target 6: Binary STL & ISO BMFF MP4 Muxer / Mesh Reader Fuzzer
 * Targets:
 * - `apps/player/src/modules/visual/mesh-files.ts` (`readModel`)
 * - `apps/player/src/modules/export/_domain/stl.ts` (`encodeBinaryStl`)
 * - `apps/player/src/modules/export/_domain/mp4-muxer.ts` (`muxMp4`, `isAnnexB`, `splitAnnexBNalus`, `annexBToAvcc`, `buildAvcCFromAnnexB`, `buildAacAudioSpecificConfig`)
 *
 * Invariants verified:
 * 1. Binary STL round-trip: random valid triangle meshes -> `encodeBinaryStl` -> `readModel(..., 'stl')`:
 *    - Exact byte length `84 + 50 * N`, sanitized header never starts with `solid`,
 *    - Preserves exact triangle count, 100% finite vertices, bounding reach `<= 0.5 + 1e-4`, re-encodes cleanly.
 * 2. Hostile binary/ASCII STL fuzzing (`solid ` spoofing, triangle-count lies, truncated facets, bit flips,
 *    NaN/±Infinity floats, incomplete ASCII facets):
 *    - Zero crashes / OOMs / hangs!
 *    - Any `Mesh` returned by `readModel` MUST have complete triangles (`indices.length % 3 === 0`),
 *      100% finite vertex floats, reach `<= 0.5 + 1e-4`, and MUST be accepted by `encodeBinaryStl`!
 * 3. ISO BMFF MP4 muxer (`muxMp4`):
 *    - Random H.264 AVCC & Annex-B video + optional AAC-LC audio tracks (with `forceCo64` true/false)
 *      MUST emit spec-compliant fast-start `['ftyp', 'moov', 'mdat']` MP4s where every recursive box size
 *      is contiguous and exact, every `stco`/`co64` + `stsz` entry recovers the exact input sample bytes
 *      from `mdat`, and two calls produce byte-identical output.
 *    - Hostile/invalid `muxMp4` inputs and random Annex-B byte streams never crash unexpectedly.
 */

import {
  annexBToAvcc,
  buildAacAudioSpecificConfig,
  buildAvcCFromAnnexB,
  isAnnexB,
  muxMp4,
  splitAnnexBNalus,
} from '../../../player/src/modules/export/_domain/mp4-muxer.ts'
import { encodeBinaryStl } from '../../../player/src/modules/export/_domain/stl.ts'
import { readModel } from '../../../player/src/modules/visual/mesh-files.ts'
import {
  bytesEqual,
  concatBytes,
  createPrng,
  createTargetTracker,
  deriveSeed,
  isUnexpectedCrash,
  mutateBinaryLengthLie,
  mutateBitFlip,
  mutateTrailingGarbage,
  mutateTruncate,
  toHexPreview,
} from './prng.mjs'

const utf8Enc = new TextEncoder()
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl'])

// Minimal valid H.264 High Profile L4.0 SPS/PPS for fuzzing muxMp4.
const SAMPLE_SPS = new Uint8Array([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb, 0x01, 0x10])
const SAMPLE_PPS = new Uint8Array([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0])
const SAMPLE_AVCC = new Uint8Array([
  0x01,
  0x64,
  0x00,
  0x28,
  0xff,
  0xe1,
  0x00,
  SAMPLE_SPS.length,
  ...SAMPLE_SPS,
  0x01,
  0x00,
  SAMPLE_PPS.length,
  ...SAMPLE_PPS,
])

function readAscii(bytes, offset, len) {
  return String.fromCharCode(...bytes.subarray(offset, offset + len))
}

/** Recursive ISO/IEC 14496-12 box parser verifying structural integrity. */
function parseMp4Boxes(bytes, start = 0, end = bytes.byteLength) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxes = []
  let pos = start
  while (pos < end) {
    if (pos + 8 > end) throw new Error(`Truncated MP4 box header at offset ${pos}`)
    const rawSize = view.getUint32(pos, false)
    const type = readAscii(bytes, pos + 4, 4)
    let size = rawSize
    let headerSize = 8
    if (rawSize === 1) {
      if (pos + 16 > end) throw new Error(`Truncated 64-bit MP4 box header at offset ${pos}`)
      size = Number(view.getBigUint64(pos + 8, false))
      headerSize = 16
    } else if (rawSize === 0) {
      size = end - pos
    }
    if (size < headerSize || pos + size > end) {
      throw new Error(`Invalid MP4 box "${type}" size=${size} at offset ${pos} (end=${end})`)
    }
    const payloadStart = pos + headerSize
    const payloadEnd = pos + size
    const payload = bytes.subarray(payloadStart, payloadEnd)

    let children = []
    if (CONTAINER_BOXES.has(type)) {
      children = parseMp4Boxes(bytes, payloadStart, payloadEnd)
    } else if (type === 'dref' || type === 'stsd') {
      children = parseMp4Boxes(bytes, payloadStart + 8, payloadEnd)
    } else if (type === 'avc1') {
      children = parseMp4Boxes(bytes, payloadStart + 78, payloadEnd)
    } else if (type === 'mp4a') {
      children = parseMp4Boxes(bytes, payloadStart + 28, payloadEnd)
    }

    boxes.push({ type, offset: pos, size, headerSize, payload, children })
    pos += size
  }
  if (pos !== end) throw new Error(`MP4 box parsing ended at ${pos}, expected ${end}`)
  return boxes
}

function findChild(parent, type) {
  const b = parent.children.find((c) => c.type === type)
  if (!b) throw new Error(`Missing child box "${type}" inside "${parent.type}"`)
  return b
}

function extractTrackPayloads(mp4, trak, mdat) {
  const stbl = findChild(findChild(findChild(trak, 'mdia'), 'minf'), 'stbl')
  const stsz = findChild(stbl, 'stsz')
  const stszView = new DataView(stsz.payload.buffer, stsz.payload.byteOffset, stsz.payload.byteLength)
  const count = stszView.getUint32(8, false)
  const sizes = []
  for (let i = 0; i < count; i++) sizes.push(stszView.getUint32(12 + i * 4, false))

  const stco = stbl.children.find((b) => b.type === 'stco')
  const co64 = stbl.children.find((b) => b.type === 'co64')
  if (!stco && !co64) throw new Error('Missing both stco and co64 in stbl')
  const offsets = []
  if (stco) {
    const v = new DataView(stco.payload.buffer, stco.payload.byteOffset, stco.payload.byteLength)
    const n = v.getUint32(4, false)
    if (n !== count) throw new Error(`stco count ${n} !== stsz count ${count}`)
    for (let i = 0; i < n; i++) offsets.push(v.getUint32(8 + i * 4, false))
  } else {
    const v = new DataView(co64.payload.buffer, co64.payload.byteOffset, co64.payload.byteLength)
    const n = v.getUint32(4, false)
    if (n !== count) throw new Error(`co64 count ${n} !== stsz count ${count}`)
    for (let i = 0; i < n; i++) offsets.push(Number(v.getBigUint64(8 + i * 8, false)))
  }

  const mdatStart = mdat.offset + mdat.headerSize
  const mdatEnd = mdat.offset + mdat.size
  const recovered = []
  for (let i = 0; i < count; i++) {
    const start = offsets[i]
    const end = start + sizes[i]
    if (start < mdatStart || end > mdatEnd) {
      throw new Error(`Sample ${i} offset [${start}, ${end}) outside mdat [${mdatStart}, ${mdatEnd})`)
    }
    recovered.push(mp4.subarray(start, end))
  }
  return { recovered, usedCo64: Boolean(co64) }
}

function generateValidMesh(rng) {
  const triangles = rng.int(1, 48)
  const vertexCount = rng.bool(0.5) ? triangles * 3 : Math.max(3, rng.int(3, triangles * 2))
  const vertices = new Float32Array(vertexCount * 9)
  const scale = rng.pick([0.01, 1, 10, 1000])
  for (let v = 0; v < vertexCount; v++) {
    const base = v * 9
    vertices[base] = (rng.nextFloat() * 2 - 1) * scale
    vertices[base + 1] = (rng.nextFloat() * 2 - 1) * scale
    vertices[base + 2] = (rng.nextFloat() * 2 - 1) * scale
    vertices[base + 3] = 0
    vertices[base + 4] = 0
    vertices[base + 5] = 1
    vertices[base + 6] = 1
    vertices[base + 7] = 1
    vertices[base + 8] = 1
  }
  const indices = new Uint32Array(triangles * 3)
  for (let i = 0; i < indices.length; i++) {
    indices[i] = rng.int(0, vertexCount - 1)
  }
  return { vertices, indices }
}

function makeRawBinaryStl(headerStr, triangleCount, facets) {
  const buf = new ArrayBuffer(84 + facets.length * 50)
  const bytes = new Uint8Array(buf)
  const view = new DataView(buf)
  const h = utf8Enc.encode(headerStr).subarray(0, 80)
  bytes.set(h, 0)
  view.setUint32(80, triangleCount >>> 0, true)
  for (let t = 0; t < facets.length; t++) {
    const coords = facets[t]
    for (let i = 0; i < 9; i++) {
      view.setFloat32(84 + t * 50 + 12 + i * 4, coords[i], true)
    }
  }
  return bytes
}

function verifyMeshPostconditions(mesh, label, caseIndex, tracker) {
  if (mesh.vertices.length === 0 || mesh.vertices.length % 9 !== 0) {
    tracker.recordFinding(
      'differential',
      `stl-bad-vertex-stride-${label}`,
      caseIndex,
      'Mesh vertices length not positive multiple of 9',
      {
        label,
        vertexFloats: mesh.vertices.length,
      },
    )
    return
  }
  if (mesh.indices.length === 0 || mesh.indices.length % 3 !== 0) {
    tracker.recordFinding(
      'differential',
      `stl-incomplete-triangle-${label}`,
      caseIndex,
      `readModel returned incomplete triangle index count (${mesh.indices.length}, not divisible by 3)`,
      { label, indexCount: mesh.indices.length },
    )
    return
  }
  let maxReach = 0
  for (let i = 0; i < mesh.vertices.length; i += 9) {
    const x = mesh.vertices[i]
    const y = mesh.vertices[i + 1]
    const z = mesh.vertices[i + 2]
    const nx = mesh.vertices[i + 3]
    const ny = mesh.vertices[i + 4]
    const nz = mesh.vertices[i + 5]
    if (![x, y, z, nx, ny, nz].every(Number.isFinite)) {
      tracker.recordFinding(
        'differential',
        `stl-nonfinite-mesh-${label}`,
        caseIndex,
        `readModel returned non-finite NaN/Inf vertex floats (${label}) instead of rejecting`,
        {
          label,
          firstVertex: Array.from(mesh.vertices.slice(0, 6), (v) => (Number.isFinite(v) ? v : String(v))),
        },
      )
      return
    }
    const r = Math.hypot(x, y, z)
    if (r > maxReach) maxReach = r
  }
  if (maxReach > 0.5 + 1e-3) {
    tracker.recordFinding(
      'differential',
      `stl-reach-exceeded-${label}`,
      caseIndex,
      `Mesh reach ${maxReach} exceeds 0.5`,
      {
        label,
        maxReach,
      },
    )
    return
  }
  // Every Mesh accepted by readModel MUST be encodable by encodeBinaryStl (differential check).
  try {
    encodeBinaryStl(mesh)
  } catch (err) {
    tracker.recordFinding(
      'differential',
      `stl-read-encode-differential-${label}`,
      caseIndex,
      `readModel accepted STL (${label}) that encodeBinaryStl rejected: ${err.message}`,
      { label, error: err.message },
    )
  }
}

function makeAvccNalu(rng, naluType) {
  const bodyLen = rng.int(2, 40)
  const out = new Uint8Array(4 + bodyLen)
  new DataView(out.buffer).setUint32(0, bodyLen, false)
  out[4] = (naluType === 5 ? 0x60 : 0x40) | (naluType & 0x1f)
  out.set(rng.bytes(bodyLen - 1), 5)
  return out
}

function makeAnnexBSample(rng, includeSpsPps, isKey) {
  const sc4 = new Uint8Array([0x00, 0x00, 0x00, 0x01])
  const sc3 = new Uint8Array([0x00, 0x00, 0x01])
  const parts = []
  if (includeSpsPps) {
    parts.push(sc4, SAMPLE_SPS, rng.bool() ? sc4 : sc3, SAMPLE_PPS)
  }
  const naluLen = rng.int(4, 36)
  const nalu = new Uint8Array(naluLen)
  nalu[0] = isKey ? 0x65 : 0x41
  nalu.set(rng.bytes(naluLen - 1), 1)
  parts.push(rng.bool() ? sc4 : sc3, nalu)
  return concatBytes(...parts)
}

function fuzzMp4Case(rng, caseIndex, tracker) {
  tracker.stats.cases += 1
  const useAnnexB = rng.bool(0.5)
  const includeAudio = rng.bool(0.65)
  const forceCo64 = rng.bool(0.25)
  const width = rng.pick([16, 320, 640, 1280, 1920, 3840, 65535])
  const height = rng.pick([16, 240, 480, 720, 1080, 2160, 65535])
  const fps = rng.pick([1, 15, 24, 29.97, 30, 60, 120])
  const vCount = rng.int(1, 10)

  const videoSamples = []
  const expectedVideoPayloads = []
  for (let i = 0; i < vCount; i++) {
    const isKey = i === 0 || rng.bool(0.3)
    const data = useAnnexB ? makeAnnexBSample(rng, i === 0, isKey) : makeAvccNalu(rng, isKey ? 5 : 1)
    videoSamples.push({
      data,
      timestampUs: Math.round((i * 1_000_000) / fps),
      ...(rng.bool(0.6) ? { durationUs: Math.round(1_000_000 / fps) } : {}),
      isKey,
    })
    expectedVideoPayloads.push(isAnnexB(data) ? annexBToAvcc(data) : data)
  }

  let audio
  let expectedAudioPayloads = []
  if (includeAudio) {
    const sampleRate = rng.pick([8_000, 22_050, 44_100, 48_000, 96_000, 36_000]) // 36_000 tests explicit 24-bit ASC
    const channels = rng.int(1, 8)
    const aCount = rng.int(1, 12)
    const aSamples = []
    for (let i = 0; i < aCount; i++) {
      const data = rng.bytes(rng.int(4, 32))
      aSamples.push({
        data,
        timestampUs: Math.round((i * 1024 * 1_000_000) / sampleRate),
        ...(rng.bool(0.5) ? { durationUs: Math.round((1024 * 1_000_000) / sampleRate) } : {}),
      })
      expectedAudioPayloads.push(data)
    }
    audio = {
      sampleRate,
      channels,
      ...(rng.bool(0.5) ? { description: buildAacAudioSpecificConfig(sampleRate, channels) } : {}),
      samples: aSamples,
    }
  }

  const input = {
    video: {
      width,
      height,
      fps,
      ...(useAnnexB && rng.bool(0.5)
        ? {}
        : { description: useAnnexB ? makeAnnexBSample(rng, true, true) : SAMPLE_AVCC }),
      samples: videoSamples,
    },
    ...(audio ? { audio } : {}),
    forceCo64,
  }

  try {
    const mp4 = muxMp4(input)
    const mp4Again = muxMp4(input)
    if (!bytesEqual(mp4, mp4Again)) {
      tracker.recordFinding('differential', 'mp4-nondeterministic', caseIndex, 'muxMp4 output was non-deterministic', {
        caseIndex,
      })
      return
    }

    const top = parseMp4Boxes(mp4)
    const topTypes = top.map((b) => b.type)
    if (JSON.stringify(topTypes) !== JSON.stringify(['ftyp', 'moov', 'mdat'])) {
      tracker.recordFinding(
        'differential',
        'mp4-bad-top-boxes',
        caseIndex,
        `Unexpected top-level boxes: ${topTypes.join(',')}`,
        {
          topTypes,
        },
      )
      return
    }

    const moov = top[1]
    const mdat = top[2]
    findChild(moov, 'mvhd')
    const traks = moov.children.filter((b) => b.type === 'trak')
    const expectedTracks = includeAudio ? 2 : 1
    if (traks.length !== expectedTracks) {
      tracker.recordFinding(
        'differential',
        'mp4-track-count',
        caseIndex,
        `Expected ${expectedTracks} traks, got ${traks.length}`,
        {},
      )
      return
    }

    const vExtracted = extractTrackPayloads(mp4, traks[0], mdat)
    if (forceCo64 && !vExtracted.usedCo64) {
      tracker.recordFinding(
        'differential',
        'mp4-force-co64-ignored',
        caseIndex,
        'forceCo64=true did not emit co64 box',
        {},
      )
      return
    }
    if (vExtracted.recovered.length !== expectedVideoPayloads.length) {
      tracker.recordFinding('differential', 'mp4-video-sample-count', caseIndex, 'Video sample count mismatch', {})
      return
    }
    for (let i = 0; i < expectedVideoPayloads.length; i++) {
      if (!bytesEqual(vExtracted.recovered[i], expectedVideoPayloads[i])) {
        tracker.recordFinding(
          'differential',
          'mp4-video-payload-mismatch',
          caseIndex,
          `Video sample ${i} bytes corrupted in mdat`,
          {
            sampleIndex: i,
          },
        )
        return
      }
    }

    if (includeAudio) {
      const aExtracted = extractTrackPayloads(mp4, traks[1], mdat)
      if (aExtracted.recovered.length !== expectedAudioPayloads.length) {
        tracker.recordFinding('differential', 'mp4-audio-sample-count', caseIndex, 'Audio sample count mismatch', {})
        return
      }
      for (let i = 0; i < expectedAudioPayloads.length; i++) {
        if (!bytesEqual(aExtracted.recovered[i], expectedAudioPayloads[i])) {
          tracker.recordFinding(
            'differential',
            'mp4-audio-payload-mismatch',
            caseIndex,
            `Audio sample ${i} bytes corrupted in mdat`,
            {
              sampleIndex: i,
            },
          )
          return
        }
      }
    }

    tracker.stats.accepted += 1
  } catch (error) {
    tracker.recordFinding(
      'crash',
      'mp4-valid-mux-failed',
      caseIndex,
      `Valid muxMp4 case failed: ${error?.stack ?? error}`,
      {
        width,
        height,
        fps,
        useAnnexB,
        includeAudio,
        forceCo64,
      },
    )
  }
}

export async function runMediaCodecsFuzz({
  seed = 1337,
  iterations = 500,
  includeNonFiniteStlCheck = true,
  includeIncompleteAsciiStlCheck = true,
} = {}) {
  const rng = createPrng(deriveSeed(seed, 'media-codecs'))
  const tracker = createTargetTracker('media-codecs')

  // Phase 1: Targeted hostile STL cases (solid spoofing, count lies, truncation, NaN/Inf, incomplete ASCII).
  const targetedStl = [
    { name: 'empty-stl', bytes: new Uint8Array(0) },
    { name: 'short-83b', bytes: new Uint8Array(83) },
    { name: 'zero-triangles-binary', bytes: makeRawBinaryStl('XP', 0, []) },
    { name: 'count-lie-u32max', bytes: makeRawBinaryStl('XP', 0xffffffff, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]) },
    { name: 'count-lie-i32max', bytes: makeRawBinaryStl('XP', 0x7fffffff, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]) },
    { name: 'count-lie-plus1', bytes: makeRawBinaryStl('XP', 2, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]) },
    { name: 'solid-header-exact-binary', bytes: makeRawBinaryStl('solid spoofed', 1, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]) },
    {
      name: 'solid-header-trailing-byte',
      bytes: concatBytes(makeRawBinaryStl('solid spoofed', 1, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]), new Uint8Array([0x20])),
    },
    {
      name: 'truncated-facet-49b',
      bytes: makeRawBinaryStl('XP', 1, [[0, 0, 0, 1, 0, 0, 0, 1, 0]]).subarray(0, 84 + 49),
    },
  ]

  if (includeNonFiniteStlCheck) {
    targetedStl.push(
      { name: 'binary-stl-nan', bytes: makeRawBinaryStl('XP', 1, [[Number.NaN, 0, 0, 1, 0, 0, 0, 1, 0]]) },
      {
        name: 'binary-stl-pos-inf',
        bytes: makeRawBinaryStl('XP', 1, [[Number.POSITIVE_INFINITY, 0, 0, 1, 0, 0, 0, 1, 0]]),
      },
      {
        name: 'binary-stl-neg-inf-and-pos-inf',
        bytes: makeRawBinaryStl('XP', 1, [[Number.NEGATIVE_INFINITY, 0, 0, Number.POSITIVE_INFINITY, 0, 0, 0, 1, 0]]),
      },
      { name: 'ascii-stl-nan', bytes: utf8Enc.encode('solid s\nvertex NaN 0 0\nvertex 1 0 0\nvertex 0 1 0\nendsolid') },
    )
  }

  if (includeIncompleteAsciiStlCheck) {
    targetedStl.push({
      name: 'ascii-stl-incomplete-1-vertex',
      bytes: utf8Enc.encode('solid s\nvertex 0 0 0\nendsolid'),
    })
  }

  for (let i = 0; i < targetedStl.length; i++) {
    const item = targetedStl[i]
    tracker.stats.cases += 1
    try {
      const ab = item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength)
      const mesh = readModel(ab, 'stl')
      tracker.stats.accepted += 1
      verifyMeshPostconditions(mesh, item.name, i, tracker)
    } catch (error) {
      if (isUnexpectedCrash(error)) {
        tracker.recordFinding(
          'crash',
          `stl-read-crash-${item.name}`,
          i,
          `readModel crashed: ${error?.stack ?? error}`,
          {
            name: item.name,
            hex: toHexPreview(item.bytes),
          },
        )
      } else {
        tracker.stats.rejected += 1
      }
    }
  }

  // Phase 2: Invalid MP4 muxer inputs (must reject cleanly with Error/RangeError).
  const badMp4Inputs = [
    {
      video: {
        width: 0,
        height: 720,
        fps: 30,
        description: SAMPLE_AVCC,
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
    },
    {
      video: {
        width: 65536,
        height: 720,
        fps: 30,
        description: SAMPLE_AVCC,
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
    },
    {
      video: {
        width: 640,
        height: 480,
        fps: 0,
        description: SAMPLE_AVCC,
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
    },
    {
      video: {
        width: 640,
        height: 480,
        fps: Number.NaN,
        description: SAMPLE_AVCC,
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
    },
    { video: { width: 640, height: 480, fps: 30, description: SAMPLE_AVCC, samples: [] } },
    {
      video: {
        width: 640,
        height: 480,
        fps: 30,
        description: new Uint8Array([0, 1, 2]),
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
    },
    {
      video: {
        width: 640,
        height: 480,
        fps: 30,
        description: SAMPLE_AVCC,
        samples: [{ data: new Uint8Array(6), timestampUs: 0, isKey: true }],
      },
      audio: { sampleRate: 48000, channels: 9, samples: [{ data: new Uint8Array(4), timestampUs: 0 }] },
    },
  ]
  for (let i = 0; i < badMp4Inputs.length; i++) {
    tracker.stats.cases += 1
    try {
      muxMp4(badMp4Inputs[i])
      tracker.stats.accepted += 1
      tracker.recordFinding(
        'bypass',
        `mp4-invalid-input-accepted-${i}`,
        i,
        'muxMp4 accepted invalid track parameters',
        { index: i },
      )
    } catch (error) {
      if (isUnexpectedCrash(error)) {
        tracker.recordFinding('crash', `mp4-invalid-input-crash-${i}`, i, String(error), { index: i })
      } else {
        tracker.stats.rejected += 1
      }
    }
  }

  // Phase 3: Seeded fuzz loop mixing STL round-trips, hostile STL mutations, MP4 muxing, and Annex-B byte fuzzing.
  for (let i = 0; i < iterations; i++) {
    const mode = i % 4

    // 3a. Valid Mesh -> encodeBinaryStl -> readModel round-trip
    if (mode === 0) {
      tracker.stats.cases += 1
      const mesh = generateValidMesh(rng)
      const header = rng.pick([
        'XP Scapes',
        'solid sneak',
        'SOLID',
        '   solid\tfoo',
        '\x00\x01binary',
        'A'.repeat(120),
        undefined,
      ])
      try {
        const stl = encodeBinaryStl(mesh, header)
        const expectedLen = 84 + (mesh.indices.length / 3) * 50
        if (stl.byteLength !== expectedLen) {
          tracker.recordFinding(
            'differential',
            'stl-encode-length',
            i,
            `Expected ${expectedLen}B, got ${stl.byteLength}B`,
            {},
          )
        }
        const headerPrefix = new TextDecoder().decode(stl.subarray(0, 80))
        if (/^\s*solid\b/i.test(headerPrefix)) {
          tracker.recordFinding(
            'differential',
            'stl-solid-header-leak',
            i,
            'encodeBinaryStl emitted header starting with "solid"',
            {
              headerPrefix,
            },
          )
        }
        const back = readModel(stl.buffer, 'stl')
        if (back.indices.length !== mesh.indices.length) {
          tracker.recordFinding(
            'differential',
            'stl-roundtrip-tri-count',
            i,
            'Triangle count changed across STL round-trip',
            {
              before: mesh.indices.length / 3,
              after: back.indices.length / 3,
            },
          )
        }
        verifyMeshPostconditions(back, 'valid-roundtrip', i, tracker)
        tracker.stats.accepted += 1
      } catch (error) {
        tracker.recordFinding(
          'crash',
          'stl-roundtrip-crash',
          i,
          `Valid STL round-trip threw: ${error?.stack ?? error}`,
          {},
        )
      }
      continue
    }

    // 3b. Hostile mutated binary STL fed into readModel(..., 'stl')
    if (mode === 1) {
      tracker.stats.cases += 1
      const validStl = encodeBinaryStl(generateValidMesh(rng))
      const mutType = rng.int(0, 4)
      let mutated
      let label
      if (mutType === 0) {
        mutated = mutateBinaryLengthLie(validStl, rng, 80, true)
        label = 'mut-count-lie'
      } else if (mutType === 1) {
        mutated = mutateTruncate(validStl, rng)
        label = 'mut-truncate'
      } else if (mutType === 2) {
        mutated = mutateTrailingGarbage(validStl, rng)
        label = 'mut-trailing'
      } else if (mutType === 3) {
        // Flip bits only in header/count unless non-finite STL checks are enabled.
        const copy = validStl.slice()
        const maxPos = includeNonFiniteStlCheck ? copy.byteLength - 1 : 83
        const pos = rng.int(0, maxPos)
        copy[pos] ^= 1 << rng.int(0, 7)
        mutated = copy
        label = 'mut-bitflip'
      } else {
        // Spoof `solid ` into header of a binary STL
        mutated = validStl.slice()
        mutated.set(utf8Enc.encode('solid spoof '), 0)
        label = 'mut-solid-spoof'
      }
      try {
        const ab = mutated.buffer.slice(mutated.byteOffset, mutated.byteOffset + mutated.byteLength)
        const back = readModel(ab, 'stl')
        tracker.stats.accepted += 1
        verifyMeshPostconditions(back, label, i, tracker)
      } catch (error) {
        if (isUnexpectedCrash(error)) {
          tracker.recordFinding('crash', `stl-mut-crash-${label}`, i, `readModel crashed: ${error?.stack ?? error}`, {
            label,
            hex: toHexPreview(mutated),
          })
        } else {
          tracker.stats.rejected += 1
        }
      }
      continue
    }

    // 3c. Valid random H.264/AAC MP4 muxing + full ISO BMFF box & payload recovery verification
    if (mode === 2) {
      fuzzMp4Case(rng, i, tracker)
      continue
    }

    // 3d. Random byte fuzzing of H.264 Annex-B helpers
    tracker.stats.cases += 1
    const raw = rng.bytes(rng.int(0, 96))
    try {
      const annex = isAnnexB(raw)
      const nalus = splitAnnexBNalus(raw)
      buildAvcCFromAnnexB(raw)
      if (annex && nalus.length > 0) annexBToAvcc(raw)
      tracker.stats.accepted += 1
    } catch (error) {
      if (isUnexpectedCrash(error)) {
        tracker.recordFinding(
          'crash',
          'mp4-annexb-helper-crash',
          i,
          `Annex-B helper crashed: ${error?.stack ?? error}`,
          {
            hex: toHexPreview(raw),
          },
        )
      } else {
        tracker.stats.rejected += 1
      }
    }
  }

  return tracker.finish()
}
