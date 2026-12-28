//! Signature boundaries for certificates and authenticator enrollment.

use super::x509::{Algorithm, Certificate, PublicKey};
use super::{der, ensure, Check, Failure};
use crate::sha256::sha256;
use crate::sha512::sha384;
use crate::{p256, p384, rsa};

// Public group orders for the DER r and s range checks. The issuer can
// be absent, so syntax checks cannot rely on a successful verifier call.
const P256_N: &[u8] = &[
    0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
];
const P384_N: &[u8] = &[
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xc7, 0x63, 0x4d, 0x81, 0xf4, 0x37, 0x2d, 0xdf,
    0x58, 0x1a, 0x0d, 0xb2, 0x48, 0xb0, 0xa7, 0x7a, 0xec, 0xec, 0x19, 0x6a, 0xcc, 0xc5, 0x29, 0x73,
];

fn ecdsa<const N: usize>(signature: &[u8]) -> Check<[u8; N]> {
    let order = match N {
        64 => P256_N,
        96 => P384_N,
        _ => return Err(Failure::Unsupported("ECDSA coordinate width")),
    };
    let pair = der::parse(signature)?;
    let components: &[_; 2] = pair.sequence()?;
    let mut result = [0; N];
    for (component, dst) in components.iter().zip(result.chunks_exact_mut(N / 2)) {
        let mag = component.magnitude()?;
        ensure(
            !mag.is_empty() && (mag.len(), mag) < (order.len(), order),
            "ECDSA component out of range.",
        )?;
        dst[N / 2 - mag.len()..].copy_from_slice(mag);
    }
    Ok(result)
}

pub(super) fn check_unknown_issuer(top: &Certificate<'_>) -> Check<()> {
    match top.algorithm {
        Algorithm::Ec256 | Algorithm::Ec384 => {
            // We do not know the issuer's curve. The largest allowed is P-384.
            ecdsa::<96>(top.signature)?;
            Ok(())
        }
        Algorithm::Rsa256 | Algorithm::Rsa384 => ensure(
            top.signature.len() >= 256,
            "Truncated RSA certificate signature.",
        ),
        Algorithm::Unknown => Err(Failure::Unsupported("X.509 signature algorithm")),
    }
}

fn verify(
    key: PublicKey<'_>,
    algorithm: Algorithm,
    message: &[u8],
    signature: &[u8],
) -> Check<bool> {
    use Algorithm::*;
    use PublicKey::*;
    match (key, algorithm) {
        (P256(point), Ec256) => Ok(p256::verify_sha256(point, message, &ecdsa(signature)?)),
        (P256(point), Ec384) => {
            // ECDSA on P-256 uses the leftmost 256 digest bits.
            let mut digest = [0; 32];
            digest.copy_from_slice(&sha384(message)[..32]);
            Ok(p256::verify_digest(point, &digest, &ecdsa(signature)?))
        }
        (P384(point), Ec256) => Ok(p384::verify_digest(
            point,
            &sha256(message),
            &ecdsa(signature)?,
        )),
        (P384(point), Ec384) => Ok(p384::verify_digest(
            point,
            &sha384(message),
            &ecdsa(signature)?,
        )),
        (Rsa { modulus, exponent }, Rsa256) => Ok(rsa::verify_pkcs1_v15(
            modulus,
            exponent,
            &sha256(message),
            signature,
        )),
        (Rsa { modulus, exponent }, Rsa384) => Ok(rsa::verify_pkcs1_v15(
            modulus,
            exponent,
            &sha384(message),
            signature,
        )),
        (_, Unknown) => Err(Failure::Unsupported("X.509 signature algorithm")),
        _ => Ok(false),
    }
}

pub(super) fn issued_by(child: &Certificate<'_>, issuer: &Certificate<'_>) -> Check<bool> {
    verify(issuer.key, child.algorithm, child.tbs, child.signature)
}

pub(super) fn enrollment(
    key: PublicKey<'_>,
    signature: &[u8],
    auth_data: &[u8],
    client_hash: &[u8; 32],
    credential_id: &[u8],
    device_point: &[u8],
) -> Check<&'static str> {
    let algorithm = match key {
        PublicKey::P256(_) => Algorithm::Ec256,
        PublicKey::P384(_) => Algorithm::Ec384,
        PublicKey::Rsa { .. } => Algorithm::Rsa256,
    };
    let packed = [auth_data, client_hash].concat();
    if verify(key, algorithm, &packed, signature)? {
        return Ok("packed");
    }

    if matches!(key, PublicKey::P256(_))
        && device_point.len() == 65
        && auth_data.get(32).is_some_and(|flags| flags & 0x80 == 0)
    {
        let rp_id_hash = auth_data.get(..32).ok_or("Truncated application digest.")?;
        let u2f = [
            &[0][..],
            rp_id_hash,
            client_hash,
            credential_id,
            device_point,
        ]
        .concat();
        if verify(key, algorithm, &u2f, signature)? {
            return Ok("fido-u2f");
        }
    }
    Err("Invalid enrollment signature.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_ecdsa_components_must_be_positive_and_below_the_order() {
        let mut signature = vec![0x30, 0x26, 2, 0x21, 0];
        signature.extend_from_slice(P256_N);
        signature.extend_from_slice(&[2, 1, 1]);
        assert!(ecdsa::<64>(&signature).is_err());
        signature[36] -= 1;
        assert!(ecdsa::<64>(&signature).is_ok());
        signature[39] = 0;
        assert!(ecdsa::<64>(&signature).is_err());
    }
}
