//! Minimal strict pure-Rust RFC 8259 JSON parser and RFC 4648 Base64 decoder.
//!
//! Exists so the verifier crate compiles 100% offline with zero external crates while
//! preserving exact UTF-8 bytes (including NFC vs NFD distinctions and surrogate pairs).

use std::collections::BTreeMap;

use crate::closure2::{ConformanceRelation, ConformanceVector, VectorFile};

/// Minimal JSON AST sufficient for conformance vector files.
#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&[(String, JsonValue)]> {
        match self {
            Self::Object(o) => Some(o.as_slice()),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.as_object()?
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }
}

/// Parse an RFC 8259 JSON document from UTF-8 text.
pub fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = JsonParser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    let val = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(format!("Trailing JSON bytes at offset {}", parser.pos));
    }
    Ok(val)
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonValue, String> {
        if depth > 256 {
            return Err("JSON nesting depth exceeded".into());
        }
        self.skip_ws();
        let b = self.peek().ok_or("Unexpected EOF in JSON")?;
        match b {
            b'{' => self.parse_object(depth + 1),
            b'[' => self.parse_array(depth + 1),
            b'"' => self.parse_string().map(JsonValue::String),
            b't' => self.expect_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.expect_literal(b"false", JsonValue::Bool(false)),
            b'n' => self.expect_literal(b"null", JsonValue::Null),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err(format!("Unexpected byte 0x{b:02x} at offset {}", self.pos)),
        }
    }

    fn expect_literal(&mut self, lit: &[u8], out: JsonValue) -> Result<JsonValue, String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(out)
        } else {
            Err(format!("Invalid JSON literal at offset {}", self.pos))
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonValue, String> {
        self.pos += 1; // '{'
        self.skip_ws();
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(format!("Expected object key string at offset {}", self.pos));
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(format!("Expected ':' at offset {}", self.pos));
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            entries.push((key, val));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonValue::Object(entries));
                }
                _ => return Err(format!("Expected ',' or '}}' at offset {}", self.pos)),
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonValue, String> {
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => return Err(format!("Expected ',' or ']' at offset {}", self.pos)),
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.bytes.len() - self.pos < 4 {
            return Err("Truncated \\uXXXX escape".into());
        }
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "Invalid UTF-8 in \\uXXXX escape")?;
        self.pos += 4;
        u16::from_str_radix(s, 16).map_err(|_| format!("Invalid hex escape \\u{s}"))
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.pos += 1; // '"'
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self.bytes.get(self.pos).ok_or("Unterminated JSON escape")?;
                self.pos += 1;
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
                            if self.bytes.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                return Err("Lone high surrogate in JSON string".into());
                            }
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("Invalid low surrogate in JSON string".into());
                            }
                            let cp =
                                0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            let ch = char::from_u32(cp)
                                .ok_or("Invalid Unicode scalar from surrogate pair")?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err("Lone low surrogate in JSON string".into());
                        } else {
                            let ch = char::from_u32(code as u32)
                                .ok_or("Invalid Unicode scalar in \\uXXXX")?;
                            out.push(ch);
                        }
                    }
                    _ => return Err(format!("Unknown JSON escape \\{}", esc as char)),
                }
            } else if b < 0x20 {
                return Err(format!("Unescaped control byte 0x{b:02x} in JSON string"));
            } else {
                // Copy maximal contiguous raw UTF-8 span verbatim (preserving NFC/NFD bytes).
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && self.bytes[self.pos] != b'"'
                    && self.bytes[self.pos] != b'\\'
                    && self.bytes[self.pos] >= 0x20
                {
                    self.pos += 1;
                }
                let slice = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| "Invalid UTF-8 in JSON string")?;
                out.push_str(slice);
            }
        }
        Err("Unterminated JSON string".into())
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(format!("Invalid JSON number at offset {start}")),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(format!("Missing fraction digits at offset {}", self.pos));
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
                return Err(format!("Missing exponent digits at offset {}", self.pos));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "Invalid UTF-8 in JSON number")?;
        let num = text
            .parse::<f64>()
            .map_err(|_| format!("Unparseable JSON number: {text}"))?;
        Ok(JsonValue::Number(num))
    }
}

/// Strict RFC 4648 standard Base64 decoder.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let raw = input.as_bytes();
    if !raw.len().is_multiple_of(4) {
        return Err(format!(
            "Base64 length {} is not a multiple of 4",
            raw.len()
        ));
    }
    let val = |b: u8| -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(format!("Invalid Base64 byte 0x{b:02x}")),
        }
    };

    let mut out = Vec::with_capacity((raw.len() / 4) * 3);
    for (idx, chunk) in raw.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == raw.len();
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        match (chunk[2], chunk[3]) {
            (b'=', b'=') => {
                if !is_last {
                    return Err("Base64 padding before final quantum".into());
                }
                if (b & 0x0f) != 0 {
                    return Err("Non-canonical non-zero Base64 padding bits".into());
                }
                out.push((a << 2) | (b >> 4));
            }
            (c_byte, b'=') => {
                if !is_last {
                    return Err("Base64 padding before final quantum".into());
                }
                let c = val(c_byte)?;
                if (c & 0x03) != 0 {
                    return Err("Non-canonical non-zero Base64 padding bits".into());
                }
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
            }
            (b'=', _) => return Err("Malformed Base64 padding".into()),
            (c_byte, d_byte) => {
                let c = val(c_byte)?;
                let d = val(d_byte)?;
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

/// Standard RFC 4648 Base64 encoder (with `=` padding).
pub fn encode_base64(input: &[u8]) -> String {
    encode_base64_inner(input, true)
}

/// Standard RFC 4648 Base64 encoder without trailing `=` padding (used for OpenSSH fingerprints).
pub fn encode_base64_no_pad(input: &[u8]) -> String {
    encode_base64_inner(input, false)
}

fn encode_base64_inner(input: &[u8], pad: bool) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if pad {
            out.push('=');
            out.push('=');
        }
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        if pad {
            out.push('=');
        }
    }
    out
}

