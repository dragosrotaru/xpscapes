;(() => {
  'use strict'

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
  // ISO/IEC 18004 Table 9 — ECC Level M (15% recovery), Versions 1..40
  const EC_M = [
    0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ]
  const NB_M = [
    0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33,
    35, 37, 38, 40, 43, 45, 47, 49,
  ]

  function rawDataModules(ver) {
    let res = (16 * ver + 128) * ver + 64
    if (ver >= 2) {
      const align = Math.floor(ver / 7) + 2
      res -= (25 * align - 10) * align - 55
      if (ver >= 7) res -= 36
    }
    return res
  }

  function dataCodewordCount(ver) {
    return (rawDataModules(ver) >>> 3) - EC_M[ver] * NB_M[ver]
  }

  function gfMul(x, y) {
    let z = 0
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d)
      z ^= ((y >>> i) & 1) * x
    }
    return z
  }

  function rsDivisor(deg) {
    const res = new Uint8Array(deg)
    res[deg - 1] = 1
    let root = 1
    for (let i = 0; i < deg; i++) {
      for (let j = 0; j < deg; j++) {
        res[j] = gfMul(res[j], root)
        if (j + 1 < deg) res[j] ^= res[j + 1]
      }
      root = gfMul(root, 0x02)
    }
    return res
  }

  function rsRemainder(data, div) {
    const res = new Uint8Array(div.length)
    for (let k = 0; k < data.length; k++) {
      const factor = data[k] ^ res[0]
      res.copyWithin(0, 1)
      res[res.length - 1] = 0
      for (let i = 0; i < div.length; i++) res[i] ^= gfMul(div[i], factor)
    }
    return res
  }

  function isAlphanumeric(text) {
    for (let i = 0; i < text.length; i++) {
      if (ALNUM.indexOf(text[i]) < 0) return false
    }
    return true
  }

  function countBitsFor(mode, ver) {
    if (mode === 'alphanumeric') return ver <= 9 ? 9 : ver <= 26 ? 11 : 13
    return ver <= 9 ? 8 : 16
  }

  function payloadBitsLen(mode, text, bytes) {
    if (mode === 'alphanumeric') return Math.floor(text.length / 2) * 11 + (text.length % 2) * 6
    return bytes.length * 8
  }

  function buildDataCodewords(mode, text, bytes, ver) {
    const capBytes = dataCodewordCount(ver)
    const capBits = capBytes * 8
    const out = new Uint8Array(capBytes)
    let bitLen = 0
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) {
        if ((val >>> i) & 1) out[bitLen >>> 3] |= 1 << (7 - (bitLen & 7))
        bitLen++
      }
    }
    pushBits(mode === 'alphanumeric' ? 2 : 4, 4)
    pushBits(mode === 'alphanumeric' ? text.length : bytes.length, countBitsFor(mode, ver))
    if (mode === 'alphanumeric') {
      for (let i = 0; i + 1 < text.length; i += 2) {
        pushBits(ALNUM.indexOf(text[i]) * 45 + ALNUM.indexOf(text[i + 1]), 11)
      }
      if (text.length % 2 === 1) pushBits(ALNUM.indexOf(text[text.length - 1]), 6)
    } else {
      for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8)
    }
    bitLen += Math.min(4, capBits - bitLen)
    bitLen = (bitLen + 7) & ~7
    for (let p = 0; bitLen < capBits; p ^= 1, bitLen += 8) {
      out[bitLen >>> 3] = p === 0 ? 0xec : 0x11
    }
    return out
  }

  function addEccAndInterleave(data, ver) {
    const totalCw = rawDataModules(ver) >>> 3
    const ecLen = EC_M[ver]
    const numBlocks = NB_M[ver]
    const numLong = totalCw % numBlocks
    const numShort = numBlocks - numLong
    const shortData = Math.floor(totalCw / numBlocks) - ecLen
    const div = rsDivisor(ecLen)
    const blocks = []
    let offset = 0
    for (let i = 0; i < numBlocks; i++) {
      const len = shortData + (i < numShort ? 0 : 1)
      const dat = data.subarray(offset, offset + len)
      offset += len
      blocks.push({ dat, ecc: rsRemainder(dat, div) })
    }
    const result = new Uint8Array(totalCw)
    let pos = 0
    for (let i = 0; i <= shortData; i++) {
      for (let b = 0; b < numBlocks; b++) {
        if (i < blocks[b].dat.length) result[pos++] = blocks[b].dat[i]
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (let b = 0; b < numBlocks; b++) result[pos++] = blocks[b].ecc[i]
    }
    return result
  }

  function alignmentCoords(ver, size) {
    if (ver === 1) return []
    const count = Math.floor(ver / 7) + 2
    const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2
    const pos = [6]
    for (let p = size - 7; pos.length < count; p -= step) pos.splice(1, 0, p)
    return pos
  }

  function maskBit(mask, x, y) {
    switch (mask) {
      case 0:
        return (x + y) % 2 === 0
      case 1:
        return y % 2 === 0
      case 2:
        return x % 3 === 0
      case 3:
        return (x + y) % 3 === 0
      case 4:
        return ((y >>> 1) + Math.floor(x / 3)) % 2 === 0
      case 5:
        return ((x * y) % 2) + ((x * y) % 3) === 0
      case 6:
        return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
      default:
        return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
    }
  }

  function penaltyScore(modules, size) {
    let score = 0
    let dark = 0
    const checkLine = (isRow, idx) => {
      let runColor = -1
      let runLen = 0
      let hist = [0, 0, 0, 0, 0, 0, 0]
      const pushRun = (len) => {
        hist = [len, hist[0], hist[1], hist[2], hist[3], hist[4], hist[5]]
      }
      const finderPattern = () => {
        const n = hist[1]
        if (n <= 0 || hist[2] !== n || hist[3] !== n * 3 || hist[4] !== n || hist[5] !== n) return 0
        return (hist[0] >= n * 4 ? 1 : 0) + (hist[6] >= n * 4 ? 1 : 0)
      }
      for (let k = 0; k < size; k++) {
        const c = isRow ? modules[idx * size + k] : modules[k * size + idx]
        if (isRow && c) dark++
        if (c === runColor) {
          runLen++
          if (runLen === 5) score += 3
          else if (runLen > 5) score++
        } else {
          if (runLen > 0) {
            pushRun(runLen)
            if (runColor === 0) score += finderPattern() * 40
          }
          runColor = c
          runLen = 1
        }
      }
      pushRun(runLen)
      if (runColor === 0) score += finderPattern() * 40
      else {
        pushRun(0)
        score += finderPattern() * 40
      }
    }
    for (let i = 0; i < size; i++) {
      checkLine(true, i)
      checkLine(false, i)
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y * size + x]
        if (
          c === modules[y * size + x + 1] &&
          c === modules[(y + 1) * size + x] &&
          c === modules[(y + 1) * size + x + 1]
        ) {
          score += 3
        }
      }
    }
    score += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10
    return score
  }

  function encodeQr(text) {
    if (typeof text !== 'string' || !text.length) throw new Error('QR payload must be a non-empty string.')
    const mode = isAlphanumeric(text) ? 'alphanumeric' : 'byte'
    const bytes = mode === 'byte' ? new TextEncoder().encode(text) : null
    const dataBits = payloadBitsLen(mode, text, bytes)
    let ver = 0
    for (let v = 1; v <= 40; v++) {
      if (4 + countBitsFor(mode, v) + dataBits <= dataCodewordCount(v) * 8) {
        ver = v
        break
      }
    }
    if (!ver) throw new Error('QR payload exceeds Version 40-M capacity.')

    const size = ver * 4 + 17
    const modules = new Uint8Array(size * size)
    const isFunc = new Uint8Array(size * size)
    const setFunc = (x, y, dark) => {
      if (x < 0 || y < 0 || x >= size || y >= size) return
      modules[y * size + x] = dark ? 1 : 0
      isFunc[y * size + x] = 1
    }

    for (let i = 0; i < size; i++) {
      setFunc(6, i, i % 2 === 0)
      setFunc(i, 6, i % 2 === 0)
    }
    for (const [cx, cy] of [
      [3, 3],
      [size - 4, 3],
      [3, size - 4],
    ]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const d = Math.max(Math.abs(dx), Math.abs(dy))
          setFunc(cx + dx, cy + dy, d !== 2 && d !== 4)
        }
      }
    }
    const coords = alignmentCoords(ver, size)
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0))
          continue
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++)
            setFunc(coords[i] + dx, coords[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }

    const drawFormat = (mask) => {
      // ECC Level M format indicator is 0b00
      let rem = mask
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
      const bits = ((mask << 10) | rem) ^ 0x5412
      for (let i = 0; i <= 5; i++) setFunc(8, i, (bits >>> i) & 1)
      setFunc(8, 7, (bits >>> 6) & 1)
      setFunc(8, 8, (bits >>> 7) & 1)
      setFunc(7, 8, (bits >>> 8) & 1)
      for (let i = 9; i < 15; i++) setFunc(14 - i, 8, (bits >>> i) & 1)
      for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, (bits >>> i) & 1)
      for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, (bits >>> i) & 1)
      setFunc(8, size - 8, 1)
    }
    drawFormat(0)
    if (ver >= 7) {
      let rem = ver
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
      const bits = (ver << 12) | rem
      for (let i = 0; i < 18; i++) {
        const dark = (bits >>> i) & 1
        const a = size - 11 + (i % 3)
        const b = Math.floor(i / 3)
        setFunc(b, a, dark)
        setFunc(a, b, dark)
      }
    }

    const codewords = addEccAndInterleave(buildDataCodewords(mode, text, bytes, ver), ver)
    let bitIdx = 0
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      const upward = ((right + 1) & 2) === 0
      for (let vert = 0; vert < size; vert++) {
        const y = upward ? size - 1 - vert : vert
        for (let j = 0; j < 2; j++) {
          const x = right - j
          if (!isFunc[y * size + x]) {
            const bit = bitIdx < codewords.length * 8 ? (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0
            modules[y * size + x] = bit
            bitIdx++
          }
        }
      }
    }

    const toggleMask = (mask) => {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (!isFunc[y * size + x] && maskBit(mask, x, y)) modules[y * size + x] ^= 1
        }
      }
    }

    let bestMask = 0
    let bestScore = Infinity
    for (let m = 0; m < 8; m++) {
      toggleMask(m)
      drawFormat(m)
      const s = penaltyScore(modules, size)
      if (s < bestScore) {
        bestScore = s
        bestMask = m
      }
      toggleMask(m)
    }
    toggleMask(bestMask)
    drawFormat(bestMask)
    return { version: ver, size, mode, mask: bestMask, modules }
  }

  function buildMergedPath(qr, quiet) {
    const { size, modules } = qr
    const parts = []
    for (let y = 0; y < size; y++) {
      let x = 0
      while (x < size) {
        while (x < size && !modules[y * size + x]) x++
        if (x >= size) break
        const start = x
        while (x < size && modules[y * size + x]) x++
        const run = x - start
        parts.push(`M${start + quiet},${y + quiet}h${run}v1h-${run}z`)
      }
    }
    return parts.join('')
  }

  function renderQrSvg(text, options = {}) {
    const quiet = typeof options.quiet === 'number' ? options.quiet : 4
    const qr = encodeQr(text)
    const total = qr.size + quiet * 2
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('xmlns', SVG_NS)
    svg.setAttribute('viewBox', `0 0 ${total} ${total}`)
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', options.label || 'XP Scapes QR code')
    svg.setAttribute('class', options.className || 'qr-svg')
    const bg = document.createElementNS(SVG_NS, 'rect')
    bg.setAttribute('width', String(total))
    bg.setAttribute('height', String(total))
    bg.setAttribute('class', 'qr-bg')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', buildMergedPath(qr, quiet))
    path.setAttribute('class', 'qr-fg')
    svg.append(bg, path)
    return svg
  }

  function renderQrSvgString(text, options = {}) {
    const quiet = typeof options.quiet === 'number' ? options.quiet : 4
    const qr = encodeQr(text)
    const total = qr.size + quiet * 2
    const label = String(options.label || 'XP Scapes QR code').replace(/["&<>]/g, '')
    const cls = String(options.className || 'qr-svg').replace(/["&<>]/g, '')
    const d = buildMergedPath(qr, quiet)
    return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${total} ${total}" role="img" aria-label="${label}" class="${cls}"><rect width="${total}" height="${total}" class="qr-bg"/><path d="${d}" class="qr-fg"/></svg>`
  }

  globalThis.XpQr = { encodeQr, renderQrSvg, renderQrSvgString }
})()
