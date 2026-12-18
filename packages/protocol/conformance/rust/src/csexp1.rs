//! Layer 0 Canonical Encoding (`csexp1`): Typed Canonical S-Expressions.
//!
//! Grammar:
//!   List := '(' Value* ')'
//!   Atom := <decimal-byte-length> ':' <1-byte-tag> <payload-bytes>
//!
//! Atom tags (collision-free across all Layer 0 data types):
//!   's' (0x73) Symbol (UTF-8)
//!   'k' (0x6b) Keyword (UTF-8, without leading ':')
//!   't' (0x74) Text string (UTF-8, exact bytes preserved, no Unicode normalization)
//!   'b' (0x62) Raw bytes
//!   'n' (0x6e) Finite float64 (8-byte IEEE-754 big-endian; -0.0 canonicalized to +0.0)
//!   'i' (0x69) Signed int64 (8-byte two's-complement big-endian)
//!   '0' (0x30) Boolean false (0 payload bytes -> "1:0")
//!   '1' (0x31) Boolean true  (0 payload bytes -> "1:1")
//!   'z' (0x7a) Null / None   (0 payload bytes -> "1:z")

use std::collections::BTreeMap;
use std::fmt;

/// Maximum nesting depth matching `@xpscapes/protocol` `MAX_CANONICAL_DEPTH`.
pub const MAX_CANONICAL_DEPTH: usize = 256;

/// Maximum payload size (16 MiB) matching `@xpscapes/protocol` `MAX_CANONICAL_BYTES`.
pub const MAX_CANONICAL_BYTES: usize = 16 * 1024 * 1024;

/// Layer 0 `csexp1` canonical value.
#[derive(Debug, Clone)]
pub enum CanonicalValue {
    List(Vec<CanonicalValue>),
    Sym(String),
    Kw(String),
    Str(String),
    Bytes(Vec<u8>),
    Num(f64),
    Int(i64),
    Bool(bool),
    Null,
}

/// Bit-exact equality for `CanonicalValue` (distinguishes `-0.0` vs `+0.0` on raw values
/// so canonicalization bugs cannot hide behind IEEE-754 `-0.0 == +0.0`).
impl PartialEq for CanonicalValue {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::List(a), Self::List(b)) => a == b,
            (Self::Sym(a), Self::Sym(b)) => a == b,
            (Self::Kw(a), Self::Kw(b)) => a == b,
            (Self::Str(a), Self::Str(b)) => a == b,
            (Self::Bytes(a), Self::Bytes(b)) => a == b,
            (Self::Num(a), Self::Num(b)) => a.to_bits() == b.to_bits(),
            (Self::Int(a), Self::Int(b)) => a == b,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Null, Self::Null) => true,
            _ => false,
        }
    }
}

impl CanonicalValue {
    /// Construct a `Num` value with `-0.0` normalized to `+0.0` (matching TS `cNum`).
    pub fn num(value: f64) -> Self {
        let normalized = if value == 0.0 { 0.0 } else { value };
        Self::Num(normalized)
    }
}

/// Structured error for `csexp1` encoding, decoding, and record validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalError {
    EmptyPayload,
    PayloadTooLarge { len: usize, max: usize },
    DepthExceeded { max: usize },
    UnexpectedEof,
    UnclosedList,
    InvalidFramingByte(u8),
    LeadingZeroLength,
    LengthOverflow,
    MissingColon,
    TruncatedOrEmptyAtom,
    InvalidUtf8,
    InvalidFloatLength(usize),
    NonFiniteFloat,
    NegativeZeroFloat,
    InvalidIntLength(usize),
    NonEmptyUnitAtom(u8),
    UnknownAtomTag(u8),
    TrailingBytes(usize),
    ExpectedTaggedRecord,
    UnexpectedRecordTag { expected: String, got: String },
    MalformedRecordField,
    NonCanonicalOrDuplicateKey { prev: String, key: String },
}

