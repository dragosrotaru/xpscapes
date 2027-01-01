//! Signed Prompt Records (`xpscapes-prompt@1`), Prompt ID Derivation, and Strict
//! Verify-Before-Parse Statement Validation.
//!
//! 100% pure Rust `std` with zero external dependencies, matching
//! `packages/protocol/src/modules/ecosystem/_domain/prompt.ts` BIT-FOR-BIT:
//! - `PROMPT_NAMESPACE = "xpscapes-prompt@1"`
//! - `MAX_PROMPT_RECORD_BYTES = 32 KiB`, `MAX_PROMPT_TEXT_LEN = 4000`, `MAX_PROMPT_TAGS = 12`
//! - `PromptVisibility`: `Private | Circle | Venue` (`"private"`, `"circle"`, `"venue"`)
//! - `PromptAttachment`: canonical `map@1` `{ release, manifest, project, branch, title?, slug? }`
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
use crate::pkg::{
    is_safe_multiline_text, is_safe_single_line_text, is_valid_slug, is_valid_tag,
    parse_package_ref,
};
use crate::release_policy::{signer_at, SignerCheck};
use crate::sha256::{
    domain_sha256, is_prefixed_hex64, is_valid_keylog_id, is_valid_sha256_id, is_valid_stmt_id,
    statement_id,
};
use crate::sshsig::{
    key_line, read_public_key, verify_signature, PublicKey, SshSigPolicy, SshSigResult,
    XPSCAPES_APPLICATION,
};
use crate::suites::{meets_human_custody, suite_info, Suite};
use crate::tree::is_nfc;
use crate::venue::parse_iso_ms;

pub const PROMPT_NAMESPACE: &str = "xpscapes-prompt@1";
pub const MAX_PROMPT_RECORD_BYTES: usize = 32 * 1024;
pub const MAX_PROMPT_TEXT_LEN: usize = 4000;
pub const MAX_PROMPT_TITLE_LEN: usize = 120;
pub const MAX_PROMPT_TAGS: usize = 12;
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

/// Exact canonical map matching TS `PromptAttachment` in `prompt.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptAttachment {
    pub release: String,
    pub manifest: String,
    pub project: String,
    pub branch: String,
    pub title: Option<String>,
    pub slug: Option<String>,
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
    pub attachment: Option<PromptAttachment>,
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

fn check_single_line(s: &str, field: &str, max_len: usize) -> Result<String, PromptError> {
    if s.trim().is_empty()
        || s.encode_utf16().count() > max_len
        || !is_safe_single_line_text(s)
    {
        return Err(PromptError::BadRequest(format!(
            "{field} must be 1..{max_len} safe characters."
        )));
    }
    if s != s.trim() {
        return Err(PromptError::BadRequest(format!(
            "{field} must not have leading or trailing whitespace."
        )));
    }
    Ok(s.to_owned())
}

fn encode_attachment_csexp(att: &PromptAttachment) -> Result<CanonicalValue, PromptError> {
    if !is_valid_stmt_id(&att.release) {
        return Err(PromptError::BadRequest(
            "prompt attachment.release must be stmt1:<64 hex>.".into(),
        ));
    }
    if !is_valid_sha256_id(&att.manifest) {
        return Err(PromptError::BadRequest(
            "prompt attachment.manifest must be sha256:<64 hex>.".into(),
        ));
    }
    let project = check_single_line(&att.project, "prompt attachment.project", 256)?;
    let branch = check_single_line(&att.branch, "prompt attachment.branch", 256)?;
    let mut m = BTreeMap::new();
    m.insert("branch".to_owned(), CanonicalValue::Str(branch));
    m.insert(
        "manifest".to_owned(),
        CanonicalValue::Str(att.manifest.clone()),
    );
    m.insert("project".to_owned(), CanonicalValue::Str(project));
    m.insert(
        "release".to_owned(),
        CanonicalValue::Str(att.release.clone()),
    );
    if let Some(slug) = &att.slug {
        if !is_valid_slug(slug) {
            return Err(PromptError::BadRequest(
                "prompt attachment.slug must be a valid package slug.".into(),
            ));
        }
        m.insert("slug".to_owned(), CanonicalValue::Str(slug.clone()));
    }
    if let Some(title) = &att.title {
        m.insert(
            "title".to_owned(),
            CanonicalValue::Str(check_single_line(title, "prompt attachment.title", 120)?),
        );
    }
    c_record("map@1", m).map_err(|e| PromptError::BadRequest(e.to_string()))
}

