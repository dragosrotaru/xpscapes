//! Package Manifests (`xpscapes-pkg@1`), Two-Layer Namespacing, Strict SemVer,
//! Open SPDX License Verification, Generalized References, and Signed Package Records.
//!
//! 100% pure Rust `std` with zero external dependencies, matching
//! `packages/protocol/src/modules/ecosystem/_domain/pkg.ts` BIT-FOR-BIT:
//! - `PKG_FORMAT = "xpscapes-pkg@1"`, `PKG_NAMESPACE = "xpscapes-pkg@1"`
//! - `MAX_PKG_MANIFEST_BYTES = 64 KiB`, `MAX_PKG_RECORD_BYTES = 128 KiB`
//! - `MAX_PKG_REFERENCES = 32`, `MAX_PKG_SOURCES = 32`, `MAX_PKG_TAGS = 16`,
//!   `MAX_PKG_CAPABILITIES = 32`, `MAX_PKG_DEPENDENCIES = 64`, `MAX_PKG_ENTRYPOINTS = 16`
//! - `derive_package_id`: `"pkg1:" + hex(SHA-256("xpscapes:pkg1\0" || genesis_bytes))`
//! - Strict verify-before-parse SSHSIG (`present: true`, `verified: true`, `meets_human_custody`,
//!   and `Suite::is_hardware` when `require_hardware == true`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::net::Ipv6Addr;

use crate::codec::{decode_base64, encode_base64, parse_json, JsonValue};
use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use crate::keylog::LogState;
use crate::release_policy::{signer_at, SignerCheck};
use crate::sha256::{
    domain_sha256, is_prefixed_hex64, is_valid_keylog_id, is_valid_sha256_id, is_valid_stmt_id,
    is_valid_tree_id, statement_id,
};
use crate::sshsig::{
    key_line, read_public_key, verify_signature, PublicKey, SshSigPolicy, SshSigResult,
    XPSCAPES_APPLICATION,
};
use crate::suites::{meets_human_custody, suite_info, Suite};
use crate::tree::is_nfc;
use crate::venue::{is_venue_id, parse_iso_ms};

pub const PKG_FORMAT: &str = "xpscapes-pkg@1";
pub const PKG_NAMESPACE: &str = "xpscapes-pkg@1";
pub const MAX_PKG_MANIFEST_BYTES: usize = 64 * 1024;
pub const MAX_PKG_RECORD_BYTES: usize = 128 * 1024;
pub const MAX_PKG_REFERENCES: usize = 32;
pub const MAX_PKG_SOURCES: usize = 32;
pub const MAX_PKG_TAGS: usize = 16;
pub const MAX_PKG_CAPABILITIES: usize = 32;
pub const MAX_PKG_DEPENDENCIES: usize = 64;
pub const MAX_PKG_ENTRYPOINTS: usize = 16;
pub const MAX_PKG_HISTORY: i64 = 1024;
pub const MAX_PKG_CLOCK_SKEW_MS: i64 = 15 * 60 * 1000;
pub const MAX_PKG_SIGNATURE_CHARS: usize = 32_768;
pub const MAX_PKG_KEY_CHARS: usize = 16_384;
pub const MAX_PKG_STATEMENT_JSON_BYTES: usize = 240 * 1024;
pub const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

const FORBIDDEN_MAP_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

pub const OPEN_SPDX_LICENSES: [&str; 10] = [
    "CC0-1.0",
    "CC-BY-4.0",
    "CC-BY-SA-4.0",
    "MIT",
    "Apache-2.0",
    "ISC",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "MPL-2.0",
    "Unlicense",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PkgError {
    TooLarge(String),
    BadRequest(String),
    Forbidden(String),
    Conflict(String),
}

impl PkgError {
    pub fn http_status(&self) -> u16 {
        match self {
            Self::TooLarge(_) => 413,
            Self::BadRequest(_) => 400,
            Self::Forbidden(_) => 403,
            Self::Conflict(_) => 409,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::TooLarge(m) | Self::BadRequest(m) | Self::Forbidden(m) | Self::Conflict(m) => m,
        }
    }
}

impl fmt::Display for PkgError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for PkgError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PackageKind {
    Scape,
    Plugin,
    Expression,
    Content,
    Skill,
    Prompt,
}

impl PackageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Scape => "scape",
            Self::Plugin => "plugin",
            Self::Expression => "expression",
            Self::Content => "content",
            Self::Skill => "skill",
            Self::Prompt => "prompt",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "scape" => Some(Self::Scape),
            "plugin" => Some(Self::Plugin),
            "expression" => Some(Self::Expression),
            "content" => Some(Self::Content),
            "skill" => Some(Self::Skill),
            "prompt" => Some(Self::Prompt),
            _ => None,
        }
    }
}

impl fmt::Display for PackageKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PackageRuntime {
    Pal,
    Ts,
    Rust,
    Wasm,
    Markdown,
    Data,
}

impl PackageRuntime {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pal => "pal",
            Self::Ts => "ts",
            Self::Rust => "rust",
            Self::Wasm => "wasm",
            Self::Markdown => "markdown",
            Self::Data => "data",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "pal" => Some(Self::Pal),
            "ts" => Some(Self::Ts),
            "rust" => Some(Self::Rust),
            "wasm" => Some(Self::Wasm),
            "markdown" => Some(Self::Markdown),
            "data" => Some(Self::Data),
            _ => None,
        }
    }
}

impl fmt::Display for PackageRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReferenceKind {
    Docs,
    Manual,
    Spec,
    Video,
    Repo,
    Article,
    Package,
}

impl ReferenceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Docs => "docs",
            Self::Manual => "manual",
            Self::Spec => "spec",
            Self::Video => "video",
            Self::Repo => "repo",
            Self::Article => "article",
            Self::Package => "package",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "docs" => Some(Self::Docs),
            "manual" => Some(Self::Manual),
            "spec" => Some(Self::Spec),
            "video" => Some(Self::Video),
            "repo" => Some(Self::Repo),
            "article" => Some(Self::Article),
            "package" => Some(Self::Package),
            _ => None,
        }
    }
}

impl fmt::Display for ReferenceKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Two-layer package reference: human-friendly channel alias, canonical author/slug, or immutable `pkg1:` digest.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PackageRef {
    Alias { channel: String, slug: String },
    Canonical { author: String, slug: String },
    Digest { id: String },
}

impl PackageRef {
    pub fn to_wire_string(&self) -> String {
        match self {
            Self::Alias { channel, slug } => format!("@{channel}/{slug}"),
            Self::Canonical { author, slug } => format!("{author}/{slug}"),
            Self::Digest { id } => id.clone(),
        }
    }
}

impl fmt::Display for PackageRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_wire_string())
    }
}

/// Strict SemVer parsed version matching TS `pkg.ts` (no `+build`, numeric parts `<= MAX_SAFE_INTEGER`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<String>,
    pub raw: String,
}