impl fmt::Display for CanonicalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPayload => write!(f, "Empty canonical payload."),
            Self::PayloadTooLarge { len, max } => {
                write!(f, "Canonical payload ({len} bytes) exceeds {max} bytes.")
            }
            Self::DepthExceeded { max } => write!(f, "Canonical nesting depth exceeds {max}."),
            Self::UnexpectedEof => write!(f, "Unexpected EOF in canonical payload."),
            Self::UnclosedList => write!(f, "Unclosed list in canonical payload."),
            Self::InvalidFramingByte(b) => write!(f, "Invalid framing byte 0x{b:02x}."),
            Self::LeadingZeroLength => write!(f, "Non-canonical leading zero length."),
            Self::LengthOverflow => write!(f, "Atom length exceeds payload size."),
            Self::MissingColon => write!(f, "Missing ':' after atom length."),
            Self::TruncatedOrEmptyAtom => write!(f, "Truncated or empty typed atom."),
            Self::InvalidUtf8 => write!(f, "Invalid UTF-8 in canonical text/symbol/keyword atom."),
            Self::InvalidFloatLength(n) => write!(f, "Float64 atom must be 8 bytes, got {n}."),
            Self::NonFiniteFloat => write!(f, "Canonical encoding rejects NaN and Infinity."),
            Self::NegativeZeroFloat => write!(f, "Non-canonical -0.0 in canonical payload."),
            Self::InvalidIntLength(n) => write!(f, "Int64 atom must be 8 bytes, got {n}."),
            Self::NonEmptyUnitAtom(tag) => {
                write!(f, "Unit atom '{}' must have empty payload.", *tag as char)
            }
            Self::UnknownAtomTag(tag) => write!(f, "Unknown canonical atom tag 0x{tag:02x}."),
            Self::TrailingBytes(n) => write!(f, "Trailing {n} bytes after canonical root."),
            Self::ExpectedTaggedRecord => write!(f, "Expected a canonical tagged record list."),
            Self::UnexpectedRecordTag { expected, got } => {
                write!(f, "Expected record tag \"{expected}\", got \"{got}\".")
            }
            Self::MalformedRecordField => write!(f, "Malformed record field pair."),
            Self::NonCanonicalOrDuplicateKey { prev, key } => {
                write!(
                    f,
                    "Non-canonical or duplicate record key \"{key}\" after \"{prev}\"."
                )
            }
        }
    }
}

impl std::error::Error for CanonicalError {}

/// Build a canonical tagged record `(tag (k1 v1) (k2 v2) ...)` with keys sorted strictly
/// by UTF-8 byte order (identical to Rust `str::cmp` / Unicode scalar value order) and no duplicates.
pub fn c_record<I, K>(tag: impl Into<String>, fields: I) -> Result<CanonicalValue, CanonicalError>
where
    I: IntoIterator<Item = (K, CanonicalValue)>,
    K: Into<String>,
{
    let mut sorted: BTreeMap<String, CanonicalValue> = BTreeMap::new();
    for (k, v) in fields {
        let key = k.into();
        if sorted.contains_key(&key) {
            return Err(CanonicalError::NonCanonicalOrDuplicateKey {
                prev: key.clone(),
                key,
            });
        }
        sorted.insert(key, v);
    }
    let mut items = Vec::with_capacity(1 + sorted.len());
    items.push(CanonicalValue::Sym(tag.into()));
    for (k, v) in sorted {
        items.push(CanonicalValue::List(vec![CanonicalValue::Kw(k), v]));
    }
    Ok(CanonicalValue::List(items))
}

/// Encode a `CanonicalValue` into `csexp1` bytes using default `MAX_CANONICAL_DEPTH`.
pub fn encode_canonical(value: &CanonicalValue) -> Result<Vec<u8>, CanonicalError> {
    encode_canonical_with_limit(value, MAX_CANONICAL_DEPTH)
}

/// Encode a `CanonicalValue` into `csexp1` bytes with a configurable nesting depth limit.
pub fn encode_canonical_with_limit(
    value: &CanonicalValue,
    max_depth: usize,
) -> Result<Vec<u8>, CanonicalError> {
    let mut out = Vec::with_capacity(256);
    encode_node(value, 0, max_depth, &mut out)?;
    Ok(out)
}

