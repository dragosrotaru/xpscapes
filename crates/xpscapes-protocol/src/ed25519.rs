//! Pure-Rust RFC 8032 Ed25519 signature verification over GF(2^255 - 19).
//!
//! Zero external dependencies (`std` only).
//! Strictly rejects non-canonical point encodings (`y >= p`, negative zero `x = 0, sign = 1`)
//! and malleable scalars (`S >= L`).

use crate::sha512::Sha512;

const MASK51: u64 = (1u64 << 51) - 1;

/// Group order L = 2^252 + 27742317777372353535851937790883648493 (little-endian u64 limbs).
const ORDER_L: [u64; 4] = [
    0x5812_631a_5cf5_d3ed,
    0x14de_f9de_a2f7_9cd6,
    0x0000_0000_0000_0000,
    0x1000_0000_0000_0000,
];

/// Field element mod p = 2^255 - 19 in radix-2^51 limbs.
#[derive(Clone, Copy, Debug)]
struct Fe([u64; 5]);

impl Fe {
    const ZERO: Self = Self([0, 0, 0, 0, 0]);
    const ONE: Self = Self([1, 0, 0, 0, 0]);

    const fn from_u64(v: u64) -> Self {
        Self([v & MASK51, v >> 51, 0, 0, 0])
    }

    fn reduce(mut l: [u64; 5]) -> Self {
        let mut c = l[0] >> 51;
        l[0] &= MASK51;
        l[1] += c;
        c = l[1] >> 51;
        l[1] &= MASK51;
        l[2] += c;
        c = l[2] >> 51;
        l[2] &= MASK51;
        l[3] += c;
        c = l[3] >> 51;
        l[3] &= MASK51;
        l[4] += c;
        c = l[4] >> 51;
        l[4] &= MASK51;
        l[0] += c * 19;
        c = l[0] >> 51;
        l[0] &= MASK51;
        l[1] += c;
        Self(l)
    }

    fn add(self, rhs: Self) -> Self {
        Self::reduce([
            self.0[0] + rhs.0[0],
            self.0[1] + rhs.0[1],
            self.0[2] + rhs.0[2],
            self.0[3] + rhs.0[3],
            self.0[4] + rhs.0[4],
        ])
    }

    fn sub(self, rhs: Self) -> Self {
        // Add 2*p = [(2^52 - 38), (2^52 - 2), (2^52 - 2), (2^52 - 2), (2^52 - 2)] before subtracting.
        const TWO_P_0: u64 = (1u64 << 52) - 38;
        const TWO_P_N: u64 = (1u64 << 52) - 2;
        Self::reduce([
            self.0[0] + TWO_P_0 - rhs.0[0],
            self.0[1] + TWO_P_N - rhs.0[1],
            self.0[2] + TWO_P_N - rhs.0[2],
            self.0[3] + TWO_P_N - rhs.0[3],
            self.0[4] + TWO_P_N - rhs.0[4],
        ])
    }

    fn neg(self) -> Self {
        Self::ZERO.sub(self)
    }

    fn mul(self, rhs: Self) -> Self {
        let a = [
            self.0[0] as u128,
            self.0[1] as u128,
            self.0[2] as u128,
            self.0[3] as u128,
            self.0[4] as u128,
        ];
        let b = [
            rhs.0[0] as u128,
            rhs.0[1] as u128,
            rhs.0[2] as u128,
            rhs.0[3] as u128,
            rhs.0[4] as u128,
        ];
        let b1_19 = b[1] * 19;
        let b2_19 = b[2] * 19;
        let b3_19 = b[3] * 19;
        let b4_19 = b[4] * 19;

        let mut t0 = a[0] * b[0] + a[1] * b4_19 + a[2] * b3_19 + a[3] * b2_19 + a[4] * b1_19;
        let mut t1 = a[0] * b[1] + a[1] * b[0] + a[2] * b4_19 + a[3] * b3_19 + a[4] * b2_19;
        let mut t2 = a[0] * b[2] + a[1] * b[1] + a[2] * b[0] + a[3] * b4_19 + a[4] * b3_19;
        let mut t3 = a[0] * b[3] + a[1] * b[2] + a[2] * b[1] + a[3] * b[0] + a[4] * b4_19;
        let mut t4 = a[0] * b[4] + a[1] * b[3] + a[2] * b[2] + a[3] * b[1] + a[4] * b[0];

        let mask = MASK51 as u128;
        t1 += t0 >> 51;
        t0 &= mask;
        t2 += t1 >> 51;
        t1 &= mask;
        t3 += t2 >> 51;
        t2 &= mask;
        t4 += t3 >> 51;
        t3 &= mask;
        t0 += (t4 >> 51) * 19;
        t4 &= mask;
        t1 += t0 >> 51;
        t0 &= mask;

        Self([t0 as u64, t1 as u64, t2 as u64, t3 as u64, t4 as u64])
    }

