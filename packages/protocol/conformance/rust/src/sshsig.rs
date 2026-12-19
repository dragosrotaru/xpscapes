//! Pure-Rust OpenSSH `SSHSIG` parser and cryptographic verifier.
//!
//! Matches `packages/protocol/src/modules/identity/_domain/sshsig.ts`:
//! - Sole allowed message hash algorithm: `sha512` (rejects `sha256` and all others).
//! - Default hardware-key application: `ssh:xpscapes` (or explicit policy application; empty refused).
//! - Strict hardware-key flags enforcement: UP (`0x01`, user present/touch) and UV (`0x04`, PIN/finger),
//!   plus monotonic `counterAbove` checks.
//! - Cryptographically verifies Ed25519 (`ssh-ed25519`), FIDO/SK Ed25519 (`sk-ssh-ed25519@openssh.com`),
//!   FIDO/SK P-256 (`sk-ecdsa-sha2-nistp256@openssh.com`), and the classical Ed25519 half of hybrid
//!   post-quantum signatures (`ssh-mldsa44-ed25519`).
//!
//! Zero external dependencies (`std` only).

use crate::codec::{decode_base64, encode_base64, encode_base64_no_pad};
use crate::ed25519;
use crate::p256;
use crate::sha256::sha256;
use crate::sha512::{sha384_id, sha512};

pub const ED25519: &str = "ssh-ed25519";
pub const SK_ED25519: &str = "sk-ssh-ed25519@openssh.com";
pub const SK_P256: &str = "sk-ecdsa-sha2-nistp256@openssh.com";
pub const MLDSA44_ED25519: &str = "ssh-mldsa44-ed25519";
const OLD_HYBRID_NAME: &str = "ssh-mldsa44-ed25519@openssh.com";

/// The allowed key suites matching `sshsig.ts` `KEY_TYPES`.
pub const KEY_TYPES: [&str; 4] = [ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519];

/// Sole hardware-key application for XP Scapes records (`ssh-keygen -O application=ssh:xpscapes`).
pub const XPSCAPES_APPLICATION: &str = "ssh:xpscapes";

/// FIDO user-presence (touch) flag bit.
pub const PRESENT: u8 = 0x01;
/// FIDO user-verification (PIN / biometric) flag bit.
pub const VERIFIED: u8 = 0x04;

/// Parsed `.pub` public key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicKey {
    pub key_type: String,
    pub blob: Vec<u8>,
}

/// Verification policy matching `sshsig.ts` `Policy`.
#[derive(Debug, Clone)]
pub struct SshSigPolicy {
    pub namespace: String,
    pub key: Vec<u8>,
    pub application: String,
    pub present: bool,
    pub verified: bool,
    pub counter_above: Option<u32>,
}

impl SshSigPolicy {
    /// Standard XP Scapes human-presence policy (`application = "ssh:xpscapes"`, touch + PIN required).
    pub fn xpscapes(namespace: impl Into<String>, key: Vec<u8>) -> Self {
        Self {
            namespace: namespace.into(),
            key,
            application: XPSCAPES_APPLICATION.to_owned(),
            present: true,
            verified: true,
            counter_above: None,
        }
    }
}

/// Verification outcome matching `sshsig.ts` `Result`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SshSigResult {
    Valid {
        key_type: String,
        flags: Option<u8>,
        counter: Option<u32>,
    },
    Invalid(String),
    Unsupported(String),
}

/// SSH binary wire reader (`PROTOCOL.sshsig` / RFC 4251).
struct SshReader<'a> {
    bytes: &'a [u8],
    at: usize,
    what: &'static str,
}

impl<'a> SshReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            at: 0,
            what: "signature",
        }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.bytes.len() - self.at < n {
            return Err(format!("The {} is cut short.", self.what));
        }
        let slice = &self.bytes[self.at..self.at + n];
        self.at += n;
        Ok(slice)
    }

    fn u32(&mut self) -> Result<u32, String> {
        let raw: [u8; 4] = self.take(4)?.try_into().unwrap();
        Ok(u32::from_be_bytes(raw))
    }

    fn string(&mut self) -> Result<&'a [u8], String> {
        let len = self.u32()? as usize;
        self.take(len)
    }

    fn word(&mut self) -> Result<&'a str, String> {
        let raw = self.string()?;
        std::str::from_utf8(raw).map_err(|_| "Invalid UTF-8 in SSH string.".into())
    }

    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    fn end(&self) -> Result<(), String> {
        if self.at != self.bytes.len() {
            return Err(format!("The {} has bytes after its end.", self.what));
        }
        Ok(())
    }
}