impl fmt::Display for Semver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.raw)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemverUpdate {
    Same,
    Downgrade,
    Patch,
    Minor,
    Major,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageSource {
    pub label: String,
    pub author: Option<String>,
    pub url: Option<String>,
    pub license: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageAttribution {
    pub author: String,
    pub person: Option<String>,
    pub sources: Option<Vec<PackageSource>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageReference {
    pub kind: ReferenceKind,
    pub title: String,
    pub url: Option<String>,
    pub ref_id: Option<String>,
    pub publisher: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageRequires {
    pub scape_core: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageManifest {
    pub format: String,
    pub name: String,
    pub kind: PackageKind,
    pub version: String,
    pub title: String,
    pub description: String,
    pub runtime: PackageRuntime,
    pub license: String,
    pub attribution: PackageAttribution,
    pub tags: Option<Vec<String>>,
    pub capabilities: Option<Vec<String>>,
    pub references: Option<Vec<PackageReference>>,
    pub dependencies: Option<BTreeMap<String, String>>,
    pub entrypoints: Option<BTreeMap<String, String>>,
    pub requires: Option<PackageRequires>,
}

/// Exact bit-for-bit match for TS `PackageBody` in `packages/protocol/src/modules/ecosystem/_domain/pkg.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageRecordBody {
    pub v: i64,
    pub kind: String,
    pub package: Option<String>,
    pub sequence: i64,
    pub previous: Option<String>,
    pub author: String,
    pub manifest: PackageManifest,
    pub tree: String,
    pub archive_digest: Option<String>,
    pub issued: String,
    pub expires: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageRecord {
    pub body: PackageRecordBody,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageSigner {
    pub key: String,
    pub keylog: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedPackageStatement {
    pub record_bytes_base64: String,
    pub signer: PackageSigner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviousPackage {
    pub id: String,
    pub package: String,
    pub name: String,
    pub sequence: i64,
    pub author: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPackageStatement {
    pub id: String,
    pub record: PackageRecord,
    pub statement: SignedPackageStatement,
}

#[derive(Debug, Clone)]
pub struct PreVerifiedPackage {
    pub record_bytes: Vec<u8>,
    pub normalized_key: String,
    pub pub_key: PublicKey,
}

/// Checks `^pkg1:[0-9a-f]{64}$`.
pub fn is_package_id(id: &str) -> bool {
    is_prefixed_hex64(id, "pkg1:")
}

/// Derives immutable genesis package ID: `"pkg1:" + hex(SHA-256("xpscapes:pkg1\0" || bytes))`.
pub fn derive_package_id(genesis_bytes: &[u8]) -> String {
    format!("pkg1:{}", domain_sha256("xpscapes:pkg1", genesis_bytes))
}

/// Enforces TS `PKG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/`.
pub fn is_valid_slug(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 64 {
        return false;
    }
    let is_alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !is_alnum(b[0]) || !is_alnum(b[b.len() - 1]) {
        return false;
    }
    b.iter().all(|&c| is_alnum(c) || c == b'-')
}

/// Enforces TS `CHANNEL_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/` (1..=32 chars).
pub fn is_valid_channel_alias(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 32 {
        return false;
    }
    let is_alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !is_alnum(b[0]) || !is_alnum(b[b.len() - 1]) {
        return false;
    }
    b.iter().all(|&c| is_alnum(c) || c == b'-')
}

/// Enforces TS `PKG_TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/` (1..=32 chars).
pub fn is_valid_tag(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 32 {
        return false;
    }
    let is_alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !is_alnum(b[0]) {
        return false;
    }
    b.iter().all(|&c| is_alnum(c) || c == b'-')
}

/// Enforces TS `SPDX_LICENSE_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]{1,63}$/` (2..=64 chars).
pub fn is_valid_spdx_license(s: &str) -> bool {
    let b = s.as_bytes();
    if !(2..=64).contains(&b.len()) || !b[0].is_ascii_alphanumeric() {
        return false;
    }
    b.iter()
        .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'+' | b'-'))
}

/// Checks whether a license is in the curated open SPDX set matching TS `OPEN_SPDX_LICENSES`.
pub fn is_open_spdx_license(license: &str) -> bool {
    OPEN_SPDX_LICENSES.contains(&license)
}

/// Source attribution license: allows `'public-domain'`, `'external-reference'`, or `SPDX_LICENSE_RE`.
pub fn is_valid_source_license(s: &str) -> bool {
    s == "public-domain" || s == "external-reference" || is_valid_spdx_license(s)
}

/// Enforces TS `CAPABILITY_ID_RE = /^[a-z][a-z0-9_-]{0,31}\/[a-z][a-z0-9_-]{0,47}@[1-9][0-9]{0,5}$/`.
pub fn is_valid_capability(cap: &str) -> bool {
    let Some((domain, rest)) = cap.split_once('/') else {
        return false;
    };
    let Some((name, ver)) = rest.split_once('@') else {
        return false;
    };
    let db = domain.as_bytes();
    if !(1..=32).contains(&db.len())
        || !db[0].is_ascii_lowercase()
        || !db
            .iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return false;
    }
    let nb = name.as_bytes();
    if !(1..=48).contains(&nb.len())
        || !nb[0].is_ascii_lowercase()
        || !nb
            .iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return false;
    }
    let vb = ver.as_bytes();
    if !(1..=6).contains(&vb.len())
        || !(b'1'..=b'9').contains(&vb[0])
        || !vb.iter().all(u8::is_ascii_digit)
    {
        return false;
    }
    true
}

/// Enforces TS `ENTRYPOINT_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/` (and excludes prototype keys).
pub fn is_valid_entrypoint_key(slot: &str) -> bool {
    if FORBIDDEN_MAP_KEYS.contains(&slot) {
        return false;
    }
    let b = slot.as_bytes();
    if !(1..=32).contains(&b.len()) || !b[0].is_ascii_lowercase() {
        return false;
    }
    b.iter()
        .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}

fn is_forbidden_single_line_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
        )
}

/// Matches Unicode `Cf` (Format) characters, matching TS `INVISIBLE_FORMAT_RE = /\p{Cf}/u`.
pub(crate) fn is_unicode_format_char(c: char) -> bool {
    matches!(
        c as u32,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// Matches TS `isSafeSingleLineText`: NFC, zero `Cc`, zero `Bidi_Control`, zero U+2028/U+2029.
pub fn is_safe_single_line_text(value: &str) -> bool {
    is_nfc(value) && !value.chars().any(is_forbidden_single_line_char)
}

/// Matches TS `isSafeMultilineText`: NFC, allows `\n` ONLY; rejects `\t`, `\r`, all other `Cc`,
/// all `Bidi_Control`, and U+2028/U+2029.
pub fn is_safe_multiline_text(value: &str) -> bool {
    is_nfc(value)
        && !value
            .chars()
            .any(|c| c != '\n' && is_forbidden_single_line_char(c))
}

/// Strict HTTPS-only URL validation matching TS `validateHttpsUrl`:
/// - 1..=512 UTF-16 code units, `https://`, zero credentials, zero backslashes, zero whitespace,
///   zero control/bidi/`\p{Cf}` format chars, strict IPv6 `Ipv6Addr` parsing, allows `localhost`.
pub fn is_valid_https_url(url: &str) -> bool {
    let utf16_len = url.encode_utf16().count();
    if utf16_len == 0
        || utf16_len > 512
        || !is_safe_single_line_text(url)
        || url.chars().any(|c| is_unicode_format_char(c) || c.is_whitespace() || c == '\\')
        || url != url.trim()
    {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }

    let (host, port_opt) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((ipv6, tail)) = after_bracket.split_once(']') else {
            return false;
        };
        if ipv6.parse::<Ipv6Addr>().is_err() {
            return false;
        }
        let port = if tail.is_empty() {
            None
        } else if let Some(p) = tail.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        };
        (ipv6, port)
    } else {
        if authority.contains('[') || authority.contains(']') {
            return false;
        }
        match authority.split_once(':') {
            Some((h, p)) => {
                // Reject multiple colons outside brackets.
                if p.contains(':') {
                    return false;
                }
                (h, Some(p))
            }
            None => (authority, None),
        }
    };

    if let Some(p) = port_opt {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        match p.parse::<u16>() {
            Ok(port_num) if port_num >= 1 => {}
            _ => return false,
        }
    }

    if !authority.starts_with('[') {
        if host.is_empty()
            || host.starts_with('.')
            || host.ends_with('.')
            || host.starts_with('-')
            || host.ends_with('-')
            || host.contains("..")
        {
            return false;
        }
        if !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
        for label in host.split('.') {
            if label.is_empty() || label.starts_with('-') || label.ends_with('-') {
                return false;
            }
        }
    }
    true
}

/// Validates a relative entrypoint path matching TS `validateSafeRelativePath`:
/// 1..=256 UTF-16 chars, safe NFC single-line, zero leading/trailing `/`, zero `\`,
/// zero empty / `.` / `..` / `.git` segments.
pub fn is_safe_relative_path(path: &str) -> bool {
    let utf16_len = path.encode_utf16().count();
    if utf16_len == 0
        || utf16_len > 256
        || !is_safe_single_line_text(path)
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path.contains(':')
    {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg == ".git" {
            return false;
        }
    }
    true
}

/// Parses two-layer package references matching TS `parsePackageRef`:
/// - `@<channel>/<slug>` -> `PackageRef::Alias` (`CHANNEL_ALIAS_RE` <= 32 chars, `PKG_SLUG_RE` <= 64 chars)
/// - `keylog1:<64-hex>/<slug>` -> `PackageRef::Canonical`
/// - `pkg1:<64-hex>` -> `PackageRef::Digest`
pub fn parse_package_ref(input: &str) -> Result<PackageRef, PkgError> {
    if input.is_empty() || input.encode_utf16().count() > 160 || !is_safe_single_line_text(input) {
        return Err(PkgError::BadRequest(format!(
            "Invalid package reference: {input}"
        )));
    }
    if let Some(rest) = input.strip_prefix('@') {
        let Some((channel, slug)) = rest.split_once('/') else {
            return Err(PkgError::BadRequest(format!(
                "Channel package reference must have the form @<channel>/<slug>: {input}"
            )));
        };
        if slug.contains('/') || !is_valid_channel_alias(channel) || !is_valid_slug(slug) {
            return Err(PkgError::BadRequest(format!(
                "Invalid channel alias or package slug in @<channel>/<slug> reference: {input}"
            )));
        }
        return Ok(PackageRef::Alias {
            channel: channel.to_owned(),
            slug: slug.to_owned(),
        });
    }
    if input.starts_with("keylog1:") {
        let Some((author, slug)) = input.split_once('/') else {
            return Err(PkgError::BadRequest(format!(
                "Canonical package reference must have the form keylog1:<64-hex>/<slug>: {input}"
            )));
        };
        if slug.contains('/') || !is_valid_keylog_id(author) || !is_valid_slug(slug) {
            return Err(PkgError::BadRequest(format!(
                "Invalid author ID or package slug in canonical package reference: {input}"
            )));
        }
        return Ok(PackageRef::Canonical {
            author: author.to_owned(),
            slug: slug.to_owned(),
        });
    }
    if is_package_id(input) {
        return Ok(PackageRef::Digest {
            id: input.to_owned(),
        });
    }
    Err(PkgError::BadRequest(format!(
        "Package reference must be @<channel>/<slug>, keylog1:<64-hex>/<slug>, or pkg1:<64-hex>: {input}"
    )))
}

fn parse_safe_semver_num(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    let val = s.parse::<u64>().ok()?;
    (val <= MAX_SAFE_INTEGER).then_some(val)
}

fn is_semver_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

/// Strict SemVer parser matching TS `parseSemver`:
/// strictly rejects `+build` metadata and caps `major`/`minor`/`patch` at `MAX_SAFE_INTEGER`.
pub fn parse_semver(input: &str) -> Result<Semver, PkgError> {
    let err = || PkgError::BadRequest(format!("Invalid SemVer: {input}"));
    if input.is_empty() || input.len() > 128 || !input.is_ascii() || input.contains('+') {
        return Err(err());
    }

    let (core, prerelease) = match input.split_once('-') {
        Some((head, pre)) => {
            if pre.is_empty() {
                return Err(err());
            }
            let mut parts = Vec::new();
            for seg in pre.split('.') {
                if seg.is_empty() || !seg.bytes().all(is_semver_ident_char) {
                    return Err(err());
                }
                if seg.bytes().all(|b| b.is_ascii_digit())
                    && seg.len() > 1
                    && seg.starts_with('0')
                {
                    return Err(PkgError::BadRequest(format!(
                        "SemVer numeric prerelease segment must not have leading zeroes: {seg}"
                    )));
                }
                parts.push(seg.to_owned());
            }
            (head, parts)
        }
        None => (input, Vec::new()),
    };

    let mut nums = core.split('.');
    let major = nums.next().and_then(parse_safe_semver_num).ok_or_else(err)?;
    let minor = nums.next().and_then(parse_safe_semver_num).ok_or_else(err)?;
    let patch = nums.next().and_then(parse_safe_semver_num).ok_or_else(err)?;
    if nums.next().is_some() {
        return Err(err());
    }

    Ok(Semver {
        major,
        minor,
        patch,
        prerelease,
        raw: input.to_owned(),
    })
}

/// SemVer precedence comparison matching TS `compareSemver`.
pub fn compare_semver(a: &Semver, b: &Semver) -> Ordering {
    match a
        .major
        .cmp(&b.major)
        .then_with(|| a.minor.cmp(&b.minor))
        .then_with(|| a.patch.cmp(&b.patch))
    {
        Ordering::Equal => {}
        ord => return ord,
    }
    match (a.prerelease.is_empty(), b.prerelease.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            for (ia, ib) in a.prerelease.iter().zip(b.prerelease.iter()) {
                let a_num = ia.bytes().all(|c| c.is_ascii_digit());
                let b_num = ib.bytes().all(|c| c.is_ascii_digit());
                let ord = match (a_num, b_num) {
                    (true, true) => ia.len().cmp(&ib.len()).then_with(|| ia.cmp(ib)),
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    (false, false) => ia.cmp(ib),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            a.prerelease.len().cmp(&b.prerelease.len())
        }
    }
}

/// Validates a SemVer range expression (`*`, `1.2.3`, `^1.2.3`, `~1.2.3`), max 130 chars.
pub fn is_valid_semver_range(range: &str) -> bool {
    if range.is_empty() || range.len() > 130 {
        return false;
    }
    if range == "*" {
        return true;
    }
    let body = range
        .strip_prefix('^')
        .or_else(|| range.strip_prefix('~'))
        .unwrap_or(range);
    parse_semver(body).is_ok()
}

fn tuple_less_than(v: &Semver, upper: (u64, u64, u64)) -> bool {
    (v.major, v.minor, v.patch) < upper
}

/// Evaluates whether `version` satisfies a strict SemVer range (`*`, `1.2.3`, `^1.2.3`, `~1.2.3`).
pub fn satisfies_semver_range(version: &Semver, range: &str) -> bool {
    if range.is_empty() || range.len() > 130 {
        return false;
    }
    if range == "*" {
        return version.prerelease.is_empty();
    }
    if let Some(rest) = range.strip_prefix('^') {
        let Ok(base) = parse_semver(rest) else {
            return false;
        };
        if compare_semver(version, &base) == Ordering::Less {
            return false;
        }
        if !version.prerelease.is_empty()
            && (base.prerelease.is_empty()
                || (version.major, version.minor, version.patch)
                    != (base.major, base.minor, base.patch))
        {
            return false;
        }
        // Safe: major/minor/patch are capped at MAX_SAFE_INTEGER (< u64::MAX), so `+ 1` never overflows.
        let upper = if base.major > 0 {
            (base.major + 1, 0, 0)
        } else if base.minor > 0 {
            (0, base.minor + 1, 0)
        } else {
            (0, 0, base.patch + 1)
        };
        return tuple_less_than(version, upper);
    }
    if let Some(rest) = range.strip_prefix('~') {
        let Ok(base) = parse_semver(rest) else {
            return false;
        };
        if compare_semver(version, &base) == Ordering::Less {
            return false;
        }
        if !version.prerelease.is_empty()
            && (base.prerelease.is_empty()
                || (version.major, version.minor, version.patch)
                    != (base.major, base.minor, base.patch))
        {
            return false;
        }
        return tuple_less_than(version, (base.major, base.minor + 1, 0));
    }
    match parse_semver(range) {
        Ok(exact) => compare_semver(version, &exact) == Ordering::Equal,
        Err(_) => false,
    }
}

/// Classifies a version transition (`Same | Downgrade | Patch | Minor | Major`).
pub fn classify_semver_update(from: &Semver, to: &Semver) -> SemverUpdate {
    match compare_semver(from, to) {
        Ordering::Equal => SemverUpdate::Same,
        Ordering::Greater => SemverUpdate::Downgrade,
        Ordering::Less => {
            if to.major > from.major {
                SemverUpdate::Major
            } else if to.minor > from.minor {
                SemverUpdate::Minor
            } else {
                SemverUpdate::Patch
            }
        }
    }
}

fn check_safe_string(s: &str, field: &str, min_len: usize, max_len: usize) -> Result<String, PkgError> {
    let utf16 = s.encode_utf16().count();
    if utf16 < min_len || utf16 > max_len {
        return Err(PkgError::BadRequest(format!(
            "{field} must be a string of {min_len}..{max_len} characters."
        )));
    }
    if !is_safe_single_line_text(s) {
        return Err(PkgError::BadRequest(format!(
            "{field} contains forbidden control, direction, or non-NFC characters."
        )));
    }
    if min_len > 0 {
        if s.trim().is_empty() {
            return Err(PkgError::BadRequest(format!("{field} must not be blank.")));
        }
        if s != s.trim() {
            return Err(PkgError::BadRequest(format!(
                "{field} must not have leading or trailing whitespace."
            )));
        }
    }
    Ok(s.to_owned())
}

fn is_valid_package_ref_target(r: &str) -> bool {
    is_package_id(r) || is_venue_id(r) || is_valid_stmt_id(r) || parse_package_ref(r).is_ok()
}

// --- JSON manifest parser (`read_package_manifest_json`) ---

fn json_object_checked<'a>(
    val: &'a JsonValue,
    allowed: &[&str],
    context: &str,
) -> Result<BTreeMap<&'a str, &'a JsonValue>, PkgError> {
    let Some(entries) = val.as_object() else {
        return Err(PkgError::BadRequest(format!(
            "{context} must be a JSON object."
        )));
    };
    let mut map = BTreeMap::new();
    for (k, v) in entries {
        if !is_safe_single_line_text(k) {
            return Err(PkgError::BadRequest(format!("Invalid key in {context}.")));
        }
        if !allowed.contains(&k.as_str()) {
            return Err(PkgError::BadRequest(format!(
                "Unexpected field in {context}: {k}"
            )));
        }
        if map.insert(k.as_str(), v).is_some() {
            return Err(PkgError::BadRequest(format!(
                "Duplicate field in {context}: {k}"
            )));
        }
    }
    Ok(map)
}

fn json_req_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<&'a str, PkgError> {
    let Some(v) = map.get(key) else {
        return Err(PkgError::BadRequest(format!(
            "Missing required field {context}.{key}."
        )));
    };
    v.as_str()
        .ok_or_else(|| PkgError::BadRequest(format!("{context}.{key} must be a string.")))
}

fn json_opt_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<Option<&'a str>, PkgError> {
    let Some(v) = map.get(key) else {
        return Ok(None);
    };
    v.as_str()
        .map(Some)
        .ok_or_else(|| PkgError::BadRequest(format!("{context}.{key} must be a string.")))
}

pub(crate) fn parse_attribution_json(val: &JsonValue) -> Result<PackageAttribution, PkgError> {
    const ALLOWED: [&str; 3] = ["author", "person", "sources"];
    let map = json_object_checked(val, &ALLOWED, "attribution")?;
    let author = check_safe_string(
        json_req_str(&map, "author", "attribution")?,
        "attribution.author",
        1,
        120,
    )?;
    let person = match json_opt_str(&map, "person", "attribution")? {
        Some(p) => {
            if !is_valid_keylog_id(p) {
                return Err(PkgError::BadRequest(
                    "attribution.person must be keylog1:<64 hex>.".into(),
                ));
            }
            Some(p.to_owned())
        }
        None => None,
    };

    let sources = if let Some(raw_sources) = map.get("sources") {
        let Some(arr) = raw_sources.as_array() else {
            return Err(PkgError::BadRequest(
                "attribution.sources must be an array.".into(),
            ));
        };
        if arr.len() > MAX_PKG_SOURCES {
            return Err(PkgError::BadRequest(format!(
                "attribution.sources must be an array of at most {MAX_PKG_SOURCES} items."
            )));
        }
        const SRC_ALLOWED: [&str; 4] = ["label", "author", "url", "license"];
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let sm = json_object_checked(item, &SRC_ALLOWED, "attribution source")?;
            let label = check_safe_string(
                json_req_str(&sm, "label", "attribution source")?,
                "attribution.source.label",
                1,
                160,
            )?;
            let src_author = match json_opt_str(&sm, "author", "attribution source")? {
                Some(a) => Some(check_safe_string(a, "attribution.source.author", 1, 120)?),
                None => None,
            };
            let url = match json_opt_str(&sm, "url", "attribution source")? {
                Some(u) => {
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(
                            "attribution.source.url must be an https:// URL (1..512 chars) without credentials."
                                .into(),
                        ));
                    }
                    Some(u.to_owned())
                }
                None => None,
            };
            let license = json_req_str(&sm, "license", "attribution source")?;
            if !is_valid_source_license(license) {
                return Err(PkgError::BadRequest(format!(
                    "attribution.source.license must be an SPDX identifier, public-domain, or external-reference: {license}"
                )));
            }
            out.push(PackageSource {
                label,
                author: src_author,
                url,
                license: license.to_owned(),
            });
        }
        Some(out)
    } else {
        None
    };

    Ok(PackageAttribution {
        author,
        person,
        sources,
    })
}

