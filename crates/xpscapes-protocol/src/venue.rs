//! Curated Venues (`xpscapes-venue@1`) wire format, genesis ID derivation, and strict
//! verify-before-parse statement validation.
//!
//! Matches `packages/protocol/src/modules/people/_domain/venue.ts` and
//! `apps/node/src/modules/venues/_domain/venue.ts` bit-for-bit:
//! - `VENUE_NAMESPACE = "xpscapes-venue@1"`
//! - `MAX_VENUE_RECORD_BYTES = 65536` (VEN-9: checked strictly before signature verification)
//! - `MAX_VENUE_ITEMS = 64`, `MAX_VENUE_HISTORY = 128`
//! - `MAX_VENUE_SPAN_MS = 30 * 86_400_000` (VEN-3)
//! - `derive_venue_id_from_genesis`: `"venue1:" + hex(SHA-256("xpscapes:venue1\0" || bytes))` (VEN-2)
//! - VEN-5: `maxPerAuthor` integer strictly in `1..=3`
//! - VEN-8: `hints` strictly `nodekey1:<64 hex>` IDs (URLs forbidden)

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::codec::{decode_base64, encode_base64};
use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use crate::keylog::LogState;
use crate::pkg::{is_valid_slug, is_valid_spdx_license, is_valid_tag, parse_semver, PackageKind};
use crate::release_policy::{signer_at, SignerCheck};
use crate::sha256::{
    domain_sha256, is_prefixed_hex64, is_valid_keylog_id, is_valid_sha256_id, is_valid_stmt_id,
    statement_id,
};
use crate::sshsig::{
    key_line, read_public_key, verify_signature, SshSigPolicy, SshSigResult, XPSCAPES_APPLICATION,
};
use crate::suites::{meets_human_custody, suite_info, Suite};
use crate::tree::is_nfc;

