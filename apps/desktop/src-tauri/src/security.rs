//! Pure, zero-dependency security primitives for the XP Scapes unified Tauri desktop shell.
//!
//! Includes:
//! - Cross-platform OS CSPRNG (`fill_os_random`, `generate_launch_secret`)
//! - FIPS 180-4 SHA-256 and RFC 2104 HMAC-SHA256
//! - Constant-time byte comparison (`ct_eq`)
//! - Bounded line reading (`read_bounded_line`)
//! - Strict HTTP/1.x + RFC 8259 JSON parsing for `/api/desktop/health` (`parse_health_http_response`)

use std::io::{BufRead, Read};

/// Expected application identifier returned by `GET /api/desktop/health`.
pub const EXPECTED_DESKTOP_APP_ID: &str = "xpscapes-desktop@1";

/// Prefix used to domain-separate per-launch HMAC-SHA256 proofs (`xpscapes-desktop-ready@<port>`).
pub const DESKTOP_READY_PROOF_PREFIX: &str = "xpscapes-desktop-ready@";

/// Maximum bytes accepted from a local `/api/desktop/health` HTTP response (16 KiB).
pub const MAX_HEALTH_RESPONSE_BYTES: usize = 16 * 1024;

/// Maximum bytes accepted for the sidecar's stdout readiness JSON line (4 KiB).
pub const MAX_READINESS_LINE_BYTES: usize = 4 * 1024;

const MAX_JSON_DEPTH: usize = 32;

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

const SHA256_H0: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

#[rustfmt::skip]
const SHA256_K: [u32; 64] = [
    0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
    0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
    0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
    0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
    0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
    0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
    0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
    0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
    0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
    0xc671_78f2,
];

/// Parsed response body from the desktop daemon's `GET /api/desktop/health` endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthResponse {
    pub ok: bool,
    pub app: String,
    pub launch_proof: Option<String>,
}

/// Fills `buf` with cryptographically secure random bytes from the host OS CSPRNG.
pub fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    if buf.is_empty() {
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn getentropy(buf: *mut std::ffi::c_void, buflen: usize) -> std::ffi::c_int;
        }
        for chunk in buf.chunks_mut(256) {
            // SAFETY: `chunk` points to valid writable memory of length `chunk.len() <= 256`.
            let rc =
                unsafe { getentropy(chunk.as_mut_ptr().cast::<std::ffi::c_void>(), chunk.len()) };
            if rc != 0 {
                return Err(format!(
                    "OS getentropy failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut std::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        for chunk in buf.chunks_mut(1 << 20) {
            // SAFETY: `chunk` points to valid writable memory of length `chunk.len() <= 1 MiB`,
            // and `BCRYPT_USE_SYSTEM_PREFERRED_RNG` allows a null algorithm handle.
            let status = unsafe {
                BCryptGenRandom(
                    std::ptr::null_mut(),
                    chunk.as_mut_ptr(),
                    chunk.len() as u32,
                    BCRYPT_USE_SYSTEM_PREFERRED_RNG,
                )
            };
            if status != 0 {
                return Err(format!(
                    "BCryptGenRandom failed with NTSTATUS 0x{:08x}",
                    status as u32
                ));
            }
        }
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut f = std::fs::File::open("/dev/urandom")
            .map_err(|e| format!("Failed to open /dev/urandom: {e}"))?;
        f.read_exact(buf)
            .map_err(|e| format!("Failed to read random bytes from /dev/urandom: {e}"))
    }

    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = buf;
        Err("No OS CSPRNG available for this target platform.".to_string())
    }
}

/// Encodes `bytes` as lowercase hexadecimal ASCII.
pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX_LOWER[(b >> 4) as usize] as char);
        out.push(HEX_LOWER[(b & 0x0f) as usize] as char);
    }
    out
}

