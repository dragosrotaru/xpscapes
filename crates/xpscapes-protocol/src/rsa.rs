//! RSASSA-PKCS1-v1_5 verification for public attestation data only.
//! RFC 8017, sections 5.2.2, 8.2.2 and 9.2. All arithmetic is variable time.

use std::cmp::Ordering;

// Maximum size of a complete attestation certificate in the protocol.
const MAX_CERT_BYTES: usize = 4096;

/// Both arguments are minimal unsigned big-endian magnitudes. The DER reader
/// checks the sign and removes the necessary INTEGER sign octet first.
pub(crate) fn valid_public_key(modulus: &[u8], exponent: &[u8]) -> bool {
    (256..=MAX_CERT_BYTES).contains(&modulus.len())
        && modulus[0] != 0
        && (modulus.len() > 256 || modulus[0] >= 0x80)
        && modulus[modulus.len() - 1] & 1 != 0
        && (3..=modulus.len()).contains(&exponent.len())
        && exponent[0] != 0
        && (exponent.len() > 3 || exponent >= [1, 0, 1].as_slice())
        && exponent[exponent.len() - 1] & 1 != 0
        && (exponent.len() < modulus.len() || exponent < modulus)
}

/// The caller selects SHA-256 or SHA-384 from the signed protocol structure.
pub(crate) fn verify_pkcs1_v15(modulus: &[u8], exponent: &[u8], digest: &[u8], sig: &[u8]) -> bool {
    if !valid_public_key(modulus, exponent) || sig.len() != modulus.len() || sig >= modulus {
        return false;
    }
    let Some(expected) = encoded_message(modulus.len(), digest) else {
        return false;
    };
    // Compare the entire encoding, including every padding byte and the NULL
    // algorithm parameter. Never parse a digest out of the recovered integer.
    public_power(&words(sig), exponent, &words(modulus)) == words(&expected)
}

// DER DigestInfo headers including the OCTET STRING tag and length.
const SHA256_HEADER: &[u8] = &[
    0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05,
    0x00, 0x04, 0x20,
];
const SHA384_HEADER: &[u8] = &[
    0x30, 0x41, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02, 0x05,
    0x00, 0x04, 0x30,
];

fn encoded_message(len: usize, digest: &[u8]) -> Option<Vec<u8>> {
    let header = match digest.len() {
        32 => SHA256_HEADER,
        48 => SHA384_HEADER,
        _ => return None,
    };
    let info_len = header.len() + digest.len();
    if len < info_len + 11 {
        return None;
    }
    let mut encoded = vec![0, 1];
    encoded.resize(len - info_len - 1, 0xff);
    encoded.push(0);
    encoded.extend_from_slice(header);
    encoded.extend_from_slice(digest);
    Some(encoded)
}

// Fixed-width integers, least significant word first.
fn words(bytes: &[u8]) -> Vec<u64> {
    bytes
        .rchunks(8)
        .map(|chunk| chunk.iter().fold(0, |n, &b| (n << 8) | u64::from(b)))
        .collect()
}

// (high, low) is less than twice the modulus, so one subtraction suffices.
fn reduce_once(low: &mut [u64], high: u64, modulus: &[u64]) {
    if high == 0 && low.iter().rev().cmp(modulus.iter().rev()) == Ordering::Less {
        return;
    }
    let mut borrow = 0_u64;
    for (x, &n) in low.iter_mut().zip(modulus) {
        let (v, b1) = x.overflowing_sub(n);
        let (v, b2) = v.overflowing_sub(borrow);
        *x = v;
        borrow = u64::from(b1 || b2);
    }
    debug_assert_eq!(high, borrow);
}

// Add factor * input into the low words of a wider accumulator.
fn add_multiple(acc: &mut [u64], input: &[u64], factor: u64) {
    let mut carry = 0_u128;
    for (slot, &x) in acc.iter_mut().zip(input) {
        let next = u128::from(factor) * u128::from(x) + u128::from(*slot) + carry;
        *slot = next as u64;
        carry = next >> 64;
    }
    for slot in &mut acc[input.len()..] {
        if carry == 0 {
            break;
        }
        carry += u128::from(*slot);
        *slot = carry as u64;
        carry >>= 64;
    }
    debug_assert_eq!(carry, 0);
}