fn push_ssh_string(out: &mut Vec<u8>, data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(data);
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Convert big-endian SSH `mpint` to fixed-width unsigned integer bytes (for ECDSA r, s).
fn fixed_mpint(mpint: &[u8], size: usize) -> Result<Vec<u8>, String> {
    let mut start = 0usize;
    while mpint.len() - start > size && mpint[start] == 0 {
        start += 1;
    }
    let body = &mpint[start..];
    if body.len() > size {
        return Err("A number of the signature is too large.".into());
    }
    let mut out = vec![0u8; size];
    out[size - body.len()..].copy_from_slice(body);
    Ok(out)
}

fn decode_pem_base64(body: &str) -> Result<Vec<u8>, String> {
    let clean: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    decode_base64(&clean).map_err(|_| "The signature is not base64.".into())
}

const OLD_HYBRID_TEXT: &str =
    "The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.";
const POINT_FORM: &str =
    "A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.";

struct KeyParts<'a> {
    kind: &'a str,
    key: &'a [u8],
    application: Option<&'a str>,
}

fn edwards_point(bytes: &[u8]) -> Result<(), String> {
    let point = bytes
        .try_into()
        .map_err(|_| "An Ed25519 key must have 32 bytes.")?;
    if !ed25519::canonical_encoding(point) {
        return Err("The Ed25519 key is not in its one canonical form.".into());
    }
    if ed25519::small_order(point) {
        return Err(
            "The Ed25519 key is a point of small order. Any person can sign for it.".into(),
        );
    }
    Ok(())
}

// Parse the same key format in a public record and inside an SSH signature.
// Compare device identities only after ruling out alternate encodings.
fn read_key_blob(blob: &[u8]) -> Result<KeyParts<'_>, String> {
    let mut reader = SshReader {
        bytes: blob,
        at: 0,
        what: "key",
    };
    let kind = reader.word()?;
    let mut parts = KeyParts {
        kind,
        key: blob,
        application: None,
    };
    match kind {
        OLD_HYBRID_NAME => return Err(OLD_HYBRID_TEXT.into()),
        ED25519 | SK_ED25519 => {
            parts.key = reader.string()?;
            edwards_point(parts.key)?;
            if kind == SK_ED25519 {
                parts.application = Some(reader.word()?);
            }
            reader.end()?;
        }
        SK_P256 => {
            if reader.word()? != "nistp256" {
                return Err("The key uses a curve that is not allowed.".into());
            }
            parts.key = reader.string()?;
            let point: &[u8; 65] = parts.key.try_into().map_err(|_| POINT_FORM)?;
            if point[0] != 4 {
                return Err(POINT_FORM.into());
            }
            if !p256::valid_public_key(point) {
                return Err("The P-256 point is not on the curve.".into());
            }
            parts.application = Some(reader.word()?);
            reader.end()?;
        }
        MLDSA44_ED25519 => {
            parts.key = reader.string()?;
            reader.end()?;
            if parts.key.len() != 1312 + 32 {
                return Err("The hybrid key has the wrong size.".into());
            }
            edwards_point(&parts.key[1312..])?;
        }
        // Unknown suites never verify. The caller may still need the name.
        _ => {}
    }
    Ok(parts)
}

/// Parse an OpenSSH `.pub` line (`<type> <base64> [comment]`), checking embedded blob type.
pub fn read_public_key(line: &str) -> Result<PublicKey, String> {
    let mut parts = line.split_whitespace();
    let Some(key_type) = parts.next() else {
        return Err("A public key line has a type and a key.".into());
    };
    let Some(data) = parts.next() else {
        return Err("A public key line has a type and a key.".into());
    };
    if key_type == OLD_HYBRID_NAME {
        return Err(OLD_HYBRID_TEXT.into());
    }
    let blob = decode_pem_base64(data)?;
    if read_key_blob(&blob)?.kind != key_type {
        return Err("The key does not have the type of its line.".into());
    }
    Ok(PublicKey {
        key_type: key_type.to_owned(),
        blob,
    })
}