/// Generates a fresh 256-bit (64 lowercase hex character) launch secret from the OS CSPRNG.
pub fn generate_launch_secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    fill_os_random(&mut bytes)?;
    let hex = hex_encode(&bytes);
    zeroize_bytes(&mut bytes);
    Ok(hex)
}

/// Constant-time equality comparison for two byte slices.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

fn zeroize_bytes(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized `u8`.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// Streaming FIPS 180-4 SHA-256 hasher.
#[derive(Clone)]
pub struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_len: u64,
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            state: SHA256_H0,
            buffer: [0u8; 64],
            buffer_len: 0,
            total_len: 0,
        }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);

        if self.buffer_len > 0 {
            let needed = 64 - self.buffer_len;
            if data.len() < needed {
                self.buffer[self.buffer_len..self.buffer_len + data.len()].copy_from_slice(data);
                self.buffer_len += data.len();
                return;
            }
            self.buffer[self.buffer_len..64].copy_from_slice(&data[..needed]);
            let block = self.buffer;
            self.compress(&block);
            self.buffer_len = 0;
            data = &data[needed..];
        }

        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let total_bits = (self.total_len as u128) * 8;

        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;

        if self.buffer_len > 56 {
            self.buffer[self.buffer_len..64].fill(0);
            let block = self.buffer;
            self.compress(&block);
            self.buffer_len = 0;
        }

        self.buffer[self.buffer_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&(total_bits as u64).to_be_bytes());
        let final_block = self.buffer;
        self.compress(&final_block);

        let mut digest = [0u8; 32];
        for (i, &word) in self.state.iter().enumerate() {
            digest[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        zeroize_bytes(&mut self.buffer);
        digest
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
                .wrapping_add(SHA256_K[i])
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

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes the FIPS 180-4 SHA-256 digest of `data`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize()
}

/// Computes RFC 2104 HMAC-SHA256 over `message` using `key`.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = key_block[i] ^ 0x36;
        opad[i] = key_block[i] ^ 0x5c;
    }

    let mut inner_hasher = Sha256::new();
    inner_hasher.update(&ipad);
    inner_hasher.update(message);
    let mut inner = inner_hasher.finalize();

    let mut outer_hasher = Sha256::new();
    outer_hasher.update(&opad);
    outer_hasher.update(&inner);
    let tag = outer_hasher.finalize();

    zeroize_bytes(&mut key_block);
    zeroize_bytes(&mut ipad);
    zeroize_bytes(&mut opad);
    zeroize_bytes(&mut inner);

    tag
}

/// Computes RFC 2104 HMAC-SHA256 and encodes the 32-byte digest as lowercase hex.
pub fn hmac_sha256_hex(key: impl AsRef<[u8]>, message: impl AsRef<[u8]>) -> String {
    hex_encode(&hmac_sha256(key.as_ref(), message.as_ref()))
}

/// Computes the expected per-launch proof for the Unified XP Scapes Desktop daemon.
pub fn compute_desktop_launch_proof(secret: &str, port: u16) -> String {
    hmac_sha256_hex(secret, format!("{DESKTOP_READY_PROOF_PREFIX}{port}"))
}

/// Reads a single UTF-8 line up to `max_bytes` bytes (inclusive of trailing `\n`).
///
/// Fails closed if EOF is reached before any bytes are read, if the line exceeds
/// `max_bytes`, or if the line is not valid UTF-8.
pub fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> Result<String, String> {
    let mut buf = Vec::new();
    let limit = max_bytes.saturating_add(1) as u64;
    let read_bytes = reader
        .take(limit)
        .read_until(b'\n', &mut buf)
        .map_err(|e| format!("Failed reading desktop sidecar readiness line: {e}"))?;
    if read_bytes == 0 {
        return Err("Desktop sidecar exited before reporting readiness.".to_string());
    }
    if buf.len() > max_bytes {
        return Err(format!(
            "Desktop sidecar readiness line exceeded maximum size of {max_bytes} bytes."
        ));
    }
    String::from_utf8(buf)
        .map_err(|e| format!("Desktop sidecar readiness line was not valid UTF-8: {e}"))
}

