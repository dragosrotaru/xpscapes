//! Pure ML-DSA verification for the offline compatibility checker.
//! Algorithm numbers refer to NIST FIPS 204, https://doi.org/10.6028/NIST.FIPS.204.
//! All inputs are public. This code is unsuitable for operations on secret keys.

use crate::shake::{shake128, shake256};

const N: usize = 256;
const Q: i64 = 8_380_417;
const D: u32 = 13;
type Poly = [i64; N];

struct Params {
    k: usize,
    l: usize,
    tau: usize,
    beta: i64,
    z_bits: usize,
    gamma2: i64,
    omega: usize,
    challenge_bytes: usize,
    w1_bits: usize,
}

impl Params {
    // Tables 1 and 2. Each supported public key length selects exactly one suite.
    fn for_public(bytes: usize) -> Option<Self> {
        match bytes {
            1312 => Some(Self {
                k: 4,
                l: 4,
                tau: 39,
                beta: 78,
                z_bits: 18,
                gamma2: (Q - 1) / 88,
                omega: 80,
                challenge_bytes: 32,
                w1_bits: 6,
            }),
            1952 => Some(Self {
                k: 6,
                l: 5,
                tau: 49,
                beta: 196,
                z_bits: 20,
                gamma2: (Q - 1) / 32,
                omega: 55,
                challenge_bytes: 48,
                w1_bits: 4,
            }),
            _ => None,
        }
    }

    fn signature_bytes(&self) -> usize {
        self.challenge_bytes + self.l * 32 * self.z_bits + self.omega + self.k
    }
}

/// Algorithm 3. Frame the context and message for pure ML-DSA.
pub fn verify(public: &[u8], signature: &[u8], message: &[u8], context: &[u8]) -> bool {
    if context.len() > 255 {
        return false;
    }
    let prefix = [0, context.len() as u8];
    verify_internal(public, signature, &[&prefix[..], context, message].concat())
}

/// Algorithm 8. The internal interface expects M' exactly as supplied.
pub(crate) fn verify_internal(public: &[u8], signature: &[u8], message: &[u8]) -> bool {
    let Some(p) = Params::for_public(public.len()) else {
        return false;
    };
    if signature.len() != p.signature_bytes() {
        return false;
    }
    let (rho, t1) = public.split_at(32);
    let (commitment, rest) = signature.split_at(p.challenge_bytes);
    let (packed_z, packed_h) = rest.split_at(p.l * 32 * p.z_bits);
    let Some(hints) = unpack_hints(packed_h, p.omega, p.k) else {
        return false;
    };

    let gamma1 = 1_i64 << (p.z_bits - 1);
    let mut z_hat = Vec::with_capacity(p.l);
    for chunk in packed_z.chunks_exact(32 * p.z_bits) {
        let mut z = unpack(chunk, p.z_bits);
        for x in &mut z {
            *x = gamma1 - *x;
            if x.abs() >= gamma1 - p.beta {
                return false;
            }
        }
        ntt(&mut z);
        z_hat.push(z);
    }

    let Some(mut c_hat) = sample_in_ball(commitment, p.tau) else {
        return false;
    };
    ntt(&mut c_hat);
    let mut tr = shake256(public, 64);
    tr.extend_from_slice(message);
    let mut transcript = shake256(&tr, 64);

    // Compute A*z - c*t1*2^d one row at a time in the NTT domain.
    for (row, (packed_t1, hint)) in t1.chunks_exact(320).zip(hints).enumerate() {
        let mut w = unpack(packed_t1, 10);
        for x in &mut w {
            *x <<= D;
        }
        ntt(&mut w);
        for (x, c) in w.iter_mut().zip(&c_hat) {
            *x *= -c;
        }
        for (column, z) in z_hat.iter().enumerate() {
            let Some(a) = matrix_entry(rho, row, column) else {
                return false;
            };
            // At most six products of residues below Q fit in an i64.
            for ((x, a), z) in w.iter_mut().zip(a).zip(z) {
                *x += a * z;
            }
        }
        for x in &mut w {
            *x = x.rem_euclid(Q);
        }
        inverse_ntt(&mut w);
        for (x, bit) in w.iter_mut().zip(hint) {
            *x = use_hint(*x, bit, p.gamma2);
        }
        pack_w1(&mut transcript, &w, p.w1_bits);
    }
    shake256(&transcript, p.challenge_bytes).as_slice() == commitment
}

// Algorithms 18 and 19. Coefficients start with their least significant bit.
fn unpack(bytes: &[u8], width: usize) -> Poly {
    debug_assert_eq!(bytes.len(), 32 * width);
    let mut pending = 0_u32;
    let mut bits = 0;
    let mut offset = 0;
    let mut poly = [0; N];
    for x in &mut poly {
        while bits < width {
            pending |= u32::from(bytes[offset]) << bits;
            offset += 1;
            bits += 8;
        }
        *x = i64::from(pending & ((1 << width) - 1));
        pending >>= width;
        bits -= width;
    }
    poly
}

// Algorithm 21. Each row ends at a cumulative index. Unused bytes must be zero.
fn unpack_hints(bytes: &[u8], omega: usize, k: usize) -> Option<Vec<[bool; N]>> {
    if bytes.len() != omega + k {
        return None;
    }
    let (positions, ends) = bytes.split_at(omega);
    let mut start = 0;
    let mut hints = Vec::with_capacity(k);
    for &end in ends {
        let end = usize::from(end);
        let indices = positions.get(start..end)?;
        if indices.windows(2).any(|pair| pair[0] >= pair[1]) {
            return None;
        }
        let mut row = [false; N];
        for &index in indices {
            row[usize::from(index)] = true;
        }
        hints.push(row);
        start = end;
    }
    if positions[start..].iter().any(|&b| b != 0) {
        return None;
    }
    Some(hints)
}

