//! Signed Prompt Records (`xpscapes-prompt@1`), Prompt ID Derivation, and Strict
//! Verify-Before-Parse Statement Validation.
//!
//! 100% pure Rust `std` with zero external dependencies, matching `@xpscapes/protocol` bit-for-bit:
//! - `PROMPT_NAMESPACE = "xpscapes-prompt@1"`
//! - `MAX_PROMPT_RECORD_BYTES = 32 * 1024`, `MAX_PROMPT_TEXT_LEN = 4000`
//! - `PromptVisibility`: `Private | Circle | Venue` (`"private"`, `"circle"`, `"venue"`)
//! - `derive_prompt_id`: `"prompt1:" + hex(SHA-256("xpscapes:prompt1\0" || bytes))`
//! - Strict verify-before-parse SSHSIG (`present: true`, `verified: true`, `meets_human_custody`,
//!   and `Suite::is_hardware` when `require_hardware == true`).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::codec::{decode_base64, encode_base64};
use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use crate::keylog::LogState;
use crate::pkg::{is_safe_multiline_text, is_safe_text, is_valid_slug, parse_package_ref};
use crate::release_policy::{signer_at, SignerCheck};
use crate::sha256::{
    domain_sha256, is_prefixed_hex64, is_valid_keylog_id, is_valid_sha256_id, is_valid_tree_id,
    statement_id,
};
use crate::sshsig::{
    key_line, read_public_key, verify_signature, PublicKey, SshSigPolicy, SshSigResult,
    XPSCAPES_APPLICATION,
};
use crate::suites::{meets_human_custody, suite_info, Suite};
use crate::tree::is_nfc;
use crate::vault_envelope::{is_cipher_id, is_envelope_id};
use crate::venue::parse_iso_ms;

pub const PROMPT_NAMESPACE: &str = "xpscapes-prompt@1";
pub const MAX_PROMPT_RECORD_BYTES: usize = 32 * 1024;
pub const MAX_PROMPT_TEXT_LEN: usize = 4000;
pub const MAX_PROMPT_TITLE_LEN: usize = 120;
pub const MAX_PROMPT_TAGS: usize = 16;
pub const MAX_PROMPT_SKILLS: usize = 16;
pub const MAX_PROMPT_PACKAGES: usize = 16;
pub const MAX_PROMPT_CLOCK_SKEW_MS: i64 = 15 * 60 * 1000;
pub const MAX_PROMPT_SIGNATURE_CHARS: usize = 32_768;
pub const MAX_PROMPT_KEY_CHARS: usize = 16_384;
pub const MAX_PROMPT_STATEMENT_JSON_BYTES: usize = 96 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PromptVisibility {
    Private,
    Circle,
    Venue,
}

impl PromptVisibility {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Circle => "circle",
            Self::Venue => "venue",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "private" => Some(Self::Private),
            "circle" => Some(Self::Circle),
            "venue" => Some(Self::Venue),
            _ => None,
        }
    }
}

