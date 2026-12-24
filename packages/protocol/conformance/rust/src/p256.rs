//! Pure-Rust FIPS 186-4 NIST P-256 (secp256r1) ECDSA-SHA256 signature verification.
//!
//! Uses generic 256-bit CIOS Montgomery modular arithmetic for both the base field `p`
//! and the scalar order `n`, with Jacobian projective coordinates (`a = -3 mod p`).
//! Zero external dependencies (`std` only).

use crate::sha256::sha256;

/// Little-endian 256-bit unsigned integer `[l0, l1, l2, l3]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct U256([u64; 4]);

impl U256 {
    const ZERO: Self = Self([0, 0, 0, 0]);
    const ONE: Self = Self([1, 0, 0, 0]);

    fn from_be_bytes(bytes: &[u8; 32]) -> Self {
        Self([
            u64::from_be_bytes(bytes[24..32].try_into().unwrap()),
            u64::from_be_bytes(bytes[16..24].try_into().unwrap()),
            u64::from_be_bytes(bytes[8..16].try_into().unwrap()),
            u64::from_be_bytes(bytes[0..8].try_into().unwrap()),
        ])
    }

    fn is_zero(self) -> bool {
        self.0 == [0, 0, 0, 0]
    }

    fn cmp_val(self, other: Self) -> std::cmp::Ordering {
        for i in (0..4).rev() {
            if self.0[i] != other.0[i] {
                return self.0[i].cmp(&other.0[i]);
            }
        }
        std::cmp::Ordering::Equal
    }

    fn lt(self, other: Self) -> bool {
        self.cmp_val(other) == std::cmp::Ordering::Less
    }

    fn ge(self, other: Self) -> bool {
        self.cmp_val(other) != std::cmp::Ordering::Less
    }

    fn adc(self, other: Self) -> (Self, u64) {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for (i, slot) in out.iter_mut().enumerate() {
            let sum = self.0[i] as u128 + other.0[i] as u128 + carry;
            *slot = sum as u64;
            carry = sum >> 64;
        }
        (Self(out), carry as u64)
    }

    fn sbb(self, other: Self) -> (Self, u64) {
        let mut out = [0u64; 4];
        let mut borrow = 0u64;
        for (i, slot) in out.iter_mut().enumerate() {
            let (d1, b1) = self.0[i].overflowing_sub(other.0[i]);
            let (d2, b2) = d1.overflowing_sub(borrow);
            *slot = d2;
            borrow = u64::from(b1 || b2);
        }
        (Self(out), borrow)
    }

    fn bit(self, idx: usize) -> u64 {
        (self.0[idx / 64] >> (idx % 64)) & 1
    }
}

/// Montgomery arithmetic context for an odd 256-bit modulus `m`.
#[derive(Clone, Copy)]
struct MontCtx {
    m: U256,
    /// `-m^(-1) mod 2^64`
    inv: u64,
    /// `R mod m` (`2^256 mod m`)
    r: U256,
    /// `R^2 mod m` (`2^512 mod m`)
    r2: U256,
}

impl MontCtx {
    fn new(m: U256) -> Self {
        // Compute m^(-1) mod 2^64 via Newton-Raphson, then negate.
        let m0 = m.0[0];
        let mut inv = 1u64;
        for _ in 0..6 {
            inv = inv.wrapping_mul(2u64.wrapping_sub(m0.wrapping_mul(inv)));
        }
        let inv = inv.wrapping_neg();

        // Compute R = 2^256 mod m by starting at 1 and doubling 256 times mod m.
        let mut acc = U256::ONE;
        for _ in 0..256 {
            let (d, carry) = acc.adc(acc);
            acc = if carry != 0 || d.ge(m) { d.sbb(m).0 } else { d };
        }
        let r = acc;
        // Double 256 more times for R^2 = 2^512 mod m.
        for _ in 0..256 {
            let (d, carry) = acc.adc(acc);
            acc = if carry != 0 || d.ge(m) { d.sbb(m).0 } else { d };
        }
        let r2 = acc;
        Self { m, inv, r, r2 }
    }