fn parse_references_json(val: &JsonValue) -> Result<Vec<PackageReference>, PkgError> {
    let Some(arr) = val.as_array() else {
        return Err(PkgError::BadRequest("references must be an array.".into()));
    };
    if arr.len() > MAX_PKG_REFERENCES {
        return Err(PkgError::BadRequest(format!(
            "manifest.references must be an array of at most {MAX_PKG_REFERENCES} items."
        )));
    }
    const ALLOWED: [&str; 6] = ["kind", "title", "url", "ref", "publisher", "notes"];
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let rm = json_object_checked(item, &ALLOWED, "package reference")?;
        let kind_str = json_req_str(&rm, "kind", "package reference")?;
        let kind = ReferenceKind::parse(kind_str).ok_or_else(|| {
            PkgError::BadRequest(format!("package reference.kind is invalid: {kind_str}"))
        })?;
        let title = check_safe_string(
            json_req_str(&rm, "title", "package reference")?,
            "reference.title",
            1,
            160,
        )?;
        let url_opt = json_opt_str(&rm, "url", "package reference")?;
        let ref_opt = json_opt_str(&rm, "ref", "package reference")?;

        let (url, ref_id) = match kind {
            ReferenceKind::Package => {
                if url_opt.is_some() {
                    return Err(PkgError::BadRequest(
                        "package reference with kind \"package\" must not set url.".into(),
                    ));
                }
                let r = ref_opt.ok_or_else(|| {
                    PkgError::BadRequest(
                        "package reference with kind \"package\" must provide ref.".into(),
                    )
                })?;
                if !is_valid_package_ref_target(r) {
                    return Err(PkgError::BadRequest(format!(
                        "Invalid package reference target: {r}"
                    )));
                }
                (None, Some(r.to_owned()))
            }
            _ => {
                if ref_opt.is_some() {
                    return Err(PkgError::BadRequest(format!(
                        "reference with kind \"{kind}\" must not set ref."
                    )));
                }
                let u = url_opt.ok_or_else(|| {
                    PkgError::BadRequest("Reference requires an https:// `url`.".into())
                })?;
                if !is_valid_https_url(u) {
                    return Err(PkgError::BadRequest(format!(
                        "reference.url must be an https:// URL (1..512 chars) without credentials: {u}"
                    )));
                }
                (Some(u.to_owned()), None)
            }
        };

        let publisher = match json_opt_str(&rm, "publisher", "package reference")? {
            Some(p) => Some(check_safe_string(p, "reference.publisher", 1, 120)?),
            None => None,
        };
        let notes = match json_opt_str(&rm, "notes", "package reference")? {
            Some(n) => Some(check_safe_string(n, "reference.notes", 0, 400)?),
            None => None,
        };

        out.push(PackageReference {
            kind,
            title,
            url,
            ref_id,
            publisher,
            notes,
        });
    }
    Ok(out)
}

