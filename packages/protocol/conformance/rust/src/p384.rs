//! Verification of ECDSA certificate signatures on NIST P-384.
//!
//! The Montgomery arithmetic and Jacobian point formulas follow the P-256
//! reader. This variable-time code is for public verification inputs only.

const WORDS: usize = 6;
const BITS: usize = WORDS * 64;

/// Fixed-width integers in little-endian word order.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Uint([u64; WORDS]);

// NIST SP 800-186 §3.2.1.4, also SEC 2 §2.5.1 (secp384r1).
const P: Uint = Uint([
    0x0000_0000_ffff_ffff,
    0xffff_ffff_0000_0000,
    0xffff_ffff_ffff_fffe,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_ffff_ffff,
]);
const N: Uint = Uint([
    0xecec_196a_ccc5_2973,
    0x581a_0db2_48b0_a77a,
    0xc763_4d81_f437_2ddf,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_ffff_ffff,
]);
const B: Uint = Uint([
    0x2a85_c8ed_d3ec_2aef,
    0xc656_398d_8a2e_d19d,
    0x0314_088f_5013_875a,
    0x181d_9c6e_fe81_4112,
    0x988e_056b_e3f8_2d19,
    0xb331_2fa7_e23e_e7e4,
]);
const GX: Uint = Uint([
    0x3a54_5e38_7276_0ab7,
    0x5502_f25d_bf55_296c,
    0x59f7_41e0_8254_2a38,
    0x6e1d_3b62_8ba7_9b98,
    0x8eb1_c71e_f320_ad74,
    0xaa87_ca22_be8b_0537,
]);
const GY: Uint = Uint([
    0x7a43_1d7c_90ea_0e5f,
    0x0a60_b1ce_1d7e_819d,
    0xe9da_3113_b5f0_b8c0,
    0xf8f4_1dbd_289a_147c,
    0x5d9e_98bf_9292_dc29,
    0x3617_de4a_9626_2c6f,
]);

impl Uint {
    const ZERO: Self = Self([0; WORDS]);
    const ONE: Self = Self([1, 0, 0, 0, 0, 0]);
    const TWO: Self = Self([2, 0, 0, 0, 0, 0]);

    fn from_be_bytes(bytes: &[u8; 48]) -> Self {
        let mut words = [0; WORDS];
        for (word, &chunk) in words.iter_mut().zip(bytes.as_chunks::<8>().0.iter().rev()) {
            *word = u64::from_be_bytes(chunk);
        }
        Self(words)
    }

    fn is_zero(self) -> bool {
        self == Self::ZERO
    }

    fn ge(self, other: Self) -> bool {
        self.0.iter().rev().ge(other.0.iter().rev())
    }

    fn reduced_mod_order(self) -> Self {
        // Both a digest and a field coordinate are smaller than 2n.
        if self.ge(N) {
            self.sbb(N).0
        } else {
            self
        }
    }

    fn adc(self, other: Self) -> (Self, u64) {
        let mut out = [0u64; WORDS];
        let mut carry = 0u128;
        for (i, slot) in out.iter_mut().enumerate() {
            let sum = self.0[i] as u128 + other.0[i] as u128 + carry;
            *slot = sum as u64;
            carry = sum >> 64;
        }
        (Self(out), carry as u64)
    }

