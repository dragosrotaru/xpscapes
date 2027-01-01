//! Deterministic Lockfiles (`xpscapes-lock@1`) and Safe Lock Update Planning.
//!
//! 100% pure Rust `std` with zero external dependencies, matching
//! `packages/protocol/src/modules/ecosystem/_domain/lock.ts` BIT-FOR-BIT:
//! - `LOCK_FORMAT = "xpscapes-lock@1"`
//! - `MAX_LOCK_ENTRIES = 256`, `MAX_LOCK_CHANNELS = 64`, `MAX_LOCK_NODE_HINTS = 8`, `MAX_LOCK_BYTES = 512 KiB`
//! - `channels`: `BTreeMap<String, LockChannel>` (`{ venue, label?, nodeHints? }`)
//! - Strict cross-field invariant checking (`venueIssue` requires `venue`, ref/channel/author/name consistency,
//!   `attribution.person == author`, no conflicting digests for same `(author, name, version)`)
//! - `plan_lock_update` & `apply_lock_update_plan` matching TS `planLockUpdate` / `applyLockUpdatePlan`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::codec::{parse_json, JsonValue};
use crate::pkg::{
    classify_semver_update, is_safe_single_line_text, is_valid_channel_alias, is_valid_slug,
    is_valid_spdx_license, parse_attribution_json, parse_package_ref, parse_semver,
    satisfies_semver_range, PackageAttribution, PackageKind, PackageRef, SemverUpdate,
};
use crate::sha256::{
    is_valid_keylog_id, is_valid_sha256_id, is_valid_stmt_id, is_valid_tree_id,
};
use crate::venue::{is_node_key_id, is_venue_id};

pub const LOCK_FORMAT: &str = "xpscapes-lock@1";
pub const MAX_LOCK_ENTRIES: usize = 256;
pub const MAX_LOCK_CHANNELS: usize = 64;
pub const MAX_LOCK_NODE_HINTS: usize = 8;
pub const MAX_LOCK_BYTES: usize = 512 * 1024;

const FORBIDDEN_MAP_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockError {
    TooLarge(String),
    BadRequest(String),
    Conflict(String),
}

