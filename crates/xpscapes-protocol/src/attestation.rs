//! Offline OpenSSH hardware attestation for an XP Scapes key log.
//!
//! The caller supplies the root certificates and the client-data mode.
//! Only a Valid result binds a verified enrollment to a pinned issuer.
//! Historical checks never consult the current clock or the system CA store.

mod cbor;
mod der;
mod signature;
mod x509;

use crate::codec::{decode_base64, encode_base64, JsonValue};
use crate::ed25519;
use crate::sha256::{sha256, to_hex};
use crate::sshsig::{read_public_key, PRESENT, SK_ED25519, SK_P256};
use crate::suites::attestation_challenge;
use x509::{certificate, Certificate};

const FORMAT: &str = "ssh-sk-attest-v01";
const MAX_BLOB_BYTES: usize = 8192;
const MAX_CERT_BYTES: usize = 4096;
const MAX_INTERMEDIATES: usize = 2;

const BLOCKED_AAGUIDS: &[&str] = &[
    "00000000-0000-0000-0000-000000000000",
    "6028b017-b1d4-4c02-b4b3-afcdafc96bb2",
    "bada5566-a7aa-401f-bd96-45619a55120d",
    "d548826e-79b4-db40-a3d8-11116f7e8349",
    "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
    "dd4ec289-e01d-41c9-bb89-70fa845d4bf2",
    "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4",
    "531126d6-e717-415c-9320-3d9aa6981239",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientDataHashMode {
    Raw,
    Sha256,
}

/// Empirically verified `ClientDataHashMode` for OpenSSH `ssh-keygen -O challenge=<file>`
/// (`10.6p2` + `libfido2`, verified on real YubiKey 5C NFC against `Yubico U2F Root CA Serial 457200631`).
pub const OPENSSH_CLIENT_DATA_HASH_MODE: ClientDataHashMode = ClientDataHashMode::Sha256;

pub struct AttestationRoot {
    pub name: String,
    pub der: Vec<u8>,
}

pub struct AttestationOptions<'a> {
    pub previous_entry_id: Option<&'a str>,
    pub application: &'a str,
    pub client_data_hash_mode: ClientDataHashMode,
    pub strict_root_policy: bool,
    pub roots: &'a [AttestationRoot],
}

#[must_use]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttestationResult {
    Valid {
        aaguid: String,
        format: &'static str,
        root_name: String,
    },
    UnrecognizedRoot {
        aaguid: String,
    },
    Invalid {
        reason: &'static str,
    },
    Unsupported {
        algorithm: &'static str,
    },
}

#[derive(Debug)]
enum Failure {
    Invalid(&'static str),
    Unsupported(&'static str),
}

impl From<&'static str> for Failure {
    fn from(reason: &'static str) -> Self {
        Self::Invalid(reason)
    }
}

type Check<T> = Result<T, Failure>;

fn ensure(condition: bool, reason: &'static str) -> Check<()> {
    if condition {
        Ok(())
    } else {
        Err(reason.into())
    }
}

fn decode(encoded: &str, bound: usize) -> Check<Vec<u8>> {
    ensure(
        !encoded.is_empty() && encoded.len() <= bound.div_ceil(3) * 4,
        "Invalid Base64 field size.",
    )?;
    let bytes = decode_base64(encoded).map_err(|_| "Malformed Base64 field.")?;
    ensure(
        bytes.len() <= bound && encode_base64(&bytes) == encoded,
        "Oversized or noncanonical Base64.",
    )?;
    Ok(bytes)
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn string(&mut self) -> Check<&'a [u8]> {
        let &[a, b, c, d, ..] = self.0 else {
            return Err("Missing SSH length.".into());
        };
        let size = u32::from_be_bytes([a, b, c, d]) as usize;
        let rest = &self.0[4..];
        ensure(size <= rest.len(), "Truncated SSH string.")?;
        let (bytes, tail) = rest.split_at(size);
        self.0 = tail;
        Ok(bytes)
    }
}

