//! Pure-Rust OpenSSH `SSHSIG` parser and cryptographic verifier.
//!
//! Matches `packages/protocol/src/modules/identity/_domain/sshsig.ts`:
//! - Sole allowed message hash algorithm: `sha512` (rejects `sha256` and all others).
//! - Default hardware-key application: `ssh:xpscapes` (or explicit policy application; empty refused).
//! - Strict hardware-key flags enforcement: UP (`0x01`, user present/touch) and UV (`0x04`, PIN/finger),
//!   plus monotonic `counterAbove` checks.
//! - Cryptographically verifies Ed25519 (`ssh-ed25519`), FIDO/SK Ed25519 (`sk-ssh-ed25519@openssh.com`),
//!   FIDO/SK P-256 (`sk-ecdsa-sha2-nistp256@openssh.com`), both halves of each hybrid
//!   signature (ML-DSA-44 or ML-DSA-65 with Ed25519), and SLH-DSA-SHAKE-192s.
//! - WebAuthn assertions require an explicit list of permitted relying parties.
//!
//! Zero external dependencies (`std` only).

mod webauthn;

use crate::codec::{decode_base64, encode_base64, encode_base64_no_pad};
use crate::ed25519;
use crate::p256;
use crate::sha256::sha256;
use crate::sha512::{sha384_id, sha512};

pub const ED25519: &str = "ssh-ed25519";
pub const SK_ED25519: &str = "sk-ssh-ed25519@openssh.com";
pub const SK_P256: &str = "sk-ecdsa-sha2-nistp256@openssh.com";
pub const MLDSA44_ED25519: &str = "ssh-mldsa44-ed25519";
pub use crate::suites::{WEBAUTHN_SK_P256, XPS_MLDSA65_ED25519, XPS_SLHDSA_SHAKE_192S};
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

const BEGIN: &str = "-----BEGIN SSH SIGNATURE-----\n";
const END: &str = "-----END SSH SIGNATURE-----\n";
pub const SIGNATURE_FORM: &str = "The signature is not in the form that ssh-keygen writes.";

/// Encode an SSHSIG blob with the line breaks used by OpenSSH.
pub fn armor_signature(blob: &[u8]) -> String {
    let encoded = encode_base64(blob);
    let mut text = String::from(BEGIN);
    for line in encoded.as_bytes().chunks(70) {
        text.push_str(std::str::from_utf8(line).expect("Base64 is ASCII"));
        text.push('\n');
    }
    text.push_str(END);
    text
}

fn read_armor(text: &str) -> Option<Vec<u8>> {
    let body = text.strip_prefix(BEGIN)?.strip_suffix(END)?;
    let blob = decode_base64(&body.replace('\n', "")).ok()?;
    (armor_signature(&blob) == text).then_some(blob)
}

// RFC 4251 section 5. A positive mpint needs a zero prefix only for a high bit.
fn positive_mpint(bytes: &[u8]) -> Result<[u8; 32], String> {
    let magnitude = match bytes {
        [0, next, ..] if *next >= 0x80 => &bytes[1..],
        [1..=127, ..] => bytes,
        _ => return Err(SIGNATURE_FORM.into()),
    };
    let mut fixed = [0; 32];
    let start = fixed
        .len()
        .checked_sub(magnitude.len())
        .ok_or(SIGNATURE_FORM)?;
    fixed[start..].copy_from_slice(magnitude);
    Ok(fixed)
}

fn read_pair(bytes: &[u8]) -> Result<[u8; 64], String> {
    let mut pair = SshReader::new(bytes);
    let r = positive_mpint(pair.string()?)?;
    let s = positive_mpint(pair.string()?)?;
    pair.end()?;
    if !p256::canonical_pair(&r, &s) {
        return Err(SIGNATURE_FORM.into());
    }
    let mut out = [0; 64];
    out[..32].copy_from_slice(&r);
    out[32..].copy_from_slice(&s);
    Ok(out)
}

fn read_ed_signature(bytes: &[u8]) -> Result<[u8; 64], String> {
    let signature: [u8; 64] = bytes.try_into().map_err(|_| SIGNATURE_FORM)?;
    if !ed25519::scalar_is_canonical(signature[32..].try_into().unwrap()) {
        return Err(SIGNATURE_FORM.into());
    }
    Ok(signature)
}

enum Body<'a> {
    WebAuthn(webauthn::Assertion<'a>),
    Ed25519([u8; 64]),
    Hardware {
        signature: [u8; 64],
        flags: u8,
        counter: u32,
    },
    Hybrid {
        ed: [u8; 64],
        pq: &'a [u8],
        label: &'static [u8],
    },
    SlhDsa192(&'a [u8]),
    Other,
}

struct Envelope<'a> {
    public_key: &'a [u8],
    namespace: &'a [u8],
    reserved: &'a [u8],
    hash_name: &'a [u8],
    signature_type: &'a [u8],
    body: Body<'a>,
}

