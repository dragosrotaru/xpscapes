//! Canonical CBOR byte string, COSE key prefix, and bounded CTAP2 authenticatorData extensions.

use super::{ensure, Check};

const MAX_EXTENSIONS_BYTES: usize = 256;
const MAX_EXTENSION_DEPTH: usize = 3;

pub(super) fn byte_string(input: &[u8]) -> Check<&[u8]> {
    // An attestation is at most 8 KiB, so longer headers cannot be minimal.
    let (size, data) = match input {
        [n @ 0x40..=0x57, rest @ ..] => (usize::from(n - 0x40), rest),
        [0x58, n @ 24..=255, rest @ ..] => (usize::from(*n), rest),
        [0x59, hi @ 1..=255, lo, rest @ ..] => (usize::from(u16::from_be_bytes([*hi, *lo])), rest),
        _ => return Err("Expected a canonical CBOR byte string.".into()),
    };
    ensure(size == data.len(), "Wrong CBOR byte string length.")?;
    Ok(data)
}

// The caller has already validated the SSH point encoding and curve.
// Comparing every byte also rejects duplicate, reordered, or extra keys.
// Returns the remaining bytes after the canonical COSE_Key (must be empty unless ED is set).
pub(super) fn match_cose_prefix<'a>(cose: &'a [u8], point: &[u8]) -> Check<&'a [u8]> {
    let trailing = match point.len() {
        32 => {
            // OKP, EdDSA, Ed25519, x
            let header = [0xa4, 1, 1, 3, 0x27, 0x20, 6, 0x21, 0x58, 32];
            cose.strip_prefix(&header)
                .and_then(|rest| rest.strip_prefix(point))
        }
        65 => {
            // EC2, ES256, P-256, x, y
            let header = [0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32];
            let y = [0x22, 0x58, 32];
            cose.strip_prefix(&header)
                .and_then(|rest| rest.strip_prefix(&point[1..33]))
                .and_then(|rest| rest.strip_prefix(&y))
                .and_then(|rest| rest.strip_prefix(&point[33..]))
        }
        _ => None,
    };
    trailing.ok_or_else(|| "The canonical COSE key must match the SSH device key.".into())
}

fn read_uint_arg(bytes: &[u8], pos: usize, ai: u8) -> Check<(u64, usize)> {
    match ai {
        0..=23 => Ok((u64::from(ai), pos)),
        24 => {
            let v = *bytes.get(pos).ok_or("The CBOR 1-byte argument is cut short.")?;
            ensure(v >= 24, "Non-canonical CBOR 1-byte argument.")?;
            Ok((u64::from(v), pos + 1))
        }
        25 => {
            let slice = bytes
                .get(pos..pos + 2)
                .ok_or("The CBOR 2-byte argument is cut short.")?;
            let v = u16::from_be_bytes([slice[0], slice[1]]);
            ensure(v >= 256, "Non-canonical CBOR 2-byte argument.")?;
            Ok((u64::from(v), pos + 2))
        }
        26 => {
            let slice = bytes
                .get(pos..pos + 4)
                .ok_or("The CBOR 4-byte argument is cut short.")?;
            let v = u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]);
            ensure(v >= 65536, "Non-canonical CBOR 4-byte argument.")?;
            Ok((u64::from(v), pos + 4))
        }
        27 => {
            let slice = bytes
                .get(pos..pos + 8)
                .ok_or("The CBOR 8-byte argument is cut short.")?;
            let v = u64::from_be_bytes(slice.try_into().unwrap());
            ensure(v > u64::from(u32::MAX), "Non-canonical CBOR 8-byte argument.")?;
            ensure(v <= (1u64 << 53) - 1, "CBOR integer exceeds safe integer range.")?;
            Ok((v, pos + 8))
        }
        31 => Err("Indefinite-length CBOR is not allowed.".into()),
        _ => Err("Reserved CBOR additional information is not allowed.".into()),
    }
}

