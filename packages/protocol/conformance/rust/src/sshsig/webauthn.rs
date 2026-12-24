//! Verify a browser assertion over the SSHSIG preamble. The authenticator
//! signs the exact client data bytes, so parsing must never rewrite them.

use super::{
    encode_base64_no_pad, p256, read_pair, sha256, KeyParts, SshReader, SshSigResult, PRESENT,
    SIGNATURE_FORM, VERIFIED, WEBAUTHN_SK_P256,
};
use crate::codec::{parse_json, JsonValue};
use std::collections::BTreeSet;

const ATTESTED: u8 = 0x40;
const EXTENSIONS: u8 = 0x80;
const BAD_JSON: &str = "The WebAuthn clientDataJSON is not valid JSON.";
const DUPLICATE: &str = "The WebAuthn clientDataJSON contains duplicate keys.";

pub(super) struct Assertion<'a> {
    signature: [u8; 64],
    flags: u8,
    counter: u32,
    origin: &'a [u8],
    client_data: &'a [u8],
    extensions: &'a [u8],
}

pub(super) fn read<'a>(reader: &mut SshReader<'a>) -> Result<Assertion<'a>, String> {
    let assertion = Assertion {
        signature: read_pair(reader.string()?)?,
        flags: reader.byte()?,
        counter: reader.u32()?,
        origin: reader.string()?,
        client_data: reader.string()?,
        extensions: reader.string()?,
    };
    if !(1..=256).contains(&assertion.origin.len())
        || !(1..=1024).contains(&assertion.client_data.len())
        || assertion.extensions.len() > 256
    {
        return Err(SIGNATURE_FORM.into());
    }
    Ok(assertion)
}

pub(super) fn valid_rp_id(id: &str) -> bool {
    (1..=253).contains(&id.len())
        && id.bytes().any(|b| !b.is_ascii_digit() && b != b'.')
        && id.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

// The RP ID was checked as a lowercase ASCII DNS name when reading the key.
// Match that exact host. Only a canonical non-default decimal port may follow.
fn matches_origin(origin: &str, rp_id: &str) -> bool {
    let (authority, default) = if let Some(host) = origin.strip_prefix("https://") {
        (host, 443)
    } else if let Some(host) = origin
        .strip_prefix("http://")
        .filter(|_| rp_id == "localhost")
    {
        (host, 80)
    } else {
        return false;
    };
    // Browsers parse a numeric final label as an IPv4 address, not a DNS name.
    let last = rp_id.rsplit('.').next().unwrap_or_default();
    if last.bytes().all(|b| b.is_ascii_digit())
        || last
            .strip_prefix("0x")
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return false;
    }
    match authority.split_once(':') {
        None => authority == rp_id,
        Some((host, port)) => {
            host == rp_id
                && port
                    .parse::<u16>()
                    .is_ok_and(|n| n != 0 && n != default && n.to_string() == port)
        }
    }
}

// Bound nesting before the general JSON parser recurses. Its object entries
// keep all decoded member names, including repeated and escaped spellings.
fn check_depth(json: &str) -> Result<(), &'static str> {
    let mut depth = 0usize;
    let mut quoted = false;
    let mut bytes = json.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b'"' => quoted = !quoted,
            b'\\' if quoted => {
                if bytes.next() == Some(b'u') {
                    for _ in 0..4 {
                        if !bytes.next().is_some_and(|b| b.is_ascii_hexdigit()) {
                            return Err(BAD_JSON);
                        }
                    }
                }
            }
            b'{' | b'[' if !quoted => {
                depth += 1;
                if depth > 8 {
                    return Err(BAD_JSON);
                }
            }
            b'}' | b']' if !quoted => depth = depth.checked_sub(1).ok_or(BAD_JSON)?,
            _ => {}
        }
    }
    Ok(())
}

