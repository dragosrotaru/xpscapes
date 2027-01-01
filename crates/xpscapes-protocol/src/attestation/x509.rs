//! The certificate profile used by the offline hardware attestation reader.
//! Match names by their signed DER bytes and check the validity interval's
//! structure without consulting a clock when replaying an archival log.

use super::der::{self, Node};
use super::{ensure, Check, Failure, MAX_CERT_BYTES};
use crate::{p256, p384, rsa};
use std::collections::BTreeSet;

const BASIC_CONSTRAINTS: &[u8] = &[85, 29, 19]; // 2.5.29.19
const KEY_USAGE: &[u8] = &[85, 29, 15]; // 2.5.29.15
const YUBICO_FIRMWARE_VERSION: &[u8] = &[43, 6, 1, 4, 1, 130, 196, 10, 3, 3]; // 1.3.6.1.4.1.41482.3.3
const FIDO_GEN_CE_AAGUID: &[u8] = &[43, 6, 1, 4, 1, 130, 229, 28, 1, 1, 4]; // 1.3.6.1.4.1.45724.1.1.4
const ECDSA_WITH_SHA256: &[u8] = &[42, 134, 72, 206, 61, 4, 3, 2]; // 1.2.840.10045.4.3.2
const ECDSA_WITH_SHA384: &[u8] = &[42, 134, 72, 206, 61, 4, 3, 3]; // 1.2.840.10045.4.3.3
const ECDSA_WITH_SHA512: &[u8] = &[42, 134, 72, 206, 61, 4, 3, 4]; // 1.2.840.10045.4.3.4
const RSA_WITH_SHA256: &[u8] = &[42, 134, 72, 134, 247, 13, 1, 1, 11]; // 1.2.840.113549.1.1.11
const RSA_WITH_SHA384: &[u8] = &[42, 134, 72, 134, 247, 13, 1, 1, 12]; // 1.2.840.113549.1.1.12
const EC_PUBLIC_KEY: &[u8] = &[42, 134, 72, 206, 61, 2, 1]; // 1.2.840.10045.2.1
const RSA_ENCRYPTION: &[u8] = &[42, 134, 72, 134, 247, 13, 1, 1, 1]; // 1.2.840.113549.1.1.1
const SECP256R1: &[u8] = &[42, 134, 72, 206, 61, 3, 1, 7]; // 1.2.840.10045.3.1.7
const SECP384R1: &[u8] = &[43, 129, 4, 0, 34]; // 1.3.132.0.34
const SECP521R1: &[u8] = &[43, 129, 4, 0, 35]; // 1.3.132.0.35

#[derive(Clone, Copy)]
pub(super) enum Algorithm {
    Ec256,
    Ec384,
    Rsa256,
    Rsa384,
    Unknown,
}

#[derive(Clone, Copy)]
pub(super) enum PublicKey<'a> {
    P256(&'a [u8; 65]),
    P384(&'a [u8; 97]),
    Rsa {
        modulus: &'a [u8],
        exponent: &'a [u8],
    },
}

#[derive(Default)]
pub(super) struct Extensions<'a> {
    pub ca: bool,
    pub path_len: Option<u64>,
    pub usage: Option<u8>,
    pub firmware: Option<[u8; 3]>,
    pub aaguid: Option<&'a [u8]>,
}

pub(super) struct Certificate<'a> {
    pub tbs: &'a [u8],
    pub algorithm: Algorithm,
    pub signature: &'a [u8],
    pub issuer: &'a [u8],
    pub subject: &'a [u8],
    pub key: PublicKey<'a>,
    pub extensions: Extensions<'a>,
}

fn algorithm(node: &Node<'_>) -> Check<Algorithm> {
    let fields = node.fields(0x30)?;
    ensure(
        matches!(fields.len(), 1 | 2),
        "Malformed certificate signature algorithm.",
    )?;
    let oid = fields[0].value(6)?;
    match oid {
        ECDSA_WITH_SHA256 | ECDSA_WITH_SHA384 | ECDSA_WITH_SHA512 => {
            ensure(fields.len() == 1, "Unexpected ECDSA parameters.")?;
            // Match the protocol's classification at parse time, including
            // when this is a configured root and its signature is never used.
            match oid {
                ECDSA_WITH_SHA256 => Ok(Algorithm::Ec256),
                ECDSA_WITH_SHA384 => Ok(Algorithm::Ec384),
                _ => Err(Failure::Unsupported("1.2.840.10045.4.3.4")),
            }
        }
        RSA_WITH_SHA256 | RSA_WITH_SHA384 => {
            fields
                .get(1)
                .ok_or("Missing RSA NULL parameter.")?
                .value(5)?;
            Ok(if oid == RSA_WITH_SHA256 {
                Algorithm::Rsa256
            } else {
                Algorithm::Rsa384
            })
        }
        _ => Ok(Algorithm::Unknown),
    }
}