/// Parses an HTTP/1.0 or HTTP/1.1 `200` response from `/api/desktop/health` into a [`HealthResponse`].
///
/// Rejects responses that:
/// - exceed [`MAX_HEALTH_RESPONSE_BYTES`]
/// - lack an HTTP `\r\n\r\n` header/body separator
/// - contain non-UTF-8 headers or body
/// - do not return status `HTTP/1.0 200` or `HTTP/1.1 200`
/// - contain malformed header lines or any non-`identity` `Transfer-Encoding` (such as `chunked`)
/// - contain malformed JSON or fail the `HealthResponse` schema (`ok: bool`, `app: string`, optional `launchProof: string | null`)
pub fn parse_health_http_response(raw: &[u8]) -> Option<HealthResponse> {
    if raw.is_empty() || raw.len() > MAX_HEALTH_RESPONSE_BYTES {
        return None;
    }

    let split_idx = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head_bytes = &raw[..split_idx];
    let body_bytes = &raw[split_idx + 4..];

    let head = std::str::from_utf8(head_bytes).ok()?;
    let body = std::str::from_utf8(body_bytes).ok()?;

    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    let is_ok_status = status_line == "HTTP/1.0 200"
        || status_line.starts_with("HTTP/1.0 200 ")
        || status_line == "HTTP/1.1 200"
        || status_line.starts_with("HTTP/1.1 200 ");
    if !is_ok_status {
        return None;
    }

    for header_line in lines {
        let (raw_name, value) = header_line.split_once(':')?;
        if raw_name.is_empty() || raw_name != raw_name.trim() {
            return None;
        }
        if raw_name.eq_ignore_ascii_case("transfer-encoding") {
            let has_non_identity = value
                .split(',')
                .any(|token| !token.trim().eq_ignore_ascii_case("identity"));
            if has_non_identity {
                return None;
            }
        }
    }

    parse_health_json(body.trim())
}

/// Verifies a raw HTTP response from `GET /api/desktop/health` against the expected launch proof.
pub fn verify_desktop_health_response(raw: &[u8], expected_proof: &str) -> bool {
    let Some(parsed) = parse_health_http_response(raw) else {
        return false;
    };
    parsed.ok
        && parsed.app == EXPECTED_DESKTOP_APP_ID
        && parsed
            .launch_proof
            .as_deref()
            .is_some_and(|proof| ct_eq(proof.as_bytes(), expected_proof.as_bytes()))
}

// ---------------------------------------------------------------------------
// Strict, zero-dependency RFC 8259 JSON parser for HealthResponse
// ---------------------------------------------------------------------------

enum JsonValue {
    Null,
    Bool(bool),
    String(String),
    Other,
}