    fn add(&self, a: U256, b: U256) -> U256 {
        let (sum, carry) = a.adc(b);
        if carry != 0 || sum.ge(self.m) {
            sum.sbb(self.m).0
        } else {
            sum
        }
    }

    fn sub(&self, a: U256, b: U256) -> U256 {
        let (diff, borrow) = a.sbb(b);
        if borrow != 0 {
            diff.adc(self.m).0
        } else {
            diff
        }
    }

    /// CIOS Montgomery multiplication: `a * b * R^(-1) mod m`.
    fn mul(&self, a: U256, b: U256) -> U256 {
        let mut t = [0u64; 6];
        for i in 0..4 {
            let mut carry = 0u128;
            for (j, slot) in t.iter_mut().enumerate().take(4) {
                let prod = (*slot as u128) + (a.0[j] as u128) * (b.0[i] as u128) + carry;
                *slot = prod as u64;
                carry = prod >> 64;
            }
            let sum = (t[4] as u128) + carry;
            t[4] = sum as u64;
            t[5] = (sum >> 64) as u64;

            let q = t[0].wrapping_mul(self.inv);
            let mut carry = ((t[0] as u128) + (q as u128) * (self.m.0[0] as u128)) >> 64;
            for j in 1..4 {
                let prod = (t[j] as u128) + (q as u128) * (self.m.0[j] as u128) + carry;
                t[j - 1] = prod as u64;
                carry = prod >> 64;
            }
            let sum = (t[4] as u128) + carry;
            t[3] = sum as u64;
            t[4] = t[5] + ((sum >> 64) as u64);
            t[5] = 0;
        }
        let res = U256([t[0], t[1], t[2], t[3]]);
        if t[4] != 0 || res.ge(self.m) {
            res.sbb(self.m).0
        } else {
            res
        }
    }

    fn sq(&self, a: U256) -> U256 {
        self.mul(a, a)
    }

    #[allow(clippy::wrong_self_convention)]
    fn to_mont(self, a: U256) -> U256 {
        self.mul(a, self.r2)
    }

    #[allow(clippy::wrong_self_convention)]
    fn from_mont(self, a: U256) -> U256 {
        self.mul(a, U256::ONE)
    }

    fn pow(&self, base_mont: U256, exp: U256) -> U256 {
        let mut acc = self.r; // 1 in Montgomery form
        for idx in (0..256).rev() {
            acc = self.sq(acc);
            if exp.bit(idx) == 1 {
                acc = self.mul(acc, base_mont);
            }
        }
        acc
    }

    /// Fermat modular inverse `a^(m - 2) mod m` (for prime `m`, `a != 0`).
    fn inv(&self, a_mont: U256) -> U256 {
        let exp = self.m.sbb(U256([2, 0, 0, 0])).0;
        self.pow(a_mont, exp)
    }
}

/// NIST P-256 prime `p = 2^256 - 2^224 + 2^192 + 2^96 - 1`.
const P256_P: U256 = U256([
    0xffff_ffff_ffff_ffff,
    0x0000_0000_ffff_ffff,
    0x0000_0000_0000_0000,
    0xffff_ffff_0000_0001,
]);

/// NIST P-256 curve order `n`.
const P256_N: U256 = U256([
    0xf3b9_cac2_fc63_2551,
    0xbce6_faad_a717_9e84,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_0000_0000,
]);

/// NIST P-256 curve coefficient `b`.
const P256_B: U256 = U256([
    0x3bce_3c3e_27d2_604b,
    0x651d_06b0_cc53_b0f6,
    0xb3eb_bd55_7698_86bc,
    0x5ac6_35d8_aa3a_93e7,
]);

/// NIST P-256 base point `G = (Gx, Gy)`.
const P256_GX: U256 = U256([
    0xf4a1_3945_d898_c296,
    0x7703_7d81_2deb_33a0,
    0xf8bc_e6e5_63a4_40f2,
    0x6b17_d1f2_e12c_4247,
]);
const P256_GY: U256 = U256([
    0xcbb6_4068_37bf_51f5,
    0x2bce_3357_6b31_5ece,
    0x8ee7_eb4a_7c0f_9e16,
    0x4fe3_42e2_fe1a_7f9b,
]);