// A join is part of a record ID. Check its entire representation before
// computing that ID, even when the owner's key history is unavailable.
fn parse_envelope(blob: &[u8]) -> Result<Envelope<'_>, String> {
    let mut r = SshReader::new(blob);
    if r.take(6)? != b"SSHSIG" || r.u32()? != 1 {
        return Err(SIGNATURE_FORM.into());
    }
    let public_key = r.string()?;
    let namespace = r.string()?;
    let reserved = r.string()?;
    let hash_name = r.string()?;
    let mut s = SshReader::new(r.string()?);
    r.end()?;

    // Compare the original bytes. An unfamiliar name gets a policy error
    // even if a text decoder would reject it.
    let signature_type = s.string()?;
    let body = match signature_type {
        name if name == WEBAUTHN_SK_P256.as_bytes() => Body::WebAuthn(webauthn::read(&mut s)?),
        name if name == ED25519.as_bytes() => Body::Ed25519(read_ed_signature(s.string()?)?),
        name if name == SK_ED25519.as_bytes() || name == SK_P256.as_bytes() => {
            let field = s.string()?;
            let signature = if name == SK_P256.as_bytes() {
                read_pair(field)?
            } else {
                read_ed_signature(field)?
            };
            Body::Hardware {
                signature,
                flags: s.byte()?,
                counter: s.u32()?,
            }
        }
        name if name == MLDSA44_ED25519.as_bytes() || name == XPS_MLDSA65_ED25519.as_bytes() => {
            let (prefix, label) = if name == MLDSA44_ED25519.as_bytes() {
                (2420, b"COMPSIG-MLDSA44-Ed25519-SHA512")
            } else {
                (3309, b"COMPSIG-MLDSA65-Ed25519-SHA512")
            };
            // The classical signature occupies the entire suffix of exactly 64 bytes.
            let (pq, suffix) = s.string()?.split_at_checked(prefix).ok_or(SIGNATURE_FORM)?;
            let ed = read_ed_signature(suffix)?;
            Body::Hybrid { ed, pq, label }
        }
        name if name == XPS_SLHDSA_SHAKE_192S.as_bytes() => {
            let sig = s.string()?;
            if sig.len() != 16_224 {
                return Err(SIGNATURE_FORM.into());
            }
            Body::SlhDsa192(sig)
        }
        // Validate the wire form even though the key policy excludes software P-256.
        b"ecdsa-sha2-nistp256" => {
            read_pair(s.string()?)?;
            s.end()?;
            Body::Other
        }
        // The key and suite checks below give the reason for an unknown type.
        _ => Body::Other,
    };
    if !matches!(body, Body::Other) {
        s.end()?;
    }
    Ok(Envelope {
        public_key,
        namespace,
        reserved,
        hash_name,
        signature_type,
        body,
    })
}

/// Check representation only. This does not check a key, a message or an approval.
pub fn signature_form(text: &str) -> bool {
    read_armor(text).is_some_and(|blob| parse_envelope(&blob).is_ok())
}

/// Extract routing information only. The caller must verify the signature
/// against its own expected namespace, key and message before counting it.
pub fn signature_envelope(text: &str) -> Option<(String, Vec<u8>)> {
    let blob = read_armor(text)?;
    let envelope = parse_envelope(&blob).ok()?;
    Some((
        std::str::from_utf8(envelope.namespace).ok()?.to_owned(),
        envelope.public_key.to_vec(),
    ))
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
        SK_P256 | WEBAUTHN_SK_P256 => {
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
            let application = reader.word()?;
            reader.end()?;
            if kind == WEBAUTHN_SK_P256 && !webauthn::valid_rp_id(application) {
                return Err("The WebAuthn key has an invalid RP ID.".into());
            }
            parts.application = Some(application);
        }
        MLDSA44_ED25519 | XPS_MLDSA65_ED25519 => {
            parts.key = reader.string()?;
            reader.end()?;
            let prefix = if kind == MLDSA44_ED25519 { 1312 } else { 1952 };
            if parts.key.len() != prefix + 32 {
                return Err("The hybrid key has the wrong size.".into());
            }
            edwards_point(&parts.key[prefix..])?;
        }
        XPS_SLHDSA_SHAKE_192S => {
            parts.key = reader.string()?;
            reader.end()?;
            if parts.key.len() != 48 {
                return Err("The SLH-DSA key has the wrong size.".into());
            }
        }
        // Unknown suites never verify. The caller may still need the name.
        _ => {}
    }
    Ok(parts)
}

/// Parse an OpenSSH `.pub` line (`<type> <base64> [comment]`), checking embedded blob type.
pub fn read_public_key(line: &str) -> Result<PublicKey, String> {
    let mut parts = line
        .split([' ', '\t', '\r', '\n'])
        .filter(|part| !part.is_empty());
    let Some(key_type) = parts.next() else {
        return Err("A public key line has a type and a key.".into());
    };
    let Some(data) = parts.next() else {
        return Err("A public key line has a type and a key.".into());
    };
    if key_type == OLD_HYBRID_NAME {
        return Err(OLD_HYBRID_TEXT.into());
    }
    let blob = decode_base64(data).map_err(|_| "The key is not base64.")?;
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
    verify_signature_with_rp_ids(armored, message, policy, &[])
}