/// Canonical `.pub` line with no comment (`<type> <base64>`), matching `keylog.ts` `keyLine`.
pub fn key_line(line: &str) -> Result<String, String> {
    let pk = read_public_key(line)?;
    Ok(format!("{} {}", pk.key_type, encode_base64(&pk.blob)))
}

/// OpenSSH `ssh-keygen -l` fingerprint: `"SHA256:"` + unpadded base64 of `SHA-256(blob)`.
pub fn fingerprint(blob: &[u8]) -> String {
    format!("SHA256:{}", encode_base64_no_pad(&sha256(blob)))
}

/// Keylog pre-rotation commitment: `"sha384:"` + lowercase hex of `SHA-384(key_blob)`.
pub fn commitment(public_key_line: &str) -> Result<String, String> {
    let pk = read_public_key(public_key_line)?;
    Ok(sha384_id(&pk.blob))
}

/// Parse and cryptographically verify an armored `SSHSIG` signature against `policy`.
pub fn verify_signature(armored: &str, message: &[u8], policy: &SshSigPolicy) -> SshSigResult {
    match verify_inner(armored, message, policy) {
        Ok(res) => res,
        Err(reason) => SshSigResult::Invalid(reason),
    }
}

fn verify_inner(
    armored: &str,
    message: &[u8],
    policy: &SshSigPolicy,
) -> Result<SshSigResult, String> {
    const BEGIN: &str = "-----BEGIN SSH SIGNATURE-----";
    const END: &str = "-----END SSH SIGNATURE-----";

    let Some(start) = armored.find(BEGIN) else {
        return Ok(SshSigResult::Invalid("There is no signature block.".into()));
    };
    let after_begin = &armored[start + BEGIN.len()..];
    let Some(end) = after_begin.find(END) else {
        return Ok(SshSigResult::Invalid("There is no signature block.".into()));
    };
    let raw = decode_pem_base64(&after_begin[..end])?;

    let mut r = SshReader::new(&raw);
    if r.take(6)? != b"SSHSIG" {
        return Ok(SshSigResult::Invalid(
            "The block is not an SSH signature.".into(),
        ));
    }
    if r.u32()? != 1 {
        return Ok(SshSigResult::Invalid(
            "The signature has a version that is not known.".into(),
        ));
    }
    let public_key = r.string()?;
    let namespace = r.word()?;
    let reserved = r.string()?;
    let hash_name = r.word()?;
    let signature = r.string()?;
    r.end()?;

    if !ct_eq(public_key, &policy.key) {
        return Ok(SshSigResult::Invalid(
            "The signature is from another key.".into(),
        ));
    }
    if namespace != policy.namespace || namespace.is_empty() {
        return Ok(SshSigResult::Invalid(
            "The signature is for another purpose.".into(),
        ));
    }
    if !reserved.is_empty() {
        return Ok(SshSigResult::Invalid(
            "The signature has data in a reserved field.".into(),
        ));
    }
    // Only `sha512` is permitted.
    if hash_name != "sha512" {
        return Ok(SshSigResult::Invalid(
            "The signature uses a hash that is not allowed.".into(),
        ));
    }

    let hashed = sha512(message);
    let mut data = Vec::with_capacity(6 + 16 + namespace.len() + hash_name.len() + hashed.len());
    data.extend_from_slice(b"SSHSIG");
    push_ssh_string(&mut data, namespace.as_bytes());
    push_ssh_string(&mut data, reserved);
    push_ssh_string(&mut data, hash_name.as_bytes());
    push_ssh_string(&mut data, &hashed);

    let parts = read_key_blob(public_key)?;
    let key_type = parts.kind;
    let mut s = SshReader::new(signature);
    let signature_type = s.word()?;
    if signature_type == OLD_HYBRID_NAME {
        return Err(OLD_HYBRID_TEXT.into());
    }
    if signature_type != key_type {
        return Ok(SshSigResult::Invalid(
            "The signature and the key have different types.".into(),
        ));
    }

    if key_type == ED25519 {
        let raw_pk = parts.key;
        let raw_sig = s.string()?;
        s.end()?;
        let pk: [u8; 32] = raw_pk
            .try_into()
            .map_err(|_| "Ed25519 public key must be 32 bytes.".to_owned())?;
        let sig: [u8; 64] = raw_sig
            .try_into()
            .map_err(|_| "Ed25519 signature must be 64 bytes.".to_owned())?;
        return if ed25519::verify(&pk, &data, &sig) {
            Ok(SshSigResult::Valid {
                key_type: key_type.to_owned(),
                flags: None,
                counter: None,
            })
        } else {
            Ok(SshSigResult::Invalid(
                "The signature does not match the message.".into(),
            ))
        };
    }

    if key_type == SK_ED25519 || key_type == SK_P256 {
        let raw_key_material = parts.key;
        let application = parts.application.expect("checked hardware key");
        let field = s.string()?;
        let flags = s.byte()?;
        let counter = s.u32()?;
        s.end()?;

        let sig_bytes: Vec<u8> = if key_type == SK_P256 {
            let mut rs = SshReader::new(field);
            let mut pair = fixed_mpint(rs.string()?, 32)?;
            pair.extend_from_slice(&fixed_mpint(rs.string()?, 32)?);
            rs.end()?;
            pair
        } else {
            field.to_vec()
        };

        if policy.application.is_empty() {
            return Ok(SshSigResult::Invalid(
                "The check names no application for a hardware key.".into(),
            ));
        }
        if application != policy.application {
            return Ok(SshSigResult::Invalid(format!(
                "The key belongs to another application ({application})."
            )));
        }

        // Hardware key preimage: SHA-256(application) || flags || be32(counter) || SHA-256(data)
        let mut signed = Vec::with_capacity(32 + 1 + 4 + 32);
        signed.extend_from_slice(&sha256(application.as_bytes()));
        signed.push(flags);
        signed.extend_from_slice(&counter.to_be_bytes());
        signed.extend_from_slice(&sha256(&data));

        let good = if key_type == SK_ED25519 {
            let pk: [u8; 32] = raw_key_material
                .try_into()
                .map_err(|_| "SK-Ed25519 public key must be 32 bytes.".to_owned())?;
            let sig: [u8; 64] = sig_bytes
                .try_into()
                .map_err(|_| "SK-Ed25519 signature must be 64 bytes.".to_owned())?;
            ed25519::verify(&pk, &signed, &sig)
        } else {
            let pk: [u8; 65] = raw_key_material
                .try_into()
                .map_err(|_| "SK-P256 public key must be 65 bytes.".to_owned())?;
            let sig: [u8; 64] = sig_bytes
                .try_into()
                .map_err(|_| "SK-P256 signature must be 64 bytes.".to_owned())?;
            p256::verify_sha256(&pk, &signed, &sig)
        };

        if !good {
            return Ok(SshSigResult::Invalid(
                "The signature does not match the message.".into(),
            ));
        }
        if policy.present && (flags & PRESENT) == 0 {
            return Ok(SshSigResult::Invalid("Nobody touched the key.".into()));
        }
        if policy.verified && (flags & VERIFIED) == 0 {
            return Ok(SshSigResult::Invalid(
                "The key did not check a PIN or a finger.".into(),
            ));
        }
        if let Some(above) = policy.counter_above {
            if counter <= above {
                return Ok(SshSigResult::Invalid(
                    "The counter of the key did not go up. The signature can be a copy.".into(),
                ));
            }
        }
        return Ok(SshSigResult::Valid {
            key_type: key_type.to_owned(),
            flags: Some(flags),
            counter: Some(counter),
        });
    }

    if key_type == MLDSA44_ED25519 {
        let keys = parts.key;
        let sigs = s.string()?;
        s.end()?;
        if sigs.len() != 2420 + 64 {
            return Ok(SshSigResult::Invalid(
                "The hybrid signature has the wrong size.".into(),
            ));
        }
        let label = b"COMPSIG-MLDSA44-Ed25519-SHA512";
        let data_hash = sha512(&data);
        let mut signed = Vec::with_capacity(32 + label.len() + 1 + 64);
        signed.extend_from_slice(b"CompositeAlgorithmSignatures2025");
        signed.extend_from_slice(label);
        signed.push(0);
        signed.extend_from_slice(&data_hash);

        let ed_pk: [u8; 32] = keys[1312..].try_into().unwrap();
        let ed_sig: [u8; 64] = sigs[2420..].try_into().unwrap();
        if !ed25519::verify(&ed_pk, &signed, &ed_sig) {
            return Ok(SshSigResult::Invalid(
                "The classical half of the signature does not match the message.".into(),
            ));
        }
        return Ok(SshSigResult::Unsupported(
            "This reader cannot check the post-quantum half yet.".into(),
        ));
    }

    Ok(SshSigResult::Invalid(format!(
        "The key type {key_type} is not allowed."
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rejects_form(name: &str, fields: &[u8], reason: &str) {
        let mut blob = Vec::new();
        push_ssh_string(&mut blob, name.as_bytes());
        blob.extend_from_slice(fields);
        let line = format!("{name} {}", encode_base64(&blob));
        assert_eq!(read_public_key(&line).err().as_deref(), Some(reason));
        assert!(key_line(&line).is_err());
        assert!(commitment(&line).is_err());

        // A signature carries its own copy of the public key. Reject the
        // same form even if the caller supplied matching bytes directly.
        let mut block = b"SSHSIG".to_vec();
        block.extend_from_slice(&1_u32.to_be_bytes());
        let mut signature = Vec::new();
        push_ssh_string(&mut signature, name.as_bytes());
        for field in [
            blob.as_slice(),
            b"example",
            b"",
            b"sha512",
            signature.as_slice(),
        ] {
            push_ssh_string(&mut block, field);
        }
        let armor = format!(
            "-----BEGIN SSH SIGNATURE-----\n{}\n-----END SSH SIGNATURE-----",
            encode_base64(&block)
        );
        let policy = SshSigPolicy::xpscapes("example", blob);
        assert_eq!(
            verify_signature(&armor, b"", &policy),
            SshSigResult::Invalid(reason.into())
        );
    }

    #[test]
    fn reject_out_of_range_coordinates_and_extra_key_bytes() {
        let mut point = [0_u8; 65];
        point[0] = 4;
        let mut fields = Vec::new();
        push_ssh_string(&mut fields, b"nistp256");
        push_ssh_string(&mut fields, &point);
        push_ssh_string(&mut fields, XPSCAPES_APPLICATION.as_bytes());
        rejects_form(SK_P256, &fields, "The P-256 point is not on the curve.");

        let mut negative_zero = [0_u8; 32];
        negative_zero[0] = 1;
        negative_zero[31] = 0x80;
        for y in [[0xff; 32], negative_zero] {
            for (kind, prefix) in [(ED25519, 0), (SK_ED25519, 0), (MLDSA44_ED25519, 1312)] {
                let mut raw = vec![0_u8; prefix];
                raw.extend_from_slice(&y);
                let mut fields = Vec::new();
                push_ssh_string(&mut fields, &raw);
                if kind == SK_ED25519 {
                    push_ssh_string(&mut fields, XPSCAPES_APPLICATION.as_bytes());
                }
                rejects_form(
                    kind,
                    &fields,
                    "The Ed25519 key is not in its one canonical form.",
                );
            }
        }
        let mut fields = Vec::new();
        push_ssh_string(&mut fields, &[2; 32]);
        fields.push(0);
        rejects_form(ED25519, &fields, "The key has bytes after its end.");
        fields.truncate(20);
        rejects_form(ED25519, &fields, "The key is cut short.");
    }

    #[test]
    fn reject_alternate_key_encodings_at_both_inputs() {
        assert!(!KEY_TYPES.contains(&OLD_HYBRID_NAME));
        assert!(KEY_TYPES.contains(&MLDSA44_ED25519));
        rejects_form(OLD_HYBRID_NAME, &[], OLD_HYBRID_TEXT);
        for (length, prefix) in [(33, 2), (65, 3), (64, 4)] {
            let mut fields = Vec::new();
            push_ssh_string(&mut fields, b"nistp256");
            let mut point = vec![0; length];
            point[0] = prefix;
            push_ssh_string(&mut fields, &point);
            push_ssh_string(&mut fields, XPSCAPES_APPLICATION.as_bytes());
            rejects_form(SK_P256, &fields, POINT_FORM);
        }
    }
}