pub const VENUE_NAMESPACE: &str = "xpscapes-venue@1";
/// VEN-9: Hard 64 KiB cap checked strictly BEFORE signature verification.
pub const MAX_VENUE_RECORD_BYTES: usize = 64 * 1024;
pub const MAX_VENUE_ITEMS: usize = 64;
pub const MAX_VENUE_ITEM_TAGS: usize = 12;
pub const MAX_VENUE_HISTORY: i64 = 128;
/// VEN-3: Short 30-day max issue validity so curator removals propagate promptly.
pub const MAX_VENUE_SPAN_MS: i64 = 30 * 86_400_000;
pub const MAX_VENUE_CLOCK_SKEW_MS: i64 = 15 * 60 * 1000;
pub const MAX_VENUE_SIGNATURE_CHARS: usize = 32_768;
pub const MAX_VENUE_KEY_CHARS: usize = 16_384;
pub const MAX_VENUE_STATEMENT_JSON_BYTES: usize = 120 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VenueStatus {
    Active,
    Scheduled,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VenueItem {
    pub release: String,
    pub project: String,
    pub branch: String,
    pub manifest: String,
    pub author: String,
    pub title: Option<String>,
    pub topic: Option<String>,
    pub note: Option<String>,
    pub hints: Option<Vec<String>>,
    pub kind: Option<PackageKind>,
    pub slug: Option<String>,
    pub version: Option<String>,
    pub license: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VenueBody {
    pub v: i64,
    pub kind: String,
    pub venue: Option<String>,
    pub sequence: i64,
    pub previous: Option<String>,
    pub curator: String,
    pub title: String,
    pub description: String,
    pub max_per_author: i64,
    pub items: Vec<VenueItem>,
    pub issued: String,
    pub expires: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VenueRecord {
    pub body: VenueBody,
    pub venue: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VenueSigner {
    pub key: String,
    pub keylog: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedVenueStatement {
    pub record_bytes_base64: String,
    pub signer: VenueSigner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviousVenue {
    pub id: String,
    pub sequence: i64,
    pub curator: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedVenueStatement {
    pub id: String,
    pub record: VenueRecord,
    pub statement: SignedVenueStatement,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VenueError {
    TooLarge(String),
    BadRequest(String),
    Forbidden(String),
    Conflict(String),
}

impl VenueError {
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

impl fmt::Display for VenueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for VenueError {}

pub fn is_venue_id(id: &str) -> bool {
    is_prefixed_hex64(id, "venue1:")
}

pub fn is_node_key_id(id: &str) -> bool {
    is_prefixed_hex64(id, "nodekey1:")
}

/// VEN-2: Cryptographically binds `venue1:` directly to the genesis issue bytes
/// (`sequence: 0, previous: null, venue: null`), which commit to `curator`.
pub fn derive_venue_id_from_genesis(genesis_record_bytes: &[u8]) -> String {
    format!(
        "venue1:{}",
        domain_sha256("xpscapes:venue1", genesis_record_bytes)
    )
}

/// Rejects Unicode control characters (`Cc`) and bidirectional control characters (`Bidi_Control`).
fn is_safe_text(value: &str) -> bool {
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

fn days_before_year(year: u32) -> u32 {
    365 * year + year.div_ceil(4) - year.div_ceil(100) + year.div_ceil(400)
}

fn month_lengths(year: u32) -> [u32; 12] {
    let mut lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if days_before_year(year + 1) - days_before_year(year) == 366 {
        lengths[1] = 29;
    }
    lengths
}

/// Parses ISO-8601 timestamps matching `packages/protocol/src/lib/iso.ts` (`parseIsoMs`).
pub fn parse_iso_ms(raw: &str, field: &str) -> Result<i64, VenueError> {
    let err_invalid = || VenueError::BadRequest(format!("Invalid ISO-8601 timestamp for {field}."));
    let err_unparseable =
        || VenueError::BadRequest(format!("Unparseable timestamp for {field}."));

    if !raw.is_ascii() || raw.len() < 17 {
        return Err(err_invalid());
    }
    let b = raw.as_bytes();
    let parse_2 = |s: &[u8]| -> Result<u32, VenueError> {
        if s.len() == 2 && s[0].is_ascii_digit() && s[1].is_ascii_digit() {
            Ok(u32::from(s[0] - b'0') * 10 + u32::from(s[1] - b'0'))
        } else {
            Err(err_invalid())
        }
    };
    let parse_4 = |s: &[u8]| -> Result<u32, VenueError> {
        if s.len() == 4 && s.iter().all(u8::is_ascii_digit) {
            Ok(u32::from(s[0] - b'0') * 1000
                + u32::from(s[1] - b'0') * 100
                + u32::from(s[2] - b'0') * 10
                + u32::from(s[3] - b'0'))
        } else {
            Err(err_invalid())
        }
    };

    let (local, offset_min): (&[u8], i64) = if let Some(rest) = b.strip_suffix(b"Z") {
        (rest, 0)
    } else if b.len() >= 22 {
        let split = b.len() - 6;
        let (loc, tz) = b.split_at(split);
        let sign = match tz[0] {
            b'+' => 1i64,
            b'-' => -1i64,
            _ => return Err(err_invalid()),
        };
        if tz[3] != b':' {
            return Err(err_invalid());
        }
        let oh = parse_2(&tz[1..3])?;
        let om = parse_2(&tz[4..6])?;
        if oh > 23 || om > 59 {
            return Err(err_unparseable());
        }
        (loc, sign * (i64::from(oh) * 60 + i64::from(om)))
    } else {
        return Err(err_invalid());
    };

    if local.len() < 16 || local[4] != b'-' || local[7] != b'-' || local[10] != b'T' || local[13] != b':' {
        return Err(err_invalid());
    }
    let year = parse_4(&local[0..4])?;
    let month = parse_2(&local[5..7])? as usize;
    let day = parse_2(&local[8..10])?;
    let hour = parse_2(&local[11..13])?;
    let minute = parse_2(&local[14..16])?;

    let (second, millis): (u32, i64) = if local.len() == 16 {
        (0, 0)
    } else {
        if local.len() < 19 || local[16] != b':' {
            return Err(err_invalid());
        }
        let sec = parse_2(&local[17..19])?;
        if local.len() == 19 {
            (sec, 0)
        } else {
            if local[19] != b'.' || local.len() == 20 {
                return Err(err_invalid());
            }
            let frac = &local[20..];
            if !frac.iter().all(u8::is_ascii_digit) {
                return Err(err_invalid());
            }
            let mut ms = 0i64;
            for i in 0..3 {
                let digit = frac.get(i).copied().unwrap_or(b'0') - b'0';
                ms = ms * 10 + i64::from(digit);
            }
            (sec, ms)
        }
    };

    let lengths = month_lengths(year);
    if !(1..=12).contains(&month)
        || !(1..=lengths[month - 1]).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(err_unparseable());
    }

    let date_days =
        days_before_year(year) + lengths[..month - 1].iter().sum::<u32>() + day - 1;
    let days_since_epoch = i64::from(date_days) - i64::from(days_before_year(1970));
    let secs = i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    let utc_ms = (days_since_epoch * 86_400 + secs) * 1000 + millis - offset_min * 60_000;
    Ok(utc_ms)
}

pub fn venue_status(issued_ms: i64, expires_ms: i64, now_ms: i64) -> VenueStatus {
    if now_ms >= expires_ms || issued_ms >= expires_ms {
        VenueStatus::Expired
    } else if now_ms < issued_ms {
        VenueStatus::Scheduled
    } else {
        VenueStatus::Active
    }
}

pub fn venue_record_status(body: &VenueBody, now_ms: i64) -> VenueStatus {
    match (
        parse_iso_ms(&body.issued, "venue.issued"),
        parse_iso_ms(&body.expires, "venue.expires"),
    ) {
        (Ok(start), Ok(end)) => venue_status(start, end, now_ms),
        _ => VenueStatus::Expired,
    }
}

fn require_str<'a>(val: &'a CanonicalValue, msg: &str) -> Result<&'a str, VenueError> {
    match val {
        CanonicalValue::Str(s) => {
            if !is_nfc(s) {
                return Err(VenueError::BadRequest(
                    "A text of a record must be in the form NFC.".into(),
                ));
            }
            Ok(s.as_str())
        }
        _ => Err(VenueError::BadRequest(msg.into())),
    }
}

fn require_i64(val: &CanonicalValue, msg: &str) -> Result<i64, VenueError> {
    match val {
        CanonicalValue::Int(n) => Ok(*n),
        _ => Err(VenueError::BadRequest(msg.into())),
    }
}

fn parse_venue_item(raw: &CanonicalValue) -> Result<VenueItem, VenueError> {
    let rec = read_canonical_record(raw, Some("map@1"))
        .map_err(|_| VenueError::BadRequest("Each venue item must be an object.".into()))?;
    const REQUIRED: [&str; 5] = ["release", "project", "branch", "manifest", "author"];
    const ALLOWED: [&str; 14] = [
        "release", "project", "branch", "manifest", "author", "title", "topic", "note", "hints",
        "kind", "slug", "version", "license", "tags",
    ];
    for key in rec.fields.keys() {
        if !is_nfc(key) {
            return Err(VenueError::BadRequest(
                "A record key must be in the form NFC.".into(),
            ));
        }
        if !ALLOWED.contains(key) {
            return Err(VenueError::BadRequest(format!(
                "Unexpected field in venue item: {key}"
            )));
        }
    }
    for req in REQUIRED {
        if !rec.fields.contains_key(req) {
            return Err(VenueError::BadRequest(format!(
                "Missing field in venue item: {req}"
            )));
        }
    }

    let release = require_str(
        rec.fields["release"],
        "venue item.release must be stmt1:<64 hex>.",
    )?;
    if !is_valid_stmt_id(release) {
        return Err(VenueError::BadRequest(
            "venue item.release must be stmt1:<64 hex>.".into(),
        ));
    }
    let project = require_str(rec.fields["project"], "Invalid venue item.project.")?;
    if project.is_empty() || project.encode_utf16().count() > 256 {
        return Err(VenueError::BadRequest("Invalid venue item.project.".into()));
    }
    let branch = require_str(rec.fields["branch"], "Invalid venue item.branch.")?;
    if branch.is_empty() || branch.encode_utf16().count() > 256 {
        return Err(VenueError::BadRequest("Invalid venue item.branch.".into()));
    }
    let manifest = require_str(
        rec.fields["manifest"],
        "venue item.manifest must be sha256:<64 hex>.",
    )?;
    if !is_valid_sha256_id(manifest) {
        return Err(VenueError::BadRequest(
            "venue item.manifest must be sha256:<64 hex>.".into(),
        ));
    }
    let author = require_str(
        rec.fields["author"],
        "venue item.author must be keylog1:<64 hex>.",
    )?;
    if !is_valid_keylog_id(author) {
        return Err(VenueError::BadRequest(
            "venue item.author must be keylog1:<64 hex>.".into(),
        ));
    }

    let title = if let Some(v) = rec.fields.get("title") {
        let s = require_str(v, "venue item.title must be 1..120 characters.")?;
        if s.trim().is_empty() || s.encode_utf16().count() > 120 {
            return Err(VenueError::BadRequest(
                "venue item.title must be 1..120 characters.".into(),
            ));
        }
        Some(s.trim().to_owned())
    } else {
        None
    };

    let topic = if let Some(v) = rec.fields.get("topic") {
        let s = require_str(v, "venue item.topic must be 1..64 characters.")?;
        if s.trim().is_empty() || s.encode_utf16().count() > 64 {
            return Err(VenueError::BadRequest(
                "venue item.topic must be 1..64 characters.".into(),
            ));
        }
        Some(s.trim().to_owned())
    } else {
        None
    };

    let note = if let Some(v) = rec.fields.get("note") {
        let s = require_str(v, "venue item.note must be at most 280 characters.")?;
        if s.encode_utf16().count() > 280 {
            return Err(VenueError::BadRequest(
                "venue item.note must be at most 280 characters.".into(),
            ));
        }
        Some(s.to_owned())
    } else {
        None
    };

    let hints = if let Some(v) = rec.fields.get("hints") {
        // VEN-8: Hints MUST be closed `nodekey1:` IDs — NEVER arbitrary URLs!
        let CanonicalValue::List(list) = v else {
            return Err(VenueError::BadRequest(
                "venue item.hints must contain at most 4 nodekey1 IDs.".into(),
            ));
        };
        if list.len() > 4 {
            return Err(VenueError::BadRequest(
                "venue item.hints must contain at most 4 nodekey1 IDs.".into(),
            ));
        }
        let mut out = Vec::with_capacity(list.len());
        for h in list {
            let s = require_str(
                h,
                "Every venue item hint must be a nodekey1:<64 hex> ID (URLs are forbidden).",
            )?;
            if !is_node_key_id(s) {
                return Err(VenueError::BadRequest(
                    "Every venue item hint must be a nodekey1:<64 hex> ID (URLs are forbidden)."
                        .into(),
                ));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    let kind = if let Some(v) = rec.fields.get("kind") {
        let s = require_str(v, "Invalid venue item.kind.")?;
        let parsed = PackageKind::parse(s)
            .ok_or_else(|| VenueError::BadRequest(format!("Invalid venue item.kind: {s}")))?;
        Some(parsed)
    } else {
        None
    };

    let slug = if let Some(v) = rec.fields.get("slug") {
        let s = require_str(v, "Invalid venue item.slug.")?;
        if !is_valid_slug(s) {
            return Err(VenueError::BadRequest(format!(
                "Invalid venue item.slug: {s}"
            )));
        }
        Some(s.to_owned())
    } else {
        None
    };

    let version = if let Some(v) = rec.fields.get("version") {
        let s = require_str(v, "Invalid venue item.version.")?;
        parse_semver(s).map_err(|e| VenueError::BadRequest(e.message().to_owned()))?;
        Some(s.to_owned())
    } else {
        None
    };

    let license = if let Some(v) = rec.fields.get("license") {
        let s = require_str(v, "Invalid venue item.license.")?;
        if !is_valid_spdx_license(s) {
            return Err(VenueError::BadRequest(format!(
                "venue item.license must be a valid SPDX identifier: {s}"
            )));
        }
        Some(s.to_owned())
    } else {
        None
    };

    let tags = if let Some(v) = rec.fields.get("tags") {
        let CanonicalValue::List(list) = v else {
            return Err(VenueError::BadRequest(format!(
                "venue item.tags must contain at most {MAX_VENUE_ITEM_TAGS} tags."
            )));
        };
        if list.len() > MAX_VENUE_ITEM_TAGS {
            return Err(VenueError::BadRequest(format!(
                "venue item.tags must contain at most {MAX_VENUE_ITEM_TAGS} tags."
            )));
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(list.len());
        for t in list {
            let s = require_str(t, "Every venue item tag must be a string.")?;
            if !is_valid_tag(s) {
                return Err(VenueError::BadRequest(format!(
                    "Each venue item tag must match /^[a-z0-9][a-z0-9-]{{0,31}}$/: {s}"
                )));
            }
            if !seen.insert(s) {
                return Err(VenueError::BadRequest(format!(
                    "Duplicate venue item tag: {s}"
                )));
            }
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };

    for field in [
        Some(project),
        Some(branch),
        title.as_deref(),
        topic.as_deref(),
        note.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !is_safe_text(field) {
            return Err(VenueError::BadRequest(
                "Venue item text contains control characters.".into(),
            ));
        }
    }
    if project.trim().is_empty() || branch.trim().is_empty() {
        return Err(VenueError::BadRequest(
            "A project and branch must be named.".into(),
        ));
    }

    Ok(VenueItem {
        release: release.to_owned(),
        project: project.to_owned(),
        branch: branch.to_owned(),
        manifest: manifest.to_owned(),
        author: author.to_owned(),
        title,
        topic,
        note,
        hints,
        kind,
        slug,
        version,
        license,
        tags,
    })
}

/// Encodes a `VenueBody` into canonical `csexp1` (`map@1`) bytes matching TS `encodeRecord`.
pub fn encode_venue_body(body: &VenueBody) -> Result<Vec<u8>, VenueError> {
    let mut item_values = Vec::with_capacity(body.items.len());
    for item in &body.items {
        let mut m = BTreeMap::new();
        m.insert(
            "author".to_owned(),
            CanonicalValue::Str(item.author.clone()),
        );
        m.insert(
            "branch".to_owned(),
            CanonicalValue::Str(item.branch.clone()),
        );
        if let Some(hints) = &item.hints {
            m.insert(
                "hints".to_owned(),
                CanonicalValue::List(
                    hints
                        .iter()
                        .map(|h| CanonicalValue::Str(h.clone()))
                        .collect(),
                ),
            );
        }
        if let Some(kind) = item.kind {
            m.insert(
                "kind".to_owned(),
                CanonicalValue::Str(kind.as_str().to_owned()),
            );
        }
        if let Some(license) = &item.license {
            m.insert("license".to_owned(), CanonicalValue::Str(license.clone()));
        }
        m.insert(
            "manifest".to_owned(),
            CanonicalValue::Str(item.manifest.clone()),
        );
        if let Some(note) = &item.note {
            m.insert("note".to_owned(), CanonicalValue::Str(note.clone()));
        }
        m.insert(
            "project".to_owned(),
            CanonicalValue::Str(item.project.clone()),
        );
        m.insert(
            "release".to_owned(),
            CanonicalValue::Str(item.release.clone()),
        );
        if let Some(slug) = &item.slug {
            m.insert("slug".to_owned(), CanonicalValue::Str(slug.clone()));
        }
        if let Some(tags) = &item.tags {
            m.insert(
                "tags".to_owned(),
                CanonicalValue::List(
                    tags.iter()
                        .map(|t| CanonicalValue::Str(t.clone()))
                        .collect(),
                ),
            );
        }
        if let Some(title) = &item.title {
            m.insert("title".to_owned(), CanonicalValue::Str(title.clone()));
        }
        if let Some(topic) = &item.topic {
            m.insert("topic".to_owned(), CanonicalValue::Str(topic.clone()));
        }
        if let Some(version) = &item.version {
            m.insert("version".to_owned(), CanonicalValue::Str(version.clone()));
        }
        item_values.push(
            c_record("map@1", m).map_err(|e| VenueError::BadRequest(e.to_string()))?,
        );
    }

    let mut fields = BTreeMap::new();
    fields.insert(
        "curator".to_owned(),
        CanonicalValue::Str(body.curator.clone()),
    );
    fields.insert(
        "description".to_owned(),
        CanonicalValue::Str(body.description.clone()),
    );
    fields.insert(
        "expires".to_owned(),
        CanonicalValue::Str(body.expires.clone()),
    );
    fields.insert(
        "issued".to_owned(),
        CanonicalValue::Str(body.issued.clone()),
    );
    fields.insert("items".to_owned(), CanonicalValue::List(item_values));
    fields.insert("kind".to_owned(), CanonicalValue::Str(body.kind.clone()));
    fields.insert(
        "maxPerAuthor".to_owned(),
        CanonicalValue::Int(body.max_per_author),
    );
    fields.insert(
        "previous".to_owned(),
        match &body.previous {
            Some(p) => CanonicalValue::Str(p.clone()),
            None => CanonicalValue::Null,
        },
    );
    fields.insert("sequence".to_owned(), CanonicalValue::Int(body.sequence));
    fields.insert("title".to_owned(), CanonicalValue::Str(body.title.clone()));
    fields.insert("v".to_owned(), CanonicalValue::Int(body.v));
    fields.insert(
        "venue".to_owned(),
        match &body.venue {
            Some(v) => CanonicalValue::Str(v.clone()),
            None => CanonicalValue::Null,
        },
    );
    let root = c_record("map@1", fields).map_err(|e| VenueError::BadRequest(e.to_string()))?;
    encode_canonical(&root)
        .map_err(|e| VenueError::BadRequest(e.to_string()))
}

/// Parses and validates canonical `csexp1` bytes of an `xpscapes-venue@1` record body.
/// Matches `readVenueBody(bytes, now)` in `packages/protocol/src/modules/people/_domain/venue.ts`.
pub fn read_venue_body(bytes: &[u8], now_ms: i64) -> Result<VenueBody, VenueError> {
    if bytes.len() > MAX_VENUE_RECORD_BYTES {
        return Err(VenueError::TooLarge("Venue record exceeds 64 KiB.".into()));
    }
    let root = decode_canonical(bytes).map_err(|e| VenueError::BadRequest(e.to_string()))?;
    // Enforce exact canonical round-trip matching TS `decodeRecord`.
    let reencoded =
        encode_canonical(&root).map_err(|e| VenueError::BadRequest(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(VenueError::BadRequest(
            "The record is not in its canonical form.".into(),
        ));
    }

    let rec = read_canonical_record(&root, Some("map@1"))
        .map_err(|_| VenueError::BadRequest("venue record must be a canonical map.".into()))?;

    const REQUIRED: [&str; 12] = [
        "v",
        "kind",
        "venue",
        "sequence",
        "previous",
        "curator",
        "title",
        "description",
        "maxPerAuthor",
        "items",
        "issued",
        "expires",
    ];
    if rec.fields.len() != REQUIRED.len() || !REQUIRED.iter().all(|k| rec.fields.contains_key(*k)) {
        return Err(VenueError::BadRequest(
            "venue record must contain exact required fields.".into(),
        ));
    }

    let v = require_i64(rec.fields["v"], "Expected v:1 and kind:\"venue\".")?;
    let kind = require_str(rec.fields["kind"], "Expected v:1 and kind:\"venue\".")?;
    if v != 1 || kind != "venue" {
        return Err(VenueError::BadRequest(
            "Expected v:1 and kind:\"venue\".".into(),
        ));
    }

    let sequence = require_i64(
        rec.fields["sequence"],
        "venue sequence must be a non-negative integer.",
    )?;
    if sequence < 0 {
        return Err(VenueError::BadRequest(
            "venue sequence must be a non-negative integer.".into(),
        ));
    }
    if sequence >= MAX_VENUE_HISTORY {
        return Err(VenueError::BadRequest(format!(
            "The venue history exceeds {MAX_VENUE_HISTORY} issues."
        )));
    }

    let (venue, previous) = if sequence == 0 {
        if *rec.fields["previous"] != CanonicalValue::Null {
            return Err(VenueError::BadRequest(
                "venue sequence 0 must have previous: null.".into(),
            ));
        }
        if *rec.fields["venue"] != CanonicalValue::Null {
            return Err(VenueError::BadRequest(
                "venue sequence 0 must have venue: null (ID is derived from genesis bytes).".into(),
            ));
        }
        (None, None)
    } else {
        let prev = require_str(
            rec.fields["previous"],
            "venue sequence > 0 must reference previous stmt1:<64 hex>.",
        )?;
        if !is_valid_stmt_id(prev) {
            return Err(VenueError::BadRequest(
                "venue sequence > 0 must reference previous stmt1:<64 hex>.".into(),
            ));
        }
        let ven = require_str(
            rec.fields["venue"],
            "venue sequence > 0 must carry venue1:<64 hex>.",
        )?;
        if !is_venue_id(ven) {
            return Err(VenueError::BadRequest(
                "venue sequence > 0 must carry venue1:<64 hex>.".into(),
            ));
        }
        (Some(ven.to_owned()), Some(prev.to_owned()))
    };

    let curator = require_str(
        rec.fields["curator"],
        "Invalid curator person ID in venue record.",
    )?;
    if !is_valid_keylog_id(curator) {
        return Err(VenueError::BadRequest(
            "Invalid curator person ID in venue record.".into(),
        ));
    }

    let title = require_str(
        rec.fields["title"],
        "venue title must be 1..96 characters.",
    )?;
    if title.trim().is_empty() || title.encode_utf16().count() > 96 {
        return Err(VenueError::BadRequest(
            "venue title must be 1..96 characters.".into(),
        ));
    }
    let description = require_str(
        rec.fields["description"],
        "venue description must be at most 512 characters.",
    )?;
    if description.encode_utf16().count() > 512 {
        return Err(VenueError::BadRequest(
            "venue description must be at most 512 characters.".into(),
        ));
    }
    if !is_safe_text(title) || !is_safe_text(description) {
        return Err(VenueError::BadRequest(
            "Venue text contains control characters.".into(),
        ));
    }

    // VEN-5: maxPerAuthor must be an integer in 1..=3.
    let max_per_author = require_i64(
        rec.fields["maxPerAuthor"],
        "venue maxPerAuthor must be an integer between 1 and 3.",
    )?;
    if !(1..=3).contains(&max_per_author) {
        return Err(VenueError::BadRequest(
            "venue maxPerAuthor must be an integer between 1 and 3.".into(),
        ));
    }

    let CanonicalValue::List(raw_items) = &rec.fields["items"] else {
        return Err(VenueError::BadRequest(format!(
            "venue items must be an array of at most {MAX_VENUE_ITEMS} works."
        )));
    };
    if raw_items.len() > MAX_VENUE_ITEMS {
        return Err(VenueError::BadRequest(format!(
            "venue items must be an array of at most {MAX_VENUE_ITEMS} works."
        )));
    }

    let mut items = Vec::with_capacity(raw_items.len());
    let mut seen_releases = BTreeSet::new();
    let mut seen_manifests = BTreeSet::new();
    let mut count_by_author: BTreeMap<String, i64> = BTreeMap::new();

    for raw_item in raw_items {
        let item = parse_venue_item(raw_item)?;
        if !seen_releases.insert(item.release.clone())
            || !seen_manifests.insert(item.manifest.clone())
        {
            return Err(VenueError::BadRequest(
                "venue items must not contain duplicate release IDs or manifests.".into(),
            ));
        }
        let count = count_by_author.entry(item.author.clone()).or_insert(0);
        *count += 1;
        if *count > max_per_author {
            return Err(VenueError::BadRequest(format!(
                "Author {} exceeds venue maxPerAuthor ({max_per_author}).",
                item.author
            )));
        }
        items.push(item);
    }

    let issued = require_str(rec.fields["issued"], "Invalid ISO-8601 timestamp for venue.issued.")?;
    let expires = require_str(
        rec.fields["expires"],
        "Invalid ISO-8601 timestamp for venue.expires.",
    )?;
    let issued_ms = parse_iso_ms(issued, "venue.issued")?;
    let expires_ms = parse_iso_ms(expires, "venue.expires")?;

    if issued_ms > now_ms.saturating_add(MAX_VENUE_CLOCK_SKEW_MS) {
        return Err(VenueError::BadRequest(
            "venue issued timestamp is in the future.".into(),
        ));
    }
    if expires_ms <= issued_ms {
        return Err(VenueError::BadRequest(
            "venue expires must be strictly after issued.".into(),
        ));
    }
    if expires_ms - issued_ms > MAX_VENUE_SPAN_MS {
        return Err(VenueError::BadRequest(
            "venue validity window exceeds 30 days.".into(),
        ));
    }

    Ok(VenueBody {
        v,
        kind: kind.to_owned(),
        venue,
        sequence,
        previous,
        curator: curator.to_owned(),
        title: title.trim().to_owned(),
        description: description.to_owned(),
        max_per_author,
        items,
        issued: issued.to_owned(),
        expires: expires.to_owned(),
    })
}

/// Decodes a venue record and populates `venue` from genesis bytes when `sequence == 0`.
pub fn decode_venue_record(bytes: &[u8], now_ms: i64) -> Result<VenueRecord, VenueError> {
    let body = read_venue_body(bytes, now_ms)?;
    let venue = body
        .venue
        .clone()
        .unwrap_or_else(|| derive_venue_id_from_genesis(bytes));
    Ok(VenueRecord { body, venue })
}

/// Result of pre-verifying a venue statement's SSHSIG signature before parsing `csexp1` bytes.
#[derive(Debug, Clone)]
pub struct PreVerifiedVenue {
    pub record_bytes: Vec<u8>,
    pub normalized_key: String,
    pub pub_key: crate::sshsig::PublicKey,
}

/// Verifies the raw SSHSIG signature of a `SignedVenueStatement` BEFORE parsing `csexp1` bytes
/// (so callers such as `xpscapes-node` can run expensive cryptographic checks outside any lock).
pub fn verify_venue_signature_only(
    stmt: &SignedVenueStatement,
) -> Result<PreVerifiedVenue, VenueError> {
    if stmt.signer.signature.len() > MAX_VENUE_SIGNATURE_CHARS
        || stmt.signer.key.len() > MAX_VENUE_KEY_CHARS
    {
        return Err(VenueError::TooLarge(
            "Venue signer data is too large.".into(),
        ));
    }
    // Check base64 ceiling before decoding to avoid unbounded allocations.
    let max_b64 = MAX_VENUE_RECORD_BYTES.div_ceil(3) * 4 + 4;
    if stmt.record_bytes_base64.len() > max_b64 {
        return Err(VenueError::TooLarge("Venue record exceeds 64 KiB.".into()));
    }
    let record_bytes = decode_base64(&stmt.record_bytes_base64)
        .map_err(|_| VenueError::BadRequest("Invalid base64 in recordBytesBase64.".into()))?;
    if record_bytes.len() > MAX_VENUE_RECORD_BYTES {
        return Err(VenueError::TooLarge("Venue record exceeds 64 KiB.".into()));
    }

    let normalized_key = key_line(&stmt.signer.key)
        .map_err(|_| VenueError::BadRequest("Invalid signer public key in venue statement.".into()))?;
    let pub_key = read_public_key(&normalized_key)
        .map_err(|_| VenueError::BadRequest("Invalid signer public key in venue statement.".into()))?;

    // STRICT VERIFY-BEFORE-PARSE: always require UP (`present: true`) and UV (`verified: true`)
    // matching `apps/node/src/modules/venues/_domain/venue.ts`.
    let policy = SshSigPolicy {
        namespace: VENUE_NAMESPACE.to_owned(),
        key: pub_key.blob.clone(),
        application: XPSCAPES_APPLICATION.to_owned(),
        present: true,
        verified: true,
        counter_above: None,
    };
    match verify_signature(&stmt.signer.signature, &record_bytes, &policy) {
        SshSigResult::Valid { .. } => Ok(PreVerifiedVenue {
            record_bytes,
            normalized_key,
            pub_key,
        }),
        SshSigResult::Invalid(reason) | SshSigResult::Unsupported(reason) => Err(
            VenueError::Forbidden(format!("venue signature invalid: {reason}")),
        ),
    }
}

/// Validates a pre-signature-verified venue payload against the curator's KeyLog v2, human custody
/// rules (`meets_human_custody` + strict `Suite::is_hardware` when `require_hardware`), and sequence continuity.
pub fn validate_verified_venue_bytes<F>(
    stmt: &SignedVenueStatement,
    pre: &PreVerifiedVenue,
    previous: Option<&PreviousVenue>,
    now_ms: i64,
    require_hardware: bool,
    verify_curator: F,
) -> Result<VerifiedVenueStatement, VenueError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let record_bytes = pre.record_bytes.as_slice();
    let normalized_key = pre.normalized_key.as_str();
    let pub_key = &pre.pub_key;
    let record = decode_venue_record(record_bytes, now_ms)?;
    if venue_record_status(&record.body, now_ms) == VenueStatus::Expired {
        return Err(VenueError::BadRequest(
            "venue statement is already expired.".into(),
        ));
    }

    let curator_log = verify_curator(&record.body.curator).ok_or_else(|| {
        VenueError::Forbidden("Curator identity key log is not registered on this node.".into())
    })?;
    let stmt_id = statement_id(record_bytes);
    let entry_idx = match signer_at(
        &curator_log,
        &stmt.signer.keylog,
        normalized_key,
        &stmt_id,
        None,
    ) {
        SignerCheck::Valid(idx) => idx,
        SignerCheck::Invalid(reason) | SignerCheck::CannotVerify(reason) => {
            return Err(VenueError::Forbidden(format!(
                "Curator signer device rejected: {reason}"
            )));
        }
    };

    // Always enforce human custody against the referenced keylog entry's devices (matches TS assertHumanHardwareDevice).
    let devices_at_head = &curator_log.entries[entry_idx].entry.devices;
    if !meets_human_custody(devices_at_head, normalized_key) {
        return Err(VenueError::Forbidden(
            "Curator signer does not satisfy human custody policy for this identity.".into(),
        ));
    }

    // Strict hardware-only check (`Custody::Hardware` ONLY — never `Custody::Passkey`).
    if require_hardware && !suite_info(&pub_key.key_type).is_some_and(Suite::is_hardware) {
        return Err(VenueError::Forbidden(
            "Venue statements require a hardware-backed human signing key.".into(),
        ));
    }

    if let Some(prev) = previous {
        if record.body.curator != prev.curator {
            return Err(VenueError::Forbidden(
                "Venue curator mismatch: another person cannot overwrite this venue1 ID.".into(),
            ));
        }
        if record.body.sequence != prev.sequence + 1
            || record.body.previous.as_deref() != Some(prev.id.as_str())
        {
            return Err(VenueError::Conflict(format!(
                "Venue sequence conflict: expected sequence {} with previous {}.",
                prev.sequence + 1,
                prev.id
            )));
        }
    } else if record.body.sequence != 0 || record.body.previous.is_some() {
        return Err(VenueError::Conflict(
            "First statement for a venue must have sequence 0 and previous: null.".into(),
        ));
    }

    let canonical_b64 = encode_base64(record_bytes);
    let approx_json = canonical_b64.len()
        + normalized_key.len()
        + stmt.signer.keylog.len()
        + stmt.signer.signature.len()
        + 128;
    if approx_json > MAX_VENUE_STATEMENT_JSON_BYTES {
        return Err(VenueError::TooLarge("Venue statement is too large.".into()));
    }

    Ok(VerifiedVenueStatement {
        id: stmt_id,
        record,
        statement: SignedVenueStatement {
            record_bytes_base64: canonical_b64,
            signer: VenueSigner {
                key: normalized_key.to_owned(),
                keylog: stmt.signer.keylog.clone(),
                signature: stmt.signer.signature.clone(),
            },
        },
    })
}

/// Cryptographically verifies a curator's signed `xpscapes-venue@1` statement using
/// STRICT VERIFY-BEFORE-PARSE (SSHSIG verified over raw bytes BEFORE decoding `csexp1`).
pub fn verify_signed_venue_statement<F>(
    stmt: &SignedVenueStatement,
    previous: Option<&PreviousVenue>,
    now_ms: i64,
    require_hardware: bool,
    verify_curator: F,
) -> Result<VerifiedVenueStatement, VenueError>
where
    F: FnOnce(&str) -> Option<LogState>,
{
    let pre = verify_venue_signature_only(stmt)?;
    validate_verified_venue_bytes(
        stmt,
        &pre,
        previous,
        now_ms,
        require_hardware,
        verify_curator,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_curator() -> String {
        format!("keylog1:{}", "a".repeat(64))
    }

    fn sample_author() -> String {
        format!("keylog1:{}", "b".repeat(64))
    }

    fn sample_release() -> String {
        format!("stmt1:{}", "c".repeat(64))
    }

    fn sample_manifest() -> String {
        format!("sha256:{}", "d".repeat(64))
    }

    fn sample_node_key() -> String {
        format!("nodekey1:{}", "e".repeat(64))
    }

    fn sample_body() -> VenueBody {
        VenueBody {
            v: 1,
            kind: "venue".into(),
            venue: None,
            sequence: 0,
            previous: None,
            curator: sample_curator(),
            title: "First Live Curated Venue".into(),
            description: "Hand-picked verified Scapes.".into(),
            max_per_author: 2,
            items: vec![VenueItem {
                release: sample_release(),
                project: "first-light".into(),
                branch: "main".into(),
                manifest: sample_manifest(),
                author: sample_author(),
                title: Some("First Light".into()),
                topic: Some("ambient".into()),
                note: Some("Starter piece".into()),
                hints: Some(vec![sample_node_key()]),
                kind: None,
                slug: None,
                version: None,
                license: None,
                tags: None,
            }],
            issued: "2026-06-01T00:00:00Z".into(),
            expires: "2026-06-20T00:00:00Z".into(),
        }
    }

    #[test]
    fn genesis_id_derivation_and_round_trip() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let body = sample_body();
        let bytes = encode_venue_body(&body).unwrap();
        let expected_id = derive_venue_id_from_genesis(&bytes);
        assert!(is_venue_id(&expected_id));

        let decoded = decode_venue_record(&bytes, now_ms).unwrap();
        assert_eq!(decoded.venue, expected_id);
        assert_eq!(decoded.body.title, "First Live Curated Venue");
        assert_eq!(decoded.body.max_per_author, 2);
        assert_eq!(
            venue_record_status(&decoded.body, now_ms),
            VenueStatus::Active
        );
    }

    #[test]
    fn rejects_ven5_max_per_author_out_of_range() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let mut body = sample_body();
        body.max_per_author = 4;
        let bytes = encode_venue_body(&body).unwrap();
        let err = read_venue_body(&bytes, now_ms).unwrap_err();
        assert!(err.message().contains("maxPerAuthor"));

        body.max_per_author = 0;
        let bytes = encode_venue_body(&body).unwrap();
        assert!(read_venue_body(&bytes, now_ms).is_err());
    }

    #[test]
    fn rejects_ven8_url_in_hints() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let mut body = sample_body();
        body.items[0].hints = Some(vec!["https://evil.example/track".into()]);
        let bytes = encode_venue_body(&body).unwrap();
        let err = read_venue_body(&bytes, now_ms).unwrap_err();
        assert!(err.message().contains("nodekey1"));
    }

    #[test]
    fn rejects_span_over_30_days() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let mut body = sample_body();
        body.expires = "2026-07-05T00:00:00Z".into();
        let bytes = encode_venue_body(&body).unwrap();
        let err = read_venue_body(&bytes, now_ms).unwrap_err();
        assert!(err.message().contains("30 days"));
    }

    #[test]
    fn verify_before_parse_rejects_tampered_bytes_before_decoding() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let pub_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
        // Malformed csexp1 payload with invalid signature MUST fail with 403 Forbidden (verify-before-parse),
        // NOT 400 BadRequest from csexp1 parsing!
        let stmt = SignedVenueStatement {
            record_bytes_base64: encode_base64(b"NOT_VALID_CSEXP1_PAYLOAD"),
            signer: VenueSigner {
                key: pub_key.into(),
                keylog: sample_curator(),
                signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----".into(),
            },
        };
        let err = verify_signed_venue_statement(&stmt, None, now_ms, false, |_| None).unwrap_err();
        assert_eq!(err.http_status(), 403);
        assert!(err.message().contains("venue signature invalid"));
    }

    #[test]
    fn passkey_and_software_signers_rejected_by_hardware_and_custody_policy() {
        use crate::keylog::VerifiedKeylogEntry;
        use crate::keylog_form::KeylogEntry;
        use crate::sshsig::{PublicKey, SK_ED25519, WEBAUTHN_SK_P256};

        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let body = sample_body();
        let bytes = encode_venue_body(&body).unwrap();
        let passkey_line = "webauthn-sk-ecdsa-sha2-nistp256@openssh.com AAAAK3dlYmF1dGhuLXNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20AAAAIbmlzdHAyNTYAAABBBMN7+8UWMwhWcBl6P489tu0oqK4OIo4AkLdqDTbFzz884bw6zfNzTYZVr2aaLJ5//8Fnyw+hDWK6HA/OORVZu4MAAAAJbG9jYWxob3N0".to_owned();
        let hw_line = "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAILASgAxPPax8/ZUcmlai2vQ7dvWk0X6eMQNXTT3K1asMAAAADHNzaDp4cHNjYXBlcw==".to_owned();
        let _ = SK_ED25519;

        // Identity with ONLY a passkey still cannot satisfy `require_hardware = true`!
        let passkey_log = LogState {
            person: body.curator.clone(),
            head: body.curator.clone(),
            entries: vec![VerifiedKeylogEntry {
                id: body.curator.clone(),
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
        let stmt = SignedVenueStatement {
            record_bytes_base64: encode_base64(&bytes),
            signer: VenueSigner {
                key: passkey_line.clone(),
                keylog: body.curator.clone(),
                signature: "dummy".into(),
            },
        };
        let pre = PreVerifiedVenue {
            record_bytes: bytes,
            normalized_key: passkey_line,
            pub_key: PublicKey {
                key_type: WEBAUTHN_SK_P256.into(),
                blob: vec![],
            },
        };
        let err = validate_verified_venue_bytes(
            &stmt,
            &pre,
            None,
            now_ms,
            true,
            |_| Some(passkey_log.clone()),
        )
        .unwrap_err();
        assert_eq!(err.http_status(), 403);
        assert!(err.message().contains("hardware-backed"));

        // Identity that has a hardware device MUST reject passkey even when `require_hardware = false` (`meets_human_custody`)!
        let mut mixed_log = passkey_log;
        mixed_log.entries[0].entry.devices.push(hw_line);
        let err2 = validate_verified_venue_bytes(
            &stmt,
            &pre,
            None,
            now_ms,
            false,
            |_| Some(mixed_log),
        )
        .unwrap_err();
        assert_eq!(err2.http_status(), 403);
        assert!(err2.message().contains("human custody"));
    }

    #[test]
    fn multi_artifact_venue_item_roundtrips_and_preserves_legacy_bytes() {
        let now_ms = parse_iso_ms("2026-06-02T00:00:00Z", "now").unwrap();
        let legacy = sample_body();
        let legacy_bytes = encode_venue_body(&legacy).unwrap();
        // Legacy items MUST NOT emit any optional package keys when None.
        let legacy_str = String::from_utf8_lossy(&legacy_bytes);
        assert!(!legacy_str.contains("4:kslug"));
        assert!(!legacy_str.contains("7:kversion"));
        assert!(!legacy_str.contains("7:klicense"));
        assert!(!legacy_str.contains("4:ktags"));

        let mut multi = sample_body();
        multi.items[0].kind = Some(PackageKind::Skill);
        multi.items[0].slug = Some("pal-lighting-skill".into());
        multi.items[0].version = Some("1.0.0".into());
        multi.items[0].license = Some("CC-BY-4.0".into());
        multi.items[0].tags = Some(vec!["lighting".into(), "skill".into()]);
        let multi_bytes = encode_venue_body(&multi).unwrap();
        let decoded = decode_venue_record(&multi_bytes, now_ms).unwrap();
        assert_eq!(decoded.body.items[0].kind, Some(PackageKind::Skill));
        assert_eq!(
            decoded.body.items[0].slug.as_deref(),
            Some("pal-lighting-skill")
        );
        assert_eq!(decoded.body.items[0].version.as_deref(), Some("1.0.0"));
        assert_eq!(decoded.body.items[0].license.as_deref(), Some("CC-BY-4.0"));
        assert_eq!(
            decoded.body.items[0].tags.as_deref(),
            Some(&["lighting".to_owned(), "skill".to_owned()][..])
        );

        // Malformed license (space) or >12 tags or SemVer +build rejected!
        let mut bad_lic = multi.clone();
        bad_lic.items[0].license = Some("Not A License".into());
        let bad_bytes = encode_venue_body(&bad_lic).unwrap();
        assert!(read_venue_body(&bad_bytes, now_ms).is_err());

        let mut bad_tags = multi.clone();
        bad_tags.items[0].tags = Some((0..13).map(|i| format!("t-{i}")).collect());
        let bad_tag_bytes = encode_venue_body(&bad_tags).unwrap();
        assert!(read_venue_body(&bad_tag_bytes, now_ms).is_err());

        let mut bad_ver = multi.clone();
        bad_ver.items[0].version = Some("1.0.0+build.1".into());
        let bad_ver_bytes = encode_venue_body(&bad_ver).unwrap();
        assert!(read_venue_body(&bad_ver_bytes, now_ms).is_err());
    }
}