impl LockError {
    pub fn message(&self) -> &str {
        match self {
            Self::TooLarge(m) | Self::BadRequest(m) | Self::Conflict(m) => m,
        }
    }
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for LockError {}

/// Exact match for TS `LockChannel`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockChannel {
    pub venue: String,
    pub label: Option<String>,
    pub node_hints: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockEntry {
    pub pkg_ref: String,
    pub name: String,
    pub kind: PackageKind,
    pub version: String,
    pub author: String,
    pub release: String,
    pub tree: String,
    pub manifest: String,
    pub license: String,
    pub attribution: PackageAttribution,
    pub venue: Option<String>,
    pub venue_issue: Option<String>,
    pub channel: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lockfile {
    pub format: String,
    pub channels: BTreeMap<String, LockChannel>,
    pub packages: Vec<LockEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorHandoverEvidence {
    pub from_author: String,
    pub to_author: String,
    pub rotation: String,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockUpdateCandidate {
    pub entry: LockEntry,
    pub handover: Option<AuthorHandoverEvidence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockUpdateBlockReason {
    AuthorKeySwap,
    Downgrade,
    DigestMismatchSameVersion,
    KindMismatch,
    NameMismatch,
    RangeMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockUpdateAction {
    Add {
        pkg_ref: String,
        candidate: LockEntry,
    },
    Unchanged {
        pkg_ref: String,
        current: LockEntry,
    },
    Update {
        pkg_ref: String,
        change: SemverUpdate,
        current: LockEntry,
        candidate: LockEntry,
        requires_explicit_approval: bool,
        handover_rotation: Option<String>,
    },
    Blocked {
        pkg_ref: String,
        reason: LockUpdateBlockReason,
        change: Option<SemverUpdate>,
        current: Option<LockEntry>,
        candidate: LockEntry,
        message: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LockUpdateSummary {
    pub add: usize,
    pub unchanged: usize,
    pub patch: usize,
    pub minor: usize,
    pub major: usize,
    pub blocked: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockUpdatePlan {
    pub actions: Vec<LockUpdateAction>,
    pub has_blocked: bool,
    pub summary: LockUpdateSummary,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LockUpdateOptions {
    pub ranges: BTreeMap<String, String>,
}

fn json_obj_checked<'a>(
    val: &'a JsonValue,
    allowed: &[&str],
    context: &str,
) -> Result<BTreeMap<&'a str, &'a JsonValue>, LockError> {
    let Some(entries) = val.as_object() else {
        return Err(LockError::BadRequest(format!(
            "{context} must be a JSON object."
        )));
    };
    let mut map = BTreeMap::new();
    for (k, v) in entries {
        if !is_safe_single_line_text(k) {
            return Err(LockError::BadRequest(format!("Invalid key in {context}.")));
        }
        if !allowed.contains(&k.as_str()) {
            return Err(LockError::BadRequest(format!(
                "Unexpected field in {context}: {k}"
            )));
        }
        if map.insert(k.as_str(), v).is_some() {
            return Err(LockError::BadRequest(format!(
                "Duplicate field in {context}: {k}"
            )));
        }
    }
    Ok(map)
}

fn req_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<&'a str, LockError> {
    let Some(v) = map.get(key) else {
        return Err(LockError::BadRequest(format!(
            "Missing field in {context}: {key}"
        )));
    };
    v.as_str()
        .ok_or_else(|| LockError::BadRequest(format!("{context}.{key} must be a string.")))
}

/// Strictly rejects JSON `null` for optional string fields (matching TS `!== undefined`).
fn opt_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<Option<&'a str>, LockError> {
    let Some(v) = map.get(key) else {
        return Ok(None);
    };
    v.as_str()
        .map(Some)
        .ok_or_else(|| LockError::BadRequest(format!("{context}.{key} must be a string.")))
}

fn validate_lock_channel(ch: &LockChannel, alias: &str) -> Result<(), LockError> {
    if FORBIDDEN_MAP_KEYS.contains(&alias) || !is_valid_channel_alias(alias) {
        return Err(LockError::BadRequest(format!(
            "Invalid channel alias in lockfile.channels: {alias}"
        )));
    }
    if !is_venue_id(&ch.venue) {
        return Err(LockError::BadRequest(format!(
            "lock channel \"{alias}\".venue must be venue1:<64 hex>."
        )));
    }
    if let Some(label) = &ch.label {
        if label.trim().is_empty()
            || label != label.trim()
            || label.encode_utf16().count() > 120
            || !is_safe_single_line_text(label)
        {
            return Err(LockError::BadRequest(format!(
                "lock channel \"{alias}\".label must be 1..120 safe characters without leading/trailing whitespace."
            )));
        }
    }
    if let Some(hints) = &ch.node_hints {
        if hints.len() > MAX_LOCK_NODE_HINTS {
            return Err(LockError::BadRequest(format!(
                "lock channel \"{alias}\".nodeHints must contain at most {MAX_LOCK_NODE_HINTS} nodekey1 IDs."
            )));
        }
        let mut seen = BTreeSet::new();
        for h in hints {
            if !is_node_key_id(h) {
                return Err(LockError::BadRequest(format!(
                    "lock channel \"{alias}\".nodeHints entries must be nodekey1:<64 hex> IDs (URLs are forbidden)."
                )));
            }
            if !seen.insert(h.as_str()) {
                return Err(LockError::BadRequest(format!(
                    "Duplicate node hint in channel \"{alias}\": {h}"
                )));
            }
        }
    }
    Ok(())
}

fn parse_lock_channel_json(val: &JsonValue, alias: &str) -> Result<LockChannel, LockError> {
    const ALLOWED: [&str; 3] = ["venue", "label", "nodeHints"];
    let ctx = format!("lock channel \"{alias}\"");
    let map = json_obj_checked(val, &ALLOWED, &ctx)?;
    let venue = req_str(&map, "venue", &ctx)?.to_owned();
    let label = opt_str(&map, "label", &ctx)?.map(str::to_owned);
    let node_hints = if let Some(nh) = map.get("nodeHints") {
        let Some(arr) = nh.as_array() else {
            return Err(LockError::BadRequest(format!(
                "{ctx}.nodeHints must be an array of nodekey1 IDs."
            )));
        };
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(s) = item.as_str() else {
                return Err(LockError::BadRequest(format!(
                    "{ctx}.nodeHints entries must be nodekey1:<64 hex> IDs."
                )));
            };
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };
    let ch = LockChannel {
        venue,
        label,
        node_hints,
    };
    validate_lock_channel(&ch, alias)?;
    Ok(ch)
}

fn validate_lock_entry(
    entry: &LockEntry,
    channels: Option<&BTreeMap<String, LockChannel>>,
) -> Result<(), LockError> {
    let parsed_ref = parse_package_ref(&entry.pkg_ref)
        .map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    if !is_valid_slug(&entry.name) {
        return Err(LockError::BadRequest(format!(
            "lock entry.name must be a valid package slug: {}",
            entry.name
        )));
    }
    parse_semver(&entry.version).map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    if !is_valid_keylog_id(&entry.author) {
        return Err(LockError::BadRequest(
            "lock entry.author must be keylog1:<64 hex>.".into(),
        ));
    }
    if !is_valid_stmt_id(&entry.release) {
        return Err(LockError::BadRequest(
            "lock entry.release must be stmt1:<64 hex>.".into(),
        ));
    }
    if !is_valid_tree_id(&entry.tree) {
        return Err(LockError::BadRequest(
            "lock entry.tree must be tree1:<64 hex>.".into(),
        ));
    }
    if !is_valid_sha256_id(&entry.manifest) {
        return Err(LockError::BadRequest(
            "lock entry.manifest must be sha256:<64 hex>.".into(),
        ));
    }
    if !is_valid_spdx_license(&entry.license) {
        return Err(LockError::BadRequest(format!(
            "lock entry.license must be a valid SPDX identifier: {}",
            entry.license
        )));
    }
    if let Some(p) = &entry.attribution.person {
        if p != &entry.author {
            return Err(LockError::BadRequest(
                "lock entry.attribution.person must match lock entry.author when set.".into(),
            ));
        }
    }
    if let Some(v) = &entry.venue {
        if !is_venue_id(v) {
            return Err(LockError::BadRequest(
                "lock entry.venue must be venue1:<64 hex>.".into(),
            ));
        }
    }
    if let Some(vi) = &entry.venue_issue {
        if !is_valid_stmt_id(vi) {
            return Err(LockError::BadRequest(
                "lock entry.venueIssue must be stmt1:<64 hex>.".into(),
            ));
        }
        if entry.venue.is_none() {
            return Err(LockError::BadRequest(
                "lock entry.venueIssue requires lock entry.venue.".into(),
            ));
        }
    }
    if let Some(ch) = &entry.channel {
        if !is_valid_channel_alias(ch) {
            return Err(LockError::BadRequest(format!(
                "lock entry.channel must be a valid channel alias: {ch}"
            )));
        }
    }

    // Cross-field ref invariants matching TS `readLockEntry`.
    match &parsed_ref {
        PackageRef::Alias { channel, slug } => {
            if slug != &entry.name {
                return Err(LockError::BadRequest(format!(
                    "lock entry.ref slug \"{slug}\" does not match name \"{}\".",
                    entry.name
                )));
            }
            if let Some(ec) = &entry.channel {
                if ec != channel {
                    return Err(LockError::BadRequest(format!(
                        "lock entry.channel \"{ec}\" does not match ref channel \"{channel}\"."
                    )));
                }
            }
        }
        PackageRef::Canonical { author, slug } => {
            if slug != &entry.name || author != &entry.author {
                return Err(LockError::BadRequest(
                    "Canonical lock entry.ref must match entry.author and entry.name.".into(),
                ));
            }
        }
        PackageRef::Digest { .. } => {}
    }

    let effective_channel = entry.channel.as_deref().or(match &parsed_ref {
        PackageRef::Alias { channel, .. } => Some(channel.as_str()),
        _ => None,
    });
    if let (Some(ec), Some(chs), Some(ev)) = (effective_channel, channels, entry.venue.as_deref()) {
        if let Some(ch_def) = chs.get(ec) {
            if ev != ch_def.venue {
                return Err(LockError::BadRequest(format!(
                    "lock entry.venue does not match declared channel \"{ec}\" venue."
                )));
            }
        }
    }
    Ok(())
}

fn validate_lockfile(lock: &Lockfile) -> Result<(), LockError> {
    if lock.format != LOCK_FORMAT {
        return Err(LockError::BadRequest(format!(
            "lockfile.format must be \"{LOCK_FORMAT}\"."
        )));
    }
    if lock.channels.len() > MAX_LOCK_CHANNELS {
        return Err(LockError::BadRequest(format!(
            "lockfile.channels must contain at most {MAX_LOCK_CHANNELS} entries."
        )));
    }
    for (alias, ch) in &lock.channels {
        validate_lock_channel(ch, alias)?;
    }
    if lock.packages.len() > MAX_LOCK_ENTRIES {
        return Err(LockError::BadRequest(format!(
            "lockfile.packages must be an array of at most {MAX_LOCK_ENTRIES} entries."
        )));
    }
    let mut seen_refs = BTreeSet::new();
    let mut digest_by_identity: BTreeMap<(&str, &str, &str), (&str, &str, &str)> = BTreeMap::new();
    for entry in &lock.packages {
        validate_lock_entry(entry, Some(&lock.channels))?;
        if !seen_refs.insert(entry.pkg_ref.as_str()) {
            return Err(LockError::BadRequest(format!(
                "Duplicate package ref in lockfile.packages: {}",
                entry.pkg_ref
            )));
        }
        let id_key = (
            entry.author.as_str(),
            entry.name.as_str(),
            entry.version.as_str(),
        );
        let tuple = (
            entry.release.as_str(),
            entry.tree.as_str(),
            entry.manifest.as_str(),
        );
        if let Some(&prev) = digest_by_identity.get(&id_key) {
            if prev != tuple {
                return Err(LockError::BadRequest(format!(
                    "Conflicting digests in lockfile.packages for ({}, {}, {}).",
                    entry.author, entry.name, entry.version
                )));
            }
        } else {
            digest_by_identity.insert(id_key, tuple);
        }
    }
    Ok(())
}

/// Strictly parses and validates an `xpscapes-lock@1` JSON lockfile matching TS `readLockfileBytes`.
pub fn read_lockfile_json(json_str: &str) -> Result<Lockfile, LockError> {
    if json_str.len() > MAX_LOCK_BYTES {
        return Err(LockError::TooLarge(format!(
            "Lockfile exceeds {MAX_LOCK_BYTES} bytes."
        )));
    }
    if json_str.starts_with('\u{FEFF}') {
        return Err(LockError::BadRequest(
            "Lockfile must not contain a UTF-8 BOM.".into(),
        ));
    }
    let root = parse_json(json_str)
        .map_err(|e| LockError::BadRequest(format!("Invalid lockfile JSON: {e}")))?;

    const ALLOWED: [&str; 3] = ["format", "channels", "packages"];
    let map = json_obj_checked(&root, &ALLOWED, "lockfile")?;

    let format = req_str(&map, "format", "lockfile")?;
    if format != LOCK_FORMAT {
        return Err(LockError::BadRequest(format!(
            "lockfile.format must be \"{LOCK_FORMAT}\"."
        )));
    }

    let ch_val = map
        .get("channels")
        .ok_or_else(|| LockError::BadRequest("Missing field in lockfile: channels".into()))?;
    let Some(ch_entries) = ch_val.as_object() else {
        return Err(LockError::BadRequest(
            "lockfile.channels must be an object.".into(),
        ));
    };
    if ch_entries.len() > MAX_LOCK_CHANNELS {
        return Err(LockError::BadRequest(format!(
            "lockfile.channels must contain at most {MAX_LOCK_CHANNELS} entries."
        )));
    }
    let mut channels = BTreeMap::new();
    for (ch_name, ch_obj) in ch_entries {
        let ch = parse_lock_channel_json(ch_obj, ch_name)?;
        if channels.insert(ch_name.clone(), ch).is_some() {
            return Err(LockError::BadRequest(format!(
                "Duplicate channel in lockfile: {ch_name}"
            )));
        }
    }

    let pkgs_val = map
        .get("packages")
        .ok_or_else(|| LockError::BadRequest("Missing field in lockfile: packages".into()))?;
    let Some(pkgs_arr) = pkgs_val.as_array() else {
        return Err(LockError::BadRequest(
            "lockfile.packages must be an array.".into(),
        ));
    };
    if pkgs_arr.len() > MAX_LOCK_ENTRIES {
        return Err(LockError::BadRequest(format!(
            "lockfile.packages must be an array of at most {MAX_LOCK_ENTRIES} entries."
        )));
    }

    const ENTRY_ALLOWED: [&str; 13] = [
        "ref",
        "name",
        "kind",
        "version",
        "author",
        "release",
        "tree",
        "manifest",
        "license",
        "attribution",
        "venue",
        "venueIssue",
        "channel",
    ];
    let mut packages = Vec::with_capacity(pkgs_arr.len());
    for item in pkgs_arr {
        let em = json_obj_checked(item, &ENTRY_ALLOWED, "lock entry")?;
        let pkg_ref = req_str(&em, "ref", "lock entry")?;
        let name = req_str(&em, "name", "lock entry")?;
        let kind_str = req_str(&em, "kind", "lock entry")?;
        let kind = PackageKind::parse(kind_str).ok_or_else(|| {
            LockError::BadRequest(format!("lock entry.kind is invalid: {kind_str}"))
        })?;
        let version = req_str(&em, "version", "lock entry")?;
        let author = req_str(&em, "author", "lock entry")?;
        let release = req_str(&em, "release", "lock entry")?;
        let tree = req_str(&em, "tree", "lock entry")?;
        let manifest = req_str(&em, "manifest", "lock entry")?;
        let license = req_str(&em, "license", "lock entry")?;
        let attr_val = em
            .get("attribution")
            .ok_or_else(|| LockError::BadRequest("Missing field in lock entry: attribution".into()))?;
        let attribution = parse_attribution_json(attr_val)
            .map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
        let venue = opt_str(&em, "venue", "lock entry")?.map(str::to_owned);
        let venue_issue = opt_str(&em, "venueIssue", "lock entry")?.map(str::to_owned);
        let channel = opt_str(&em, "channel", "lock entry")?.map(str::to_owned);

        packages.push(LockEntry {
            pkg_ref: pkg_ref.to_owned(),
            name: name.to_owned(),
            kind,
            version: version.to_owned(),
            author: author.to_owned(),
            release: release.to_owned(),
            tree: tree.to_owned(),
            manifest: manifest.to_owned(),
            license: license.to_owned(),
            attribution,
            venue,
            venue_issue,
            channel,
        });
    }

    let lock = Lockfile {
        format: format.to_owned(),
        channels,
        packages,
    };
    validate_lockfile(&lock)?;
    Ok(lock)
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    out.push_str(&escape_json(s));
    out.push('"');
}

/// Deterministically serializes an `xpscapes-lock@1` lockfile matching TS `serializeLockfile` BIT-FOR-BIT!
pub fn serialize_lockfile_json(lock: &Lockfile) -> Result<String, LockError> {
    validate_lockfile(lock)?;
    let mut sorted_pkgs = lock.packages.clone();
    sorted_pkgs.sort_by(|a, b| a.pkg_ref.as_bytes().cmp(b.pkg_ref.as_bytes()));

    let mut out = String::new();
    out.push_str("{\n  \"format\": ");
    push_json_str(&mut out, &lock.format);
    out.push_str(",\n  \"channels\": {");
    if !lock.channels.is_empty() {
        out.push('\n');
        for (i, (alias, ch)) in lock.channels.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            out.push_str("    ");
            push_json_str(&mut out, alias);
            out.push_str(": {\n      \"venue\": ");
            push_json_str(&mut out, &ch.venue);
            if let Some(label) = &ch.label {
                out.push_str(",\n      \"label\": ");
                push_json_str(&mut out, label);
            }
            if let Some(hints) = &ch.node_hints {
                let mut sorted_hints = hints.clone();
                sorted_hints.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
                out.push_str(",\n      \"nodeHints\": [");
                if !sorted_hints.is_empty() {
                    out.push('\n');
                    for (hi, h) in sorted_hints.iter().enumerate() {
                        if hi > 0 {
                            out.push_str(",\n");
                        }
                        out.push_str("        ");
                        push_json_str(&mut out, h);
                    }
                    out.push_str("\n      ]");
                } else {
                    out.push(']');
                }
            }
            out.push_str("\n    }");
        }
        out.push_str("\n  }");
    } else {
        out.push('}');
    }

    out.push_str(",\n  \"packages\": [");
    if !sorted_pkgs.is_empty() {
        out.push('\n');
        for (i, p) in sorted_pkgs.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            out.push_str("    {\n");
            out.push_str("      \"ref\": ");
            push_json_str(&mut out, &p.pkg_ref);
            out.push_str(",\n      \"name\": ");
            push_json_str(&mut out, &p.name);
            out.push_str(",\n      \"kind\": ");
            push_json_str(&mut out, p.kind.as_str());
            out.push_str(",\n      \"version\": ");
            push_json_str(&mut out, &p.version);
            out.push_str(",\n      \"author\": ");
            push_json_str(&mut out, &p.author);
            out.push_str(",\n      \"release\": ");
            push_json_str(&mut out, &p.release);
            out.push_str(",\n      \"tree\": ");
            push_json_str(&mut out, &p.tree);
            out.push_str(",\n      \"manifest\": ");
            push_json_str(&mut out, &p.manifest);
            out.push_str(",\n      \"license\": ");
            push_json_str(&mut out, &p.license);
            out.push_str(",\n      \"attribution\": {\n        \"author\": ");
            push_json_str(&mut out, &p.attribution.author);
            if let Some(person) = &p.attribution.person {
                out.push_str(",\n        \"person\": ");
                push_json_str(&mut out, person);
            }
            if let Some(sources) = &p.attribution.sources {
                out.push_str(",\n        \"sources\": [");
                if !sources.is_empty() {
                    out.push('\n');
                    for (si, src) in sources.iter().enumerate() {
                        if si > 0 {
                            out.push_str(",\n");
                        }
                        out.push_str("          {\n            \"label\": ");
                        push_json_str(&mut out, &src.label);
                        if let Some(a) = &src.author {
                            out.push_str(",\n            \"author\": ");
                            push_json_str(&mut out, a);
                        }
                        if let Some(u) = &src.url {
                            out.push_str(",\n            \"url\": ");
                            push_json_str(&mut out, u);
                        }
                        out.push_str(",\n            \"license\": ");
                        push_json_str(&mut out, &src.license);
                        out.push_str("\n          }");
                    }
                    out.push_str("\n        ]");
                } else {
                    out.push(']');
                }
            }
            out.push_str("\n      }");

            if let Some(v) = &p.venue {
                out.push_str(",\n      \"venue\": ");
                push_json_str(&mut out, v);
            }
            if let Some(vi) = &p.venue_issue {
                out.push_str(",\n      \"venueIssue\": ");
                push_json_str(&mut out, vi);
            }
            if let Some(ch) = &p.channel {
                out.push_str(",\n      \"channel\": ");
                push_json_str(&mut out, ch);
            }
            out.push_str("\n    }");
        }
        out.push_str("\n  ]");
    } else {
        out.push(']');
    }
    out.push_str("\n}\n");

    if out.len() > MAX_LOCK_BYTES {
        return Err(LockError::TooLarge(format!(
            "Serialized lockfile exceeds {MAX_LOCK_BYTES} bytes."
        )));
    }
    Ok(out)
}

fn has_valid_handover(
    handover: Option<&AuthorHandoverEvidence>,
    from_author: &str,
    to_author: &str,
) -> Option<String> {
    let h = handover?;
    if h.verified
        && h.from_author == from_author
        && h.to_author == to_author
        && is_valid_stmt_id(&h.rotation)
    {
        Some(h.rotation.clone())
    } else {
        None
    }
}

/// Plans updates against `lock`, matching TS `planLockUpdate` BIT-FOR-BIT:
/// - Blocks silent author key swaps without verified `stmt1:` handover evidence
/// - Blocks name mismatches and kind mismatches
/// - Blocks version downgrades and same-version digest swaps
/// - Enforces declared SemVer `ranges` on BOTH newly added and updated packages!
pub fn plan_lock_update(
    lock: &Lockfile,
    candidates: &[LockUpdateCandidate],
    options: Option<&LockUpdateOptions>,
) -> Result<LockUpdatePlan, LockError> {
    validate_lockfile(lock)?;
    let mut current_by_ref: BTreeMap<&str, &LockEntry> = BTreeMap::new();
    for entry in &lock.packages {
        current_by_ref.insert(entry.pkg_ref.as_str(), entry);
    }

    let mut validated: Vec<&LockUpdateCandidate> = Vec::with_capacity(candidates.len());
    for c in candidates {
        validate_lock_entry(&c.entry, Some(&lock.channels))?;
        validated.push(c);
    }
    validated.sort_by(|a, b| a.entry.pkg_ref.as_bytes().cmp(b.entry.pkg_ref.as_bytes()));

    let mut seen = BTreeSet::new();
    let mut actions = Vec::with_capacity(validated.len());
    let mut summary = LockUpdateSummary::default();

    for cand_wrap in validated {
        let candidate = &cand_wrap.entry;
        if !seen.insert(candidate.pkg_ref.as_str()) {
            return Err(LockError::BadRequest(format!(
                "Duplicate update candidate for ref: {}",
                candidate.pkg_ref
            )));
        }
        let declared_range = options
            .and_then(|o| o.ranges.get(&candidate.pkg_ref))
            .map(String::as_str);

        let cand_ver = parse_semver(&candidate.version)
            .map_err(|e| LockError::BadRequest(e.message().to_owned()))?;

        let Some(&current) = current_by_ref.get(candidate.pkg_ref.as_str()) else {
            if let Some(range) = declared_range {
                if !satisfies_semver_range(&cand_ver, range) {
                    summary.blocked += 1;
                    actions.push(LockUpdateAction::Blocked {
                        pkg_ref: candidate.pkg_ref.clone(),
                        reason: LockUpdateBlockReason::RangeMismatch,
                        change: None,
                        current: None,
                        candidate: candidate.clone(),
                        message: format!(
                            "Version {} does not satisfy declared range \"{range}\".",
                            candidate.version
                        ),
                    });
                    continue;
                }
            }
            summary.add += 1;
            actions.push(LockUpdateAction::Add {
                pkg_ref: candidate.pkg_ref.clone(),
                candidate: candidate.clone(),
            });
            continue;
        };

        // 1. KeyLog / author continuity check (refuse silent author key swap!).
        let handover_rotation = if candidate.author != current.author {
            match has_valid_handover(
                cand_wrap.handover.as_ref(),
                &current.author,
                &candidate.author,
            ) {
                Some(rot) => Some(rot),
                None => {
                    summary.blocked += 1;
                    actions.push(LockUpdateAction::Blocked {
                        pkg_ref: candidate.pkg_ref.clone(),
                        reason: LockUpdateBlockReason::AuthorKeySwap,
                        change: None,
                        current: Some(current.clone()),
                        candidate: candidate.clone(),
                        message: format!(
                            "Author key changed from {} to {} without verified owner handover evidence.",
                            current.author, candidate.author
                        ),
                    });
                    continue;
                }
            }
        } else {
            None
        };

        // 2. Name & kind continuity.
        if candidate.name != current.name {
            summary.blocked += 1;
            actions.push(LockUpdateAction::Blocked {
                pkg_ref: candidate.pkg_ref.clone(),
                reason: LockUpdateBlockReason::NameMismatch,
                change: None,
                current: Some(current.clone()),
                candidate: candidate.clone(),
                message: format!(
                    "Package slug changed from \"{}\" to \"{}\".",
                    current.name, candidate.name
                ),
            });
            continue;
        }
        if candidate.kind != current.kind {
            summary.blocked += 1;
            actions.push(LockUpdateAction::Blocked {
                pkg_ref: candidate.pkg_ref.clone(),
                reason: LockUpdateBlockReason::KindMismatch,
                change: None,
                current: Some(current.clone()),
                candidate: candidate.clone(),
                message: format!(
                    "Package kind changed from \"{}\" to \"{}\".",
                    current.kind, candidate.kind
                ),
            });
            continue;
        }

        // 3. SemVer classification + equivocation / downgrade refusal.
        let curr_ver = parse_semver(&current.version)
            .map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
        let change = classify_semver_update(&curr_ver, &cand_ver);

        match change {
            SemverUpdate::Same => {
                if candidate.release == current.release
                    && candidate.tree == current.tree
                    && candidate.manifest == current.manifest
                {
                    summary.unchanged += 1;
                    actions.push(LockUpdateAction::Unchanged {
                        pkg_ref: candidate.pkg_ref.clone(),
                        current: current.clone(),
                    });
                } else {
                    summary.blocked += 1;
                    actions.push(LockUpdateAction::Blocked {
                        pkg_ref: candidate.pkg_ref.clone(),
                        reason: LockUpdateBlockReason::DigestMismatchSameVersion,
                        change: Some(change),
                        current: Some(current.clone()),
                        candidate: candidate.clone(),
                        message: format!(
                            "Version {} already locked to a different release, tree, or manifest digest.",
                            candidate.version
                        ),
                    });
                }
            }
            SemverUpdate::Downgrade => {
                summary.blocked += 1;
                actions.push(LockUpdateAction::Blocked {
                    pkg_ref: candidate.pkg_ref.clone(),
                    reason: LockUpdateBlockReason::Downgrade,
                    change: Some(change),
                    current: Some(current.clone()),
                    candidate: candidate.clone(),
                    message: format!(
                        "Refusing version downgrade from {} to {}.",
                        current.version, candidate.version
                    ),
                });
            }
            SemverUpdate::Patch | SemverUpdate::Minor | SemverUpdate::Major => {
                if let Some(range) = declared_range {
                    if !satisfies_semver_range(&cand_ver, range) {
                        summary.blocked += 1;
                        actions.push(LockUpdateAction::Blocked {
                            pkg_ref: candidate.pkg_ref.clone(),
                            reason: LockUpdateBlockReason::RangeMismatch,
                            change: Some(change),
                            current: Some(current.clone()),
                            candidate: candidate.clone(),
                            message: format!(
                                "Version {} does not satisfy declared range \"{range}\".",
                                candidate.version
                            ),
                        });
                        continue;
                    }
                }
                match change {
                    SemverUpdate::Patch => summary.patch += 1,
                    SemverUpdate::Minor => summary.minor += 1,
                    SemverUpdate::Major => summary.major += 1,
                    _ => {}
                }
                let requires_explicit_approval =
                    change == SemverUpdate::Major || handover_rotation.is_some();
                actions.push(LockUpdateAction::Update {
                    pkg_ref: candidate.pkg_ref.clone(),
                    change,
                    current: current.clone(),
                    candidate: candidate.clone(),
                    requires_explicit_approval,
                    handover_rotation,
                });
            }
        }
    }

    let has_blocked = summary.blocked > 0;
    Ok(LockUpdatePlan {
        actions,
        has_blocked,
        summary,
    })
}

/// Applies a verified non-blocked `LockUpdatePlan` to `lock`, enforcing `allow_major` and `allow_handover`.
pub fn apply_lock_update_plan(
    lock: &Lockfile,
    plan: &LockUpdatePlan,
    allow_major: bool,
    allow_handover: bool,
) -> Result<Lockfile, LockError> {
    validate_lockfile(lock)?;
    if plan.has_blocked {
        return Err(LockError::Conflict(
            "Cannot apply a lock update plan that contains blocked updates.".into(),
        ));
    }
    let mut by_ref: BTreeMap<String, LockEntry> = lock
        .packages
        .iter()
        .cloned()
        .map(|e| (e.pkg_ref.clone(), e))
        .collect();

    for action in &plan.actions {
        match action {
            LockUpdateAction::Blocked { pkg_ref, .. } => {
                return Err(LockError::Conflict(format!(
                    "Cannot apply blocked lock update action for {pkg_ref}."
                )));
            }
            LockUpdateAction::Unchanged { .. } => {}
            LockUpdateAction::Add { pkg_ref, candidate } => {
                if by_ref.contains_key(pkg_ref) {
                    return Err(LockError::Conflict(format!(
                        "Stale lock update plan: ref {pkg_ref} already exists in lockfile."
                    )));
                }
                validate_lock_entry(candidate, Some(&lock.channels))?;
                by_ref.insert(pkg_ref.clone(), candidate.clone());
            }
            LockUpdateAction::Update {
                pkg_ref,
                change,
                current,
                candidate,
                handover_rotation,
                ..
            } => {
                let Some(existing) = by_ref.get(pkg_ref) else {
                    return Err(LockError::Conflict(format!(
                        "Stale lock update plan: ref {pkg_ref} missing from lockfile."
                    )));
                };
                if existing.author != current.author
                    || existing.version != current.version
                    || existing.release != current.release
                    || existing.tree != current.tree
                    || existing.manifest != current.manifest
                {
                    return Err(LockError::Conflict(format!(
                        "Stale lock update plan: current lock entry for {pkg_ref} no longer matches plan baseline."
                    )));
                }
                if *change == SemverUpdate::Major && !allow_major {
                    return Err(LockError::Conflict(format!(
                        "Major update for {pkg_ref} requires explicit allow_major approval."
                    )));
                }
                if handover_rotation.is_some() && !allow_handover {
                    return Err(LockError::Conflict(format!(
                        "Author handover for {pkg_ref} requires explicit allow_handover approval."
                    )));
                }
                validate_lock_entry(candidate, Some(&lock.channels))?;
                by_ref.insert(pkg_ref.clone(), candidate.clone());
            }
        }
    }

    let mut packages: Vec<LockEntry> = by_ref.into_values().collect();
    packages.sort_by(|a, b| a.pkg_ref.as_bytes().cmp(b.pkg_ref.as_bytes()));
    let next = Lockfile {
        format: LOCK_FORMAT.into(),
        channels: lock.channels.clone(),
        packages,
    };
    validate_lockfile(&next)?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pkg::PackageSource;

    fn venue_id() -> String {
        format!("venue1:{}", "e".repeat(64))
    }

    fn entry(author_ch: char, version: &str, release_ch: char) -> LockEntry {
        let author = format!("keylog1:{}", author_ch.to_string().repeat(64));
        LockEntry {
            pkg_ref: "@studio/ambient-pack".into(),
            name: "ambient-pack".into(),
            kind: PackageKind::Content,
            version: version.into(),
            author: author.clone(),
            release: format!("stmt1:{}", release_ch.to_string().repeat(64)),
            tree: format!("tree1:{}", "c".repeat(64)),
            manifest: format!("sha256:{}", "d".repeat(64)),
            license: "CC-BY-4.0".into(),
            attribution: PackageAttribution {
                author: "Studio Collective".into(),
                person: Some(author),
                sources: Some(vec![PackageSource {
                    label: "Rain Loop".into(),
                    author: Some("Field Sound".into()),
                    url: Some("https://sounds.example.org/rain".into()),
                    license: "CC0-1.0".into(),
                }]),
            },
            venue: Some(venue_id()),
            venue_issue: Some(format!("stmt1:{}", "f".repeat(64))),
            channel: Some("studio".into()),
        }
    }

    fn base_channels() -> BTreeMap<String, LockChannel> {
        let mut channels = BTreeMap::new();
        channels.insert(
            "studio".into(),
            LockChannel {
                venue: venue_id(),
                label: Some("Studio Official".into()),
                node_hints: Some(vec![format!("nodekey1:{}", "9".repeat(64))]),
            },
        );
        channels
    }

    #[test]
    fn round_trips_lockfile_and_enforces_cross_field_invariants() {
        let lock = Lockfile {
            format: LOCK_FORMAT.into(),
            channels: base_channels(),
            packages: vec![entry('a', "1.0.0", '1')],
        };
        let serialized = serialize_lockfile_json(&lock).unwrap();
        let parsed = read_lockfile_json(&serialized).unwrap();
        assert_eq!(parsed, lock);
        assert_eq!(serialize_lockfile_json(&parsed).unwrap(), serialized);

        // JSON null for optional field MUST be rejected!
        let with_null = serialized.replace("\"channel\": \"studio\"", "\"channel\": null");
        assert!(read_lockfile_json(&with_null).is_err());

        // venueIssue without venue MUST be rejected!
        let mut no_venue = lock.clone();
        no_venue.packages[0].venue = None;
        assert!(serialize_lockfile_json(&no_venue).is_err());

        // entry.venue != channels[channel].venue MUST be rejected!
        let mut wrong_venue = lock.clone();
        wrong_venue.packages[0].venue = Some(format!("venue1:{}", "1".repeat(64)));
        assert!(serialize_lockfile_json(&wrong_venue).is_err());
    }

    #[test]
    fn plan_lock_update_blocks_key_swap_downgrade_name_mismatch_and_new_range_mismatch() {
        let lock = Lockfile {
            format: LOCK_FORMAT.into(),
            channels: base_channels(),
            packages: vec![entry('a', "1.2.0", '1')],
        };

        // 1. Author key swap without handover -> Blocked(AuthorKeySwap)
        let hijack = LockUpdateCandidate {
            entry: entry('b', "1.3.0", '2'),
            handover: None,
        };
        let plan = plan_lock_update(&lock, std::slice::from_ref(&hijack), None).unwrap();
        assert!(plan.has_blocked);
        assert!(matches!(
            plan.actions[0],
            LockUpdateAction::Blocked {
                reason: LockUpdateBlockReason::AuthorKeySwap,
                ..
            }
        ));

        // 2. Author key swap WITH verified handover -> Update requiring explicit approval
        let mut with_handover = hijack;
        with_handover.handover = Some(AuthorHandoverEvidence {
            from_author: format!("keylog1:{}", "a".repeat(64)),
            to_author: format!("keylog1:{}", "b".repeat(64)),
            rotation: format!("stmt1:{}", "7".repeat(64)),
            verified: true,
        });
        let plan_ho = plan_lock_update(&lock, &[with_handover], None).unwrap();
        assert!(!plan_ho.has_blocked);
        assert!(apply_lock_update_plan(&lock, &plan_ho, false, false).is_err());
        assert!(apply_lock_update_plan(&lock, &plan_ho, false, true).is_ok());

        // 3. Downgrade -> Blocked(Downgrade)
        let down = LockUpdateCandidate {
            entry: entry('a', "1.1.0", '3'),
            handover: None,
        };
        let plan_down = plan_lock_update(&lock, &[down], None).unwrap();
        assert!(matches!(
            plan_down.actions[0],
            LockUpdateAction::Blocked {
                reason: LockUpdateBlockReason::Downgrade,
                ..
            }
        ));

        // 4. Newly added package violating declared range -> Blocked(RangeMismatch)
        let mut new_pkg = entry('a', "2.0.0", '4');
        new_pkg.pkg_ref = "@studio/other-pack".into();
        new_pkg.name = "other-pack".into();
        let mut opts = LockUpdateOptions::default();
        opts.ranges
            .insert("@studio/other-pack".into(), "^1.0.0".into());
        let plan_add = plan_lock_update(
            &lock,
            &[LockUpdateCandidate {
                entry: new_pkg,
                handover: None,
            }],
            Some(&opts),
        )
        .unwrap();
        assert!(matches!(
            plan_add.actions[0],
            LockUpdateAction::Blocked {
                reason: LockUpdateBlockReason::RangeMismatch,
                ..
            }
        ));

        // 5. Digest-ref name mismatch -> Blocked(NameMismatch)
        let mut lock_digest = lock.clone();
        lock_digest.packages[0].pkg_ref = format!("pkg1:{}", "8".repeat(64));
        lock_digest.packages[0].channel = None;
        let mut renamed = lock_digest.packages[0].clone();
        renamed.name = "renamed-pack".into();
        renamed.version = "1.3.0".into();
        let plan_name = plan_lock_update(
            &lock_digest,
            &[LockUpdateCandidate {
                entry: renamed,
                handover: None,
            }],
            None,
        )
        .unwrap();
        assert!(matches!(
            plan_name.actions[0],
            LockUpdateAction::Blocked {
                reason: LockUpdateBlockReason::NameMismatch,
                ..
            }
        ));
    }
}