struct JsonParser<'a> {
    input: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            input,
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn consume_literal(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_hex4(&mut self) -> Option<u16> {
        let slice = self.bytes.get(self.pos..self.pos + 4)?;
        let s = std::str::from_utf8(slice).ok()?;
        let val = u16::from_str_radix(s, 16).ok()?;
        self.pos += 4;
        Some(val)
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.next_byte()? != b'"' {
            return None;
        }
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Some(out);
            }
            if b < 0x20 {
                return None;
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self.next_byte()?;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            // High surrogate must be followed by `\u` + low surrogate.
                            self.consume_literal(b"\\u")?;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return None;
                            }
                            let cp = 0x10000
                                + (((code as u32) - 0xD800) << 10)
                                + ((low as u32) - 0xDC00);
                            out.push(char::from_u32(cp)?);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return None;
                        } else {
                            out.push(char::from_u32(code as u32)?);
                        }
                    }
                    _ => return None,
                }
            } else {
                // O(1) slice at UTF-8 char boundary (never panics via `.get()`).
                let ch = self.input.get(self.pos..)?.chars().next()?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        None
    }

    fn parse_number(&mut self) -> Option<()> {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek()? {
            b'0' => {
                self.pos += 1;
            }
            b'1'..=b'9' => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Some(())
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsonValue> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        self.skip_ws();
        match self.peek()? {
            b'n' => {
                self.consume_literal(b"null")?;
                Some(JsonValue::Null)
            }
            b't' => {
                self.consume_literal(b"true")?;
                Some(JsonValue::Bool(true))
            }
            b'f' => {
                self.consume_literal(b"false")?;
                Some(JsonValue::Bool(false))
            }
            b'"' => Some(JsonValue::String(self.parse_string()?)),
            b'-' | b'0'..=b'9' => {
                self.parse_number()?;
                Some(JsonValue::Other)
            }
            b'[' => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Some(JsonValue::Other);
                }
                loop {
                    self.parse_value(depth + 1)?;
                    self.skip_ws();
                    match self.next_byte()? {
                        b',' => continue,
                        b']' => return Some(JsonValue::Other),
                        _ => return None,
                    }
                }
            }
            b'{' => {
                self.pos += 1;
                self.skip_ws();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return Some(JsonValue::Other);
                }
                loop {
                    self.skip_ws();
                    let _key = self.parse_string()?;
                    self.skip_ws();
                    if self.next_byte()? != b':' {
                        return None;
                    }
                    self.parse_value(depth + 1)?;
                    self.skip_ws();
                    match self.next_byte()? {
                        b',' => continue,
                        b'}' => return Some(JsonValue::Other),
                        _ => return None,
                    }
                }
            }
            _ => None,
        }
    }
}

