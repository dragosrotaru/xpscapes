// Incremental SHA-256 for local source archives. WebCrypto accepts only a complete input.
// FIPS 180-4, sections 4.2.2, 5.3.3 and 6.2, also implemented in conformance/rust/src/sha256.rs.
const initial = [0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a, 0x510e_527f, 0x9b05_688c, 0x1f83_d9ab, 0x5be0_cd19]
const rounds = [
  0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4, 0xab1c_5ed5, 0xd807_aa98,
  0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786,
  0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8,
  0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13,
  0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b, 0xc24b_8b70, 0xc76c_51a3, 0xd192_e819,
  0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a,
  0x5b9c_ca4f, 0x682e_6ff3, 0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
  0xc671_78f2,
]
const rotate = (word: number, bits: number) => (word >>> bits) | (word << (32 - bits))

export class Sha256 {
  private readonly state = new Uint32Array(initial)
  private readonly words = new Uint32Array(64)
  private readonly pending = new Uint8Array(64)
  private readonly tail = new DataView(this.pending.buffer)
  private length = 0
  private finished = false

  update(input: Uint8Array) {
    if (this.finished) throw Error('The file digest is complete.')
    const held = this.length % 64
    this.length += input.length
    let pos = 0
    if (held) {
      pos = Math.min(input.length, 64 - held)
      this.pending.set(input.subarray(0, pos), held)
      if (held + pos < 64) return
      this.compress(this.tail, 0)
    }
    if (pos + 64 <= input.length) {
      const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
      for (; pos + 64 <= input.length; pos += 64) this.compress(view, pos)
    }
    this.pending.set(input.subarray(pos))
  }

  digest() {
    if (this.finished) throw Error('The file digest is complete.')
    this.finished = true
    const held = this.length % 64
    this.pending.fill(0, held)
    this.pending[held] = 0x80
    if (held >= 56) {
      this.compress(this.tail, 0)
      this.pending.fill(0)
    }
    this.tail.setBigUint64(56, BigInt(this.length) * 8n)
    this.compress(this.tail, 0)
    const out = new DataView(new ArrayBuffer(32))
    this.state.forEach((word, i) => out.setUint32(4 * i, word))
    return new Uint8Array(out.buffer)
  }

  private compress(block: DataView, offset: number) {
    const w = this.words
    for (let i = 0; i < 16; i++) w[i] = block.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!,
        y = w[i - 2]!
      const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)
      const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10)
      w[i] = w[i - 16]! + s0 + w[i - 7]! + s1
    }
    const s = this.state
    let a = s[0]!,
      b = s[1]!,
      c = s[2]!,
      d = s[3]!,
      e = s[4]!,
      f = s[5]!,
      g = s[6]!,
      h = s[7]!
    for (let i = 0; i < 64; i++) {
      const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)
      const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)
      const choose = (e & f) ^ (~e & g)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const t = h + sum1 + choose + rounds[i]! + w[i]!
      h = g
      g = f
      f = e
      e = (d + t) >>> 0
      d = c
      c = b
      b = a
      a = (t + sum0 + majority) >>> 0
    }
    s[0] = s[0]! + a
    s[1] = s[1]! + b
    s[2] = s[2]! + c
    s[3] = s[3]! + d
    s[4] = s[4]! + e
    s[5] = s[5]! + f
    s[6] = s[6]! + g
    s[7] = s[7]! + h
  }
}