    fn sq(self) -> Self {
        self.mul(self)
    }

    fn sq_n(mut self, n: usize) -> Self {
        for _ in 0..n {
            self = self.sq();
        }
        self
    }

    /// Compute `self^(2^252 - 3) mod p` (used for square root and modular inverse).
    fn pow22523(self) -> Self {
        let t0 = self.sq();
        let t1 = t0.sq_n(2);
        let t2 = self.mul(t1);
        let t3 = t0.mul(t2);
        let t4 = t3.sq();
        let t5 = t2.mul(t4);
        let t6 = t5.sq_n(5);
        let t7 = t6.mul(t5);
        let t8 = t7.sq_n(10);
        let t9 = t8.mul(t7);
        let t10 = t9.sq_n(20);
        let t11 = t10.mul(t9);
        let t12 = t11.sq_n(10);
        let t13 = t12.mul(t7);
        let t14 = t13.sq_n(50);
        let t15 = t14.mul(t13);
        let t16 = t15.sq_n(100);
        let t17 = t16.mul(t15);
        let t18 = t17.sq_n(50);
        let t19 = t18.mul(t13);
        let t20 = t19.sq_n(2);
        t20.mul(self)
    }

    /// Compute `self^(p - 2) mod p = self^(2^255 - 21) mod p`.
    fn inv(self) -> Self {
        // p - 2 = 2^255 - 21 = 8 * (2^252 - 3) + 3
        let p22523 = self.pow22523();
        let x3 = self.sq().mul(self);
        p22523.sq_n(3).mul(x3)
    }

    /// Canonical 32-byte little-endian encoding in `[0, p)`.
    fn to_bytes(self) -> [u8; 32] {
        let mut l = Self::reduce(Self::reduce(self.0).0).0;
        // Subtract p if l >= p: equivalent to adding 19 and checking if bit 255 overflows.
        let mut q = (l[0] + 19) >> 51;
        q = (l[1] + q) >> 51;
        q = (l[2] + q) >> 51;
        q = (l[3] + q) >> 51;
        q = (l[4] + q) >> 51;

        l[0] += 19 * q;
        let mut c = l[0] >> 51;
        l[0] &= MASK51;
        l[1] += c;
        c = l[1] >> 51;
        l[1] &= MASK51;
        l[2] += c;
        c = l[2] >> 51;
        l[2] &= MASK51;
        l[3] += c;
        c = l[3] >> 51;
        l[3] &= MASK51;
        l[4] += c;
        l[4] &= MASK51;

        // Pack 5 x 51-bit limbs into 4 x 64-bit little-endian words.
        let w0 = l[0] | (l[1] << 51);
        let w1 = (l[1] >> 13) | (l[2] << 38);
        let w2 = (l[2] >> 26) | (l[3] << 25);
        let w3 = (l[3] >> 39) | (l[4] << 12);

        let mut out = [0u8; 32];
        out[0..8].copy_from_slice(&w0.to_le_bytes());
        out[8..16].copy_from_slice(&w1.to_le_bytes());
        out[16..24].copy_from_slice(&w2.to_le_bytes());
        out[24..32].copy_from_slice(&w3.to_le_bytes());
        out
    }

