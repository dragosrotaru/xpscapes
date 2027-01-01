//! Pure-Rust FIPS 180-4 SHA-256 and XP Scapes domain-separated content IDs.
//!
//! Zero external dependencies (`std` only).

/// FIPS 180-4 Section 5.3.3 initial hash values for SHA-256.
const H0: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

/// FIPS 180-4 Section 4.2.2 SHA-256 round constants.
const K: [u32; 64] = [
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

/// Streaming FIPS 180-4 SHA-256 hasher.
#[derive(Clone)]
pub struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            state: H0,
            buf: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);

        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
            data = &data[need..];
        }

        while data.len() >= 64 {
            let block: [u8; 64] = data[..64].try_into().unwrap();
            self.compress(&block);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let total_bits = self.total_bytes.wrapping_mul(8);

        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;

        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }

        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

/// One-shot SHA-256 digest.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
}

/// Lowercase hexadecimal encoding of bytes.
pub fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
}

/// Strict hexadecimal decoding into raw bytes.
pub fn from_hex(hex: &str) -> Result<Vec<u8>, String> {
    let raw = hex.as_bytes();
    if !raw.len().is_multiple_of(2) {
        return Err(format!("Odd hex string length: {}", raw.len()));
    }
    let nibble = |b: u8| -> Result<u8, String> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            b'A'..=b'F' => Ok(b - b'A' + 10),
            _ => Err(format!("Invalid hex byte 0x{:02x}", b)),
        }
    };
    let mut out = Vec::with_capacity(raw.len() / 2);
    for pair in raw.as_chunks::<2>().0 {
        let hi = nibble(pair[0])?;
        let lo = nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

/// Domain-separated SHA-256 matching `@xpscapes/protocol` `domainSha256(prefix, bytes)`:
/// `hex(SHA-256(utf8(prefix) || 0x00 || bytes))`.
pub fn domain_sha256(prefix: &str, bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(prefix.as_bytes());
    h.update(&[0x00]);
    h.update(bytes);
    to_hex(&h.finalize())
}

/// Raw file blob content ID (`sha256:<64 hex>`), without domain prefix.
pub fn raw_blob_id(bytes: &[u8]) -> String {
    format!("sha256:{}", to_hex(&sha256(bytes)))
}

/// Ownership policy content ID (`policy1:<64 hex>`): raw SHA-256 of canonical `policyRecord` bytes
/// (matching `packages/protocol/src/modules/release/_domain/policy.ts` `policyId`).
pub fn policy_id_from_bytes(canonical_bytes: &[u8]) -> String {
    format!("policy1:{}", to_hex(&sha256(canonical_bytes)))
}

/// Rotation/resolve slot ID (`slot1:<64 hex>`): raw SHA-256 of canonical `{ kind, project, branch, version, after }` bytes
/// (matching `packages/protocol/src/modules/release/_domain/rotation.ts` `slotHash`).
pub fn slot_id_from_bytes(canonical_bytes: &[u8]) -> String {
    format!("slot1:{}", to_hex(&sha256(canonical_bytes)))
}

/// Strict lowercase hex validator of exact length `len`.
pub fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Strict format check for `<prefix>:<64 lowercase hex>`.
pub fn is_prefixed_hex64(id: &str, prefix: &str) -> bool {
    match id.strip_prefix(prefix) {
        Some(rest) => is_lower_hex(rest, 64),
        None => false,
    }
}

/// Strict format check for `^keylog1:[0-9a-f]{64}$`.
pub fn is_valid_keylog_id(id: &str) -> bool {
    is_prefixed_hex64(id, "keylog1:")
}

/// Strict format check for `^policy1:[0-9a-f]{64}$`.
pub fn is_valid_policy_id(id: &str) -> bool {
    is_prefixed_hex64(id, "policy1:")
}

/// Strict format check for `^stmt1:[0-9a-f]{64}$`.
pub fn is_valid_stmt_id(id: &str) -> bool {
    is_prefixed_hex64(id, "stmt1:")
}

/// Strict format check for `^slot1:[0-9a-f]{64}$`.
pub fn is_valid_slot_id(id: &str) -> bool {
    is_prefixed_hex64(id, "slot1:")
}

/// Strict format check for `^tree1:[0-9a-f]{64}$`.
pub fn is_valid_tree_id(id: &str) -> bool {
    is_prefixed_hex64(id, "tree1:")
}

/// Strict format check for `^sha256:[0-9a-f]{64}$`.
pub fn is_valid_sha256_id(id: &str) -> bool {
    is_prefixed_hex64(id, "sha256:")
}

/// Closure v2 content ID (`closure2:<64 hex>`).
pub fn closure2_id(canonical_bytes: &[u8]) -> String {
    format!(
        "closure2:{}",
        domain_sha256("xpscapes:closure2", canonical_bytes)
    )
}

/// Statement v1 content ID (`stmt1:<64 hex>`).
pub fn statement_id(canonical_bytes: &[u8]) -> String {
    format!("stmt1:{}", domain_sha256("xpscapes:stmt1", canonical_bytes))
}

/// Keylog v1 content ID (`keylog1:<64 hex>`).
pub fn keylog_id(canonical_bytes: &[u8]) -> String {
    format!(
        "keylog1:{}",
        domain_sha256("xpscapes:keylog1", canonical_bytes)
    )
}

/// Form v1 content ID (`form1:<64 hex>`).
pub fn form_id(canonical_bytes: &[u8]) -> String {
    format!("form1:{}", domain_sha256("xpscapes:form1", canonical_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fips_180_4_and_rfc_6234_vectors() {
        // Empty input (NIST CAVP / RFC 6234)
        assert_eq!(
            to_hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // "abc" (FIPS 180-4 single-block vector)
        assert_eq!(
            to_hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 448-bit (56-byte) exact padding-spill boundary (FIPS 180-4 / NIST)
        assert_eq!(
            to_hex(&sha256(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // 896-bit (112-byte) two-block vector (NIST / RFC 6234)
        assert_eq!(
            to_hex(&sha256(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmno\
                  ijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            )),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
        // 55-byte boundary (fits in 1 block with 0x80 + 8-byte bit length)
        assert_eq!(
            to_hex(&sha256(&[b'a'; 55])),
            "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"
        );
        // 64-byte exact single block boundary
        assert_eq!(
            to_hex(&sha256(&[b'a'; 64])),
            "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"
        );
    }

    #[test]
    fn nist_cavp_one_million_a() {
        let mut h = Sha256::new();
        let chunk = [b'a'; 1000];
        for _ in 0..1000 {
            h.update(&chunk);
        }
        assert_eq!(
            to_hex(&h.finalize()),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn streaming_chunk_sizes_match_oneshot() {
        let msg = b"The quick brown fox jumps over the lazy dog. 0123456789 \
                    The quick brown fox jumps over the lazy dog again for multi-block coverage!";
        let expected = sha256(msg);
        for step in [1usize, 2, 3, 7, 13, 55, 56, 63, 64, 65, 128] {
            let mut h = Sha256::new();
            for chunk in msg.chunks(step) {
                h.update(chunk);
            }
            assert_eq!(h.finalize(), expected, "mismatch at chunk size {step}");
        }
    }

    #[test]
    fn domain_separation_prevents_cross_domain_collision() {
        let payload = b"1:z";
        let raw = raw_blob_id(payload);
        let c2 = closure2_id(payload);
        let s1 = statement_id(payload);
        let k1 = keylog_id(payload);
        let f1 = form_id(payload);

        let digests: Vec<&str> = [
            raw.as_str(),
            c2.as_str(),
            s1.as_str(),
            k1.as_str(),
            f1.as_str(),
        ]
        .into_iter()
        .map(|id| id.split_once(':').unwrap().1)
        .collect();
        for i in 0..digests.len() {
            for j in (i + 1)..digests.len() {
                assert_ne!(digests[i], digests[j]);
            }
        }
        // Prefix boundary check: domain_sha256("a", b"b") != domain_sha256("ab", b"")
        assert_ne!(domain_sha256("a", b"b"), domain_sha256("ab", b""));
    }

    #[test]
    fn hex_roundtrip_and_rejections() {
        let sample = [0x00, 0x0f, 0x10, 0xab, 0xcd, 0xef, 0xff];
        let hex = to_hex(&sample);
        assert_eq!(hex, "000f10abcdefff");
        assert_eq!(from_hex(&hex).unwrap(), sample);
        assert_eq!(from_hex("000F10ABCDEFFF").unwrap(), sample);
        assert!(from_hex("abc").is_err());
        assert!(from_hex("zz").is_err());
    }
}