fn public_key<'a>(node: &Node<'a>) -> Check<PublicKey<'a>> {
    let [algorithm, bits] = node.sequence()?;
    let fields = algorithm.fields(0x30)?;
    ensure(
        matches!(fields.len(), 1 | 2),
        "Malformed public key algorithm.",
    )?;
    let oid = fields[0].value(6)?;
    let param = fields.get(1).ok_or("Missing public key parameters.");
    let bytes = bits.bits()?;
    match oid {
        EC_PUBLIC_KEY => match param?.value(6)? {
            SECP256R1 => {
                let key = bytes
                    .try_into()
                    .map_err(|_| "Invalid P-256 point length.")?;
                ensure(p256::valid_public_key(key), "Invalid P-256 point.")?;
                Ok(PublicKey::P256(key))
            }
            SECP384R1 => {
                let key = bytes
                    .try_into()
                    .map_err(|_| "Invalid P-384 point length.")?;
                ensure(p384::valid_public_key(key), "Invalid P-384 point.")?;
                Ok(PublicKey::P384(key))
            }
            SECP521R1 => Err(Failure::Unsupported("1.3.132.0.35")),
            _ => Err(Failure::Unsupported("EC named curve")),
        },
        RSA_ENCRYPTION => {
            param?.value(5)?;
            let rsa = der::parse(bytes)?;
            let [n, e] = rsa.sequence()?;
            let modulus = n.magnitude()?;
            let exponent = e.magnitude()?;
            ensure(
                rsa::valid_public_key(modulus, exponent),
                "Invalid RSA public key.",
            )?;
            Ok(PublicKey::Rsa { modulus, exponent })
        }
        _ => Err(Failure::Unsupported("X.509 public key algorithm")),
    }
}

fn name<'a>(node: &Node<'a>) -> Check<&'a [u8]> {
    let rdns = node.fields(0x30)?;
    ensure(!rdns.is_empty(), "Empty X.509 name.")?;
    for rdn in rdns {
        let attributes = rdn.fields(0x31)?;
        ensure(!attributes.is_empty(), "Empty relative distinguished name.")?;
        for attribute in attributes {
            let [oid, _] = attribute.sequence()?;
            oid.value(6)?;
        }
    }
    Ok(node.raw)
}

fn timestamp(node: &Node<'_>) -> Check<[u16; 6]> {
    let bytes = node.body;
    let width = match (node.tag, bytes.len()) {
        (0x17, 13) => 2,
        (0x18, 15) => 4,
        _ => return Err("Invalid X.509 time format.".into()),
    };
    ensure(
        bytes.last() == Some(&b'Z') && bytes[..bytes.len() - 1].iter().all(u8::is_ascii_digit),
        "Expected a UTC certificate timestamp.",
    )?;
    let digits = |bytes: &[u8]| bytes.iter().fold(0u16, |v, b| 10 * v + u16::from(b - b'0'));
    let mut year = digits(&bytes[..width]);
    if width == 2 {
        year += if year >= 50 { 1900 } else { 2000 };
    }
    let pair = |i: usize| digits(&bytes[width + i..width + i + 2]);
    let (month, day, hour, minute, second) = (pair(0), pair(2), pair(4), pair(6), pair(8));
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    ensure(
        (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60,
        "Invalid date or clock value.",
    )?;
    Ok([year, month, day, hour, minute, second])
}

fn key_usage(bytes: &[u8]) -> Check<u8> {
    let root = der::parse(bytes)?;
    let body = root.value(3)?;
    let unused = body[0];
    let bits = &body[1..];
    ensure(
        !bits.is_empty()
            && bits.len() * 8 - usize::from(unused) <= 9
            && bits[bits.len() - 1] & (1 << unused) != 0,
        "Noncanonical KeyUsage.",
    )?;
    // Only digitalSignature, keyCertSign, and cRLSign are needed.
    Ok(bits[0])
}

fn extensions<'a>(wrapper: &Node<'a>) -> Check<Extensions<'a>> {
    let mut result = Extensions::default();
    let items = wrapper.single(0xa3)?.fields(0x30)?;
    ensure(!items.is_empty(), "Empty certificate extensions.")?;
    let mut seen = BTreeSet::new();
    for item in items {
        let (oid, critical, value) = match item.fields(0x30)? {
            [oid, value] => (oid, false, value),
            [oid, flag, value] if flag.value(1)? == [0xff] => (oid, true, value),
            _ => return Err("Malformed X.509 extension.".into()),
        };
        let oid = oid.value(6)?;
        ensure(seen.insert(oid), "Duplicate X.509 extension.")?;
        let bytes = value.value(4)?;
        match oid {
            BASIC_CONSTRAINTS => {
                let root = der::parse(bytes)?;
                match root.fields(0x30)? {
                    [] => {}
                    [ca, rest @ ..] if ca.value(1)? == [0xff] && rest.len() <= 1 => {
                        result.ca = true;
                        result.path_len = rest.first().map(Node::number).transpose()?;
                    }
                    _ => return Err("Invalid X.509 basic constraints.".into()),
                }
            }
            KEY_USAGE => result.usage = Some(key_usage(bytes)?),
            _ if critical => return Err("Unsupported critical X.509 extension.".into()),
            YUBICO_FIRMWARE_VERSION => {
                result.firmware = Some(bytes.try_into().map_err(|_| "Invalid firmware version.")?);
            }
            FIDO_GEN_CE_AAGUID => {
                let id = der::parse(bytes)?.value(4)?;
                ensure(id.len() == 16, "Invalid FIDO AAGUID extension.")?;
                result.aaguid = Some(id);
            }
            _ => {}
        }
    }
    Ok(result)
}