/// Strictly parses and validates an `xpscapes.pkg.json` (`xpscapes-pkg@1`) manifest.
/// Fail-closed: rejects unknown fields (`postinstall`, `scripts`, etc.), duplicate keys,
/// control/bidi chars, non-HTTPS references, invalid SPDX syntax, and unsafe entrypoint paths.
pub fn read_package_manifest_json(json_str: &str) -> Result<PackageManifest, PkgError> {
    if json_str.len() > MAX_PKG_MANIFEST_BYTES {
        return Err(PkgError::TooLarge(format!(
            "Package manifest exceeds {MAX_PKG_MANIFEST_BYTES} bytes."
        )));
    }
    if json_str.starts_with('\u{FEFF}') {
        return Err(PkgError::BadRequest(
            "Package manifest must not contain a UTF-8 BOM.".into(),
        ));
    }
    let root = parse_json(json_str)
        .map_err(|e| PkgError::BadRequest(format!("Invalid package manifest JSON: {e}")))?;

    const ALLOWED: [&str; 15] = [
        "format",
        "name",
        "kind",
        "version",
        "title",
        "description",
        "runtime",
        "license",
        "attribution",
        "tags",
        "capabilities",
        "references",
        "dependencies",
        "entrypoints",
        "requires",
    ];
    let map = json_object_checked(&root, &ALLOWED, "package manifest")?;

    let format = json_req_str(&map, "format", "package manifest")?;
    if format != PKG_FORMAT {
        return Err(PkgError::BadRequest(format!(
            "package manifest.format must be \"{PKG_FORMAT}\"."
        )));
    }

    let name = json_req_str(&map, "name", "package manifest")?;
    if !is_valid_slug(name) {
        return Err(PkgError::BadRequest(format!(
            "Invalid manifest.name slug: {name}"
        )));
    }

    let kind_str = json_req_str(&map, "kind", "package manifest")?;
    let kind = PackageKind::parse(kind_str).ok_or_else(|| {
        PkgError::BadRequest(format!("package manifest.kind is invalid: {kind_str}"))
    })?;

    let version = parse_semver(json_req_str(&map, "version", "package manifest")?)?.raw;
    let title = check_safe_string(
        json_req_str(&map, "title", "package manifest")?,
        "manifest.title",
        1,
        120,
    )?;
    let description = check_safe_string(
        json_req_str(&map, "description", "package manifest")?,
        "manifest.description",
        0,
        512,
    )?;

    let runtime_str = json_req_str(&map, "runtime", "package manifest")?;
    let runtime = PackageRuntime::parse(runtime_str).ok_or_else(|| {
        PkgError::BadRequest(format!("package manifest.runtime is invalid: {runtime_str}"))
    })?;

    let license = json_req_str(&map, "license", "package manifest")?;
    if !is_valid_spdx_license(license) {
        return Err(PkgError::BadRequest(format!(
            "manifest.license must be a valid SPDX license identifier: {license}"
        )));
    }

    let attr_val = map.get("attribution").ok_or_else(|| {
        PkgError::BadRequest("Missing required field package manifest.attribution.".into())
    })?;
    let attribution = parse_attribution_json(attr_val)?;

    let tags = if let Some(raw_tags) = map.get("tags") {
        let Some(arr) = raw_tags.as_array() else {
            return Err(PkgError::BadRequest("manifest.tags must be an array.".into()));
        };
        if arr.len() > MAX_PKG_TAGS {
            return Err(PkgError::BadRequest(format!(
                "manifest.tags must be an array of at most {MAX_PKG_TAGS} tags."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(arr.len());
        for t in arr {
            let Some(ts) = t.as_str() else {
                return Err(PkgError::BadRequest("Every manifest tag must be a string.".into()));
            };
            if !is_valid_tag(ts) {
                return Err(PkgError::BadRequest(format!(
                    "Each manifest tag must match /^[a-z0-9][a-z0-9-]{{0,31}}$/: {ts}"
                )));
            }
            if !seen.insert(ts) {
                return Err(PkgError::BadRequest(format!("Duplicate manifest tag: {ts}")));
            }
            out.push(ts.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let capabilities = if let Some(raw_caps) = map.get("capabilities") {
        let Some(arr) = raw_caps.as_array() else {
            return Err(PkgError::BadRequest(
                "manifest.capabilities must be an array.".into(),
            ));
        };
        if arr.len() > MAX_PKG_CAPABILITIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.capabilities must be an array of at most {MAX_PKG_CAPABILITIES} items."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(arr.len());
        for c in arr {
            let Some(cs) = c.as_str() else {
                return Err(PkgError::BadRequest(
                    "Every capability must be a string.".into(),
                ));
            };
            if !is_valid_capability(cs) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid capability ID in manifest.capabilities: {cs}"
                )));
            }
            if !seen.insert(cs) {
                return Err(PkgError::BadRequest(format!("Duplicate capability ID: {cs}")));
            }
            out.push(cs.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let references = match map.get("references") {
        Some(v) => Some(parse_references_json(v)?),
        None => None,
    };

    let dependencies = if let Some(raw_deps) = map.get("dependencies") {
        let Some(entries) = raw_deps.as_object() else {
            return Err(PkgError::BadRequest(
                "manifest.dependencies must be an object.".into(),
            ));
        };
        if entries.len() > MAX_PKG_DEPENDENCIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.dependencies must contain at most {MAX_PKG_DEPENDENCIES} entries."
            )));
        }
        let mut out = BTreeMap::new();
        for (dep_ref, range_val) in entries {
            if FORBIDDEN_MAP_KEYS.contains(&dep_ref.as_str()) {
                return Err(PkgError::BadRequest(format!(
                    "Forbidden dependency key: {dep_ref}"
                )));
            }
            let _ = parse_package_ref(dep_ref)?;
            let Some(range_str) = range_val.as_str() else {
                return Err(PkgError::BadRequest(format!(
                    "Dependency range for {dep_ref} must be a string."
                )));
            };
            if !is_valid_semver_range(range_str) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid SemVer range for dependency {dep_ref}: {range_str}"
                )));
            }
            if out.insert(dep_ref.clone(), range_str.to_owned()).is_some() {
                return Err(PkgError::BadRequest(format!(
                    "Duplicate dependency key: {dep_ref}"
                )));
            }
        }
        Some(out)
    } else {
        None
    };

    let entrypoints = if let Some(raw_eps) = map.get("entrypoints") {
        let Some(entries) = raw_eps.as_object() else {
            return Err(PkgError::BadRequest(
                "manifest.entrypoints must be an object.".into(),
            ));
        };
        if entries.len() > MAX_PKG_ENTRYPOINTS {
            return Err(PkgError::BadRequest(format!(
                "manifest.entrypoints must contain at most {MAX_PKG_ENTRYPOINTS} entries."
            )));
        }
        let mut out = BTreeMap::new();
        for (slot, path_val) in entries {
            if !is_valid_entrypoint_key(slot) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid entrypoint key: {slot}"
                )));
            }
            let Some(path_str) = path_val.as_str() else {
                return Err(PkgError::BadRequest(format!(
                    "Entrypoint path for {slot} must be a string."
                )));
            };
            if !is_safe_relative_path(path_str) {
                return Err(PkgError::BadRequest(format!(
                    "Unsafe entrypoint path for {slot}: {path_str}"
                )));
            }
            if out.insert(slot.clone(), path_str.to_owned()).is_some() {
                return Err(PkgError::BadRequest(format!(
                    "Duplicate entrypoint key: {slot}"
                )));
            }
        }
        Some(out)
    } else {
        None
    };

    let requires = if let Some(raw_req) = map.get("requires") {
        const REQ_ALLOWED: [&str; 1] = ["scapeCore"];
        let rm = json_object_checked(raw_req, &REQ_ALLOWED, "manifest.requires")?;
        let scape_core = match json_opt_str(&rm, "scapeCore", "manifest.requires")? {
            Some(r) => {
                if !is_valid_semver_range(r) {
                    return Err(PkgError::BadRequest(format!(
                        "Invalid manifest.requires.scapeCore SemVer range: {r}"
                    )));
                }
                Some(r.to_owned())
            }
            None => None,
        };
        Some(PackageRequires { scape_core })
    } else {
        None
    };

    Ok(PackageManifest {
        format: format.to_owned(),
        name: name.to_owned(),
        kind,
        version,
        title,
        description,
        runtime,
        license: license.to_owned(),
        attribution,
        tags,
        capabilities,
        references,
        dependencies,
        entrypoints,
        requires,
    })
}

// --- Canonical csexp1 signed package records (`xpscapes-pkg@1`) ---

fn csexp_require_str<'a>(val: &'a CanonicalValue, msg: &str) -> Result<&'a str, PkgError> {
    match val {
        CanonicalValue::Str(s) => {
            if !is_nfc(s) {
                return Err(PkgError::BadRequest(
                    "Package record text must be in NFC form.".into(),
                ));
            }
            Ok(s.as_str())
        }
        _ => Err(PkgError::BadRequest(msg.into())),
    }
}

fn csexp_require_i64(val: &CanonicalValue, msg: &str) -> Result<i64, PkgError> {
    match val {
        CanonicalValue::Int(n) => Ok(*n),
        _ => Err(PkgError::BadRequest(msg.into())),
    }
}

fn encode_attribution_csexp(attr: &PackageAttribution) -> Result<CanonicalValue, PkgError> {
    let author = check_safe_string(&attr.author, "attribution.author", 1, 120)?;
    let mut m = BTreeMap::new();
    m.insert("author".to_owned(), CanonicalValue::Str(author));
    if let Some(p) = &attr.person {
        if !is_valid_keylog_id(p) {
            return Err(PkgError::BadRequest(
                "attribution.person must be keylog1:<64 hex>.".into(),
            ));
        }
        m.insert("person".to_owned(), CanonicalValue::Str(p.clone()));
    }
    if let Some(sources) = &attr.sources {
        if sources.len() > MAX_PKG_SOURCES {
            return Err(PkgError::BadRequest(format!(
                "attribution.sources must be an array of at most {MAX_PKG_SOURCES} items."
            )));
        }
        let mut srcs = Vec::with_capacity(sources.len());
        for src in sources {
            let label = check_safe_string(&src.label, "attribution.source.label", 1, 160)?;
            if !is_valid_source_license(&src.license) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid attribution.source.license: {}",
                    src.license
                )));
            }
            let mut sm = BTreeMap::new();
            if let Some(a) = &src.author {
                sm.insert(
                    "author".to_owned(),
                    CanonicalValue::Str(check_safe_string(a, "attribution.source.author", 1, 120)?),
                );
            }
            sm.insert("label".to_owned(), CanonicalValue::Str(label));
            sm.insert(
                "license".to_owned(),
                CanonicalValue::Str(src.license.clone()),
            );
            if let Some(u) = &src.url {
                if !is_valid_https_url(u) {
                    return Err(PkgError::BadRequest(
                        "attribution.source.url must be a valid https:// URL.".into(),
                    ));
                }
                sm.insert("url".to_owned(), CanonicalValue::Str(u.clone()));
            }
            srcs.push(c_record("map@1", sm).map_err(|e| PkgError::BadRequest(e.to_string()))?);
        }
        m.insert("sources".to_owned(), CanonicalValue::List(srcs));
    }
    c_record("map@1", m).map_err(|e| PkgError::BadRequest(e.to_string()))
}

fn decode_attribution_csexp(val: &CanonicalValue) -> Result<PackageAttribution, PkgError> {
    let rec = read_canonical_record(val, Some("map@1"))
        .map_err(|_| PkgError::BadRequest("attribution must be a canonical map.".into()))?;
    const ALLOWED: [&str; 3] = ["author", "person", "sources"];
    for k in rec.fields.keys() {
        if !ALLOWED.contains(k) {
            return Err(PkgError::BadRequest(format!(
                "Unexpected field in attribution: {k}"
            )));
        }
    }
    let author_v = rec
        .fields
        .get("author")
        .ok_or_else(|| PkgError::BadRequest("Missing field in attribution: author".into()))?;
    let author = check_safe_string(
        csexp_require_str(author_v, "attribution.author must be a string.")?,
        "attribution.author",
        1,
        120,
    )?;
    let person = match rec.fields.get("person") {
        Some(v) => {
            let p = csexp_require_str(v, "attribution.person must be keylog1:<64 hex>.")?;
            if !is_valid_keylog_id(p) {
                return Err(PkgError::BadRequest(
                    "attribution.person must be keylog1:<64 hex>.".into(),
                ));
            }
            Some(p.to_owned())
        }
        None => None,
    };
    let sources = if let Some(sv) = rec.fields.get("sources") {
        let CanonicalValue::List(list) = sv else {
            return Err(PkgError::BadRequest(
                "attribution.sources must be an array.".into(),
            ));
        };
        if list.len() > MAX_PKG_SOURCES {
            return Err(PkgError::BadRequest(format!(
                "attribution.sources exceeds {MAX_PKG_SOURCES}."
            )));
        }
        const SRC_ALLOWED: [&str; 4] = ["label", "author", "url", "license"];
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let sr = read_canonical_record(item, Some("map@1")).map_err(|_| {
                PkgError::BadRequest("Each attribution source must be a canonical map.".into())
            })?;
            for k in sr.fields.keys() {
                if !SRC_ALLOWED.contains(k) {
                    return Err(PkgError::BadRequest(format!(
                        "Unexpected field in attribution source: {k}"
                    )));
                }
            }
            let label = check_safe_string(
                csexp_require_str(
                    sr.fields.get("label").ok_or_else(|| {
                        PkgError::BadRequest("Missing attribution source label.".into())
                    })?,
                    "Invalid attribution source label.",
                )?,
                "attribution.source.label",
                1,
                160,
            )?;
            let src_author = match sr.fields.get("author") {
                Some(av) => Some(check_safe_string(
                    csexp_require_str(av, "Invalid attribution source author.")?,
                    "attribution.source.author",
                    1,
                    120,
                )?),
                None => None,
            };
            let url = match sr.fields.get("url") {
                Some(uv) => {
                    let u = csexp_require_str(uv, "Invalid attribution source URL.")?;
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(
                            "attribution.source.url must be https:// without credentials.".into(),
                        ));
                    }
                    Some(u.to_owned())
                }
                None => None,
            };
            let license = csexp_require_str(
                sr.fields.get("license").ok_or_else(|| {
                    PkgError::BadRequest("Missing attribution source license.".into())
                })?,
                "Invalid attribution source license.",
            )?;
            if !is_valid_source_license(license) {
                return Err(PkgError::BadRequest(format!(
                    "attribution.source.license is invalid: {license}"
                )));
            }
            out.push(PackageSource {
                label,
                author: src_author,
                url,
                license: license.to_owned(),
            });
        }
        Some(out)
    } else {
        None
    };

    Ok(PackageAttribution {
        author,
        person,
        sources,
    })
}