fn device_key(line: &str, application: &str) -> Check<Vec<u8>> {
    // An SSH security key contains only the suite, curve, point, application
    // and their length prefixes. Bound the line before the Base64 allocation.
    let max_line = application.len().saturating_add(256).saturating_mul(2);
    ensure(
        !application.is_empty() && line.len() <= max_line,
        "Invalid SSH device key length or application.",
    )?;
    let public = read_public_key(line).map_err(|_| "Invalid SSH device key.")?;
    ensure(
        line == format!("{} {}", public.key_type, encode_base64(&public.blob)),
        "The SSH device key line must be canonical and have no comment.",
    )?;
    let mut reader = Reader(&public.blob);
    reader.string()?; // The SSH reader checked the embedded type.
    match public.key_type.as_str() {
        SK_P256 => {
            reader.string()?;
        } // The SSH reader checked the curve and point.
        SK_ED25519 => {}
        _ => return Err("Expected a FIDO2 SSH security key.".into()),
    }
    let point = reader.string()?;
    if public.key_type == SK_ED25519 {
        let bytes = point.try_into().map_err(|_| "Invalid Ed25519 key size.")?;
        ensure(
            ed25519::valid_public_key(bytes),
            "Invalid Ed25519 key point.",
        )?;
    }
    ensure(
        reader.string()? == application.as_bytes() && reader.0.is_empty(),
        "The SSH key belongs to another application.",
    )?;
    Ok(point.to_vec())
}

fn intermediates(item: &JsonValue) -> Check<Vec<Vec<u8>>> {
    let Some(field) = item.get("intermediatesBase64") else {
        return Ok(Vec::new());
    };
    let items = field
        .as_array()
        .ok_or("Expected intermediate certificates.")?;
    ensure(
        (1..=MAX_INTERMEDIATES).contains(&items.len()),
        "Invalid number of intermediate certificates.",
    )?;
    items
        .iter()
        .map(|item| {
            decode(
                item.as_str().ok_or("Expected a certificate string.")?,
                MAX_CERT_BYTES,
            )
        })
        .collect()
}

fn check_ca(cert: &Certificate<'_>, depth: usize) -> Check<()> {
    let ext = &cert.extensions;
    ensure(
        ext.ca && ext.usage.is_some_and(|bits| bits & 0x04 != 0),
        "The issuer must be a CA with keyCertSign.",
    )?;
    ensure(
        ext.path_len.is_none_or(|limit| depth as u64 <= limit),
        "The certificate chain exceeds a path length constraint.",
    )
}

/// Return a pinned root name or None if no root has the expected subject.
/// A bad signature under a matching subject must never look like a missing root.
fn verify_chain<'a>(
    leaf: &Certificate<'_>,
    intermediates: &[Vec<u8>],
    roots: &'a [AttestationRoot],
) -> Check<Option<&'a str>> {
    ensure(
        leaf.subject != leaf.issuer && !leaf.extensions.ca,
        "Invalid leaf certificate role.",
    )?;
    if let Some(bits) = leaf.extensions.usage {
        ensure(
            bits & 0x86 == 0x80,
            "Invalid leaf certificate signing permissions.",
        )?;
    }
    let issuers: Vec<_> = intermediates
        .iter()
        .map(|bytes| certificate(bytes))
        .collect::<Check<_>>()?;
    let mut seen = vec![leaf.subject];
    let mut top = leaf;
    for (depth, issuer) in issuers.iter().enumerate() {
        ensure(
            issuer.subject != issuer.issuer && !seen.contains(&issuer.subject),
            "Repeated certificate subject.",
        )?;
        check_ca(issuer, depth)?;
        ensure(
            top.issuer == issuer.subject && signature::issued_by(top, issuer)?,
            "The certificate signature or issuer is incorrect.",
        )?;
        seen.push(issuer.subject);
        top = issuer;
    }
    ensure(!seen.contains(&top.issuer), "Cycle in certificate chain.")?;

    // Parse every configured root, even after a match. A malformed local
    // trust store must not silently become a smaller, different trust store.
    let mut matched = false;
    let mut trusted = None;
    for pin in roots {
        ensure(!pin.name.is_empty(), "Missing root name.")?;
        let root = certificate(&pin.der)?;
        if top.issuer != root.subject || trusted.is_some() {
            continue;
        }
        matched = true;
        match signature::issued_by(top, &root) {
            Ok(true) => {
                check_ca(&root, intermediates.len())?;
                trusted = Some(pin.name.as_str());
            }
            Err(Failure::Unsupported(algorithm)) => return Err(Failure::Unsupported(algorithm)),
            // Several pins can share a name but use different keys or curves.
            Ok(false) | Err(Failure::Invalid(_)) => {}
        }
    }
    if matched {
        ensure(
            trusted.is_some(),
            "Invalid certificate signature for a pinned issuer.",
        )?;
    } else {
        signature::check_unknown_issuer(top)?;
    }
    Ok(trusted)
}

