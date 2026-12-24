//! Only a byte string and two COSE key shapes are allowed here. Each has a
//! unique canonical encoding, so no general CBOR parser is needed.

use super::{ensure, Check};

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
pub(super) fn match_cose(cose: &[u8], point: &[u8]) -> Check<()> {
    let matches = match point.len() {
        32 => {
            // OKP, EdDSA, Ed25519, x
            let header = [0xa4, 1, 1, 3, 0x27, 0x20, 6, 0x21, 0x58, 32];
            cose.strip_prefix(&header) == Some(point)
        }
        65 => {
            // EC2, ES256, P-256, x, y
            let header = [0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32];
            let y = [0x22, 0x58, 32];
            cose.strip_prefix(&header)
                .and_then(|rest| rest.strip_prefix(&point[1..33]))
                .and_then(|rest| rest.strip_prefix(&y))
                == Some(&point[33..])
        }
        _ => false,
    };
    ensure(
        matches,
        "The canonical COSE key must match the SSH device key.",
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
}