fn encode_manifest_csexp(manifest: &PackageManifest) -> Result<CanonicalValue, PkgError> {
    if manifest.format != PKG_FORMAT {
        return Err(PkgError::BadRequest(format!(
            "package manifest.format must be \"{PKG_FORMAT}\"."
        )));
    }
    if !is_valid_slug(&manifest.name) {
        return Err(PkgError::BadRequest(format!(
            "Invalid manifest.name slug: {}",
            manifest.name
        )));
    }
    let version = parse_semver(&manifest.version)?.raw;
    let title = check_safe_string(&manifest.title, "manifest.title", 1, 120)?;
    let description = check_safe_string(&manifest.description, "manifest.description", 0, 512)?;
    if !is_valid_spdx_license(&manifest.license) {
        return Err(PkgError::BadRequest(format!(
            "manifest.license must be a valid SPDX identifier: {}",
            manifest.license
        )));
    }

    let mut m = BTreeMap::new();
    m.insert(
        "attribution".to_owned(),
        encode_attribution_csexp(&manifest.attribution)?,
    );
    if let Some(caps) = &manifest.capabilities {
        if caps.len() > MAX_PKG_CAPABILITIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.capabilities exceeds {MAX_PKG_CAPABILITIES}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut list = Vec::with_capacity(caps.len());
        for c in caps {
            if !is_valid_capability(c) || !seen.insert(c.as_str()) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid or duplicate capability: {c}"
                )));
            }
            list.push(CanonicalValue::Str(c.clone()));
        }
        m.insert("capabilities".to_owned(), CanonicalValue::List(list));
    }
    if let Some(deps) = &manifest.dependencies {
        if deps.len() > MAX_PKG_DEPENDENCIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.dependencies exceeds {MAX_PKG_DEPENDENCIES}."
            )));
        }
        let mut dm = BTreeMap::new();
        for (k, v) in deps {
            if FORBIDDEN_MAP_KEYS.contains(&k.as_str()) {
                return Err(PkgError::BadRequest(format!("Forbidden dependency key: {k}")));
            }
            let _ = parse_package_ref(k)?;
            if !is_valid_semver_range(v) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid dependency SemVer range: {v}"
                )));
            }
            dm.insert(k.clone(), CanonicalValue::Str(v.clone()));
        }
        m.insert(
            "dependencies".to_owned(),
            c_record("map@1", dm).map_err(|e| PkgError::BadRequest(e.to_string()))?,
        );
    }
    m.insert("description".to_owned(), CanonicalValue::Str(description));
    if let Some(eps) = &manifest.entrypoints {
        if eps.len() > MAX_PKG_ENTRYPOINTS {
            return Err(PkgError::BadRequest(format!(
                "manifest.entrypoints exceeds {MAX_PKG_ENTRYPOINTS}."
            )));
        }
        let mut em = BTreeMap::new();
        for (k, v) in eps {
            if !is_valid_entrypoint_key(k) || !is_safe_relative_path(v) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid entrypoint `{k}` -> `{v}`."
                )));
            }
            em.insert(k.clone(), CanonicalValue::Str(v.clone()));
        }
        m.insert(
            "entrypoints".to_owned(),
            c_record("map@1", em).map_err(|e| PkgError::BadRequest(e.to_string()))?,
        );
    }
    m.insert(
        "format".to_owned(),
        CanonicalValue::Str(PKG_FORMAT.to_owned()),
    );
    m.insert(
        "kind".to_owned(),
        CanonicalValue::Str(manifest.kind.as_str().to_owned()),
    );
    m.insert(
        "license".to_owned(),
        CanonicalValue::Str(manifest.license.clone()),
    );
    m.insert("name".to_owned(), CanonicalValue::Str(manifest.name.clone()));
    if let Some(refs) = &manifest.references {
        if refs.len() > MAX_PKG_REFERENCES {
            return Err(PkgError::BadRequest(format!(
                "manifest.references exceeds {MAX_PKG_REFERENCES}."
            )));
        }
        let mut list = Vec::with_capacity(refs.len());
        for r in refs {
            let mut rm = BTreeMap::new();
            rm.insert(
                "kind".to_owned(),
                CanonicalValue::Str(r.kind.as_str().to_owned()),
            );
            rm.insert(
                "title".to_owned(),
                CanonicalValue::Str(check_safe_string(&r.title, "reference.title", 1, 160)?),
            );
            match r.kind {
                ReferenceKind::Package => {
                    if r.url.is_some() {
                        return Err(PkgError::BadRequest(
                            "package reference must not set url.".into(),
                        ));
                    }
                    let rf = r.ref_id.as_deref().ok_or_else(|| {
                        PkgError::BadRequest("package reference requires ref.".into())
                    })?;
                    if !is_valid_package_ref_target(rf) {
                        return Err(PkgError::BadRequest(format!(
                            "Invalid package reference target: {rf}"
                        )));
                    }
                    rm.insert("ref".to_owned(), CanonicalValue::Str(rf.to_owned()));
                }
                _ => {
                    if r.ref_id.is_some() {
                        return Err(PkgError::BadRequest(
                            "non-package reference must not set ref.".into(),
                        ));
                    }
                    let u = r.url.as_deref().ok_or_else(|| {
                        PkgError::BadRequest("reference requires url.".into())
                    })?;
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(format!(
                            "Invalid reference URL: {u}"
                        )));
                    }
                    rm.insert("url".to_owned(), CanonicalValue::Str(u.to_owned()));
                }
            }
            if let Some(p) = &r.publisher {
                rm.insert(
                    "publisher".to_owned(),
                    CanonicalValue::Str(check_safe_string(p, "reference.publisher", 1, 120)?),
                );
            }
            if let Some(n) = &r.notes {
                rm.insert(
                    "notes".to_owned(),
                    CanonicalValue::Str(check_safe_string(n, "reference.notes", 0, 400)?),
                );
            }
            list.push(c_record("map@1", rm).map_err(|e| PkgError::BadRequest(e.to_string()))?);
        }
        m.insert("references".to_owned(), CanonicalValue::List(list));
    }
    if let Some(req) = &manifest.requires {
        let mut qm = BTreeMap::new();
        if let Some(sc) = &req.scape_core {
            if !is_valid_semver_range(sc) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid manifest.requires.scapeCore range: {sc}"
                )));
            }
            qm.insert("scapeCore".to_owned(), CanonicalValue::Str(sc.clone()));
        }
        m.insert(
            "requires".to_owned(),
            c_record("map@1", qm).map_err(|e| PkgError::BadRequest(e.to_string()))?,
        );
    }
    m.insert(
        "runtime".to_owned(),
        CanonicalValue::Str(manifest.runtime.as_str().to_owned()),
    );
    if let Some(tags) = &manifest.tags {
        if tags.len() > MAX_PKG_TAGS {
            return Err(PkgError::BadRequest(format!(
                "manifest.tags exceeds {MAX_PKG_TAGS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut list = Vec::with_capacity(tags.len());
        for t in tags {
            if !is_valid_tag(t) || !seen.insert(t.as_str()) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid or duplicate tag: {t}"
                )));
            }
            list.push(CanonicalValue::Str(t.clone()));
        }
        m.insert("tags".to_owned(), CanonicalValue::List(list));
    }
    m.insert("title".to_owned(), CanonicalValue::Str(title));
    m.insert("version".to_owned(), CanonicalValue::Str(version));

    c_record("map@1", m).map_err(|e| PkgError::BadRequest(e.to_string()))
}