// Algorithm 28. Both widths (4 and 6) produce whole bytes at row boundaries.
fn pack_w1(out: &mut Vec<u8>, w: &Poly, width: usize) {
    let mut pending = 0_u16;
    let mut bits = 0;
    for &x in w {
        pending |= (x as u16) << bits;
        bits += width;
        if bits >= 8 {
            out.push(pending as u8);
            pending >>= 8;
            bits -= 8;
        }
    }
}

// Algorithms 29 and 30. The XOF budgets exceed the Appendix C minima
// of 221 and 894 bytes. Exhaustion causes verification to fail.
fn sample_in_ball(seed: &[u8], tau: usize) -> Option<Poly> {
    let stream = shake256(seed, 2 * 136);
    let (signs, positions) = stream.split_at(8);
    let mut positions = positions.iter().copied().map(usize::from);
    let mut c = [0; N];
    for (bit, i) in (N - tau..N).enumerate() {
        let j = positions.find(|&x| x <= i)?;
        c[i] = c[j];
        c[j] = 1 - 2 * i64::from((signs[bit / 8] >> (bit % 8)) & 1);
    }
    Some(c)
}

// Algorithm 32. ExpandA writes the column first and yields NTT coefficients.
fn matrix_entry(rho: &[u8], row: usize, column: usize) -> Option<Poly> {
    let mut seed = [0; 34];
    seed[..32].copy_from_slice(rho);
    seed[32] = column as u8;
    seed[33] = row as u8;
    let stream = shake128(&seed, 6 * 168);
    let mut values = stream
        .chunks_exact(3)
        .map(|b| i64::from(u32::from_le_bytes([b[0], b[1], b[2] & 127, 0])))
        .filter(|&x| x < Q);
    let mut a = [0; N];
    for x in &mut a {
        *x = values.next()?;
    }
    Some(a)
}

// Algorithms 36 and 40. The centered remainder includes positive gamma2.
// Values that round up to Q - 1 wrap to high part zero.
fn use_hint(x: i64, hint: bool, gamma2: i64) -> i64 {
    let step = 2 * gamma2;
    let modulus = (Q - 1) / step;
    let mut low = x % step;
    if low > gamma2 {
        low -= step;
    }
    let high = if x - low == Q - 1 {
        low -= 1;
        0
    } else {
        (x - low) / step
    };
    if !hint {
        high
    } else if low > 0 {
        (high + 1) % modulus
    } else {
        (high - 1).rem_euclid(modulus)
    }
}

// Algorithms 41 and 42 use powers of 1753 in bit-reversed order.
const ROOTS: Poly = {
    let mut roots = [0; N];
    let mut power = 1;
    let mut i = 0;
    while i < N {
        roots[(i as u8).reverse_bits() as usize] = power;
        power = power * 1753 % Q;
        i += 1;
    }
    roots
};

fn ntt(poly: &mut Poly) {
    let mut m = 0;
    let mut len = N / 2;
    while len > 0 {
        for block in poly.chunks_exact_mut(2 * len) {
            m += 1;
            let (left, right) = block.split_at_mut(len);
            for (a, b) in left.iter_mut().zip(right) {
                let t = ROOTS[m] * *b;
                let u = *a;
                *a = (u + t).rem_euclid(Q);
                *b = (u - t).rem_euclid(Q);
            }
        }
        len /= 2;
    }
}

fn inverse_ntt(poly: &mut Poly) {
    let mut m = N;
    let mut len = 1;
    while len < N {
        for block in poly.chunks_exact_mut(2 * len) {
            m -= 1;
            let (left, right) = block.split_at_mut(len);
            for (a, b) in left.iter_mut().zip(right) {
                let (u, v) = (*a, *b);
                *a = (u + v).rem_euclid(Q);
                *b = (ROOTS[m] * (v - u)).rem_euclid(Q);
            }
        }
        len *= 2;
    }
    for x in poly {
        *x = *x * 8_347_681 % Q; // 256 inverse modulo Q
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ntt_product_wraps_at_x_to_the_256() {
        let mut a = [0; N];
        let mut b = [0; N];
        a[N - 1] = 1;
        b[1] = 1;
        ntt(&mut a);
        ntt(&mut b);
        for (x, y) in a.iter_mut().zip(b) {
            *x = *x * y % Q;
        }
        inverse_ntt(&mut a);
        assert_eq!(a[0], Q - 1);
        assert!(a[1..].iter().all(|&x| x == 0));
    }

    #[test]
    fn hint_rows_are_canonical() {
        let rows = unpack_hints(&[0, 255, 0, 2, 3], 3, 2).unwrap();
        assert!(rows[0][0] && rows[0][255] && rows[1][0]);
        for bad in [
            [1, 1, 0, 2, 2], // duplicate
            [3, 1, 0, 2, 2], // out of order
            [1, 2, 0, 2, 1], // decreasing endpoint
            [1, 2, 0, 2, 4], // too many hints
            [1, 2, 1, 2, 2], // nonzero padding
        ] {
            assert!(unpack_hints(&bad, 3, 2).is_none());
        }
    }

    #[test]
    fn centered_remainder_ties_and_wraparound() {
        for g in [(Q - 1) / 88, (Q - 1) / 32] {
            assert_eq!(use_hint(g, false, g), 0);
            assert_eq!(use_hint(g, true, g), 1);
            assert_eq!(use_hint(g + 1, true, g), 0);
            assert_eq!(use_hint(Q - 1, false, g), 0);
            assert_eq!(use_hint(Q - 1, true, g), (Q - 1) / (2 * g) - 1);
        }
    }
}