/// Only callers that permit passkeys supply relying party IDs. Accepting
/// an assertion here does not grant recovery or publishing rights.
pub fn verify_signature_with_rp_ids(
    armored: &str,
    message: &[u8],
    policy: &SshSigPolicy,
    allowed_rp_ids: &[&str],
) -> SshSigResult {
    match verify_inner(armored, message, policy, allowed_rp_ids) {
        Ok(res) => res,
        Err(reason) => SshSigResult::Invalid(reason),
    }
}

fn verify_inner(
    armored: &str,
    message: &[u8],
    policy: &SshSigPolicy,
    allowed_rp_ids: &[&str],
) -> Result<SshSigResult, String> {
    let raw = read_armor(armored).ok_or(SIGNATURE_FORM)?;
    let Envelope {
        public_key,
        namespace,
        reserved,
        hash_name,
        signature_type,
        body,
    } = parse_envelope(&raw).map_err(|_| SIGNATURE_FORM)?;

    if !ct_eq(public_key, &policy.key) {
        return Ok(SshSigResult::Invalid(
            "The signature is from another key.".into(),
        ));
    }
    if namespace != policy.namespace.as_bytes() || namespace.is_empty() {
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
    if hash_name != b"sha512" {
        return Ok(SshSigResult::Invalid(
            "The signature uses a hash that is not allowed.".into(),
        ));
    }

    let hashed = sha512(message);
    let mut data = Vec::with_capacity(6 + 16 + namespace.len() + hash_name.len() + hashed.len());
    data.extend_from_slice(b"SSHSIG");
    push_ssh_string(&mut data, namespace);
    push_ssh_string(&mut data, reserved);
    push_ssh_string(&mut data, hash_name);
    push_ssh_string(&mut data, &hashed);

    let parts = read_key_blob(public_key)?;
    let key_type = parts.kind;
    if signature_type == OLD_HYBRID_NAME.as_bytes() {
        return Err(OLD_HYBRID_TEXT.into());
    }
    if signature_type != key_type.as_bytes() {
        return Ok(SshSigResult::Invalid(
            "The signature and the key have different types.".into(),
        ));
    }

    if let Body::WebAuthn(assertion) = body {
        return assertion.verify(&parts, &data, allowed_rp_ids, policy.counter_above);
    }

    if let Body::Ed25519(sig) = body {
        let pk: [u8; 32] = parts.key.try_into().expect("checked Ed25519 key");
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

    if let Body::Hardware {
        signature,
        flags,
        counter,
    } = body
    {
        let raw_key_material = parts.key;
        let application = parts.application.expect("checked hardware key");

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
            ed25519::verify(&pk, &signed, &signature)
        } else {
            let pk: [u8; 65] = raw_key_material
                .try_into()
                .map_err(|_| "SK-P256 public key must be 65 bytes.".to_owned())?;
            p256::verify_sha256(&pk, &signed, &signature)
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

    let valid = || SshSigResult::Valid {
        key_type: key_type.to_owned(),
        flags: None,
        counter: None,
    };
    if let Body::SlhDsa192(sig) = body {
        return Ok(
            if crate::slhdsa::verify(parts.key, sig, &data, key_type.as_bytes()) {
                valid()
            } else {
                SshSigResult::Invalid("The signature does not match the message.".into())
            },
        );
    }

    if let Body::Hybrid { ed, pq, label } = body {
        let data_hash = sha512(&data);
        let mut signed = Vec::with_capacity(32 + label.len() + 1 + 64);
        signed.extend_from_slice(b"CompositeAlgorithmSignatures2025");
        signed.extend_from_slice(label);
        signed.push(0);
        signed.extend_from_slice(&data_hash);

        let (pq_pk, ed_pk) = parts
            .key
            .split_last_chunk::<32>()
            .expect("checked hybrid key");
        if !ed25519::verify(ed_pk, &signed, &ed) {
            return Ok(SshSigResult::Invalid(
                "The classical half of the signature does not match the message.".into(),
            ));
        }
        return Ok(if crate::mldsa::verify(pq_pk, pq, &signed, label) {
            valid()
        } else {
            SshSigResult::Invalid(
                "The post-quantum half of the signature does not match the message.".into(),
            )
        });
    }

    Ok(SshSigResult::Invalid(format!(
        "The key type {key_type} is not allowed."
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_key_text_names_the_key() {
        let line = format!("{ED25519} !");
        assert_eq!(
            read_public_key(&line).err().as_deref(),
            Some("The key is not base64.")
        );
    }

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
        // Keep the envelope well formed to reach the separate key check.
        // The reader checks the key before comparing the two suite names.
        push_ssh_string(&mut signature, ED25519.as_bytes());
        push_ssh_string(&mut signature, &[0; 64]);
        for field in [
            blob.as_slice(),
            b"example",
            b"",
            b"sha512",
            signature.as_slice(),
        ] {
            push_ssh_string(&mut block, field);
        }
        let armor = armor_signature(&block);
        assert!(signature_form(&armor));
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