fn decode_attachment_csexp(val: &CanonicalValue) -> Result<PromptAttachment, PromptError> {
    let rec = read_canonical_record(val, Some("map@1"))
        .map_err(|_| PromptError::BadRequest("prompt attachment must be a canonical map.".into()))?;
    const REQUIRED: [&str; 4] = ["release", "manifest", "project", "branch"];
    const ALLOWED: [&str; 6] = ["release", "manifest", "project", "branch", "title", "slug"];
    for k in rec.fields.keys() {
        if !ALLOWED.contains(k) {
            return Err(PromptError::BadRequest(format!(
                "Unexpected field in prompt attachment: {k}"
            )));
        }
    }
    for r in REQUIRED {
        if !rec.fields.contains_key(r) {
            return Err(PromptError::BadRequest(format!(
                "Missing field in prompt attachment: {r}"
            )));
        }
    }
    let release = require_str(
        rec.fields["release"],
        "prompt attachment.release must be stmt1:<64 hex>.",
    )?;
    if !is_valid_stmt_id(release) {
        return Err(PromptError::BadRequest(
            "prompt attachment.release must be stmt1:<64 hex>.".into(),
        ));
    }
    let manifest = require_str(
        rec.fields["manifest"],
        "prompt attachment.manifest must be sha256:<64 hex>.",
    )?;
    if !is_valid_sha256_id(manifest) {
        return Err(PromptError::BadRequest(
            "prompt attachment.manifest must be sha256:<64 hex>.".into(),
        ));
    }
    let project = check_single_line(
        require_str(rec.fields["project"], "Invalid prompt attachment.project.")?,
        "prompt attachment.project",
        256,
    )?;
    let branch = check_single_line(
        require_str(rec.fields["branch"], "Invalid prompt attachment.branch.")?,
        "prompt attachment.branch",
        256,
    )?;
    let title = match rec.fields.get("title") {
        Some(v) => Some(check_single_line(
            require_str(v, "Invalid prompt attachment.title.")?,
            "prompt attachment.title",
            120,
        )?),
        None => None,
    };
    let slug = match rec.fields.get("slug") {
        Some(v) => {
            let s = require_str(v, "Invalid prompt attachment.slug.")?;
            if !is_valid_slug(s) {
                return Err(PromptError::BadRequest(
                    "prompt attachment.slug must be a valid package slug.".into(),
                ));
            }
            Some(s.to_owned())
        }
        None => None,
    };
    Ok(PromptAttachment {
        release: release.to_owned(),
        manifest: manifest.to_owned(),
        project,
        branch,
        title,
        slug,
    })
}