/// Jacobian projective point `(X, Y, Z)` in Montgomery form over `GF(p)`.
/// Point at infinity has `Z == 0`.
#[derive(Clone, Copy)]
struct JacPoint {
    x: U256,
    y: U256,
    z: U256,
}

impl JacPoint {
    const INFINITY: Self = Self {
        x: U256::ZERO,
        y: U256::ZERO,
        z: U256::ZERO,
    };

    fn is_infinity(self) -> bool {
        self.z.is_zero()
    }

    fn from_affine_mont(x: U256, y: U256, fp: &MontCtx) -> Self {
        Self { x, y, z: fp.r }
    }

    /// Point doubling on `y^2 = x^3 - 3x + b` (Jacobian coordinates).
    fn double(self, fp: &MontCtx) -> Self {
        if self.is_infinity() || self.y.is_zero() {
            return Self::INFINITY;
        }
        let z2 = fp.sq(self.z);
        let y2 = fp.sq(self.y);
        let y4 = fp.sq(y2);
        let s = fp.mul(self.x, y2);
        let s2 = fp.add(s, s);
        let s4 = fp.add(s2, s2);
        // M = 3 * (X - Z^2) * (X + Z^2) since a = -3
        let xm = fp.sub(self.x, z2);
        let xp = fp.add(self.x, z2);
        let prod = fp.mul(xm, xp);
        let m = fp.add(fp.add(prod, prod), prod);

        let x3 = fp.sub(fp.sq(m), fp.add(s4, s4));
        let y4_2 = fp.add(y4, y4);
        let y4_4 = fp.add(y4_2, y4_2);
        let y4_8 = fp.add(y4_4, y4_4);
        let y3 = fp.sub(fp.mul(m, fp.sub(s4, x3)), y4_8);
        let yz = fp.mul(self.y, self.z);
        let z3 = fp.add(yz, yz);
        Self {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    /// Point addition in Jacobian coordinates.
    fn add(self, other: Self, fp: &MontCtx) -> Self {
        if self.is_infinity() {
            return other;
        }
        if other.is_infinity() {
            return self;
        }
        let z1z1 = fp.sq(self.z);
        let z2z2 = fp.sq(other.z);
        let u1 = fp.mul(self.x, z2z2);
        let u2 = fp.mul(other.x, z1z1);
        let s1 = fp.mul(self.y, fp.mul(other.z, z2z2));
        let s2 = fp.mul(other.y, fp.mul(self.z, z1z1));

        let h = fp.sub(u2, u1);
        let r = fp.sub(s2, s1);
        if h.is_zero() {
            if r.is_zero() {
                return self.double(fp);
            }
            return Self::INFINITY;
        }

        let hh = fp.sq(h);
        let hhh = fp.mul(h, hh);
        let v = fp.mul(u1, hh);

        let x3 = fp.sub(fp.sub(fp.sq(r), hhh), fp.add(v, v));
        let y3 = fp.sub(fp.mul(r, fp.sub(v, x3)), fp.mul(s1, hhh));
        let z3 = fp.mul(fp.mul(self.z, other.z), h);
        Self {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    fn scalar_mul(self, k: U256, fp: &MontCtx) -> Self {
        let mut acc = Self::INFINITY;
        for idx in (0..256).rev() {
            acc = acc.double(fp);
            if k.bit(idx) == 1 {
                acc = acc.add(self, fp);
            }
        }
        acc
    }
}

fn checked_point(public_key: &[u8; 65], fp: &MontCtx) -> Option<(U256, U256)> {
    if public_key[0] != 0x04 {
        return None;
    }
    let qx = U256::from_be_bytes(public_key[1..33].try_into().unwrap());
    let qy = U256::from_be_bytes(public_key[33..65].try_into().unwrap());
    if !qx.lt(P256_P) || !qy.lt(P256_P) {
        return None;
    }

    // Validate Q lies on y^2 = x^3 - 3x + b (mod p).
    let qx_m = fp.to_mont(qx);
    let qy_m = fp.to_mont(qy);
    let b_m = fp.to_mont(P256_B);
    let lhs = fp.sq(qy_m);
    let x3 = fp.mul(fp.sq(qx_m), qx_m);
    let three_x = fp.add(fp.add(qx_m, qx_m), qx_m);
    let rhs = fp.add(fp.sub(x3, three_x), b_m);
    if lhs != rhs {
        return None;
    }
    Some((qx_m, qy_m))
}

pub(crate) fn valid_public_key(public_key: &[u8; 65]) -> bool {
    checked_point(public_key, &MontCtx::new(P256_P)).is_some()
}

/// XP Scapes requires the low-S representation in an SSH signature.
/// The general ECDSA verifier below continues to accept the full standard range.
pub(crate) fn canonical_pair(r: &[u8; 32], s: &[u8; 32]) -> bool {
    let r = U256::from_be_bytes(r);
    let s = U256::from_be_bytes(s);
    !r.is_zero() && r.lt(P256_N) && !s.is_zero() && s.lt(P256_N) && s.lt(P256_N.sbb(s).0)
}

/// Verify an ECDSA-SHA256 signature on NIST P-256 over `message`.
///
/// - `public_key`: 65-byte uncompressed SEC1 point (`0x04 || x(32) || y(32)`).
/// - `signature_rs`: 64-byte fixed-width `r(32) || s(32)` big-endian pair.
pub fn verify_sha256(public_key: &[u8; 65], message: &[u8], signature_rs: &[u8; 64]) -> bool {
    verify_digest(public_key, &sha256(message), signature_rs)
}

/// X.509 can also use a longer digest truncated to the P-256 order size.
pub(crate) fn verify_digest(
    public_key: &[u8; 65],
    digest: &[u8; 32],
    signature_rs: &[u8; 64],
) -> bool {
    let fp = MontCtx::new(P256_P);
    let Some((qx_m, qy_m)) = checked_point(public_key, &fp) else {
        return false;
    };
    let fn_ctx = MontCtx::new(P256_N);

    let r = U256::from_be_bytes(signature_rs[0..32].try_into().unwrap());
    let s = U256::from_be_bytes(signature_rs[32..64].try_into().unwrap());
    if r.is_zero() || !r.lt(P256_N) || s.is_zero() || !s.lt(P256_N) {
        return false;
    }

    let mut z = U256::from_be_bytes(digest);
    if z.ge(P256_N) {
        z = z.sbb(P256_N).0;
    }

    let s_inv = fn_ctx.inv(fn_ctx.to_mont(s));
    let u1 = fn_ctx.from_mont(fn_ctx.mul(fn_ctx.to_mont(z), s_inv));
    let u2 = fn_ctx.from_mont(fn_ctx.mul(fn_ctx.to_mont(r), s_inv));

    let g_pt = JacPoint::from_affine_mont(fp.to_mont(P256_GX), fp.to_mont(P256_GY), &fp);
    let q_pt = JacPoint::from_affine_mont(qx_m, qy_m, &fp);

    let pt = g_pt.scalar_mul(u1, &fp).add(q_pt.scalar_mul(u2, &fp), &fp);
    if pt.is_infinity() {
        return false;
    }

    let z_inv = fp.inv(pt.z);
    let z_inv2 = fp.sq(z_inv);
    let mut xr = fp.from_mont(fp.mul(pt.x, z_inv2));
    if xr.ge(P256_N) {
        xr = xr.sbb(P256_N).0;
    }
    xr == r
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::from_hex;

    #[test]
    fn rfc_6979_p256_sha256_sample_vector() {
        // RFC 6979 Appendix A.2.5 (ECDSA, 256 Bits, SHA-256, message = "sample")
        let pub_bytes: [u8; 65] = from_hex(
            "04\
             60fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6\
             7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let sig: [u8; 64] = from_hex(
            "efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716\
             f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8",
        )
        .unwrap()
        .try_into()
        .unwrap();

        assert!(verify_sha256(&pub_bytes, b"sample", &sig));
        assert!(!verify_sha256(&pub_bytes, b"tamper", &sig));

        let mut bad_sig = sig;
        bad_sig[0] ^= 1;
        assert!(!verify_sha256(&pub_bytes, b"sample", &bad_sig));

        // Reject off-curve point
        let mut bad_pub = pub_bytes;
        bad_pub[64] ^= 1;
        assert!(!verify_sha256(&bad_pub, b"sample", &sig));
    }
}