fn authenticator<'a>(
    data: &'a [u8],
    point: &[u8],
    leaf: &Certificate<'_>,
    options: &AttestationOptions<'_>,
) -> Check<(String, &'a [u8])> {
    ensure(data.len() >= 55, "Truncated authenticator data.")?;
    ensure(
        data[..32] == sha256(options.application.as_bytes()),
        "The application digest is incorrect.",
    )?;
    let flags = data[32];
    const AT: u8 = 0x40;
    const ED: u8 = 0x80;
    ensure(
        flags & (AT | PRESENT) == (AT | PRESENT),
        "Expected user presence and attested credential data.",
    )?;
    let id = &data[37..53];
    let hex = to_hex(id);
    let aaguid = format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    );
    ensure(
        !BLOCKED_AAGUIDS.contains(&aaguid.as_str()),
        "Blocked software authenticator or zero AAGUID.",
    )?;
    ensure(
        leaf.extensions.aaguid.is_none_or(|cert_id| cert_id == id),
        "The certificate AAGUID differs.",
    )?;
    if options.strict_root_policy
        && leaf
            .extensions
            .firmware
            .is_some_and(|version| version < [5, 7, 0])
    {
        return Err("The certificate reports Yubico firmware older than 5.7.".into());
    }
    let size = usize::from(u16::from_be_bytes([data[53], data[54]]));
    ensure(
        size != 0 && size < data.len() - 55,
        "Invalid credential ID size.",
    )?;
    let (credential_id, cose_and_ext) = data[55..].split_at(size);
    let trailing = cbor::match_cose_prefix(cose_and_ext, point)?;
    if flags & ED != 0 {
        cbor::check_extensions(trailing)?;
    } else {
        ensure(trailing.is_empty(), "Unexpected trailing bytes after COSE key.")?;
    }
    Ok((aaguid, credential_id))
}

fn check(item: &JsonValue, options: &AttestationOptions<'_>) -> Check<AttestationResult> {
    let fields = item.as_object().ok_or("Expected an attestation object.")?;
    let allowed = ["key", "format", "blobBase64", "intermediatesBase64"];
    ensure(
        fields.len() <= allowed.len()
            && fields.iter().enumerate().all(|(i, (name, _))| {
                allowed.contains(&name.as_str())
                    && !fields[..i].iter().any(|(earlier, _)| earlier == name)
            }),
        "Unknown or duplicate attestation field.",
    )?;
    let text = |name| {
        item.get(name)
            .and_then(JsonValue::as_str)
            .ok_or("Expected an attestation string.")
    };
    ensure(text("format")? == FORMAT, "Unexpected attestation format.")?;
    let point = device_key(text("key")?, options.application)?;
    let blob = decode(text("blobBase64")?, MAX_BLOB_BYTES)?;
    let intermediates = intermediates(item)?;
    let mut reader = Reader(&blob);
    ensure(
        reader.string()? == FORMAT.as_bytes(),
        "Invalid attestation magic.",
    )?;
    let leaf = certificate(reader.string()?)?;
    let signature = reader.string()?;
    let wrapped_data = reader.string()?;
    ensure(
        !signature.is_empty() && reader.0 == [0; 8],
        "Missing signature, nonzero reserved fields, or trailing SSH data.",
    )?;
    let root = verify_chain(&leaf, &intermediates, options.roots)?;

    let raw = cbor::byte_string(wrapped_data)?;
    let (aaguid, credential_id) = authenticator(raw, &point, &leaf, options)?;
    let challenge = attestation_challenge(options.previous_entry_id)?;
    let client_data_hash = match options.client_data_hash_mode {
        ClientDataHashMode::Raw => challenge,
        ClientDataHashMode::Sha256 => sha256(&challenge),
    };
    let format = signature::enrollment(
        leaf.key,
        signature,
        raw,
        &client_data_hash,
        credential_id,
        &point,
    )?;
    Ok(match root {
        Some(name) => AttestationResult::Valid {
            aaguid,
            format,
            root_name: name.to_owned(),
        },
        None => AttestationResult::UnrecognizedRoot { aaguid },
    })
}

/// Verify an attestation item with the caller's explicit challenge, root and
/// application policies. No issuer is trusted implicitly.
pub fn verify_sk_attestation(
    item: &JsonValue,
    options: &AttestationOptions<'_>,
) -> AttestationResult {
    match check(item, options) {
        Ok(result) => result,
        Err(Failure::Invalid(reason)) => AttestationResult::Invalid { reason },
        Err(Failure::Unsupported(algorithm)) => AttestationResult::Unsupported { algorithm },
    }
}