fn unique_names(value: &JsonValue) -> Result<(), &'static str> {
    match value {
        JsonValue::Object(entries) => {
            let mut seen = BTreeSet::new();
            for (name, child) in entries {
                if !seen.insert(name) {
                    return Err(DUPLICATE);
                }
                unique_names(child)?;
            }
        }
        JsonValue::Array(values) => {
            for child in values {
                unique_names(child)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn check_client_data(bytes: &[u8], origin: &str, preamble: &[u8]) -> Result<(), &'static str> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "The WebAuthn clientDataJSON is not valid UTF-8.")?;
    check_depth(text)?;
    let value = parse_json(text).map_err(|_| BAD_JSON)?;
    unique_names(&value)?;
    if value.as_object().is_none() {
        return Err("The WebAuthn clientDataJSON is not a JSON object.");
    }
    if value.get("type").and_then(JsonValue::as_str) != Some("webauthn.get") {
        return Err("The WebAuthn clientDataJSON type must be webauthn.get.");
    }
    if value.get("origin").and_then(JsonValue::as_str) != Some(origin) {
        return Err("The WebAuthn clientDataJSON origin does not match the signature origin.");
    }
    if value
        .get("crossOrigin")
        .is_some_and(|flag| flag.as_bool() != Some(false))
    {
        return Err("The WebAuthn signature must not be cross-origin.");
    }
    let challenge = encode_base64_no_pad(preamble)
        .replace('+', "-")
        .replace('/', "_");
    if value.get("challenge").and_then(JsonValue::as_str) != Some(challenge.as_str()) {
        return Err("The WebAuthn challenge does not match the signed data.");
    }
    let prefix =
        format!(r#"{{"type":"webauthn.get","challenge":"{challenge}","origin":"{origin}""#);
    if !text
        .strip_prefix(&prefix)
        .is_some_and(|tail| tail.starts_with([',', '}']))
    {
        return Err("The WebAuthn clientDataJSON does not start with the canonical prefix.");
    }
    Ok(())
}

impl Assertion<'_> {
    pub(super) fn verify(
        self,
        parts: &KeyParts<'_>,
        preamble: &[u8],
        allowed_rp_ids: &[&str],
        counter_above: Option<u32>,
    ) -> Result<SshSigResult, String> {
        let rp_id = parts.application.ok_or(SIGNATURE_FORM)?;
        if !allowed_rp_ids.contains(&rp_id) {
            return Err(format!("The WebAuthn RP ID ({rp_id}) is not allowed."));
        }
        if self.flags & PRESENT == 0 {
            return Err("Nobody touched the key.".into());
        }
        if self.flags & VERIFIED == 0 {
            return Err("The key did not check a PIN or a finger.".into());
        }
        if self.flags & ATTESTED != 0 {
            return Err("The WebAuthn signature must not include attested credential data.".into());
        }
        if (self.flags & EXTENSIONS == 0) != self.extensions.is_empty() {
            return Err("The WebAuthn extension flag does not match the extensions field.".into());
        }
        let origin = std::str::from_utf8(self.origin)
            .map_err(|_| "The WebAuthn origin is not valid UTF-8.")?;
        if !matches_origin(origin, rp_id) {
            return Err(format!(
                "The WebAuthn origin ({origin}) does not match the RP ID ({rp_id})."
            ));
        }
        check_client_data(self.client_data, origin, preamble)?;
        let mut signed = Vec::with_capacity(69 + self.extensions.len());
        signed.extend_from_slice(&sha256(rp_id.as_bytes()));
        signed.push(self.flags);
        signed.extend_from_slice(&self.counter.to_be_bytes());
        signed.extend_from_slice(self.extensions);
        signed.extend_from_slice(&sha256(self.client_data));
        let point = parts.key.try_into().map_err(|_| SIGNATURE_FORM)?;
        if !p256::verify_sha256(point, &signed, &self.signature) {
            return Err("The signature does not match the message.".into());
        }
        if counter_above.is_some_and(|n| self.counter <= n) {
            return Err(
                "The counter of the key did not go up. The signature can be a copy.".into(),
            );
        }
        Ok(SshSigResult::Valid {
            key_type: WEBAUTHN_SK_P256.to_owned(),
            flags: Some(self.flags),
            counter: Some(self.counter),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_canonical_port_can_follow_the_exact_host() {
        assert!(matches_origin("http://localhost:43123", "localhost"));
        assert!(matches_origin("https://example.com:65535", "example.com"));
        for port in ["0", "01", "+81", "443", "65536", "123/path"] {
            assert!(!matches_origin(
                &format!("https://example.com:{port}"),
                "example.com"
            ));
        }
        assert!(!matches_origin("https://site.123", "site.123"));
    }

    #[test]
    fn embedded_strings_do_not_count_as_structure() {
        assert_eq!(check_depth(r#"[[[[[[[["[\"[["]]]]]]]]"#), Ok(()));
        assert_eq!(check_depth("[[[[[[[[[]]]]]]]]]"), Err(BAD_JSON));
    }
}