// Compute a*b/R modulo n, where R = 2^(64 * n.len()). Each step adds a
// multiple of n that zeroes the current low word before advancing one word.
fn montgomery(a: &[u64], b: &[u64], n: &[u64], neg_inverse: u64) -> Vec<u64> {
    let len = n.len();
    let mut acc = vec![0; 2 * len + 1];
    for (i, &word) in a.iter().enumerate() {
        let current = &mut acc[i..];
        add_multiple(current, b, word);
        let factor = current[0].wrapping_mul(neg_inverse);
        add_multiple(current, n, factor);
        debug_assert_eq!(current[0], 0);
    }
    let high = acc[2 * len];
    let mut result = acc[len..2 * len].to_vec();
    reduce_once(&mut result, high, n);
    result
}

fn public_power(signature: &[u64], exponent: &[u8], n: &[u64]) -> Vec<u64> {
    // Newton iteration doubles the number of correct bits from 1 to 64.
    let mut inverse = 1_u64;
    for _ in 0..6 {
        inverse = inverse.wrapping_mul(2_u64.wrapping_sub(n[0].wrapping_mul(inverse)));
    }
    let neg_inverse = inverse.wrapping_neg();

    // Convert the signature to signature * R mod n by repeated doubling.
    let mut base = signature.to_vec();
    for _ in 0..64 * n.len() {
        let mut carry = 0;
        for word in &mut base {
            let high = *word >> 63;
            *word = (*word << 1) | carry;
            carry = high;
        }
        reduce_once(&mut base, carry, n);
    }

    // The first set bit accounts for the initial copy of the base.
    let mut power = base.clone();
    let start = exponent[0].leading_zeros() as usize + 1;
    for bit in start..8 * exponent.len() {
        power = montgomery(&power, &power, n, neg_inverse);
        if exponent[bit / 8] & (0x80 >> (bit % 8)) != 0 {
            power = montgomery(&power, &base, n, neg_inverse);
        }
    }
    let mut one = vec![0; n.len()];
    one[0] = 1;
    montgomery(&power, &one, n, neg_inverse)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_public_magnitude_limits() {
        let mut n = [0xff; 256];
        let e = [1, 0, 1];
        assert!(valid_public_key(&n, &e));
        assert!(!valid_public_key(&n, &[]));
        assert!(!valid_public_key(&n, &[0, 1, 0, 1]));
        assert!(!valid_public_key(&n, &[0xff, 0xff]));
        assert!(!valid_public_key(&n, &[1, 0, 2]));
        assert!(!valid_public_key(&n, &n));
        assert!(!verify_pkcs1_v15(&n, &e, &[0; 32], &n));
        assert!(!verify_pkcs1_v15(&n, &e, &[0; 32], &n[1..]));
        n[0] = 0x7f;
        assert!(!valid_public_key(&n, &e));
        n[0] = 0x80;
        n[255] = 0xfe;
        assert!(!valid_public_key(&n, &e));
    }

    #[test]
    fn digest_info_and_padding_are_exact() {
        for (size, oid) in [(32, 1), (48, 2)] {
            let hash = vec![0x42; size];
            let len = size + 19 + 11;
            assert!(encoded_message(len - 1, &hash).is_none());
            let em = encoded_message(len, &hash).unwrap();
            assert_eq!(em.len(), len);
            assert_eq!(&em[..2], &[0, 1]);
            assert_eq!(&em[2..10], &[0xff; 8]);
            assert_eq!(&em[10..13], &[0, 0x30, (size + 17) as u8]);
            assert_eq!(&em[25..30], &[oid, 5, 0, 4, size as u8]);
            assert_eq!(&em[30..], hash.as_slice());
        }
        assert!(encoded_message(256, &[0; 64]).is_none());
    }

    #[test]
    fn public_power_handles_word_boundaries() {
        let modulus = [u64::MAX - 58, u64::MAX];
        let minus_one = [modulus[0] - 1, modulus[1]];
        assert_eq!(public_power(&minus_one, &[1, 0, 1], &modulus), minus_one);
        assert_eq!(public_power(&minus_one, &[2], &modulus), [1, 0]);
        assert_eq!(public_power(&[3, 0], &[5], &modulus), [243, 0]);
    }
}