/// Encodes a `PromptRecord` into canonical `csexp1` (`map@1`) bytes matching TS `encodePromptBody` BIT-FOR-BIT.
pub fn encode_prompt_body(record: &PromptRecord) -> Result<Vec<u8>, PromptError> {
    if record.v != 1 || record.kind != "prompt" {
        return Err(PromptError::BadRequest(
            "Expected v:1 and kind:\"prompt\".".into(),
        ));
    }
    if !is_valid_keylog_id(&record.author) {
        return Err(PromptError::BadRequest(
            "prompt author must be keylog1:<64 hex>.".into(),
        ));
    }
    if record.text.trim().is_empty()
        || record.text.encode_utf16().count() > MAX_PROMPT_TEXT_LEN
        || !is_safe_multiline_text(&record.text)
    {
        return Err(PromptError::BadRequest(format!(
            "prompt.text must be 1..{MAX_PROMPT_TEXT_LEN} safe characters."
        )));
    }
    let _ = parse_iso_ms(&record.issued, "prompt.issued")
        .map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;

    let mut fields = BTreeMap::new();
    if let Some(att) = &record.attachment {
        fields.insert("attachment".to_owned(), encode_attachment_csexp(att)?);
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
        if pkgs.len() > MAX_PROMPT_PACKAGES {
            return Err(PromptError::BadRequest(format!(
                "prompt.packages exceeds {MAX_PROMPT_PACKAGES}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut list = Vec::with_capacity(pkgs.len());
        for p in pkgs {
            parse_package_ref(p).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(p.as_str()) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate reference in prompt.packages: {p}"
                )));
            }
            list.push(CanonicalValue::Str(p.clone()));
        }
        fields.insert("packages".to_owned(), CanonicalValue::List(list));
    }
    if let Some(skills) = &record.skills {
        if skills.len() > MAX_PROMPT_SKILLS {
            return Err(PromptError::BadRequest(format!(
                "prompt.skills exceeds {MAX_PROMPT_SKILLS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut list = Vec::with_capacity(skills.len());
        for s in skills {
            parse_package_ref(s).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(s.as_str()) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate reference in prompt.skills: {s}"
                )));
            }
            list.push(CanonicalValue::Str(s.clone()));
        }
        fields.insert("skills".to_owned(), CanonicalValue::List(list));
    }
    if let Some(tags) = &record.tags {
        if tags.len() > MAX_PROMPT_TAGS {
            return Err(PromptError::BadRequest(format!(
                "prompt.tags must be an array of at most {MAX_PROMPT_TAGS} tags."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut list = Vec::with_capacity(tags.len());
        for t in tags {
            if !is_valid_tag(t) {
                return Err(PromptError::BadRequest(format!(
                    "Each prompt tag must match /^[a-z0-9][a-z0-9-]{{0,31}}$/: {t}"
                )));
            }
            if !seen.insert(t.as_str()) {
                return Err(PromptError::BadRequest(format!("Duplicate prompt tag: {t}")));
            }
            list.push(CanonicalValue::Str(t.clone()));
        }
        fields.insert("tags".to_owned(), CanonicalValue::List(list));
    }
    fields.insert("text".to_owned(), CanonicalValue::Str(record.text.clone()));
    if let Some(title) = &record.title {
        fields.insert(
            "title".to_owned(),
            CanonicalValue::Str(check_single_line(
                title,
                "prompt.title",
                MAX_PROMPT_TITLE_LEN,
            )?),
        );
    }
    fields.insert("v".to_owned(), CanonicalValue::Int(record.v));
    fields.insert(
        "visibility".to_owned(),
        CanonicalValue::Str(record.visibility.as_str().to_owned()),
    );

    let root = c_record("map@1", fields).map_err(|e| PromptError::BadRequest(e.to_string()))?;
    let bytes = encode_canonical(&root).map_err(|e| PromptError::BadRequest(e.to_string()))?;
    if bytes.len() > MAX_PROMPT_RECORD_BYTES {
        return Err(PromptError::TooLarge("Prompt record exceeds 32 KiB.".into()));
    }
    Ok(bytes)
}

/// Parses and validates canonical `csexp1` bytes of an `xpscapes-prompt@1` record body,
/// matching TS `readPromptBody` BIT-FOR-BIT.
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
                "Missing field in prompt record: {req}"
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

    let title = match rec.fields.get("title") {
        Some(tv) => Some(check_single_line(
            require_str(tv, "prompt.title must be a string.")?,
            "prompt.title",
            MAX_PROMPT_TITLE_LEN,
        )?),
        None => None,
    };

    let text = require_str(rec.fields["text"], "prompt.text must be a string.")?;
    if !is_safe_multiline_text(text)
        || text.trim().is_empty()
        || text.encode_utf16().count() > MAX_PROMPT_TEXT_LEN
    {
        return Err(PromptError::BadRequest(format!(
            "prompt.text must be 1..{MAX_PROMPT_TEXT_LEN} safe characters."
        )));
    }

    let tags = if let Some(tv) = rec.fields.get("tags") {
        let CanonicalValue::List(list) = tv else {
            return Err(PromptError::BadRequest("prompt.tags must be a list.".into()));
        };
        if list.len() > MAX_PROMPT_TAGS {
            return Err(PromptError::BadRequest(format!(
                "prompt.tags must be an array of at most {MAX_PROMPT_TAGS} tags."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt tag must be a string.")?;
            if !is_valid_tag(s) {
                return Err(PromptError::BadRequest(format!(
                    "Each prompt tag must match /^[a-z0-9][a-z0-9-]{{0,31}}$/: {s}"
                )));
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
                "prompt.skills must be a list.".into(),
            ));
        };
        if list.len() > MAX_PROMPT_SKILLS {
            return Err(PromptError::BadRequest(format!(
                "prompt.skills exceeds maximum of {MAX_PROMPT_SKILLS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt skill ref must be a string.")?;
            parse_package_ref(s).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(s) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate reference in prompt.skills: {s}"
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
                "prompt.packages must be a list.".into(),
            ));
        };
        if list.len() > MAX_PROMPT_PACKAGES {
            return Err(PromptError::BadRequest(format!(
                "prompt.packages exceeds maximum of {MAX_PROMPT_PACKAGES}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = require_str(item, "Every prompt package ref must be a string.")?;
            parse_package_ref(s).map_err(|e| PromptError::BadRequest(e.message().to_owned()))?;
            if !seen.insert(s) {
                return Err(PromptError::BadRequest(format!(
                    "Duplicate reference in prompt.packages: {s}"
                )));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let attachment = match rec.fields.get("attachment") {
        Some(av) => Some(decode_attachment_csexp(av)?),
        None => None,
    };

    let vis_str = require_str(rec.fields["visibility"], "Invalid prompt visibility.")?;
    let visibility = PromptVisibility::parse(vis_str).ok_or_else(|| {
        PromptError::BadRequest(format!(
            "prompt.visibility must be \"private\", \"circle\", or \"venue\" (got {vis_str})."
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
    fn prompt_roundtrip_attachment_tab_rejection_and_passkey_rejection() {
        use crate::keylog::VerifiedKeylogEntry;
        use crate::keylog_form::KeylogEntry;
        use crate::sshsig::WEBAUTHN_SK_P256;

        let rec = PromptRecord {
            v: 1,
            kind: "prompt".into(),
            author: sample_author(),
            title: Some("Warm Dawn Palette".into()),
            text: "Build a gentle 2-scene Pal Scape\nwith slow LFO light swells.".into(),
            tags: Some(vec!["ambient".into(), "lighting".into()]),
            skills: Some(vec!["@studio/pal-author".into()]),
            packages: Some(vec![format!("pkg1:{}", "b".repeat(64))]),
            attachment: Some(PromptAttachment {
                release: format!("stmt1:{}", "c".repeat(64)),
                manifest: format!("sha256:{}", "d".repeat(64)),
                project: "first-light".into(),
                branch: "main".into(),
                title: Some("First Light".into()),
                slug: Some("first-light".into()),
            }),
            visibility: PromptVisibility::Venue,
            issued: "2026-06-01T00:00:00Z".into(),
        };
        let bytes = encode_prompt_body(&rec).unwrap();
        let pid = derive_prompt_id(&bytes);
        assert!(is_prompt_id(&pid));
        assert_eq!(read_prompt_body(&bytes).unwrap(), rec);

        // Tabs `\t` MUST be rejected in prompt.text (only `\n` allowed)!
        let mut with_tab = rec.clone();
        with_tab.text = "Hello\tworld".into();
        assert!(encode_prompt_body(&with_tab).is_err());

        // > 12 tags MUST be rejected!
        let mut too_many_tags = rec.clone();
        too_many_tags.tags = Some((0..13).map(|i| format!("tag-{i}")).collect());
        assert!(encode_prompt_body(&too_many_tags).is_err());

        // Leading/trailing whitespace in title MUST be rejected!
        let mut padded_title = rec.clone();
        padded_title.title = Some(" Padded ".into());
        assert!(encode_prompt_body(&padded_title).is_err());

        // Passkey rejected under require_hardware = true AND under mixed-log meets_human_custody!
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let passkey_line = "webauthn-sk-ecdsa-sha2-nistp256@openssh.com AAAAK3dlYmF1dGhuLXNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20AAAAIbmlzdHAyNTYAAABBBMN7+8UWMwhWcBl6P489tu0oqK4OIo4AkLdqDTbFzz884bw6zfNzTYZVr2aaLJ5//8Fnyw+hDWK6HA/OORVZu4MAAAAJbG9jYWxob3N0".to_owned();
        let hw_line = "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAILASgAxPPax8/ZUcmlai2vQ7dvWk0X6eMQNXTT3K1asMAAAADHNzaDp4cHNjYXBlcw==".to_owned();
        let mut log = LogState {
            person: rec.author.clone(),
            head: rec.author.clone(),
            entries: vec![VerifiedKeylogEntry {
                id: rec.author.clone(),
                entry: KeylogEntry {
                    v: 2,
                    kind: "inception".into(),
                    seq: 0,
                    previous: None,
                    devices: vec![passkey_line.clone()],
                    next: vec![],
                    suites: vec![],
                    reveals: None,
                    retain: vec![],
                    next_threshold: None,
                    next_required_suites: None,
                    guardians: None,
                    guardian_signers: None,
                    attestations: None,
                    anchors: None,
                },
            }],
            ever_had_guardians: false,
            attested_devices: BTreeSet::new(),
            unrecognized_attestations: BTreeSet::new(),
        };
        let stmt = SignedPromptStatement {
            record_bytes_base64: encode_base64(&bytes),
            signer: PromptSigner {
                key: passkey_line.clone(),
                keylog: rec.author.clone(),
                signature: "dummy".into(),
            },
        };
        let pre = PreVerifiedPrompt {
            record_bytes: bytes,
            normalized_key: passkey_line,
            pub_key: PublicKey {
                key_type: WEBAUTHN_SK_P256.into(),
                blob: vec![],
            },
        };
        let err = validate_verified_prompt_bytes(&stmt, &pre, now_ms, true, |_| Some(log.clone()))
            .unwrap_err();
        assert_eq!(err.http_status(), 403);
        assert!(err.message().contains("hardware-backed"));

        log.entries[0].entry.devices.push(hw_line);
        let err2 =
            validate_verified_prompt_bytes(&stmt, &pre, now_ms, false, |_| Some(log)).unwrap_err();
        assert_eq!(err2.http_status(), 403);
        assert!(err2.message().contains("human custody"));
    }
}