    /// Decode a canonical 255-bit integer strictly `< p`.
    fn from_canonical_bytes(bytes: &[u8; 32]) -> Option<Self> {
        let w0 = u64::from_le_bytes(bytes[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
        let w2 = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
        let w3 = u64::from_le_bytes(bytes[24..32].try_into().unwrap());

        // Reject values >= p = 2^255 - 19 (note bit 255 must already be cleared).
        if w3 > 0x7fff_ffff_ffff_ffff {
            return None;
        }
        if w3 == 0x7fff_ffff_ffff_ffff
            && w2 == u64::MAX
            && w1 == u64::MAX
            && w0 >= 0xffff_ffff_ffff_ffed
        {
            return None;
        }

        let l0 = w0 & MASK51;
        let l1 = ((w0 >> 51) | (w1 << 13)) & MASK51;
        let l2 = ((w1 >> 38) | (w2 << 26)) & MASK51;
        let l3 = ((w2 >> 25) | (w3 << 39)) & MASK51;
        let l4 = (w3 >> 12) & MASK51;
        Some(Self([l0, l1, l2, l3, l4]))
    }

    fn eq_canonical(self, other: Self) -> bool {
        self.to_bytes() == other.to_bytes()
    }

    fn is_zero(self) -> bool {
        self.to_bytes() == [0u8; 32]
    }
}

/// Curve constant `d = -121665 / 121666 mod p`.
fn edwards_d() -> Fe {
    Fe::from_u64(121_665).neg().mul(Fe::from_u64(121_666).inv())
}

/// `sqrt(-1) = 2^((p - 1) / 4) mod p`.
fn sqrt_minus_one() -> Fe {
    // (p - 1) / 4 = 2^253 - 5 = 2 * (2^252 - 3) + 1
    let two = Fe::from_u64(2);
    two.pow22523().sq().mul(two)
}

/// Extended twisted Edwards point `(X : Y : Z : T)` with `x = X/Z`, `y = Y/Z`, `x*y = T/Z`.
#[derive(Clone, Copy, Debug)]
struct ExtPoint {
    x: Fe,
    y: Fe,
    z: Fe,
    t: Fe,
}

impl ExtPoint {
    const IDENTITY: Self = Self {
        x: Fe::ZERO,
        y: Fe::ONE,
        z: Fe::ONE,
        t: Fe::ZERO,
    };

    /// Complete unified addition on `-x^2 + y^2 = 1 + d*x^2*y^2` (RFC 8032 §5.1.4).
    fn add(self, other: Self, d2: Fe) -> Self {
        let a = self.y.sub(self.x).mul(other.y.sub(other.x));
        let b = self.y.add(self.x).mul(other.y.add(other.x));
        let c = self.t.mul(d2).mul(other.t);
        let d = self.z.add(self.z).mul(other.z);
        let e = b.sub(a);
        let f = d.sub(c);
        let g = d.add(c);
        let h = b.add(a);
        Self {
            x: e.mul(f),
            y: g.mul(h),
            z: f.mul(g),
            t: e.mul(h),
        }
    }

    /// Scalar multiplication `[s]self` for 256-bit little-endian scalar `s`.
    fn scalar_mul(self, scalar: &[u8; 32], d2: Fe) -> Self {
        let mut acc = Self::IDENTITY;
        for byte_idx in (0..32).rev() {
            let byte = scalar[byte_idx];
            for bit in (0..8).rev() {
                acc = acc.add(acc, d2);
                if ((byte >> bit) & 1) == 1 {
                    acc = acc.add(self, d2);
                }
            }
        }
        acc
    }

    /// RFC 8032 §5.1.3 strict point decompression.
    fn decompress(bytes: &[u8; 32], d: Fe, sqrt_m1: Fe) -> Option<Self> {
        let sign = (bytes[31] >> 7) & 1;
        let mut y_bytes = *bytes;
        y_bytes[31] &= 0x7f;
        let y = Fe::from_canonical_bytes(&y_bytes)?;

        let y2 = y.sq();
        let u = y2.sub(Fe::ONE);
        let v = d.mul(y2).add(Fe::ONE);
        let v3 = v.sq().mul(v);
        let v7 = v3.sq().mul(v);
        let mut x = u.mul(v3).mul(u.mul(v7).pow22523());

        let vx2 = v.mul(x.sq());
        if !vx2.eq_canonical(u) {
            if vx2.eq_canonical(u.neg()) {
                x = x.mul(sqrt_m1);
            } else {
                return None;
            }
        }

        if x.is_zero() && sign == 1 {
            return None;
        }
        if (x.to_bytes()[0] & 1) != sign {
            x = x.neg();
        }

        Some(Self {
            x,
            y,
            z: Fe::ONE,
            t: x.mul(y),
        })
    }

    fn eq_projective(self, other: Self) -> bool {
        self.x.mul(other.z).eq_canonical(other.x.mul(self.z))
            && self.y.mul(other.z).eq_canonical(other.y.mul(self.z))
    }

    #[cfg(any(test, feature = "test-signing"))]
    fn compress(self) -> [u8; 32] {
        let z_inv = self.z.inv();
        let x = self.x.mul(z_inv);
        let y = self.y.mul(z_inv);
        let mut out = y.to_bytes();
        out[31] |= (x.to_bytes()[0] & 1) << 7;
        out
    }
}

/// Ed25519 base point `B` (`y = 4/5 mod p`, even `x`).
fn base_point(d: Fe, sqrt_m1: Fe) -> ExtPoint {
    let by = Fe::from_u64(4).mul(Fe::from_u64(5).inv());
    let mut encoded = by.to_bytes();
    encoded[31] &= 0x7f; // positive (even) x
    ExtPoint::decompress(&encoded, d, sqrt_m1).expect("RFC 8032 base point must decompress")
}

/// Check if 32-byte little-endian unsigned scalar is strictly `< L`.
pub(crate) fn scalar_is_canonical(s: &[u8; 32]) -> bool {
    let w = [
        u64::from_le_bytes(s[0..8].try_into().unwrap()),
        u64::from_le_bytes(s[8..16].try_into().unwrap()),
        u64::from_le_bytes(s[16..24].try_into().unwrap()),
        u64::from_le_bytes(s[24..32].try_into().unwrap()),
    ];
    for i in (0..4).rev() {
        if w[i] < ORDER_L[i] {
            return true;
        }
        if w[i] > ORDER_L[i] {
            return false;
        }
    }
    false // equal to L
}

/// Reduce a 64-byte little-endian integer modulo `L` using exact bit-by-bit long division.
fn reduce_scalar_mod_l(hash: &[u8; 64]) -> [u8; 32] {
    // Process from MSB (bit 511) down to LSB (bit 0) into a 5-limb accumulator (holds up to 2*L).
    let mut rem = [0u64; 5];
    for byte_idx in (0..64).rev() {
        let byte = hash[byte_idx];
        for bit in (0..8).rev() {
            // rem = (rem << 1) | bit
            let mut carry = ((byte >> bit) & 1) as u64;
            for limb in &mut rem {
                let next_carry = *limb >> 63;
                *limb = (*limb << 1) | carry;
                carry = next_carry;
            }
            // If rem >= ORDER_L, subtract ORDER_L.
            let ge = if rem[4] > 0 {
                true
            } else {
                let mut cmp = true;
                for i in (0..4).rev() {
                    if rem[i] < ORDER_L[i] {
                        cmp = false;
                        break;
                    }
                    if rem[i] > ORDER_L[i] {
                        break;
                    }
                }
                cmp
            };
            if ge {
                let mut borrow = 0u64;
                for i in 0..4 {
                    let (d1, b1) = rem[i].overflowing_sub(ORDER_L[i]);
                    let (d2, b2) = d1.overflowing_sub(borrow);
                    rem[i] = d2;
                    borrow = u64::from(b1 || b2);
                }
                rem[4] = rem[4].wrapping_sub(borrow);
            }
        }
    }

    let mut out = [0u8; 32];
    out[0..8].copy_from_slice(&rem[0].to_le_bytes());
    out[8..16].copy_from_slice(&rem[1].to_le_bytes());
    out[16..24].copy_from_slice(&rem[2].to_le_bytes());
    out[24..32].copy_from_slice(&rem[3].to_le_bytes());
    out
}

/// Check the wire encoding separately from the signature. The sign bit
/// cannot be set for the two encodings with x = 0.
pub(crate) fn canonical_encoding(bytes: &[u8; 32]) -> bool {
    let mut encoded_y = *bytes;
    encoded_y[31] &= 0x7f;
    let Some(y) = Fe::from_canonical_bytes(&encoded_y) else {
        return false;
    };
    bytes[31] < 128 || !y.sq().eq_canonical(Fe::ONE)
}

// Use the same public encoding rule as edwardsPoint in sshsig.ts.
// The sign bit selects between points with the same y coordinate.
const ORDER_EIGHT_Y: [u8; 32] = [
    0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0,
    0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05,
];

pub(crate) fn small_order(bytes: &[u8; 32]) -> bool {
    let mut encoded_y = *bytes;
    encoded_y[31] &= 0x7f;
    let Some(y) = Fe::from_canonical_bytes(&encoded_y) else {
        return false; // The key reader checks canonical encoding first.
    };
    let y8 = Fe::from_canonical_bytes(&ORDER_EIGHT_Y).expect("canonical coordinate");
    y.is_zero() || y.sq().eq_canonical(Fe::ONE) || y.eq_canonical(y8) || y.eq_canonical(y8.neg())
}

pub(crate) fn valid_public_key(bytes: &[u8; 32]) -> bool {
    canonical_encoding(bytes)
        && !small_order(bytes)
        && ExtPoint::decompress(bytes, edwards_d(), sqrt_minus_one()).is_some()
}

/// Derive the RFC 8032 Ed25519 32-byte public key from a 32-byte private seed.
///
/// NOTE: Non-constant-time scalar multiplication; strictly gated to test builds
/// (`#[cfg(any(test, feature = "test-signing"))]`) for offline test vector generation.
#[cfg(any(test, feature = "test-signing"))]
pub fn public_key_from_seed(seed: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha512::new();
    h.update(seed);
    let digest = h.finalize();
    let mut a = [0u8; 32];
    a.copy_from_slice(&digest[..32]);
    a[0] &= 248;
    a[31] &= 127;
    a[31] |= 64;

    let d = edwards_d();
    let d2 = d.add(d);
    let b_pt = base_point(d, sqrt_minus_one());
    b_pt.scalar_mul(&a, d2).compress()
}

/// Produce a deterministic RFC 8032 pure Ed25519 signature (`R || S`) from a 32-byte seed.
///
/// NOTE: Non-constant-time scalar multiplication; strictly gated to test builds
/// (`#[cfg(any(test, feature = "test-signing"))]`) — never exposed in production builds.
#[cfg(any(test, feature = "test-signing"))]
pub fn sign(seed: &[u8; 32], message: &[u8]) -> [u8; 64] {
    let mut h = Sha512::new();
    h.update(seed);
    let digest = h.finalize();
    let mut a = [0u8; 32];
    a.copy_from_slice(&digest[..32]);
    a[0] &= 248;
    a[31] &= 127;
    a[31] |= 64;
    let prefix = &digest[32..64];

    let d = edwards_d();
    let d2 = d.add(d);
    let b_pt = base_point(d, sqrt_minus_one());
    let pub_key = b_pt.scalar_mul(&a, d2).compress();

    let mut hr = Sha512::new();
    hr.update(prefix);
    hr.update(message);
    let r = reduce_scalar_mod_l(&hr.finalize());
    let r_bytes = b_pt.scalar_mul(&r, d2).compress();

    let mut hk = Sha512::new();
    hk.update(&r_bytes);
    hk.update(&pub_key);
    hk.update(message);
    let k = reduce_scalar_mod_l(&hk.finalize());

    // Compute (r + k * a) mod L in 512 bits (little-endian 8 x u64 limbs) then reduce mod L.
    let to_limbs = |b: &[u8; 32]| -> [u64; 4] {
        [
            u64::from_le_bytes(b[0..8].try_into().unwrap()),
            u64::from_le_bytes(b[8..16].try_into().unwrap()),
            u64::from_le_bytes(b[16..24].try_into().unwrap()),
            u64::from_le_bytes(b[24..32].try_into().unwrap()),
        ]
    };
    let kl = to_limbs(&k);
    let al = to_limbs(&a);
    let rl = to_limbs(&r);

    let mut prod = [0u64; 8];
    for i in 0..4 {
        let mut carry = 0u128;
        for j in 0..4 {
            let acc = (prod[i + j] as u128) + (kl[i] as u128) * (al[j] as u128) + carry;
            prod[i + j] = acc as u64;
            carry = acc >> 64;
        }
        prod[i + 4] = carry as u64;
    }
    let mut carry = 0u128;
    for i in 0..8 {
        let r_limb = if i < 4 { rl[i] as u128 } else { 0 };
        let acc = (prod[i] as u128) + r_limb + carry;
        prod[i] = acc as u64;
        carry = acc >> 64;
    }
    let mut wide = [0u8; 64];
    for (i, limb) in prod.iter().enumerate() {
        wide[i * 8..(i + 1) * 8].copy_from_slice(&limb.to_le_bytes());
    }
    let s = reduce_scalar_mod_l(&wide);

    let mut sig = [0u8; 64];
    sig[0..32].copy_from_slice(&r_bytes);
    sig[32..64].copy_from_slice(&s);
    sig
}

/// Verify an RFC 8032 pure Ed25519 signature (`[S]B == R + [k]A`).
pub fn verify(public_key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool {
    let r_bytes: [u8; 32] = signature[0..32].try_into().unwrap();
    let s_bytes: [u8; 32] = signature[32..64].try_into().unwrap();

    if !scalar_is_canonical(&s_bytes) {
        return false;
    }

    let d = edwards_d();
    let d2 = d.add(d);
    let sqrt_m1 = sqrt_minus_one();

    let Some(a_pt) = ExtPoint::decompress(public_key, d, sqrt_m1) else {
        return false;
    };
    let Some(r_pt) = ExtPoint::decompress(&r_bytes, d, sqrt_m1) else {
        return false;
    };

    let mut h = Sha512::new();
    h.update(&r_bytes);
    h.update(public_key);
    h.update(message);
    let k = reduce_scalar_mod_l(&h.finalize());

    let b_pt = base_point(d, sqrt_m1);
    let sb = b_pt.scalar_mul(&s_bytes, d2);
    let ka = a_pt.scalar_mul(&k, d2);
    let rhs = r_pt.add(ka, d2);

    sb.eq_projective(rhs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::from_hex;

    #[test]
    fn rfc_8032_section_7_1_test_vectors() {
        // Test 1: empty message
        let seed1: [u8; 32] =
            from_hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
                .unwrap()
                .try_into()
                .unwrap();
        let pk1: [u8; 32] =
            from_hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
                .unwrap()
                .try_into()
                .unwrap();
        let sig1: [u8; 64] = from_hex(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
             5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        .unwrap()
        .try_into()
        .unwrap();
        assert_eq!(public_key_from_seed(&seed1), pk1);
        assert_eq!(sign(&seed1, b""), sig1);
        assert!(verify(&pk1, b"", &sig1));
        assert!(!verify(&pk1, b"x", &sig1));

        // Malleability: flipping a bit in S or setting S = L must fail.
        let mut bad_sig = sig1;
        bad_sig[63] ^= 1;
        assert!(!verify(&pk1, b"", &bad_sig));
        let mut s_eq_l = sig1;
        s_eq_l[32..40].copy_from_slice(&ORDER_L[0].to_le_bytes());
        s_eq_l[40..48].copy_from_slice(&ORDER_L[1].to_le_bytes());
        s_eq_l[48..56].copy_from_slice(&ORDER_L[2].to_le_bytes());
        s_eq_l[56..64].copy_from_slice(&ORDER_L[3].to_le_bytes());
        assert!(!verify(&pk1, b"", &s_eq_l));

        // Test 2: 1-byte message 0x72
        let pk2: [u8; 32] =
            from_hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
                .unwrap()
                .try_into()
                .unwrap();
        let sig2: [u8; 64] = from_hex(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da\
             085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        )
        .unwrap()
        .try_into()
        .unwrap();
        assert!(verify(&pk2, &[0x72], &sig2));

        // Test 3: 2-byte message 0xaf82
        let pk3: [u8; 32] =
            from_hex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025")
                .unwrap()
                .try_into()
                .unwrap();
        let sig3: [u8; 64] = from_hex(
            "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac\
             18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
        )
        .unwrap()
        .try_into()
        .unwrap();
        assert!(verify(&pk3, &[0xaf, 0x82], &sig3));
    }
}

#[cfg(test)]
mod encoding_tests {
    use super::*;

    #[test]
    fn refuse_all_eight_small_order_encodings() {
        let y8 = Fe::from_canonical_bytes(&ORDER_EIGHT_Y).unwrap();
        let mut rejected = 0;
        for y in [Fe::ZERO, Fe::ONE, Fe::ONE.neg(), y8, y8.neg()] {
            for sign in [0, 0x80] {
                let mut encoded = y.to_bytes();
                encoded[31] |= sign;
                if canonical_encoding(&encoded) {
                    assert!(small_order(&encoded));
                    rejected += 1;
                }
            }
        }
        assert_eq!(rejected, 8);
    }
}