fn check_ext_item(bytes: &[u8], pos: usize, depth: usize, require_non_empty_text: bool) -> Check<usize> {
    let initial = *bytes.get(pos).ok_or("The CBOR input is cut short.")?;
    let major = initial >> 5;
    let ai = initial & 0x1f;
    if require_non_empty_text {
        ensure(
            major == 3,
            "The authenticatorData extension keys must be non-empty UTF-8 text strings.",
        )?;
    }
    match major {
        6 => Err("CBOR tags are not allowed.".into()),
        7 => match ai {
            20 | 21 => Ok(pos + 1),
            _ => Err("CBOR floats and simple values are not allowed.".into()),
        },
        0 => {
            let (_, next) = read_uint_arg(bytes, pos + 1, ai)?;
            Ok(next)
        }
        1 => {
            let (arg, next) = read_uint_arg(bytes, pos + 1, ai)?;
            ensure(arg <= (1u64 << 53) - 2, "CBOR negative integer exceeds safe integer range.")?;
            Ok(next)
        }
        2 => {
            let (arg, next) = read_uint_arg(bytes, pos + 1, ai)?;
            let len = usize::try_from(arg).map_err(|_| "The CBOR byte string is cut short.")?;
            ensure(len <= bytes.len().saturating_sub(next), "The CBOR byte string is cut short.")?;
            Ok(next + len)
        }
        3 => {
            let (arg, next) = read_uint_arg(bytes, pos + 1, ai)?;
            let len = usize::try_from(arg).map_err(|_| "The CBOR text string is cut short.")?;
            if require_non_empty_text {
                ensure(
                    len > 0,
                    "The authenticatorData extension keys must be non-empty UTF-8 text strings.",
                )?;
            }
            let slice = bytes
                .get(next..next.checked_add(len).ok_or("The CBOR text string is cut short.")?)
                .ok_or("The CBOR text string is cut short.")?;
            std::str::from_utf8(slice).map_err(|_| "The CBOR text string is not valid UTF-8.")?;
            Ok(next + len)
        }
        4 => {
            let next_depth = depth + 1;
            ensure(next_depth <= MAX_EXTENSION_DEPTH, "CBOR nesting depth exceeds maximum.")?;
            let (arg, mut at) = read_uint_arg(bytes, pos + 1, ai)?;
            let count = usize::try_from(arg).map_err(|_| "The CBOR array is cut short.")?;
            ensure(count <= bytes.len().saturating_sub(at), "The CBOR array is cut short.")?;
            for _ in 0..count {
                at = check_ext_item(bytes, at, next_depth, false)?;
            }
            Ok(at)
        }
        5 => {
            let next_depth = depth + 1;
            ensure(next_depth <= MAX_EXTENSION_DEPTH, "CBOR nesting depth exceeds maximum.")?;
            let (arg, mut at) = read_uint_arg(bytes, pos + 1, ai)?;
            let count = usize::try_from(arg).map_err(|_| "The CBOR map is cut short.")?;
            ensure(
                count <= bytes.len().saturating_sub(at) / 2,
                "The CBOR map is cut short.",
            )?;
            let mut prev_key: Option<&[u8]> = None;
            for _ in 0..count {
                let key_start = at;
                at = check_ext_item(bytes, at, next_depth, depth == 0)?;
                let raw_key = &bytes[key_start..at];
                if let Some(prev) = prev_key {
                    ensure(
                        prev < raw_key,
                        "The CBOR map keys are duplicate or not in canonical order.",
                    )?;
                }
                prev_key = Some(raw_key);
                at = check_ext_item(bytes, at, next_depth, false)?;
            }
            Ok(at)
        }
        _ => unreachable!(),
    }
}

pub(super) fn check_extensions(input: &[u8]) -> Check<()> {
    ensure(
        !input.is_empty(),
        "The authenticatorData ED flag is set but extension data is missing.",
    )?;
    ensure(
        input.len() <= MAX_EXTENSIONS_BYTES,
        "The authenticatorData extension data exceeds 256 bytes.",
    )?;
    ensure(
        input[0] >> 5 == 5,
        "The authenticatorData extension data must be a CBOR map.",
    )?;
    let (count, _) = read_uint_arg(input, 1, input[0] & 0x1f)?;
    ensure(count > 0, "The authenticatorData extension map must not be empty.")?;
    let end = check_ext_item(input, 0, 0, false)?;
    ensure(
        end == input.len(),
        "The authenticatorData extension data has trailing bytes.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_minimal_lengths() {
        assert_eq!(byte_string(&[0x41, 0x00]).unwrap(), &[0]);
        for malformed in [
            &[0x58, 1, 0][..],
            &[0x59, 0, 1, 0],
            &[0x5f],
            &[0x40, 0],
            &[0x41],
        ] {
            assert!(byte_string(malformed).is_err());
        }
    }

    #[test]
    fn ctap2_extensions_strict_canonical_rules() {
        // { "credProtect": 3, "hmac-secret": true }
        let mut valid = vec![0xa2, 0x6b];
        valid.extend_from_slice(b"credProtect");
        valid.push(0x03);
        valid.push(0x6b);
        valid.extend_from_slice(b"hmac-secret");
        valid.push(0xf5);
        assert!(check_extensions(&valid).is_ok());

        for bad in [
            &[][..],                                           // missing
            &[0xa0],                                           // empty map
            &[0xa1, 0x60, 0x01],                               // empty text key
            &[0xa1, 0x01, 0x01],                               // int key
            &[0xa2, 0x61, b'b', 0x01, 0x61, b'a', 0x02],       // out-of-order keys
            &[0xa2, 0x61, b'a', 0x01, 0x61, b'a', 0x02],       // duplicate keys
            &[0xa1, 0x61, b'a', 0xf6],                         // null simple value
            &[0xa1, 0x61, b'a', 0x01, 0x00],                   // trailing byte
            &[0x01],                                           // not a map
        ] {
            assert!(check_extensions(bad).is_err(), "expected err for {bad:02x?}");
        }
    }
}