/// Load and parse `packages/scape-core/conformance/closure/vectors.json` (pure `closure2:`).
pub fn parse_conformance_suite(
    json_text: &str,
) -> Result<(Vec<ConformanceVector>, Vec<ConformanceRelation>), String> {
    let root = parse_json(json_text)?;
    let raw_vectors = root
        .get("vectors")
        .and_then(JsonValue::as_array)
        .ok_or("Missing 'vectors' array")?;
    let raw_relations = root
        .get("relations")
        .and_then(JsonValue::as_array)
        .ok_or("Missing 'relations' array")?;

    let mut vectors = Vec::with_capacity(raw_vectors.len());
    for item in raw_vectors {
        if item.get("closure1").is_some() {
            return Err("Unexpected legacy 'closure1' field in vector".into());
        }
        let name = item
            .get("name")
            .and_then(JsonValue::as_str)
            .ok_or("Vector missing 'name'")?
            .to_owned();
        let entry = item
            .get("entry")
            .and_then(JsonValue::as_str)
            .ok_or("Vector missing 'entry'")?
            .to_owned();
        let closure2 = item
            .get("closure2")
            .and_then(JsonValue::as_str)
            .ok_or("Vector missing 'closure2'")?
            .to_owned();
        let bytes_hex = item
            .get("bytes")
            .and_then(JsonValue::as_str)
            .ok_or("Vector missing 'bytes'")?
            .to_owned();

        let raw_files = item
            .get("files")
            .and_then(JsonValue::as_object)
            .ok_or("Vector missing 'files' object")?;
        let mut files = BTreeMap::new();
        for (path, file_obj) in raw_files {
            let vf = if let Some(text) = file_obj.get("text").and_then(JsonValue::as_str) {
                VectorFile::Text(text.to_owned())
            } else if let Some(b64) = file_obj.get("base64").and_then(JsonValue::as_str) {
                VectorFile::Bytes(decode_base64(b64)?)
            } else {
                return Err(format!("File '{path}' must contain 'text' or 'base64'"));
            };
            files.insert(path.clone(), vf);
        }

        vectors.push(ConformanceVector {
            name,
            entry,
            files,
            closure2,
            bytes_hex,
        });
    }

    let parse_rel = |v: &JsonValue, field: &str| -> Result<bool, String> {
        match v.get(field).and_then(JsonValue::as_str) {
            Some("equal") => Ok(true),
            Some("different") => Ok(false),
            _ => Err(format!("Relation '{field}' must be 'equal' or 'different'")),
        }
    };

    let mut relations = Vec::with_capacity(raw_relations.len());
    for item in raw_relations {
        if item.get("closure1").is_some() {
            return Err("Unexpected legacy 'closure1' field in relation".into());
        }
        let a = item
            .get("a")
            .and_then(JsonValue::as_str)
            .ok_or("Relation missing 'a'")?
            .to_owned();
        let b = item
            .get("b")
            .and_then(JsonValue::as_str)
            .ok_or("Relation missing 'b'")?
            .to_owned();
        relations.push(ConformanceRelation {
            a,
            b,
            closure2_equal: parse_rel(item, "closure2")?,
        });
    }

    Ok((vectors, relations))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_rfc4648_vectors_and_rejections() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64("Zm9v").unwrap(), b"foo");
        assert_eq!(decode_base64("Zm9vYg==").unwrap(), b"foob");
        assert_eq!(decode_base64("Zm9vYmE=").unwrap(), b"fooba");
        assert_eq!(decode_base64("Zm9vYmFy").unwrap(), b"foobar");
        // Conformance vector audio fixture payload
        assert_eq!(
            decode_base64("UklGRiBhIHNob3J0IHRlc3Qgc291bmQ=").unwrap(),
            b"RIFF a short test sound"
        );
        // Rejections
        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("Zh==").is_err()); // non-zero padding bits
        assert!(decode_base64("Zm9=").is_err()); // non-zero padding bits
        assert!(decode_base64("====").is_err());
    }

    #[test]
    fn json_escapes_surrogate_pairs_and_exact_utf8() {
        let val =
            parse_json(r#"{"a":"Caf\u00e9","b":"Cafe\u0301","emoji":"\uD83D\uDE00"}"#).unwrap();
        assert_eq!(val.get("a").unwrap().as_str().unwrap(), "Caf\u{00e9}");
        assert_eq!(val.get("b").unwrap().as_str().unwrap(), "Cafe\u{0301}");
        assert_eq!(val.get("emoji").unwrap().as_str().unwrap(), "\u{1F600}");
        // Lone surrogates rejected
        assert!(parse_json(r#""\uD800""#).is_err());
        assert!(parse_json(r#""\uDFFF""#).is_err());
    }
}