fn parse_health_json(input: &str) -> Option<HealthResponse> {
    let mut parser = JsonParser::new(input);
    parser.skip_ws();
    if parser.next_byte()? != b'{' {
        return None;
    }
    parser.skip_ws();

    let mut ok: Option<bool> = None;
    let mut app: Option<String> = None;
    let mut launch_proof: Option<Option<String>> = None;
    let mut seen_keys: Vec<String> = Vec::new();

    if parser.peek() != Some(b'}') {
        loop {
            parser.skip_ws();
            let key = parser.parse_string()?;
            if seen_keys.iter().any(|k| k == &key) {
                return None;
            }
            seen_keys.push(key.clone());

            parser.skip_ws();
            if parser.next_byte()? != b':' {
                return None;
            }
            let val = parser.parse_value(1)?;
            match key.as_str() {
                "ok" => match val {
                    JsonValue::Bool(b) => ok = Some(b),
                    _ => return None,
                },
                "app" => match val {
                    JsonValue::String(s) => app = Some(s),
                    _ => return None,
                },
                "launchProof" => match val {
                    JsonValue::String(s) => launch_proof = Some(Some(s)),
                    JsonValue::Null => launch_proof = Some(None),
                    _ => return None,
                },
                _ => {}
            }

            parser.skip_ws();
            match parser.next_byte()? {
                b',' => continue,
                b'}' => break,
                _ => return None,
            }
        }
    } else {
        parser.pos += 1;
    }

    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return None;
    }

    Some(HealthResponse {
        ok: ok?,
        app: app?,
        launch_proof: launch_proof.unwrap_or(None),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    // -----------------------------------------------------------------------
    // NIST FIPS 180-4 SHA-256 test vectors
    // -----------------------------------------------------------------------

    #[test]
    fn sha256_nist_empty() {
        assert_eq!(
            hex_encode(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn sha256_nist_abc() {
        assert_eq!(
            hex_encode(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn sha256_nist_448bit_and_896bit_multiblock() {
        // 56 bytes (448 bits) forces padding into a second 64-byte block.
        assert_eq!(
            hex_encode(&sha256(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // 112 bytes (896 bits) spans multiple compression blocks.
        assert_eq!(
            hex_encode(&sha256(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            )),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
    }

    #[test]
    fn sha256_streaming_matches_oneshot() {
        let msg = b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
        let mut h = Sha256::new();
        for chunk in msg.chunks(7) {
            h.update(chunk);
        }
        assert_eq!(h.finalize(), sha256(msg));
    }

    // -----------------------------------------------------------------------
    // RFC 4231 HMAC-SHA256 test vectors (Cases 1, 2, 3, 4, 6, 7)
    // -----------------------------------------------------------------------

    #[test]
    fn hmac_sha256_rfc4231_case1() {
        let key = [0x0bu8; 20];
        let data = b"Hi There";
        assert_eq!(
            hmac_sha256_hex(key, data),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn hmac_sha256_rfc4231_case2() {
        assert_eq!(
            hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn hmac_sha256_rfc4231_case3() {
        let key = [0xaau8; 20];
        let data = [0xddu8; 50];
        assert_eq!(
            hmac_sha256_hex(key, data),
            "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
        );
    }

    #[test]
    fn hmac_sha256_rfc4231_case4() {
        let key: [u8; 25] = [
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
            0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19,
        ];
        let data = [0xcdu8; 50];
        assert_eq!(
            hmac_sha256_hex(key, data),
            "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"
        );
    }

    #[test]
    fn hmac_sha256_rfc4231_case6_large_key() {
        let key = [0xaau8; 131];
        let data = b"Test Using Larger Than Block-Size Key - Hash Key First";
        assert_eq!(
            hmac_sha256_hex(key, data),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn hmac_sha256_rfc4231_case7_large_key_and_data() {
        let key = [0xaau8; 131];
        let data = b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.";
        assert_eq!(
            hmac_sha256_hex(key, data),
            "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"
        );
    }

    // -----------------------------------------------------------------------
    // Cross-check against Node.js `crypto.createHmac('sha256', secret)`
    // -----------------------------------------------------------------------

    #[test]
    fn hmac_sha256_matches_node_desktop_launch_proof() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert_eq!(
            compute_desktop_launch_proof(secret, 4195),
            "f495c1ea7e10d2c574b1d21f9ea0d457e3154a640980ab73310fa3a2fdfaeb76"
        );

        let secret2 = "deadbeef00112233445566778899aabbccddeeff00112233445566778899aabb";
        assert_eq!(
            compute_desktop_launch_proof(secret2, 65535),
            "d86eee85a5f9e0f73a8f129adc17aa81a43276d58e86e35e5e6e5144aa3d4953"
        );
    }

    // -----------------------------------------------------------------------
    // Constant-time equality tests
    // -----------------------------------------------------------------------

    #[test]
    fn ct_eq_behavior() {
        assert!(ct_eq(b"", b""));
        assert!(ct_eq(b"abcdef0123456789", b"abcdef0123456789"));

        // 1-bit differences at start, middle, and end.
        assert!(!ct_eq(b"\x00abcdef", b"\x01abcdef"));
        assert!(!ct_eq(b"abc\x80ef", b"abc\x00ef"));
        assert!(!ct_eq(b"abcdef\x00", b"abcdef\x01"));

        // Length differences.
        assert!(!ct_eq(b"abc", b"abcd"));
        assert!(!ct_eq(b"abcd", b"abc"));
        assert!(!ct_eq(b"", b"a"));
    }

    // -----------------------------------------------------------------------
    // OS CSPRNG tests
    // -----------------------------------------------------------------------

    #[test]
    fn os_csprng_generates_distinct_valid_launch_secrets() {
        let s1 = generate_launch_secret().expect("OS CSPRNG should succeed");
        let s2 = generate_launch_secret().expect("OS CSPRNG should succeed");

        assert_eq!(s1.len(), 64);
        assert_eq!(s2.len(), 64);
        assert!(s1.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert!(s2.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(s1, "0".repeat(64));
        assert_ne!(s2, "0".repeat(64));
        assert_ne!(s1, s2);
    }

    #[test]
    fn fill_os_random_handles_empty_and_over_256_bytes() {
        let mut empty = [];
        fill_os_random(&mut empty).expect("empty fill should succeed");

        let mut large = [0u8; 300];
        fill_os_random(&mut large).expect("300-byte fill should succeed across 256-byte chunks");
        assert!(large[..256].iter().any(|&b| b != 0));
        assert!(large[256..].iter().any(|&b| b != 0));
    }

    // -----------------------------------------------------------------------
    // Bounded readiness line reader tests
    // -----------------------------------------------------------------------

    #[test]
    fn read_bounded_line_enforces_limit() {
        let mut ok_reader = Cursor::new(b"{\"xpscapesDesktopReady\":true}\nnext line\n");
        let line = read_bounded_line(&mut ok_reader, 64).expect("short line should succeed");
        assert_eq!(line, "{\"xpscapesDesktopReady\":true}\n");
        let mut rest = String::new();
        ok_reader
            .read_to_string(&mut rest)
            .expect("reader should remain usable after bounded line read");
        assert_eq!(rest, "next line\n");

        let mut exact_reader = Cursor::new(b"12345\n");
        let exact = read_bounded_line(&mut exact_reader, 6).expect("exact limit should succeed");
        assert_eq!(exact, "12345\n");

        let mut over_reader = Cursor::new(vec![b'a'; 100]);
        assert!(read_bounded_line(&mut over_reader, 64).is_err());

        let mut eof_reader = Cursor::new(b"");
        assert!(read_bounded_line(&mut eof_reader, 64).is_err());

        let mut bad_utf8 = Cursor::new(vec![0xff, 0xfe, b'\n']);
        assert!(read_bounded_line(&mut bad_utf8, 64).is_err());
    }

    // -----------------------------------------------------------------------
    // parse_health_http_response & verify_desktop_health_response tests
    // -----------------------------------------------------------------------

    #[test]
    fn parse_health_valid_http10_200() {
        let proof = "f495c1ea7e10d2c574b1d21f9ea0d457e3154a640980ab73310fa3a2fdfaeb76";
        let raw = format!(
            "HTTP/1.0 200 OK\r\n\
             Content-Type: application/json; charset=utf-8\r\n\
             Cache-Control: no-store\r\n\
             Connection: close\r\n\
             \r\n\
             {{\n\
               \"ok\": true,\n\
               \"app\": \"xpscapes-desktop@1\",\n\
               \"homeDir\": \"C:\\\\Users\\\\alice\\\\.xpscapes\",\n\
               \"launchProof\": \"{proof}\"\n\
             }}\n"
        );
        let parsed = parse_health_http_response(raw.as_bytes()).expect("valid HTTP/1.0 200");
        assert_eq!(
            parsed,
            HealthResponse {
                ok: true,
                app: "xpscapes-desktop@1".to_string(),
                launch_proof: Some(proof.to_string()),
            }
        );
        assert!(verify_desktop_health_response(raw.as_bytes(), proof));
        assert!(!verify_desktop_health_response(raw.as_bytes(), "0".repeat(64).as_str()));
    }

    #[test]
    fn verify_desktop_health_rejects_wrong_app_or_false_ok() {
        let proof = "f495c1ea7e10d2c574b1d21f9ea0d457e3154a640980ab73310fa3a2fdfaeb76";
        let wrong_app = format!(
            "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"app\":\"xpscapes-vault@1\",\"launchProof\":\"{proof}\"}}"
        );
        assert!(!verify_desktop_health_response(wrong_app.as_bytes(), proof));

        let ok_false = format!(
            "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{{\"ok\":false,\"app\":\"xpscapes-desktop@1\",\"launchProof\":\"{proof}\"}}"
        );
        assert!(!verify_desktop_health_response(ok_false.as_bytes(), proof));

        let missing_proof = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"app\":\"xpscapes-desktop@1\",\"launchProof\":null}";
        assert!(!verify_desktop_health_response(missing_proof.as_bytes(), proof));
    }

    #[test]
    fn parse_health_valid_http11_200() {
        let raw = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Content-Type: application/json; charset=utf-8\r\n",
            "Content-Length: 57\r\n",
            "Connection: close\r\n",
            "\r\n",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\",\"launchProof\":null}"
        );
        let parsed = parse_health_http_response(raw.as_bytes()).expect("valid HTTP/1.1 200");
        assert_eq!(
            parsed,
            HealthResponse {
                ok: true,
                app: "xpscapes-desktop@1".to_string(),
                launch_proof: None,
            }
        );
    }

    #[test]
    fn parse_health_rejects_non_200() {
        for status in [
            "HTTP/1.0 404 Not Found",
            "HTTP/1.1 500 Internal Server Error",
            "HTTP/1.1 201 Created",
            "HTTP/1.1 2000 Weird",
            "HTTP/2 200 OK",
        ] {
            let raw = format!(
                "{status}\r\nContent-Type: application/json\r\n\r\n{{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}}"
            );
            assert!(
                parse_health_http_response(raw.as_bytes()).is_none(),
                "expected rejection for status: {}",
                status
            );
        }
    }

    #[test]
    fn parse_health_rejects_chunked_transfer_encoding() {
        let with_chunked_header = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Transfer-Encoding: chunked\r\n",
            "\r\n",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}"
        );
        assert!(parse_health_http_response(with_chunked_header.as_bytes()).is_none());

        let with_mixed_te = concat!(
            "HTTP/1.1 200 OK\r\n",
            "transfer-encoding: gzip, CHUNKED\r\n",
            "\r\n",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}"
        );
        assert!(parse_health_http_response(with_mixed_te.as_bytes()).is_none());

        let with_chunked_body_only = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Content-Type: application/json\r\n",
            "\r\n",
            "28\r\n{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}\r\n0\r\n\r\n"
        );
        assert!(parse_health_http_response(with_chunked_body_only.as_bytes()).is_none());

        let with_obs_whitespace_name = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Transfer-Encoding : chunked\r\n",
            "\r\n",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}"
        );
        assert!(parse_health_http_response(with_obs_whitespace_name.as_bytes()).is_none());
    }

    #[test]
    fn parse_health_rejects_malformed_json() {
        let bad_bodies = [
            "",
            "not json",
            "[]",
            "{\"ok\":true}",
            "{\"app\":\"xpscapes-desktop@1\"}",
            "{\"ok\":\"true\",\"app\":\"xpscapes-desktop@1\"}",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\",\"launchProof\":123}",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\",}",
            "{\"ok\":true,\"app\":\"xpscapes-desktop@1\"} trailing",
            "{\"ok\":true,\"ok\":false,\"app\":\"xpscapes-desktop@1\"}",
        ];
        for body in bad_bodies {
            let raw = format!("HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{body}");
            assert!(
                parse_health_http_response(raw.as_bytes()).is_none(),
                "expected rejection for body: {}",
                body
            );
        }
    }

    #[test]
    fn parse_health_rejects_missing_header_separator_and_oversized() {
        let no_sep = b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n{\"ok\":true,\"app\":\"xpscapes-desktop@1\"}";
        assert!(parse_health_http_response(no_sep).is_none());

        let mut oversized =
            b"HTTP/1.0 200 OK\r\n\r\n{\"ok\":true,\"app\":\"xpscapes-desktop@1\",\"pad\":\""
                .to_vec();
        oversized.resize(MAX_HEALTH_RESPONSE_BYTES + 1, b'x');
        assert!(parse_health_http_response(&oversized).is_none());
    }
}