fn decode_manifest_csexp(val: &CanonicalValue) -> Result<PackageManifest, PkgError> {
    let rec = read_canonical_record(val, Some("map@1"))
        .map_err(|_| PkgError::BadRequest("package manifest must be a canonical map.".into()))?;
    const REQUIRED: [&str; 9] = [
        "format",
        "name",
        "kind",
        "version",
        "title",
        "description",
        "runtime",
        "license",
        "attribution",
    ];
    const ALLOWED: [&str; 15] = [
        "format",
        "name",
        "kind",
        "version",
        "title",
        "description",
        "runtime",
        "license",
        "attribution",
        "tags",
        "capabilities",
        "references",
        "dependencies",
        "entrypoints",
        "requires",
    ];
    for key in rec.fields.keys() {
        if !ALLOWED.contains(key) {
            return Err(PkgError::BadRequest(format!(
                "Unexpected field in package manifest: {key}"
            )));
        }
    }
    for req in REQUIRED {
        if !rec.fields.contains_key(req) {
            return Err(PkgError::BadRequest(format!(
                "Missing field in package manifest: {req}"
            )));
        }
    }

    let format = csexp_require_str(rec.fields["format"], "manifest.format must be a string.")?;
    if format != PKG_FORMAT {
        return Err(PkgError::BadRequest(format!(
            "package manifest.format must be \"{PKG_FORMAT}\"."
        )));
    }
    let name = csexp_require_str(rec.fields["name"], "manifest.name must be a string.")?;
    if !is_valid_slug(name) {
        return Err(PkgError::BadRequest(format!(
            "Invalid manifest.name slug: {name}"
        )));
    }
    let kind_str = csexp_require_str(rec.fields["kind"], "manifest.kind must be a string.")?;
    let kind = PackageKind::parse(kind_str).ok_or_else(|| {
        PkgError::BadRequest(format!("package manifest.kind is invalid: {kind_str}"))
    })?;
    let version = parse_semver(csexp_require_str(
        rec.fields["version"],
        "manifest.version must be a string.",
    )?)?
    .raw;
    let title = check_safe_string(
        csexp_require_str(rec.fields["title"], "manifest.title must be a string.")?,
        "manifest.title",
        1,
        120,
    )?;
    let description = check_safe_string(
        csexp_require_str(
            rec.fields["description"],
            "manifest.description must be a string.",
        )?,
        "manifest.description",
        0,
        512,
    )?;
    let rt_str = csexp_require_str(rec.fields["runtime"], "manifest.runtime must be a string.")?;
    let runtime = PackageRuntime::parse(rt_str).ok_or_else(|| {
        PkgError::BadRequest(format!("package manifest.runtime is invalid: {rt_str}"))
    })?;
    let license = csexp_require_str(rec.fields["license"], "manifest.license must be a string.")?;
    if !is_valid_spdx_license(license) {
        return Err(PkgError::BadRequest(format!(
            "manifest.license must be a valid SPDX identifier: {license}"
        )));
    }
    let attribution = decode_attribution_csexp(rec.fields["attribution"])?;

    let tags = if let Some(tv) = rec.fields.get("tags") {
        let CanonicalValue::List(list) = tv else {
            return Err(PkgError::BadRequest("manifest.tags must be a list.".into()));
        };
        if list.len() > MAX_PKG_TAGS {
            return Err(PkgError::BadRequest(format!(
                "manifest.tags exceeds {MAX_PKG_TAGS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = csexp_require_str(item, "Each manifest tag must be a string.")?;
            if !is_valid_tag(s) {
                return Err(PkgError::BadRequest(format!("Invalid manifest tag: {s}")));
            }
            if !seen.insert(s) {
                return Err(PkgError::BadRequest(format!("Duplicate manifest tag: {s}")));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let capabilities = if let Some(cv) = rec.fields.get("capabilities") {
        let CanonicalValue::List(list) = cv else {
            return Err(PkgError::BadRequest(
                "manifest.capabilities must be a list.".into(),
            ));
        };
        if list.len() > MAX_PKG_CAPABILITIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.capabilities exceeds {MAX_PKG_CAPABILITIES}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let s = csexp_require_str(item, "Each capability must be a string.")?;
            if !is_valid_capability(s) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid capability ID: {s}"
                )));
            }
            if !seen.insert(s) {
                return Err(PkgError::BadRequest(format!(
                    "Duplicate capability ID: {s}"
                )));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let references = if let Some(rv) = rec.fields.get("references") {
        let CanonicalValue::List(list) = rv else {
            return Err(PkgError::BadRequest(
                "manifest.references must be a list.".into(),
            ));
        };
        if list.len() > MAX_PKG_REFERENCES {
            return Err(PkgError::BadRequest(format!(
                "manifest.references exceeds {MAX_PKG_REFERENCES}."
            )));
        }
        const REF_ALLOWED: [&str; 6] = ["kind", "title", "url", "ref", "publisher", "notes"];
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let rr = read_canonical_record(item, Some("map@1"))
                .map_err(|_| PkgError::BadRequest("package reference must be a map.".into()))?;
            for k in rr.fields.keys() {
                if !REF_ALLOWED.contains(k) {
                    return Err(PkgError::BadRequest(format!(
                        "Unexpected field in package reference: {k}"
                    )));
                }
            }
            let rk_str = csexp_require_str(
                rr.fields.get("kind").ok_or_else(|| {
                    PkgError::BadRequest("Missing field in package reference: kind".into())
                })?,
                "package reference.kind must be a string.",
            )?;
            let rk = ReferenceKind::parse(rk_str).ok_or_else(|| {
                PkgError::BadRequest(format!("package reference.kind is invalid: {rk_str}"))
            })?;
            let rtitle = check_safe_string(
                csexp_require_str(
                    rr.fields.get("title").ok_or_else(|| {
                        PkgError::BadRequest("Missing field in package reference: title".into())
                    })?,
                    "reference.title must be a string.",
                )?,
                "reference.title",
                1,
                160,
            )?;
            let url_opt = match rr.fields.get("url") {
                Some(v) => Some(csexp_require_str(v, "reference.url must be a string.")?),
                None => None,
            };
            let ref_opt = match rr.fields.get("ref") {
                Some(v) => Some(csexp_require_str(v, "reference.ref must be a string.")?),
                None => None,
            };
            let (url, ref_id) = match rk {
                ReferenceKind::Package => {
                    if url_opt.is_some() {
                        return Err(PkgError::BadRequest(
                            "package reference with kind \"package\" must not set url.".into(),
                        ));
                    }
                    let rf = ref_opt.ok_or_else(|| {
                        PkgError::BadRequest(
                            "package reference with kind \"package\" must provide ref.".into(),
                        )
                    })?;
                    if !is_valid_package_ref_target(rf) {
                        return Err(PkgError::BadRequest(format!(
                            "Invalid package reference target: {rf}"
                        )));
                    }
                    (None, Some(rf.to_owned()))
                }
                _ => {
                    if ref_opt.is_some() {
                        return Err(PkgError::BadRequest(format!(
                            "reference with kind \"{rk}\" must not set ref."
                        )));
                    }
                    let u = url_opt.ok_or_else(|| {
                        PkgError::BadRequest("reference requires url.".into())
                    })?;
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(format!(
                            "Invalid reference URL: {u}"
                        )));
                    }
                    (Some(u.to_owned()), None)
                }
            };
            let publisher = match rr.fields.get("publisher") {
                Some(v) => Some(check_safe_string(
                    csexp_require_str(v, "reference.publisher must be a string.")?,
                    "reference.publisher",
                    1,
                    120,
                )?),
                None => None,
            };
            let notes = match rr.fields.get("notes") {
                Some(v) => Some(check_safe_string(
                    csexp_require_str(v, "reference.notes must be a string.")?,
                    "reference.notes",
                    0,
                    400,
                )?),
                None => None,
            };
            out.push(PackageReference {
                kind: rk,
                title: rtitle,
                url,
                ref_id,
                publisher,
                notes,
            });
        }
        Some(out)
    } else {
        None
    };

    let dependencies = if let Some(dv) = rec.fields.get("dependencies") {
        let dr = read_canonical_record(dv, Some("map@1")).map_err(|_| {
            PkgError::BadRequest("manifest.dependencies must be a canonical map.".into())
        })?;
        if dr.fields.len() > MAX_PKG_DEPENDENCIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.dependencies exceeds {MAX_PKG_DEPENDENCIES}."
            )));
        }
        let mut out = BTreeMap::new();
        for (k, v) in dr.fields {
            if FORBIDDEN_MAP_KEYS.contains(&k) {
                return Err(PkgError::BadRequest(format!("Forbidden dependency key: {k}")));
            }
            let _ = parse_package_ref(k)?;
            let range = csexp_require_str(v, "Dependency range must be a string.")?;
            if !is_valid_semver_range(range) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid SemVer range for {k}: {range}"
                )));
            }
            out.insert(k.to_owned(), range.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let entrypoints = if let Some(ev) = rec.fields.get("entrypoints") {
        let er = read_canonical_record(ev, Some("map@1")).map_err(|_| {
            PkgError::BadRequest("manifest.entrypoints must be a canonical map.".into())
        })?;
        if er.fields.len() > MAX_PKG_ENTRYPOINTS {
            return Err(PkgError::BadRequest(format!(
                "manifest.entrypoints exceeds {MAX_PKG_ENTRYPOINTS}."
            )));
        }
        let mut out = BTreeMap::new();
        for (k, v) in er.fields {
            if !is_valid_entrypoint_key(k) {
                return Err(PkgError::BadRequest(format!("Invalid entrypoint key: {k}")));
            }
            let path = csexp_require_str(v, "Entrypoint path must be a string.")?;
            if !is_safe_relative_path(path) {
                return Err(PkgError::BadRequest(format!(
                    "Unsafe entrypoint path for {k}: {path}"
                )));
            }
            out.insert(k.to_owned(), path.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let requires = if let Some(qv) = rec.fields.get("requires") {
        let qr = read_canonical_record(qv, Some("map@1")).map_err(|_| {
            PkgError::BadRequest("manifest.requires must be a canonical map.".into())
        })?;
        for k in qr.fields.keys() {
            if *k != "scapeCore" {
                return Err(PkgError::BadRequest(format!(
                    "Unexpected field in manifest.requires: {k}"
                )));
            }
        }
        let scape_core = match qr.fields.get("scapeCore") {
            Some(v) => {
                let r = csexp_require_str(v, "manifest.requires.scapeCore must be a string.")?;
                if !is_valid_semver_range(r) {
                    return Err(PkgError::BadRequest(format!(
                        "Invalid manifest.requires.scapeCore range: {r}"
                    )));
                }
                Some(r.to_owned())
            }
            None => None,
        };
        Some(PackageRequires { scape_core })
    } else {
        None
    };

    Ok(PackageManifest {
        format: format.to_owned(),
        name: name.to_owned(),
        kind,
        version,
        title,
        description,
        runtime,
        license: license.to_owned(),
        attribution,
        tags,
        capabilities,
        references,
        dependencies,
        entrypoints,
        requires,
    })
}

/// Encodes a `PackageRecordBody` into canonical `csexp1` (`map@1`) bytes matching TS `encodePackageRecord` BIT-FOR-BIT.
pub fn encode_package_record(body: &PackageRecordBody) -> Result<Vec<u8>, PkgError> {
    if body.v != 1 || body.kind != "package" {
        return Err(PkgError::BadRequest(
            "Expected v:1 and kind:\"package\".".into(),
        ));
    }
    if !(0..MAX_PKG_HISTORY).contains(&body.sequence) {
        return Err(PkgError::BadRequest(format!(
            "package sequence must be in 0..{MAX_PKG_HISTORY}."
        )));
    }
    if body.sequence == 0 {
        if body.previous.is_some() || body.package.is_some() {
            return Err(PkgError::BadRequest(
                "package sequence 0 must have package: null and previous: null.".into(),
            ));
        }
    } else {
        if !body.previous.as_deref().is_some_and(is_valid_stmt_id) {
            return Err(PkgError::BadRequest(
                "package sequence > 0 must reference previous stmt1:<64 hex>.".into(),
            ));
        }
        if !body.package.as_deref().is_some_and(is_package_id) {
            return Err(PkgError::BadRequest(
                "package sequence > 0 must carry pkg1:<64 hex>.".into(),
            ));
        }
    }
    if !is_valid_keylog_id(&body.author) {
        return Err(PkgError::BadRequest(
            "package author must be keylog1:<64 hex>.".into(),
        ));
    }
    if let Some(p) = &body.manifest.attribution.person {
        if p != &body.author {
            return Err(PkgError::BadRequest(
                "manifest.attribution.person must match package author when set.".into(),
            ));
        }
    }
    if !is_valid_tree_id(&body.tree) {
        return Err(PkgError::BadRequest(
            "package tree must be tree1:<64 hex>.".into(),
        ));
    }
    if let Some(ad) = &body.archive_digest {
        if !is_valid_sha256_id(ad) {
            return Err(PkgError::BadRequest(
                "package archiveDigest must be sha256:<64 hex>.".into(),
            ));
        }
    }
    let issued_ms = parse_iso_ms(&body.issued, "package.issued")
        .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;
    if let Some(exp) = &body.expires {
        let exp_ms = parse_iso_ms(exp, "package.expires")
            .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;
        if exp_ms <= issued_ms {
            return Err(PkgError::BadRequest(
                "package expires must be strictly after issued.".into(),
            ));
        }
    }

    let mut fields = BTreeMap::new();
    if let Some(ad) = &body.archive_digest {
        fields.insert("archiveDigest".to_owned(), CanonicalValue::Str(ad.clone()));
    }
    fields.insert("author".to_owned(), CanonicalValue::Str(body.author.clone()));
    if let Some(exp) = &body.expires {
        fields.insert("expires".to_owned(), CanonicalValue::Str(exp.clone()));
    }
    fields.insert("issued".to_owned(), CanonicalValue::Str(body.issued.clone()));
    fields.insert("kind".to_owned(), CanonicalValue::Str(body.kind.clone()));
    fields.insert(
        "manifest".to_owned(),
        encode_manifest_csexp(&body.manifest)?,
    );
    fields.insert(
        "package".to_owned(),
        match &body.package {
            Some(p) => CanonicalValue::Str(p.clone()),
            None => CanonicalValue::Null,
        },
    );
    fields.insert(
        "previous".to_owned(),
        match &body.previous {
            Some(p) => CanonicalValue::Str(p.clone()),
            None => CanonicalValue::Null,
        },
    );
    fields.insert("sequence".to_owned(), CanonicalValue::Int(body.sequence));
    fields.insert("tree".to_owned(), CanonicalValue::Str(body.tree.clone()));
    fields.insert("v".to_owned(), CanonicalValue::Int(body.v));

    let root = c_record("map@1", fields).map_err(|e| PkgError::BadRequest(e.to_string()))?;
    let bytes = encode_canonical(&root).map_err(|e| PkgError::BadRequest(e.to_string()))?;
    if bytes.len() > MAX_PKG_RECORD_BYTES {
        return Err(PkgError::TooLarge(format!(
            "Package record exceeds {MAX_PKG_RECORD_BYTES} bytes."
        )));
    }
    Ok(bytes)
}

/// Parses and validates canonical `csexp1` bytes of an `xpscapes-pkg@1` record,
/// matching TS `readPackageRecord` BIT-FOR-BIT and deriving `pkg1:` on sequence 0.
pub fn read_package_record(bytes: &[u8]) -> Result<PackageRecord, PkgError> {
    if bytes.len() > MAX_PKG_RECORD_BYTES {
        return Err(PkgError::TooLarge(format!(
            "Package record exceeds {MAX_PKG_RECORD_BYTES} bytes."
        )));
    }
    let root = decode_canonical(bytes).map_err(|e| PkgError::BadRequest(e.to_string()))?;
    let reencoded = encode_canonical(&root).map_err(|e| PkgError::BadRequest(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(PkgError::BadRequest(
            "Package record is not in canonical csexp1 form.".into(),
        ));
    }
    let rec = read_canonical_record(&root, Some("map@1"))
        .map_err(|_| PkgError::BadRequest("Package record must be a canonical map.".into()))?;

    const REQUIRED: [&str; 9] = [
        "v", "kind", "package", "sequence", "previous", "author", "manifest", "tree", "issued",
    ];
    const ALLOWED: [&str; 11] = [
        "v",
        "kind",
        "package",
        "sequence",
        "previous",
        "author",
        "manifest",
        "tree",
        "issued",
        "archiveDigest",
        "expires",
    ];
    for key in rec.fields.keys() {
        if !ALLOWED.contains(key) {
            return Err(PkgError::BadRequest(format!(
                "Unexpected field in package record: {key}"
            )));
        }
    }
    for req in REQUIRED {
        if !rec.fields.contains_key(req) {
            return Err(PkgError::BadRequest(format!(
                "Missing field in package record: {req}"
            )));
        }
    }

    let v = csexp_require_i64(rec.fields["v"], "Expected v:1 and kind:\"package\".")?;
    let kind = csexp_require_str(rec.fields["kind"], "Expected v:1 and kind:\"package\".")?;
    if v != 1 || kind != "package" {
        return Err(PkgError::BadRequest(
            "Expected v:1 and kind:\"package\".".into(),
        ));
    }

    let sequence = csexp_require_i64(
        rec.fields["sequence"],
        "package sequence must be a non-negative integer.",
    )?;
    if !(0..MAX_PKG_HISTORY).contains(&sequence) {
        return Err(PkgError::BadRequest(format!(
            "package sequence must be in 0..{MAX_PKG_HISTORY}."
        )));
    }

    let (package_opt, previous) = if sequence == 0 {
        if *rec.fields["previous"] != CanonicalValue::Null {
            return Err(PkgError::BadRequest(
                "package sequence 0 must have previous: null.".into(),
            ));
        }
        if *rec.fields["package"] != CanonicalValue::Null {
            return Err(PkgError::BadRequest(
                "package sequence 0 must have package: null (ID is derived from genesis bytes)."
                    .into(),
            ));
        }
        (None, None)
    } else {
        let prev = csexp_require_str(
            rec.fields["previous"],
            "package sequence > 0 must reference previous stmt1:<64 hex>.",
        )?;
        if !is_valid_stmt_id(prev) {
            return Err(PkgError::BadRequest(
                "package sequence > 0 must reference previous stmt1:<64 hex>.".into(),
            ));
        }
        let pid = csexp_require_str(
            rec.fields["package"],
            "package sequence > 0 must carry pkg1:<64 hex>.",
        )?;
        if !is_package_id(pid) {
            return Err(PkgError::BadRequest(
                "package sequence > 0 must carry pkg1:<64 hex>.".into(),
            ));
        }
        (Some(pid.to_owned()), Some(prev.to_owned()))
    };

    let author = csexp_require_str(rec.fields["author"], "Invalid package author ID.")?;
    if !is_valid_keylog_id(author) {
        return Err(PkgError::BadRequest(
            "package author must be keylog1:<64 hex>.".into(),
        ));
    }

    let manifest = decode_manifest_csexp(rec.fields["manifest"])?;
    if let Some(p) = &manifest.attribution.person {
        if p != author {
            return Err(PkgError::BadRequest(
                "manifest.attribution.person must match package author when set (use attribution.sources for third-party credits).".into(),
            ));
        }
    }

    let tree = csexp_require_str(rec.fields["tree"], "package tree must be tree1:<64 hex>.")?;
    if !is_valid_tree_id(tree) {
        return Err(PkgError::BadRequest(
            "package tree must be tree1:<64 hex>.".into(),
        ));
    }

    let archive_digest = match rec.fields.get("archiveDigest") {
        Some(v) => {
            let ad = csexp_require_str(v, "package archiveDigest must be sha256:<64 hex>.")?;
            if !is_valid_sha256_id(ad) {
                return Err(PkgError::BadRequest(
                    "package archiveDigest must be sha256:<64 hex>.".into(),
                ));
            }
            Some(ad.to_owned())
        }
        None => None,
    };

    let issued = csexp_require_str(rec.fields["issued"], "Invalid package issued timestamp.")?;
    let issued_ms = parse_iso_ms(issued, "package.issued")
        .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;

    let expires = match rec.fields.get("expires") {
        Some(v) => {
            let exp = csexp_require_str(v, "Invalid package expires timestamp.")?;
            let exp_ms = parse_iso_ms(exp, "package.expires")
                .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;
            if exp_ms <= issued_ms {
                return Err(PkgError::BadRequest(
                    "package expires must be strictly after issued.".into(),
                ));
            }
            Some(exp.to_owned())
        }
        None => None,
    };

    let package = package_opt
        .clone()
        .unwrap_or_else(|| derive_package_id(bytes));

    Ok(PackageRecord {
        body: PackageRecordBody {
            v,
            kind: kind.to_owned(),
            package: package_opt,
            sequence,
            previous,
            author: author.to_owned(),
            manifest,
            tree: tree.to_owned(),
            archive_digest,
            issued: issued.to_owned(),
            expires,
        },
        package,
    })
}

/// Strictly verifies the raw SSHSIG signature BEFORE parsing `csexp1` bytes
/// (`namespace: "xpscapes-pkg@1"`, `present: true`, `verified: true`).
pub fn verify_pkg_signature_only(
    stmt: &SignedPackageStatement,
) -> Result<PreVerifiedPackage, PkgError> {
    if stmt.signer.signature.len() > MAX_PKG_SIGNATURE_CHARS
        || stmt.signer.key.len() > MAX_PKG_KEY_CHARS
    {
        return Err(PkgError::TooLarge(
            "Package signer data is too large.".into(),
        ));
    }
    let max_b64 = MAX_PKG_RECORD_BYTES.div_ceil(3) * 4 + 4;
    if stmt.record_bytes_base64.len() > max_b64 {
        return Err(PkgError::TooLarge(format!(
            "Package record exceeds {MAX_PKG_RECORD_BYTES} bytes."
        )));
    }
    let record_bytes = decode_base64(&stmt.record_bytes_base64)
        .map_err(|_| PkgError::BadRequest("Invalid base64 in recordBytesBase64.".into()))?;
    if record_bytes.len() > MAX_PKG_RECORD_BYTES {
        return Err(PkgError::TooLarge(format!(
            "Package record exceeds {MAX_PKG_RECORD_BYTES} bytes."
        )));
    }

    let normalized_key = key_line(&stmt.signer.key).map_err(|_| {
        PkgError::BadRequest("Invalid signer public key in package statement.".into())
    })?;
    let pub_key = read_public_key(&normalized_key).map_err(|_| {
        PkgError::BadRequest("Invalid signer public key in package statement.".into())
    })?;

    let policy = SshSigPolicy {
        namespace: PKG_NAMESPACE.to_owned(),
        key: pub_key.blob.clone(),
        application: XPSCAPES_APPLICATION.to_owned(),
        present: true,
        verified: true,
        counter_above: None,
    };
    match verify_signature(&stmt.signer.signature, &record_bytes, &policy) {
        SshSigResult::Valid { .. } => Ok(PreVerifiedPackage {
            record_bytes,
            normalized_key,
            pub_key,
        }),
        SshSigResult::Invalid(reason) | SshSigResult::Unsupported(reason) => Err(
            PkgError::Forbidden(format!("package signature invalid: {reason}")),
        ),
    }
}

/// Validates pre-signature-verified package record bytes against KeyLog v2, human custody,
/// hardware policy, clock skew, and sequence continuity.
pub fn validate_verified_pkg_bytes<F>(
    stmt: &SignedPackageStatement,
    pre: &PreVerifiedPackage,
    previous: Option<&PreviousPackage>,
    now_ms: i64,
    require_hardware: bool,
    verify_author: F,
) -> Result<VerifiedPackageStatement, PkgError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let record_bytes = pre.record_bytes.as_slice();
    let normalized_key = pre.normalized_key.as_str();
    let pub_key = &pre.pub_key;
    let record = read_package_record(record_bytes)?;

    let issued_ms = parse_iso_ms(&record.body.issued, "package.issued")
        .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;
    if issued_ms > now_ms.saturating_add(MAX_PKG_CLOCK_SKEW_MS) {
        return Err(PkgError::BadRequest(
            "package issued timestamp is in the future.".into(),
        ));
    }

    let author_log = verify_author(&record.body.author).ok_or_else(|| {
        PkgError::Forbidden("Author identity key log is not registered on this node.".into())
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
            return Err(PkgError::Forbidden(format!(
                "Author signer device rejected: {reason}"
            )));
        }
    };

    let devices_at_head = &author_log.entries[entry_idx].entry.devices;
    if !meets_human_custody(devices_at_head, normalized_key) {
        return Err(PkgError::Forbidden(
            "Package signer does not satisfy human custody policy for this identity.".into(),
        ));
    }

    if require_hardware && !suite_info(&pub_key.key_type).is_some_and(Suite::is_hardware) {
        return Err(PkgError::Forbidden(
            "Package statements require a hardware-backed human signing key.".into(),
        ));
    }

    if let Some(prev) = previous {
        if record.body.author != prev.author {
            return Err(PkgError::Forbidden(
                "Package author mismatch: another person cannot overwrite this pkg1 ID.".into(),
            ));
        }
        if record.body.manifest.name != prev.name || record.package != prev.package {
            return Err(PkgError::Conflict(
                "Package identity or slug mismatch against previous release.".into(),
            ));
        }
        if record.body.sequence != prev.sequence + 1
            || record.body.previous.as_deref() != Some(prev.id.as_str())
        {
            return Err(PkgError::Conflict(format!(
                "Package sequence conflict: expected sequence {} with previous {}.",
                prev.sequence + 1,
                prev.id
            )));
        }
    } else if record.body.sequence != 0 || record.body.previous.is_some() {
        return Err(PkgError::Conflict(
            "First statement for a package must have sequence 0 and previous: null.".into(),
        ));
    }

    let canonical_b64 = encode_base64(record_bytes);
    let approx_json = canonical_b64.len()
        + normalized_key.len()
        + stmt.signer.keylog.len()
        + stmt.signer.signature.len()
        + 128;
    if approx_json > MAX_PKG_STATEMENT_JSON_BYTES {
        return Err(PkgError::TooLarge("Package statement is too large.".into()));
    }

    Ok(VerifiedPackageStatement {
        id: stmt_id,
        record,
        statement: SignedPackageStatement {
            record_bytes_base64: canonical_b64,
            signer: PackageSigner {
                key: normalized_key.to_owned(),
                keylog: stmt.signer.keylog.clone(),
                signature: stmt.signer.signature.clone(),
            },
        },
    })
}

/// Strict verify-before-parse verification of a signed `xpscapes-pkg@1` statement.
pub fn verify_signed_package_statement<F>(
    stmt: &SignedPackageStatement,
    previous: Option<&PreviousPackage>,
    now_ms: i64,
    require_hardware: bool,
    verify_author: F,
) -> Result<VerifiedPackageStatement, PkgError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let pre = verify_pkg_signature_only(stmt)?;
    validate_verified_pkg_bytes(
        stmt,
        &pre,
        previous,
        now_ms,
        require_hardware,
        verify_author,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_keylog() -> String {
        format!("keylog1:{}", "a".repeat(64))
    }

    fn sample_pkg_id() -> String {
        format!("pkg1:{}", "b".repeat(64))
    }

    fn sample_tree_id() -> String {
        format!("tree1:{}", "c".repeat(64))
    }

    fn sample_manifest() -> PackageManifest {
        PackageManifest {
            format: PKG_FORMAT.into(),
            name: "ambient-skill".into(),
            kind: PackageKind::Skill,
            version: "0.1.0".into(),
            title: "Ambient Skill".into(),
            description: "Guide for composing ambient Pal scenes.".into(),
            runtime: PackageRuntime::Markdown,
            license: "CC-BY-4.0".into(),
            attribution: PackageAttribution {
                author: "Studio Author".into(),
                person: Some(sample_keylog()),
                sources: None,
            },
            tags: Some(vec!["ambient".into(), "pal".into()]),
            capabilities: Some(vec!["voice/rings@1".into()]),
            references: None,
            dependencies: None,
            entrypoints: Some(BTreeMap::from([("skill".into(), "SKILL.md".into())])),
            requires: None,
        }
    }

    #[test]
    fn parses_two_layer_package_refs_and_enforces_32_char_channel_limit() {
        assert_eq!(
            parse_package_ref("@studio/neon-synth").unwrap(),
            PackageRef::Alias {
                channel: "studio".into(),
                slug: "neon-synth".into(),
            }
        );
        let kl = sample_keylog();
        assert_eq!(
            parse_package_ref(&format!("{kl}/neon-synth")).unwrap(),
            PackageRef::Canonical {
                author: kl.clone(),
                slug: "neon-synth".into(),
            }
        );
        let pid = sample_pkg_id();
        assert_eq!(
            parse_package_ref(&pid).unwrap(),
            PackageRef::Digest { id: pid }
        );
        assert!(parse_package_ref("@a/0").is_ok());

        // Channel alias > 32 chars MUST be rejected (CHANNEL_ALIAS_RE)
        let ch32 = "a".repeat(32);
        let ch33 = "a".repeat(33);
        assert!(parse_package_ref(&format!("@{ch32}/slug")).is_ok());
        assert!(parse_package_ref(&format!("@{ch33}/slug")).is_err());

        assert!(parse_package_ref("neon-synth").is_err());
        assert!(parse_package_ref("@Bad/slug").is_err());
        assert!(parse_package_ref("@chan/-slug").is_err());
        assert!(parse_package_ref(&format!("{kl}/../escape")).is_err());
    }

    #[test]
    fn semver_rejects_build_metadata_and_caps_at_max_safe_integer() {
        let v100 = parse_semver("1.0.0").unwrap();
        let v101 = parse_semver("1.0.1").unwrap();
        let v120 = parse_semver("1.2.0").unwrap();
        let v200 = parse_semver("2.0.0").unwrap();
        let v_pre1 = parse_semver("1.0.0-alpha.1").unwrap();
        let v_pre2 = parse_semver("1.0.0-alpha.2").unwrap();

        // Build metadata strictly rejected (matches TS SEMVER_RE)
        assert!(parse_semver("1.0.0+build.42").is_err());
        // Beyond MAX_SAFE_INTEGER rejected (eliminates u64::MAX saturation!)
        assert!(parse_semver(&format!("{}.0.0", MAX_SAFE_INTEGER)).is_ok());
        assert!(parse_semver(&format!("{}.0.0", MAX_SAFE_INTEGER + 1)).is_err());
        assert!(parse_semver(&format!("{}.0.0", u64::MAX)).is_err());

        assert_eq!(compare_semver(&v_pre1, &v_pre2), Ordering::Less);
        assert_eq!(compare_semver(&v_pre2, &v100), Ordering::Less);
        assert!(satisfies_semver_range(&v120, "^1.0.0"));
        assert!(!satisfies_semver_range(&v200, "^1.0.0"));
        assert!(satisfies_semver_range(&v101, "~1.0.0"));
        assert!(!satisfies_semver_range(&v120, "~1.0.0"));
        assert!(satisfies_semver_range(&v200, "*"));
        assert!(!satisfies_semver_range(&v_pre1, "*"));
        assert_eq!(classify_semver_update(&v100, &v101), SemverUpdate::Patch);
        assert_eq!(classify_semver_update(&v100, &v120), SemverUpdate::Minor);
        assert_eq!(classify_semver_update(&v120, &v200), SemverUpdate::Major);
        assert_eq!(classify_semver_update(&v120, &v100), SemverUpdate::Downgrade);
    }

    #[test]
    fn https_url_validation_hardening() {
        assert!(is_valid_https_url("https://docs.example.org/pal"));
        assert!(is_valid_https_url("https://localhost/docs"));
        assert!(is_valid_https_url("https://[::1]:8443/spec"));
        assert!(!is_valid_https_url("http://docs.example.org/pal"));
        assert!(!is_valid_https_url("https://user:pass@docs.example.org"));
        assert!(!is_valid_https_url("https:///@evil.example"));
        assert!(!is_valid_https_url("https://[::gggg]/bad-ipv6"));
        assert!(!is_valid_https_url("https://docs.example.org/a\\b"));
        assert!(!is_valid_https_url("https://docs.example.org/soft\u{00AD}hyphen"));
        assert!(!is_valid_https_url(&format!("https://a.co/{}", "x".repeat(510))));
    }

    #[test]
    fn manifest_enforces_exact_ts_field_rules() {
        let valid = format!(
            r#"{{
                "format": "xpscapes-pkg@1",
                "name": "ambient-swell",
                "kind": "expression",
                "version": "1.2.3",
                "title": "Ambient Swell",
                "description": "",
                "runtime": "pal",
                "license": "MIT",
                "attribution": {{
                    "author": "Ada Lovelace",
                    "person": "{}",
                    "sources": [
                        {{
                            "label": "Field Recording Pack",
                            "author": "Open Audio",
                            "url": "https://commons.example.org/pack",
                            "license": "public-domain"
                        }}
                    ]
                }},
                "tags": ["ambient", "envelope"],
                "capabilities": ["voice/rings@1"],
                "references": [
                    {{
                        "kind": "docs",
                        "title": "Pal Signal Guide",
                        "url": "https://docs.example.org/pal-signals",
                        "publisher": "XP Scapes Docs",
                        "notes": "Core reference."
                    }},
                    {{
                        "kind": "package",
                        "title": "Base Math",
                        "ref": "@core/math-utils"
                    }}
                ],
                "dependencies": {{
                    "@core/math-utils": "^1.0.0"
                }},
                "entrypoints": {{
                    "pal": "expressions/swell.pal"
                }},
                "requires": {{
                    "scapeCore": "^2.0.0"
                }}
            }}"#,
            sample_keylog()
        );
        let parsed = read_package_manifest_json(&valid).unwrap();
        assert_eq!(parsed.description, "");
        assert_eq!(parsed.capabilities.as_deref(), Some(&["voice/rings@1".to_owned()][..]));

        // Capability without `@version` MUST be rejected
        assert!(read_package_manifest_json(&valid.replace("voice/rings@1", "audio/synth")).is_err());
        // Leading/trailing whitespace in title MUST be rejected (no silent trim)
        assert!(read_package_manifest_json(&valid.replace("Ambient Swell", " Ambient Swell ")).is_err());
        // `.git` segment in entrypoint MUST be rejected
        assert!(read_package_manifest_json(&valid.replace("expressions/swell.pal", ".git/config")).is_err());
        // `postinstall` MUST be rejected
        assert!(read_package_manifest_json(&valid.replace("\"tags\":", "\"postinstall\":\"sh\",\"tags\":")).is_err());
        // `is_open_spdx_license` matches curated open set
        assert!(is_open_spdx_license("MIT"));
        assert!(is_open_spdx_license("CC-BY-4.0"));
        assert!(!is_open_spdx_license("GPL-3.0-only"));
    }

    #[test]
    fn package_record_roundtrip_person_check_and_passkey_rejection() {
        use crate::keylog::VerifiedKeylogEntry;
        use crate::keylog_form::KeylogEntry;
        use crate::sshsig::WEBAUTHN_SK_P256;

        let body = PackageRecordBody {
            v: 1,
            kind: "package".into(),
            package: None,
            sequence: 0,
            previous: None,
            author: sample_keylog(),
            manifest: sample_manifest(),
            tree: sample_tree_id(),
            archive_digest: Some(format!("sha256:{}", "d".repeat(64))),
            issued: "2026-06-01T00:00:00Z".into(),
            expires: Some("2026-07-01T00:00:00Z".into()),
        };
        let bytes = encode_package_record(&body).unwrap();
        let derived = derive_package_id(&bytes);
        assert!(is_package_id(&derived));
        let decoded = read_package_record(&bytes).unwrap();
        assert_eq!(decoded.package, derived);
        assert_eq!(decoded.body, body);

        // attribution.person != author MUST be rejected!
        let mut mismatch = body.clone();
        mismatch.manifest.attribution.person = Some(format!("keylog1:{}", "f".repeat(64)));
        assert!(encode_package_record(&mismatch).is_err());

        // Passkey rejected under require_hardware = true AND under mixed-log meets_human_custody!
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let passkey_line = "webauthn-sk-ecdsa-sha2-nistp256@openssh.com AAAAK3dlYmF1dGhuLXNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20AAAAIbmlzdHAyNTYAAABBBMN7+8UWMwhWcBl6P489tu0oqK4OIo4AkLdqDTbFzz884bw6zfNzTYZVr2aaLJ5//8Fnyw+hDWK6HA/OORVZu4MAAAAJbG9jYWxob3N0".to_owned();
        let hw_line = "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAILASgAxPPax8/ZUcmlai2vQ7dvWk0X6eMQNXTT3K1asMAAAADHNzaDp4cHNjYXBlcw==".to_owned();
        let mut log = LogState {
            person: body.author.clone(),
            head: body.author.clone(),
            entries: vec![VerifiedKeylogEntry {
                id: body.author.clone(),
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
        let stmt = SignedPackageStatement {
            record_bytes_base64: encode_base64(&bytes),
            signer: PackageSigner {
                key: passkey_line.clone(),
                keylog: body.author.clone(),
                signature: "dummy".into(),
            },
        };
        let pre = PreVerifiedPackage {
            record_bytes: bytes,
            normalized_key: passkey_line,
            pub_key: PublicKey {
                key_type: WEBAUTHN_SK_P256.into(),
                blob: vec![],
            },
        };
        let err = validate_verified_pkg_bytes(&stmt, &pre, None, now_ms, true, |_| {
            Some(log.clone())
        })
        .unwrap_err();
        assert_eq!(err.http_status(), 403);
        assert!(err.message().contains("hardware-backed"));

        log.entries[0].entry.devices.push(hw_line);
        let err2 = validate_verified_pkg_bytes(&stmt, &pre, None, now_ms, false, |_| Some(log))
            .unwrap_err();
        assert_eq!(err2.http_status(), 403);
        assert!(err2.message().contains("human custody"));
    }
}