    fn sbb(self, other: Self) -> (Self, u64) {
        let mut out = [0u64; WORDS];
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

/// Montgomery arithmetic context for an odd 384-bit modulus `m`.
#[derive(Clone, Copy)]
struct MontCtx {
    m: Uint,
    /// `-m^(-1) mod 2^64`
    inv: u64,
    /// `R mod m` (`2^384 mod m`)
    r: Uint,
    /// `R^2 mod m` (`2^768 mod m`)
    r2: Uint,
}

impl MontCtx {
    fn new(m: Uint) -> Self {
        // Compute m^(-1) mod 2^64 via Newton-Raphson, then negate.
        let m0 = m.0[0];
        let mut inv = 1u64;
        for _ in 0..6 {
            inv = inv.wrapping_mul(2u64.wrapping_sub(m0.wrapping_mul(inv)));
        }
        let inv = inv.wrapping_neg();

        // Compute R = 2^384 mod m by starting at 1 and doubling 384 times mod m.
        let mut acc = Uint::ONE;
        for _ in 0..BITS {
            let (d, carry) = acc.adc(acc);
            acc = if carry != 0 || d.ge(m) { d.sbb(m).0 } else { d };
        }
        let r = acc;
        // Double 384 more times for R^2 = 2^768 mod m.
        for _ in 0..BITS {
            let (d, carry) = acc.adc(acc);
            acc = if carry != 0 || d.ge(m) { d.sbb(m).0 } else { d };
        }
        let r2 = acc;
        Self { m, inv, r, r2 }
    }

    fn add(&self, a: Uint, b: Uint) -> Uint {
        let (sum, carry) = a.adc(b);
        if carry != 0 || sum.ge(self.m) {
            sum.sbb(self.m).0
        } else {
            sum
        }
    }

    fn sub(&self, a: Uint, b: Uint) -> Uint {
        let (diff, borrow) = a.sbb(b);
        if borrow != 0 {
            diff.adc(self.m).0
        } else {
            diff
        }
    }

    /// CIOS Montgomery multiplication: `a * b * R^(-1) mod m`.
    fn mul(&self, a: Uint, b: Uint) -> Uint {
        let mut t = [0u64; WORDS + 2];
        for i in 0..WORDS {
            let mut carry = 0u128;
            for (j, slot) in t.iter_mut().enumerate().take(WORDS) {
                let prod = (*slot as u128) + (a.0[j] as u128) * (b.0[i] as u128) + carry;
                *slot = prod as u64;
                carry = prod >> 64;
            }
            let sum = (t[WORDS] as u128) + carry;
            t[WORDS] = sum as u64;
            t[WORDS + 1] = (sum >> 64) as u64;

            let q = t[0].wrapping_mul(self.inv);
            let mut carry = ((t[0] as u128) + (q as u128) * (self.m.0[0] as u128)) >> 64;
            for j in 1..WORDS {
                let prod = (t[j] as u128) + (q as u128) * (self.m.0[j] as u128) + carry;
                t[j - 1] = prod as u64;
                carry = prod >> 64;
            }
            let sum = (t[WORDS] as u128) + carry;
            t[WORDS - 1] = sum as u64;
            t[WORDS] = t[WORDS + 1] + ((sum >> 64) as u64);
            t[WORDS + 1] = 0;
        }
        let mut low = [0; WORDS];
        low.copy_from_slice(&t[..WORDS]);
        let res = Uint(low);
        if t[WORDS] != 0 || res.ge(self.m) {
            res.sbb(self.m).0
        } else {
            res
        }
    }

    fn sq(&self, a: Uint) -> Uint {
        self.mul(a, a)
    }

    fn encode(&self, a: Uint) -> Uint {
        self.mul(a, self.r2)
    }

    fn decode(&self, a: Uint) -> Uint {
        self.mul(a, Uint::ONE)
    }

    fn pow(&self, base_mont: Uint, exp: Uint) -> Uint {
        let mut acc = self.r; // 1 in Montgomery form
        for idx in (0..BITS).rev() {
            acc = self.sq(acc);
            if exp.bit(idx) == 1 {
                acc = self.mul(acc, base_mont);
            }
        }
        acc
    }

    /// Fermat modular inverse `a^(m - 2) mod m` (for prime `m`, `a != 0`).
    fn inv(&self, a_mont: Uint) -> Uint {
        let exp = self.m.sbb(Uint::TWO).0;
        self.pow(a_mont, exp)
    }
}

/// Jacobian projective point `(X, Y, Z)` in Montgomery form over `GF(p)`.
/// Point at infinity has `Z == 0`.
#[derive(Clone, Copy)]
struct JacPoint {
    x: Uint,
    y: Uint,
    z: Uint,
}

impl JacPoint {
    const INFINITY: Self = Self {
        x: Uint::ZERO,
        y: Uint::ZERO,
        z: Uint::ZERO,
    };

    fn is_infinity(self) -> bool {
        self.z.is_zero()
    }

    fn from_affine_mont(x: Uint, y: Uint, fp: &MontCtx) -> Self {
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

    fn scalar_mul(self, k: Uint, fp: &MontCtx) -> Self {
        let mut acc = Self::INFINITY;
        for idx in (0..BITS).rev() {
            acc = acc.double(fp);
            if k.bit(idx) == 1 {
                acc = acc.add(self, fp);
            }
        }
        acc
    }
}

// The uncompressed SEC1 encoding excludes infinity. P-384 has cofactor one,
// so every finite point on the curve is in the subgroup of order n.
fn checked_point(public_key: &[u8; 97], fp: &MontCtx) -> Option<JacPoint> {
    if public_key[0] != 0x04 {
        return None;
    }
    let (pair, _) = public_key[1..].as_chunks::<48>();
    let x = Uint::from_be_bytes(&pair[0]);
    let y = Uint::from_be_bytes(&pair[1]);
    if x.ge(P) || y.ge(P) {
        return None;
    }

    let x = fp.encode(x);
    let y = fp.encode(y);
    let x3 = fp.mul(fp.sq(x), x);
    let three_x = fp.add(fp.add(x, x), x);
    if fp.sq(y) != fp.add(fp.sub(x3, three_x), fp.encode(B)) {
        return None;
    }
    Some(JacPoint::from_affine_mont(x, y, fp))
}

pub(crate) fn valid_public_key(public_key: &[u8; 97]) -> bool {
    checked_point(public_key, &MontCtx::new(P)).is_some()
}

/// FIPS 186-5 §6.4.2. The caller supplies SHA-256 or SHA-384 and a pair of
/// fixed-width big-endian integers decoded from the certificate signature.
pub(crate) fn verify_digest(public_key: &[u8; 97], digest: &[u8], signature_rs: &[u8; 96]) -> bool {
    if !matches!(digest.len(), 32 | 48) {
        return false;
    }
    let (pair, _) = signature_rs.as_chunks::<48>();
    let r = Uint::from_be_bytes(&pair[0]);
    let s = Uint::from_be_bytes(&pair[1]);
    if r.is_zero() || r.ge(N) || s.is_zero() || s.ge(N) {
        return false;
    }

    let fp = MontCtx::new(P);
    let Some(q) = checked_point(public_key, &fp) else {
        return false;
    };
    let g = JacPoint::from_affine_mont(fp.encode(GX), fp.encode(GY), &fp);

    let mut bytes = [0; 48];
    bytes[48 - digest.len()..].copy_from_slice(digest);
    let e = Uint::from_be_bytes(&bytes).reduced_mod_order();
    let order = MontCtx::new(N);
    let inverse = order.inv(order.encode(s));
    let u = order.decode(order.mul(order.encode(e), inverse));
    let v = order.decode(order.mul(order.encode(r), inverse));

    let point = g.scalar_mul(u, &fp).add(q.scalar_mul(v, &fp), &fp);
    if point.is_infinity() {
        return false;
    }
    let x = fp.decode(fp.mul(point.x, fp.sq(fp.inv(point.z))));
    x.reduced_mod_order() == r
}