impl fmt::Display for PromptVisibility {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptRecord {
    pub v: i64,
    pub kind: String,
    pub author: String,
    pub title: Option<String>,
    pub text: String,
    pub tags: Option<Vec<String>>,
    pub skills: Option<Vec<String>>,
    pub packages: Option<Vec<String>>,
    pub attachment: Option<String>,
    pub visibility: PromptVisibility,
    pub issued: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptSigner {
    pub key: String,
    pub keylog: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedPromptStatement {
    pub record_bytes_base64: String,
    pub signer: PromptSigner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPromptStatement {
    pub id: String,
    pub prompt_id: String,
    pub record: PromptRecord,
    pub statement: SignedPromptStatement,
}

#[derive(Debug, Clone)]
pub struct PreVerifiedPrompt {
    pub record_bytes: Vec<u8>,
    pub normalized_key: String,
    pub pub_key: PublicKey,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PromptError {
    TooLarge(String),
    BadRequest(String),
    Forbidden(String),
}

impl PromptError {
    pub fn http_status(&self) -> u16 {
        match self {
            Self::TooLarge(_) => 413,
            Self::BadRequest(_) => 400,
            Self::Forbidden(_) => 403,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::TooLarge(m) | Self::BadRequest(m) | Self::Forbidden(m) => m,
        }
    }
}

impl fmt::Display for PromptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for PromptError {}

/// Checks `^prompt1:[0-9a-f]{64}$`.
pub fn is_prompt_id(id: &str) -> bool {
    is_prefixed_hex64(id, "prompt1:")
}

/// Derives immutable prompt content ID: `"prompt1:" + hex(SHA-256("xpscapes:prompt1\0" || bytes))`.
pub fn derive_prompt_id(bytes: &[u8]) -> String {
    format!("prompt1:{}", domain_sha256("xpscapes:prompt1", bytes))
}

fn is_valid_attachment_id(id: &str) -> bool {
    is_valid_sha256_id(id) || is_cipher_id(id) || is_envelope_id(id) || is_valid_tree_id(id)
}

fn require_str<'a>(val: &'a CanonicalValue, msg: &str) -> Result<&'a str, PromptError> {
    match val {
        CanonicalValue::Str(s) => {
            if !is_nfc(s) {
                return Err(PromptError::BadRequest(
                    "Prompt record text must be in NFC form.".into(),
                ));
            }
            Ok(s.as_str())
        }
        _ => Err(PromptError::BadRequest(msg.into())),
    }
}

fn require_i64(val: &CanonicalValue, msg: &str) -> Result<i64, PromptError> {
    match val {
        CanonicalValue::Int(n) => Ok(*n),
        _ => Err(PromptError::BadRequest(msg.into())),
    }
}

/// Encodes a `PromptRecord` into canonical `csexp1` (`map@1`) bytes.
pub fn encode_prompt_body(record: &PromptRecord) -> Result<Vec<u8>, PromptError> {
    let mut fields = BTreeMap::new();
    if let Some(att) = &record.attachment {
        fields.insert("attachment".to_owned(), CanonicalValue::Str(att.clone()));
    }
    fields.insert(
        "author".to_owned(),
        CanonicalValue::Str(record.author.clone()),
    );
    fields.insert(
        "issued".to_owned(),
        CanonicalValue::Str(record.issued.clone()),
    );
    fields.insert("kind".to_owned(), CanonicalValue::Str(record.kind.clone()));
    if let Some(pkgs) = &record.packages {
        fields.insert(
            "packages".to_owned(),
            CanonicalValue::List(pkgs.iter().map(|p| CanonicalValue::Str(p.clone())).collect()),
        );
    }
    if let Some(skills) = &record.skills {
        fields.insert(
            "skills".to_owned(),
            CanonicalValue::List(
                skills
                    .iter()
                    .map(|s| CanonicalValue::Str(s.clone()))
                    .collect(),
            ),
        );
    }
    if let Some(tags) = &record.tags {
        fields.insert(
            "tags".to_owned(),
            CanonicalValue::List(tags.iter().map(|t| CanonicalValue::Str(t.clone())).collect()),
        );
    }
    fields.insert("text".to_owned(), CanonicalValue::Str(record.text.clone()));
    if let Some(title) = &record.title {
        fields.insert("title".to_owned(), CanonicalValue::Str(title.clone()));
    }
    fields.insert("v".to_owned(), CanonicalValue::Int(record.v));
    fields.insert(
        "visibility".to_owned(),
        CanonicalValue::Str(record.visibility.as_str().to_owned()),
    );

    let root = c_record("map@1", fields).map_err(|e| PromptError::BadRequest(e.to_string()))?;
    encode_canonical(&root).map_err(|e| PromptError::BadRequest(e.to_string()))
}

/// Parses and validates canonical `csexp1` bytes of an `xpscapes-prompt@1` record body.
pub fn read_prompt_body(bytes: &[u8]) -> Result<PromptRecord, PromptError> {
    if bytes.len() > MAX_PROMPT_RECORD_BYTES {
        return Err(PromptError::TooLarge("Prompt record exceeds 32 KiB.".into()));
    }
    let root = decode_canonical(bytes).map_err(|e| PromptError::BadRequest(e.to_string()))?;
    let reencoded = encode_canonical(&root).map_err(|e| PromptError::BadRequest(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(PromptError::BadRequest(
            "Prompt record is not in canonical csexp1 form.".into(),
        ));
    }
    let rec = read_canonical_record(&root, Some("map@1"))
        .map_err(|_| PromptError::BadRequest("Prompt record must be a canonical map.".into()))?;

    const REQUIRED: [&str; 6] = ["v", "kind", "author", "text", "visibility", "issued"];
    const ALLOWED: [&str; 11] = [
        "v",
        "kind",
        "author",
        "title",
        "text",
        "tags",
        "skills",
        "packages",
        "attachment",
        "visibility",
        "issued",
    ];
    for key in rec.fields.keys() {
        if !ALLOWED.contains(key) {
            return Err(PromptError::BadRequest(format!(
                "Unexpected field in prompt record: {key}"
            )));
        }
    }
    for req in REQUIRED {
        if !rec.fields.contains_key(req) {
            return Err(PromptError::BadRequest(format!(
                "Missing required field in prompt record: {req}"
            )));
        }
    }

    let v = require_i64(rec.fields["v"], "Expected v:1 and kind:\"prompt\".")?;
    let kind = require_str(rec.fields["kind"], "Expected v:1 and kind:\"prompt\".")?;
    if v != 1 || kind != "prompt" {
        return Err(PromptError::BadRequest(
            "Expected v:1 and kind:\"prompt\".".into(),
        ));
    }

    let author = require_str(rec.fields["author"], "Invalid prompt author ID.")?;
    if !is_valid_keylog_id(author) {
        return Err(PromptError::BadRequest(
            "prompt author must be keylog1:<64 hex>.".into(),
        ));
    }

    let title = if let Some(tv) = rec.fields.get("title") {
        let t = require_str(tv, "prompt title must be a string.")?;
        if !is_safe_text(t) || t.trim().is_empty() || t.encode_utf16().count() > MAX_PROMPT_TITLE_LEN
        {
            return Err(PromptError::BadRequest(format!(
                "prompt title must be safe single-line text of 1..{MAX_PROMPT_TITLE_LEN} characters."
            )));
        }
        Some(t.trim().to_owned())
    } else {
        None
    };

    let text = require_str(rec.fields["text"], "prompt text must be a string.")?;
    if !is_safe_multiline_text(text)
        || text.trim().is_empty()
        || text.encode_utf16().count() > MAX_PROMPT_TEXT_LEN
    {
        return Err(PromptError::BadRequest(format!(
            "prompt text must be safe text of 1..{MAX_PROMPT_TEXT_LEN} characters."
        )));
    }

    let tags = if let Some(tv) = rec.fields.get("tags") {
        let CanonicalValue::List(list) = tv else {
            return Err(PromptError::BadRequest("prompt tags must be a list.".into()));
        };
        if list.len() > MAX_PROMPT_TAGS {
            return Err(PromptError::BadRequest(format!(
                "prompt tags exceeds maximum of {MAX_PROMPT_TAGS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt tag must be a string.")?;
            if !is_valid_slug(s) {
                return Err(PromptError::BadRequest(format!("Invalid prompt tag: {s}")));
            }
            if !seen.insert(s) {
                return Err(PromptError::BadRequest(format!("Duplicate prompt tag: {s}")));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let skills = if let Some(sv) = rec.fields.get("skills") {
        let CanonicalValue::List(list) = sv else {
            return Err(PromptError::BadRequest(
                "prompt skills must be a list.".into(),
            ));
        };
        if list.len() > MAX_PROMPT_SKILLS {
            return Err(PromptError::BadRequest(format!(
                "prompt skills exceeds maximum of {MAX_PROMPT_SKILLS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt skill ref must be a string.")?;
            parse_package_ref(s).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(s) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate prompt skill reference: {s}"
                )));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let packages = if let Some(pv) = rec.fields.get("packages") {
        let CanonicalValue::List(list) = pv else {
            return Err(PromptError::BadRequest(
                "prompt packages must be a list.".into(),
            ));
        };
        if list.len() > MAX_PROMPT_PACKAGES {
            return Err(PromptError::BadRequest(format!(
                "prompt packages exceeds maximum of {MAX_PROMPT_PACKAGES}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt package ref must be a string.")?;
            parse_package_ref(s).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(s) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate prompt package reference: {s}"
                )));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let attachment = if let Some(av) = rec.fields.get("attachment") {
        let a = require_str(av, "prompt attachment must be a content digest ID.")?;
        if !is_valid_attachment_id(a) {
            return Err(PromptError::BadRequest(
                "prompt attachment must be sha256:/cipher1:/env1:/tree1:<64 hex>.".into(),
            ));
        }
        Some(a.to_owned())
    } else {
        None
    };

    let vis_str = require_str(rec.fields["visibility"], "Invalid prompt visibility.")?;
    let visibility = PromptVisibility::parse(vis_str).ok_or_else(|| {
        PromptError::BadRequest(format!(
            "prompt visibility must be private, circle, or venue (got {vis_str})."
        ))
    })?;

    let issued = require_str(rec.fields["issued"], "Invalid prompt issued timestamp.")?;
    let _ = parse_iso_ms(issued, "prompt.issued")
        .map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;

    Ok(PromptRecord {
        v,
        kind: kind.to_owned(),
        author: author.to_owned(),
        title,
        text: text.to_owned(),
        tags,
        skills,
        packages,
        attachment,
        visibility,
        issued: issued.to_owned(),
    })
}

/// Strictly verifies the raw SSHSIG signature BEFORE parsing `csexp1` bytes
/// (`namespace: "xpscapes-prompt@1"`, `present: true`, `verified: true`).
pub fn verify_prompt_signature_only(
    stmt: &SignedPromptStatement,
) -> Result<PreVerifiedPrompt, PromptError> {
    if stmt.signer.signature.len() > MAX_PROMPT_SIGNATURE_CHARS
        || stmt.signer.key.len() > MAX_PROMPT_KEY_CHARS
    {
        return Err(PromptError::TooLarge(
            "Prompt signer data is too large.".into(),
        ));
    }
    let max_b64 = MAX_PROMPT_RECORD_BYTES.div_ceil(3) * 4 + 4;
    if stmt.record_bytes_base64.len() > max_b64 {
        return Err(PromptError::TooLarge("Prompt record exceeds 32 KiB.".into()));
    }
    let record_bytes = decode_base64(&stmt.record_bytes_base64)
        .map_err(|_| PromptError::BadRequest("Invalid base64 in recordBytesBase64.".into()))?;
    if record_bytes.len() > MAX_PROMPT_RECORD_BYTES {
        return Err(PromptError::TooLarge("Prompt record exceeds 32 KiB.".into()));
    }

    let normalized_key = key_line(&stmt.signer.key).map_err(|_| {
        PromptError::BadRequest("Invalid signer public key in prompt statement.".into())
    })?;
    let pub_key = read_public_key(&normalized_key).map_err(|_| {
        PromptError::BadRequest("Invalid signer public key in prompt statement.".into())
    })?;

    let policy = SshSigPolicy {
        namespace: PROMPT_NAMESPACE.to_owned(),
        key: pub_key.blob.clone(),
        application: XPSCAPES_APPLICATION.to_owned(),
        present: true,
        verified: true,
        counter_above: None,
    };
    match verify_signature(&stmt.signer.signature, &record_bytes, &policy) {
        SshSigResult::Valid { .. } => Ok(PreVerifiedPrompt {
            record_bytes,
            normalized_key,
            pub_key,
        }),
        SshSigResult::Invalid(reason) | SshSigResult::Unsupported(reason) => Err(
            PromptError::Forbidden(format!("prompt signature invalid: {reason}")),
        ),
    }
}

/// Validates pre-signature-verified prompt bytes against KeyLog v2, human custody,
/// hardware policy, and clock skew.
pub fn validate_verified_prompt_bytes<F>(
    stmt: &SignedPromptStatement,
    pre: &PreVerifiedPrompt,
    now_ms: i64,
    require_hardware: bool,
    verify_author: F,
) -> Result<VerifiedPromptStatement, PromptError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let record_bytes = pre.record_bytes.as_slice();
    let normalized_key = pre.normalized_key.as_str();
    let pub_key = &pre.pub_key;
    let record = read_prompt_body(record_bytes)?;

    let issued_ms = parse_iso_ms(&record.issued, "prompt.issued")
        .map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
    if issued_ms > now_ms.saturating_add(MAX_PROMPT_CLOCK_SKEW_MS) {
        return Err(PromptError::BadRequest(
            "prompt issued timestamp is in the future.".into(),
        ));
    }

    let author_log = verify_author(&record.author).ok_or_else(|| {
        PromptError::Forbidden("Author identity key log is not registered on this node.".into())
    })?;
    let stmt_id = statement_id(record_bytes);
    let entry_idx = match signer_at(
        &author_log,
        &stmt.signer.keylog,
        normalized_key,
        &stmt_id,
        None,
    ) {
        SignerCheck::Valid(idx) => idx,
        SignerCheck::Invalid(reason) | SignerCheck::CannotVerify(reason) => {
            return Err(PromptError::Forbidden(format!(
                "Author signer device rejected: {reason}"
            )));
        }
    };

    let devices_at_head = &author_log.entries[entry_idx].entry.devices;
    if !meets_human_custody(devices_at_head, normalized_key) {
        return Err(PromptError::Forbidden(
            "Prompt signer does not satisfy human custody policy for this identity.".into(),
        ));
    }

    if require_hardware && !suite_info(&pub_key.key_type).is_some_and(Suite::is_hardware) {
        return Err(PromptError::Forbidden(
            "Prompt statements require a hardware-backed human signing key.".into(),
        ));
    }

    let canonical_b64 = encode_base64(record_bytes);
    let approx_json = canonical_b64.len()
        + normalized_key.len()
        + stmt.signer.keylog.len()
        + stmt.signer.signature.len()
        + 128;
    if approx_json > MAX_PROMPT_STATEMENT_JSON_BYTES {
        return Err(PromptError::TooLarge("Prompt statement is too large.".into()));
    }

    Ok(VerifiedPromptStatement {
        id: stmt_id,
        prompt_id: derive_prompt_id(record_bytes),
        record,
        statement: SignedPromptStatement {
            record_bytes_base64: canonical_b64,
            signer: PromptSigner {
                key: normalized_key.to_owned(),
                keylog: stmt.signer.keylog.clone(),
                signature: stmt.signer.signature.clone(),
            },
        },
    })
}

/// Strict verify-before-parse verification of a signed `xpscapes-prompt@1` statement.
pub fn verify_signed_prompt_statement<F>(
    stmt: &SignedPromptStatement,
    now_ms: i64,
    require_hardware: bool,
    verify_author: F,
) -> Result<VerifiedPromptStatement, PromptError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let pre = verify_prompt_signature_only(stmt)?;
    validate_verified_prompt_bytes(stmt, &pre, now_ms, require_hardware, verify_author)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_author() -> String {
        format!("keylog1:{}", "a".repeat(64))
    }

    #[test]
    fn prompt_roundtrip_id_derivation_and_rejections() {
        let rec = PromptRecord {
            v: 1,
            kind: "prompt".into(),
            author: sample_author(),
            title: Some("Warm Dawn Palette".into()),
            text: "Build a gentle 2-scene Pal Scape\nwith slow LFO light swells.".into(),
            tags: Some(vec!["ambient".into(), "lighting".into()]),
            skills: Some(vec!["@studio/pal-author".into()]),
            packages: Some(vec![format!("pkg1:{}", "b".repeat(64))]),
            attachment: Some(format!("sha256:{}", "c".repeat(64))),
            visibility: PromptVisibility::Venue,
            issued: "2026-06-01T00:00:00Z".into(),
        };
        let bytes = encode_prompt_body(&rec).unwrap();
        let pid = derive_prompt_id(&bytes);
        assert!(is_prompt_id(&pid));
        assert_eq!(read_prompt_body(&bytes).unwrap(), rec);

        // Text > 4000 chars rejected
        let mut too_long = rec.clone();
        too_long.text = "a".repeat(MAX_PROMPT_TEXT_LEN + 1);
        let long_bytes = encode_prompt_body(&too_long).unwrap();
        assert!(read_prompt_body(&long_bytes).is_err());

        // Bidi control char in text rejected
        let mut bidi = rec.clone();
        bidi.text = "Hello \u{202E}world".into();
        let bidi_bytes = encode_prompt_body(&bidi).unwrap();
        assert!(read_prompt_body(&bidi_bytes).is_err());

        // Verify-before-parse rejects tampered bytes with 403
        let bad_stmt = SignedPromptStatement {
            record_bytes_base64: encode_base64(b"NOT_CANONICAL_CSEXP1"),
            signer: PromptSigner {
                key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
                    .into(),
                keylog: sample_author(),
                signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----"
                    .into(),
            },
        };
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let err = verify_signed_prompt_statement(&bad_stmt, now_ms, true, |_| None).unwrap_err();
        assert_eq!(err.http_status(), 403);
    }
}