pub(super) fn certificate(bytes: &[u8]) -> Check<Certificate<'_>> {
    ensure(
        !bytes.is_empty() && bytes.len() <= MAX_CERT_BYTES,
        "Invalid certificate size.",
    )?;
    let cert = der::parse(bytes)?;
    let [tbs, outer, sig] = cert.sequence()?;
    let mut fields = tbs.fields(0x30)?;
    let signature = sig.bits()?;
    let algorithm = algorithm(outer)?;
    let v3 = fields.first().is_some_and(|node| node.tag == 0xa0);
    if v3 {
        ensure(fields[0].single(0xa0)?.number()? == 2, "Expected X.509 v3.")?;
        fields = &fields[1..];
    }
    let [serial, inner, issuer, validity, subject, spki, mut_rest @ ..] = fields else {
        return Err("Incomplete X.509 certificate.".into());
    };
    ensure(
        !serial.magnitude()?.is_empty(),
        "Zero certificate serial number.",
    )?;
    ensure(inner.raw == outer.raw, "The signature algorithms disagree.")?;
    let [start, end] = validity.sequence()?;
    ensure(
        timestamp(start)? <= timestamp(end)?,
        "Reversed certificate validity interval.",
    )?;
    let mut rest = mut_rest;
    if v3 {
        for tag in [0x81, 0x82] {
            if rest.first().is_some_and(|field| field.tag == tag) {
                der::bit_string(rest[0].body)?;
                rest = &rest[1..];
            }
        }
    }
    let extensions = match rest {
        [] => Extensions::default(),
        [wrapper] if v3 => extensions(wrapper)?,
        _ => return Err("Unexpected certificate fields.".into()),
    };
    Ok(Certificate {
        tbs: tbs.raw,
        algorithm,
        signature,
        issuer: name(issuer)?,
        subject: name(subject)?,
        key: public_key(spki)?,
        extensions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_algorithm_is_distinct_from_invalid_der() {
        // A well-formed unknown algorithm can omit its parameters.
        let spki = der::parse(&[0x30, 9, 0x30, 3, 6, 1, 0x2a, 3, 2, 0, 1]).unwrap();
        assert!(matches!(public_key(&spki), Err(Failure::Unsupported(_))));
    }

    #[test]
    fn distinguish_unsupported_algorithms_from_malformed_parameters() {
        let sha512 = [&[0x30, 10, 6, 8][..], ECDSA_WITH_SHA512].concat();
        assert!(matches!(
            algorithm(&der::parse(&sha512).unwrap()),
            Err(Failure::Unsupported("1.2.840.10045.4.3.4"))
        ));
        let with_null = [&[0x30, 12, 6, 8][..], ECDSA_WITH_SHA512, &[5, 0]].concat();
        assert!(matches!(
            algorithm(&der::parse(&with_null).unwrap()),
            Err(Failure::Invalid(_))
        ));

        // The named curve is unavailable even if the issuer used SHA-256.
        let p521 = [
            &[0x30, 22, 0x30, 16, 6, 7][..],
            EC_PUBLIC_KEY,
            &[6, 5],
            SECP521R1,
            &[3, 2, 0, 1],
        ]
        .concat();
        assert!(matches!(
            public_key(&der::parse(&p521).unwrap()),
            Err(Failure::Unsupported("1.3.132.0.35"))
        ));
    }

    #[test]
    fn validate_calendar_dates_without_a_wall_clock() {
        fn read(time: &[u8]) -> Check<[u16; 6]> {
            let bytes = [&[0x17, 13][..], time].concat();
            timestamp(&der::parse(&bytes)?)
        }
        assert_eq!(read(b"500101000000Z").unwrap()[0], 1950);
        assert_eq!(read(b"491231235959Z").unwrap()[0], 2049);
        assert!(read(b"000229100000Z").is_ok());
        assert!(read(b"010229100000Z").is_err());
        assert!(read(b"010228246060Z").is_err());
        assert!(read(b"010228100000X").is_err());
    }
}