fn write_atom(out: &mut Vec<u8>, tag: u8, payload: &[u8]) {
    let total_len = 1usize + payload.len();
    // Write ASCII decimal byte length without intermediate String allocation.
    let mut digits = [0u8; 20];
    let mut n = total_len;
    let mut idx = digits.len();
    while n > 0 {
        idx -= 1;
        digits[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    out.extend_from_slice(&digits[idx..]);
    out.push(b':');
    out.push(tag);
    out.extend_from_slice(payload);
}

fn encode_node(
    node: &CanonicalValue,
    depth: usize,
    max_depth: usize,
    out: &mut Vec<u8>,
) -> Result<(), CanonicalError> {
    if depth > max_depth {
        return Err(CanonicalError::DepthExceeded { max: max_depth });
    }
    match node {
        CanonicalValue::List(items) => {
            out.push(b'(');
            for item in items {
                encode_node(item, depth + 1, max_depth, out)?;
            }
            out.push(b')');
        }
        CanonicalValue::Sym(s) => write_atom(out, b's', s.as_bytes()),
        CanonicalValue::Kw(s) => write_atom(out, b'k', s.as_bytes()),
        CanonicalValue::Str(s) => write_atom(out, b't', s.as_bytes()),
        CanonicalValue::Bytes(b) => write_atom(out, b'b', b),
        CanonicalValue::Num(v) => {
            if !v.is_finite() {
                return Err(CanonicalError::NonFiniteFloat);
            }
            let normalized = if *v == 0.0 { 0.0_f64 } else { *v };
            write_atom(out, b'n', &normalized.to_be_bytes());
        }
        CanonicalValue::Int(v) => {
            write_atom(out, b'i', &v.to_be_bytes());
        }
        CanonicalValue::Bool(false) => write_atom(out, b'0', &[]),
        CanonicalValue::Bool(true) => write_atom(out, b'1', &[]),
        CanonicalValue::Null => write_atom(out, b'z', &[]),
    }
    Ok(())
}

/// Decode `csexp1` bytes using default `MAX_CANONICAL_DEPTH` and `MAX_CANONICAL_BYTES`.
pub fn decode_canonical(bytes: &[u8]) -> Result<CanonicalValue, CanonicalError> {
    decode_canonical_with_limits(bytes, MAX_CANONICAL_DEPTH, MAX_CANONICAL_BYTES)
}

/// Decode `csexp1` bytes with explicit nesting depth and payload byte limits.
pub fn decode_canonical_with_limits(
    bytes: &[u8],
    max_depth: usize,
    max_bytes: usize,
) -> Result<CanonicalValue, CanonicalError> {
    if bytes.is_empty() {
        return Err(CanonicalError::EmptyPayload);
    }
    if bytes.len() > max_bytes {
        return Err(CanonicalError::PayloadTooLarge {
            len: bytes.len(),
            max: max_bytes,
        });
    }
    let mut pos = 0usize;
    let root = decode_node(bytes, &mut pos, 0, max_depth)?;
    if pos != bytes.len() {
        return Err(CanonicalError::TrailingBytes(bytes.len() - pos));
    }
    Ok(root)
}

fn decode_node(
    bytes: &[u8],
    pos: &mut usize,
    depth: usize,
    max_depth: usize,
) -> Result<CanonicalValue, CanonicalError> {
    if depth > max_depth {
        return Err(CanonicalError::DepthExceeded { max: max_depth });
    }
    if *pos >= bytes.len() {
        return Err(CanonicalError::UnexpectedEof);
    }
    let first = bytes[*pos];
    if first == b'(' {
        *pos += 1;
        let mut items = Vec::new();
        loop {
            if *pos >= bytes.len() {
                return Err(CanonicalError::UnclosedList);
            }
            if bytes[*pos] == b')' {
                *pos += 1;
                return Ok(CanonicalValue::List(items));
            }
            items.push(decode_node(bytes, pos, depth + 1, max_depth)?);
        }
    }

    if !first.is_ascii_digit() {
        return Err(CanonicalError::InvalidFramingByte(first));
    }
    if first == b'0' && bytes.get(*pos + 1) != Some(&b':') {
        return Err(CanonicalError::LeadingZeroLength);
    }

    let start = *pos;
    let mut len = 0usize;
    while *pos < bytes.len() && bytes[*pos].is_ascii_digit() {
        let digit = (bytes[*pos] - b'0') as usize;
        len = len
            .checked_mul(10)
            .and_then(|v| v.checked_add(digit))
            .ok_or(CanonicalError::LengthOverflow)?;
        if len > bytes.len() {
            return Err(CanonicalError::LengthOverflow);
        }
        *pos += 1;
    }

    if *pos == start || bytes.get(*pos) != Some(&b':') {
        return Err(CanonicalError::MissingColon);
    }
    *pos += 1;

    if len < 1 || bytes.len() - *pos < len {
        return Err(CanonicalError::TruncatedOrEmptyAtom);
    }

    let tag = bytes[*pos];
    let payload = &bytes[*pos + 1..*pos + len];
    *pos += len;

    match tag {
        b's' => {
            let s = std::str::from_utf8(payload).map_err(|_| CanonicalError::InvalidUtf8)?;
            Ok(CanonicalValue::Sym(s.to_owned()))
        }
        b'k' => {
            let s = std::str::from_utf8(payload).map_err(|_| CanonicalError::InvalidUtf8)?;
            Ok(CanonicalValue::Kw(s.to_owned()))
        }
        b't' => {
            let s = std::str::from_utf8(payload).map_err(|_| CanonicalError::InvalidUtf8)?;
            Ok(CanonicalValue::Str(s.to_owned()))
        }
        b'b' => Ok(CanonicalValue::Bytes(payload.to_vec())),
        b'n' => {
            if payload.len() != 8 {
                return Err(CanonicalError::InvalidFloatLength(payload.len()));
            }
            let raw: [u8; 8] = payload.try_into().unwrap();
            let val = f64::from_be_bytes(raw);
            if !val.is_finite() {
                return Err(CanonicalError::NonFiniteFloat);
            }
            if val.to_bits() == (-0.0_f64).to_bits() {
                return Err(CanonicalError::NegativeZeroFloat);
            }
            Ok(CanonicalValue::Num(val))
        }
        b'i' => {
            if payload.len() != 8 {
                return Err(CanonicalError::InvalidIntLength(payload.len()));
            }
            let raw: [u8; 8] = payload.try_into().unwrap();
            Ok(CanonicalValue::Int(i64::from_be_bytes(raw)))
        }
        b'0' => {
            if !payload.is_empty() {
                return Err(CanonicalError::NonEmptyUnitAtom(tag));
            }
            Ok(CanonicalValue::Bool(false))
        }
        b'1' => {
            if !payload.is_empty() {
                return Err(CanonicalError::NonEmptyUnitAtom(tag));
            }
            Ok(CanonicalValue::Bool(true))
        }
        b'z' => {
            if !payload.is_empty() {
                return Err(CanonicalError::NonEmptyUnitAtom(tag));
            }
            Ok(CanonicalValue::Null)
        }
        other => Err(CanonicalError::UnknownAtomTag(other)),
    }
}

/// Decoded canonical tagged record `(tag (k1 v1) ...)`.
#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalRecord<'a> {
    pub tag: &'a str,
    pub keys: Vec<&'a str>,
    pub fields: BTreeMap<&'a str, &'a CanonicalValue>,
}

/// Read and validate a canonical tagged record `(tag (k1 v1) ...)`, enforcing strictly
/// ascending UTF-8 byte order on keys (which also guarantees uniqueness).
pub fn read_canonical_record<'a>(
    value: &'a CanonicalValue,
    expected_tag: Option<&str>,
) -> Result<CanonicalRecord<'a>, CanonicalError> {
    let items = match value {
        CanonicalValue::List(items) if !items.is_empty() => items,
        _ => return Err(CanonicalError::ExpectedTaggedRecord),
    };
    let tag = match &items[0] {
        CanonicalValue::Sym(s) => s.as_str(),
        _ => return Err(CanonicalError::ExpectedTaggedRecord),
    };
    if let Some(expected) = expected_tag {
        if tag != expected {
            return Err(CanonicalError::UnexpectedRecordTag {
                expected: expected.to_owned(),
                got: tag.to_owned(),
            });
        }
    }

    let mut keys = Vec::with_capacity(items.len() - 1);
    let mut fields = BTreeMap::new();
    let mut prev_key: Option<&str> = None;

    for entry in &items[1..] {
        let pair = match entry {
            CanonicalValue::List(pair) if pair.len() == 2 => pair,
            _ => return Err(CanonicalError::MalformedRecordField),
        };
        let key = match &pair[0] {
            CanonicalValue::Kw(k) => k.as_str(),
            _ => return Err(CanonicalError::MalformedRecordField),
        };
        if let Some(prev) = prev_key {
            // Strict UTF-8 byte order (identical to Unicode scalar value order).
            if prev.as_bytes() >= key.as_bytes() {
                return Err(CanonicalError::NonCanonicalOrDuplicateKey {
                    prev: prev.to_owned(),
                    key: key.to_owned(),
                });
            }
        }
        prev_key = Some(key);
        keys.push(key);
        fields.insert(key, &pair[1]);
    }

    Ok(CanonicalRecord { tag, keys, fields })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn all_nine_atom_types_are_collision_free_and_roundtrip() {
        let samples = vec![
            CanonicalValue::Sym("abc".into()),
            CanonicalValue::Kw("abc".into()),
            CanonicalValue::Str("abc".into()),
            CanonicalValue::Bytes(b"abc".to_vec()),
            CanonicalValue::Num(1.0),
            CanonicalValue::Int(1),
            CanonicalValue::Bool(true),
            CanonicalValue::Bool(false),
            CanonicalValue::Null,
        ];
        let mut encoded_set = HashSet::new();
        for val in &samples {
            let bytes = encode_canonical(val).unwrap();
            assert!(encoded_set.insert(bytes.clone()));
            let decoded = decode_canonical(&bytes).unwrap();
            assert_eq!(&decoded, val);
            assert_eq!(encode_canonical(&decoded).unwrap(), bytes);
        }
        assert_eq!(encoded_set.len(), samples.len());
    }

    #[test]
    fn float64_canonicalization_and_rejections() {
        // -0.0 canonicalizes to +0.0 on encode
        let neg_zero_enc = encode_canonical(&CanonicalValue::Num(-0.0)).unwrap();
        let pos_zero_enc = encode_canonical(&CanonicalValue::Num(0.0)).unwrap();
        assert_eq!(neg_zero_enc, pos_zero_enc);
        assert_eq!(pos_zero_enc, [b'9', b':', b'n', 0, 0, 0, 0, 0, 0, 0, 0]);

        // Wire -0.0 is strictly rejected on decode
        let wire_neg_zero = [b'9', b':', b'n', 0x80, 0, 0, 0, 0, 0, 0, 0];
        assert_eq!(
            decode_canonical(&wire_neg_zero),
            Err(CanonicalError::NegativeZeroFloat)
        );

        // Non-finite floats rejected on encode
        assert_eq!(
            encode_canonical(&CanonicalValue::Num(f64::NAN)),
            Err(CanonicalError::NonFiniteFloat)
        );
        assert_eq!(
            encode_canonical(&CanonicalValue::Num(f64::INFINITY)),
            Err(CanonicalError::NonFiniteFloat)
        );
        assert_eq!(
            encode_canonical(&CanonicalValue::Num(f64::NEG_INFINITY)),
            Err(CanonicalError::NonFiniteFloat)
        );

        // Non-finite float bit patterns rejected on decode (qNaN, sNaN, -qNaN, +Inf, -Inf)
        for bits in [
            0x7ff8_0000_0000_0000u64,
            0x7ff0_0000_0000_0001u64,
            0xfff8_0000_0000_0000u64,
            0x7ff0_0000_0000_0000u64,
            0xfff0_0000_0000_0000u64,
        ] {
            let mut wire = b"9:n".to_vec();
            wire.extend_from_slice(&bits.to_be_bytes());
            assert_eq!(decode_canonical(&wire), Err(CanonicalError::NonFiniteFloat));
        }

        // Subnormal float round-trips losslessly
        let subnormal = f64::from_bits(1);
        let enc = encode_canonical(&CanonicalValue::Num(subnormal)).unwrap();
        assert_eq!(
            decode_canonical(&enc).unwrap(),
            CanonicalValue::Num(subnormal)
        );
    }

    #[test]
    fn int64_extremes_roundtrip() {
        for v in [i64::MIN, -1, 0, 1, 2, i64::MAX] {
            let enc = encode_canonical(&CanonicalValue::Int(v)).unwrap();
            assert_eq!(&enc[..3], b"9:i");
            assert_eq!(&enc[3..], &v.to_be_bytes());
            assert_eq!(decode_canonical(&enc).unwrap(), CanonicalValue::Int(v));
        }
    }

    #[test]
    fn utf8_exact_preservation_bom_nfc_nfd_and_invalid_utf8_rejection() {
        // Leading U+FEFF BOM preserved verbatim
        let bom = "\u{FEFF}hello";
        let enc = encode_canonical(&CanonicalValue::Str(bom.into())).unwrap();
        assert_eq!(
            decode_canonical(&enc).unwrap(),
            CanonicalValue::Str(bom.into())
        );

        // NFC vs NFD bytes stay distinct (no Unicode normalization)
        let nfc = encode_canonical(&CanonicalValue::Str("Caf\u{00e9}".into())).unwrap();
        let nfd = encode_canonical(&CanonicalValue::Str("Cafe\u{0301}".into())).unwrap();
        assert_ne!(nfc, nfd);

        // Overlong UTF-8 (0xC0 0x80) and CESU-8 UTF-16 surrogate (0xED 0xA0 0x80) rejected
        for bad in [&[0xc0u8, 0x80][..], &[0xed, 0xa0, 0x80][..], &[0xff][..]] {
            for tag in *b"skt" {
                let mut wire = format!("{}:", 1 + bad.len()).into_bytes();
                wire.push(tag);
                wire.extend_from_slice(bad);
                assert_eq!(decode_canonical(&wire), Err(CanonicalError::InvalidUtf8));
            }
            // Same bytes ARE allowed in raw 'b' atom
            let mut wire = format!("{}:b", 1 + bad.len()).into_bytes();
            wire.extend_from_slice(bad);
            assert_eq!(
                decode_canonical(&wire).unwrap(),
                CanonicalValue::Bytes(bad.to_vec())
            );
        }
    }

    #[test]
    fn malformed_framing_lengths_and_limits_rejected() {
        assert_eq!(decode_canonical(b""), Err(CanonicalError::EmptyPayload));
        assert_eq!(
            decode_canonical(b"02:sa"),
            Err(CanonicalError::LeadingZeroLength)
        );
        assert_eq!(
            decode_canonical(b"00:z"),
            Err(CanonicalError::LeadingZeroLength)
        );
        assert_eq!(
            decode_canonical(b"0:"),
            Err(CanonicalError::TruncatedOrEmptyAtom)
        );
        assert_eq!(
            decode_canonical(b"1:"),
            Err(CanonicalError::TruncatedOrEmptyAtom)
        );
        assert_eq!(
            decode_canonical(b"5:tabc"),
            Err(CanonicalError::TruncatedOrEmptyAtom)
        );
        assert_eq!(
            decode_canonical(b"2:sa "),
            Err(CanonicalError::TrailingBytes(1))
        );
        assert_eq!(
            decode_canonical(b"2:xa"),
            Err(CanonicalError::UnknownAtomTag(b'x'))
        );
        assert_eq!(decode_canonical(b"("), Err(CanonicalError::UnclosedList));
        assert_eq!(
            decode_canonical(b")"),
            Err(CanonicalError::InvalidFramingByte(b')'))
        );
        assert_eq!(
            decode_canonical(b"2:z!"),
            Err(CanonicalError::NonEmptyUnitAtom(b'z'))
        );
        assert_eq!(
            decode_canonical(b"2:0!"),
            Err(CanonicalError::NonEmptyUnitAtom(b'0'))
        );
        assert_eq!(
            decode_canonical(b"2:1!"),
            Err(CanonicalError::NonEmptyUnitAtom(b'1'))
        );
        assert_eq!(
            decode_canonical(b"5:i1234"),
            Err(CanonicalError::InvalidIntLength(4))
        );
        assert_eq!(
            decode_canonical(b"5:n1234"),
            Err(CanonicalError::InvalidFloatLength(4))
        );
        assert_eq!(
            decode_canonical(b"99999999999999999999999999:z"),
            Err(CanonicalError::LengthOverflow)
        );

        // Exact depth boundary: depth 256 allowed, depth 257 rejected (matches canonical.ts)
        let mut depth_256 = vec![b'('; MAX_CANONICAL_DEPTH];
        depth_256.extend_from_slice(b"1:z");
        depth_256.extend(std::iter::repeat_n(b')', MAX_CANONICAL_DEPTH));
        let decoded = decode_canonical(&depth_256).unwrap();
        assert_eq!(encode_canonical(&decoded).unwrap(), depth_256);

        let mut depth_257 = vec![b'('; MAX_CANONICAL_DEPTH + 1];
        depth_257.extend_from_slice(b"1:z");
        depth_257.extend(std::iter::repeat_n(b')', MAX_CANONICAL_DEPTH + 1));
        assert_eq!(
            decode_canonical(&depth_257),
            Err(CanonicalError::DepthExceeded {
                max: MAX_CANONICAL_DEPTH
            })
        );

        // Payload byte limit enforcement
        assert_eq!(
            decode_canonical_with_limits(b"1:z", MAX_CANONICAL_DEPTH, 2),
            Err(CanonicalError::PayloadTooLarge { len: 3, max: 2 })
        );
    }

    #[test]
    fn utf8_vs_utf16_record_key_ordering_edge_case() {
        // U+E000 (UTF-8: EE 80 80, UTF-16: E000) vs U+1F600 (UTF-8: F0 9F 98 80, UTF-16: D83D DE00).
        // Under UTF-8 byte order (the documented csexp1 spec & independent.ts): U+E000 < U+1F600.
        // Under JS UTF-16 `<` (as currently written in canonical.ts): U+1F600 < U+E000.
        let high_bmp = "\u{E000}";
        let supplementary = "\u{1F600}";
        assert!(high_bmp.as_bytes() < supplementary.as_bytes());

        let rec = c_record(
            "demo@1",
            [
                (supplementary, CanonicalValue::Int(2)),
                (high_bmp, CanonicalValue::Int(1)),
            ],
        )
        .unwrap();
        let parsed = read_canonical_record(&rec, Some("demo@1")).unwrap();
        assert_eq!(parsed.keys, vec![high_bmp, supplementary]);

        // JS UTF-16 order (supplementary before high-BMP) is rejected as non-canonical under UTF-8 order.
        let utf16_ordered = CanonicalValue::List(vec![
            CanonicalValue::Sym("demo@1".into()),
            CanonicalValue::List(vec![
                CanonicalValue::Kw(supplementary.into()),
                CanonicalValue::Int(2),
            ]),
            CanonicalValue::List(vec![
                CanonicalValue::Kw(high_bmp.into()),
                CanonicalValue::Int(1),
            ]),
        ]);
        assert!(matches!(
            read_canonical_record(&utf16_ordered, Some("demo@1")),
            Err(CanonicalError::NonCanonicalOrDuplicateKey { .. })
        ));
    }
}
