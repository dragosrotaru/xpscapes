//! Deterministic Lockfiles (`xpscapes-lock@1`) and Safe Lock Update Planning.
//!
//! 100% pure Rust `std` with zero external dependencies, matching `@xpscapes/protocol` bit-for-bit:
//! - `LOCK_FORMAT = "xpscapes-lock@1"`
//! - `MAX_LOCK_ENTRIES = 256`, `MAX_LOCK_BYTES = 512 * 1024`
//! - `plan_lock_update` strictly refuses `author` mismatch without an explicit handover flag!

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::codec::{parse_json, JsonValue};
use crate::pkg::{
    classify_semver_update, is_open_spdx_license, is_safe_text, is_valid_https_url, is_valid_slug,
    parse_package_ref, parse_semver, PackageAttribution, PackageKind, PackageSource, SemverUpdate,
    MAX_PKG_SOURCES,
};
use crate::sha256::{
    is_valid_keylog_id, is_valid_sha256_id, is_valid_stmt_id, is_valid_tree_id,
};
use crate::tree::is_nfc;
use crate::venue::is_venue_id;

pub const LOCK_FORMAT: &str = "xpscapes-lock@1";
pub const MAX_LOCK_ENTRIES: usize = 256;
pub const MAX_LOCK_BYTES: usize = 512 * 1024;
pub const MAX_LOCK_CHANNELS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockError {
    TooLarge(String),
    BadRequest(String),
    AuthorMismatch {
        pkg_ref: String,
        existing_author: String,
        candidate_author: String,
    },
    Conflict(String),
}

impl LockError {
    pub fn message(&self) -> String {
        match self {
            Self::TooLarge(m) | Self::BadRequest(m) | Self::Conflict(m) => m.clone(),
            Self::AuthorMismatch {
                pkg_ref,
                existing_author,
                candidate_author,
            } => format!(
                "Refusing lock update for {pkg_ref}: author changed from {existing_author} to {candidate_author} without explicit handover."
            ),
        }
    }
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

impl std::error::Error for LockError {}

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
    pub channels: BTreeMap<String, String>,
    pub packages: Vec<LockEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockUpdateAction {
    Add,
    Unchanged,
    Upgrade,
    Downgrade,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockUpdatePlan {
    pub pkg_ref: String,
    pub action: LockUpdateAction,
    pub previous_version: Option<String>,
    pub next_version: String,
    pub semver_change: Option<SemverUpdate>,
    pub author_handover: bool,
    pub requires_approval: bool,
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
        if !is_nfc(k) || !is_safe_text(k) {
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
            "Missing required field {context}.{key}."
        )));
    };
    let Some(s) = v.as_str() else {
        return Err(LockError::BadRequest(format!(
            "{context}.{key} must be a string."
        )));
    };
    if !is_nfc(s) || !is_safe_text(s) {
        return Err(LockError::BadRequest(format!(
            "{context}.{key} contains unsafe or non-NFC text."
        )));
    }
    Ok(s)
}

fn opt_str<'a>(
    map: &BTreeMap<&'a str, &'a JsonValue>,
    key: &str,
    context: &str,
) -> Result<Option<&'a str>, LockError> {
    let Some(v) = map.get(key) else {
        return Ok(None);
    };
    if matches!(v, JsonValue::Null) {
        return Ok(None);
    }
    let Some(s) = v.as_str() else {
        return Err(LockError::BadRequest(format!(
            "{context}.{key} must be a string."
        )));
    };
    if !is_nfc(s) || !is_safe_text(s) {
        return Err(LockError::BadRequest(format!(
            "{context}.{key} contains unsafe or non-NFC text."
        )));
    }
    Ok(Some(s))
}

fn parse_lock_attribution(val: &JsonValue) -> Result<PackageAttribution, LockError> {
    const ALLOWED: [&str; 3] = ["author", "person", "sources"];
    let map = json_obj_checked(val, &ALLOWED, "lock.packages[].attribution")?;
    let author = req_str(&map, "author", "lock.packages[].attribution")?;
    if author.trim().is_empty() || author.encode_utf16().count() > 120 {
        return Err(LockError::BadRequest(
            "attribution.author must be 1..120 characters.".into(),
        ));
    }
    let person = match opt_str(&map, "person", "lock.packages[].attribution")? {
        Some(p) => {
            if !is_valid_keylog_id(p) {
                return Err(LockError::BadRequest(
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
            return Err(LockError::BadRequest(
                "attribution.sources must be an array.".into(),
            ));
        };
        if arr.len() > MAX_PKG_SOURCES {
            return Err(LockError::BadRequest(format!(
                "attribution.sources exceeds maximum of {MAX_PKG_SOURCES}."
            )));
        }
        const SRC_ALLOWED: [&str; 4] = ["label", "author", "url", "license"];
        for item in arr {
            let sm = json_obj_checked(item, &SRC_ALLOWED, "attribution.sources[]")?;
            let label = req_str(&sm, "label", "attribution.sources[]")?;
            if label.trim().is_empty() || label.encode_utf16().count() > 160 {
                return Err(LockError::BadRequest(
                    "attribution.sources[].label must be 1..160 characters.".into(),
                ));
            }
            let src_author = match opt_str(&sm, "author", "attribution.sources[]")? {
                Some(a) => {
                    if a.trim().is_empty() || a.encode_utf16().count() > 120 {
                        return Err(LockError::BadRequest(
                            "attribution.sources[].author must be 1..120 characters.".into(),
                        ));
                    }
                    Some(a.trim().to_owned())
                }
                None => None,
            };
            let url = match opt_str(&sm, "url", "attribution.sources[]")? {
                Some(u) => {
                    if !is_valid_https_url(u) {
                        return Err(LockError::BadRequest(
                            "attribution.sources[].url must be https:// without credentials."
                                .into(),
                        ));
                    }
                    Some(u.to_owned())
                }
                None => None,
            };
            let license = req_str(&sm, "license", "attribution.sources[]")?;
            if !is_open_spdx_license(license) {
                return Err(LockError::BadRequest(format!(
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

fn validate_lock_entry(entry: &LockEntry) -> Result<(), LockError> {
    parse_package_ref(&entry.pkg_ref).map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    if !is_valid_slug(&entry.name) {
        return Err(LockError::BadRequest(format!(
            "Invalid lock entry name: {}",
            entry.name
        )));
    }
    parse_semver(&entry.version).map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    if !is_valid_keylog_id(&entry.author) {
        return Err(LockError::BadRequest(
            "lock entry author must be keylog1:<64 hex>.".into(),
        ));
    }
    if !is_valid_stmt_id(&entry.release) {
        return Err(LockError::BadRequest(
            "lock entry release must be stmt1:<64 hex>.".into(),
        ));
    }
    if !is_valid_tree_id(&entry.tree) {
        return Err(LockError::BadRequest(
            "lock entry tree must be tree1:<64 hex>.".into(),
        ));
    }
    if !is_valid_sha256_id(&entry.manifest) {
        return Err(LockError::BadRequest(
            "lock entry manifest must be sha256:<64 hex>.".into(),
        ));
    }
    if !is_open_spdx_license(&entry.license) {
        return Err(LockError::BadRequest(format!(
            "lock entry license must be an open SPDX license: {}",
            entry.license
        )));
    }
    if let Some(v) = &entry.venue {
        if !is_venue_id(v) {
            return Err(LockError::BadRequest(
                "lock entry venue must be venue1:<64 hex>.".into(),
            ));
        }
    }
    if let Some(vi) = &entry.venue_issue {
        if !is_valid_stmt_id(vi) {
            return Err(LockError::BadRequest(
                "lock entry venueIssue must be stmt1:<64 hex>.".into(),
            ));
        }
    }
    if let Some(ch) = &entry.channel {
        if !is_valid_slug(ch) {
            return Err(LockError::BadRequest(format!(
                "lock entry channel must be a valid slug: {ch}"
            )));
        }
    }
    Ok(())
}

/// Strictly parses and validates an `xpscapes-lock@1` JSON lockfile.
pub fn read_lockfile_json(json_str: &str) -> Result<Lockfile, LockError> {
    if json_str.len() > MAX_LOCK_BYTES {
        return Err(LockError::TooLarge(format!(
            "Lockfile exceeds maximum size of {MAX_LOCK_BYTES} bytes."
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
            "Expected lockfile.format == \"{LOCK_FORMAT}\", got \"{format}\"."
        )));
    }

    let mut channels = BTreeMap::new();
    let ch_val = map
        .get("channels")
        .ok_or_else(|| LockError::BadRequest("Missing lockfile.channels.".into()))?;
    let Some(ch_entries) = ch_val.as_object() else {
        return Err(LockError::BadRequest(
            "lockfile.channels must be an object.".into(),
        ));
    };
    if ch_entries.len() > MAX_LOCK_CHANNELS {
        return Err(LockError::BadRequest(format!(
            "lockfile.channels exceeds maximum of {MAX_LOCK_CHANNELS}."
        )));
    }
    for (ch_name, target_val) in ch_entries {
        if !is_valid_slug(ch_name) {
            return Err(LockError::BadRequest(format!(
                "Invalid channel slug in lockfile.channels: {ch_name}"
            )));
        }
        let Some(target) = target_val.as_str() else {
            return Err(LockError::BadRequest(format!(
                "Channel {ch_name} target must be a string."
            )));
        };
        if !(is_valid_keylog_id(target) || is_venue_id(target)) {
            return Err(LockError::BadRequest(format!(
                "Channel {ch_name} target must be keylog1:<64 hex> or venue1:<64 hex>."
            )));
        }
        if channels.insert(ch_name.clone(), target.to_owned()).is_some() {
            return Err(LockError::BadRequest(format!(
                "Duplicate channel in lockfile: {ch_name}"
            )));
        }
    }

    let pkgs_val = map
        .get("packages")
        .ok_or_else(|| LockError::BadRequest("Missing lockfile.packages.".into()))?;
    let Some(pkgs_arr) = pkgs_val.as_array() else {
        return Err(LockError::BadRequest(
            "lockfile.packages must be an array.".into(),
        ));
    };
    if pkgs_arr.len() > MAX_LOCK_ENTRIES {
        return Err(LockError::BadRequest(format!(
            "lockfile.packages exceeds maximum of {MAX_LOCK_ENTRIES} entries."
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
    let mut seen_refs = BTreeSet::new();

    for item in pkgs_arr {
        let em = json_obj_checked(item, &ENTRY_ALLOWED, "lockfile.packages[]")?;
        let pkg_ref = req_str(&em, "ref", "lockfile.packages[]")?;
        let name = req_str(&em, "name", "lockfile.packages[]")?;
        let kind_str = req_str(&em, "kind", "lockfile.packages[]")?;
        let kind = PackageKind::parse(kind_str).ok_or_else(|| {
            LockError::BadRequest(format!("Invalid lock entry kind: {kind_str}"))
        })?;
        let version = req_str(&em, "version", "lockfile.packages[]")?;
        let author = req_str(&em, "author", "lockfile.packages[]")?;
        let release = req_str(&em, "release", "lockfile.packages[]")?;
        let tree = req_str(&em, "tree", "lockfile.packages[]")?;
        let manifest = req_str(&em, "manifest", "lockfile.packages[]")?;
        let license = req_str(&em, "license", "lockfile.packages[]")?;
        let attr_val = em.get("attribution").ok_or_else(|| {
            LockError::BadRequest("Missing lockfile.packages[].attribution.".into())
        })?;
        let attribution = parse_lock_attribution(attr_val)?;
        let venue = opt_str(&em, "venue", "lockfile.packages[]")?.map(str::to_owned);
        let venue_issue = opt_str(&em, "venueIssue", "lockfile.packages[]")?.map(str::to_owned);
        let channel = opt_str(&em, "channel", "lockfile.packages[]")?.map(str::to_owned);

        let entry = LockEntry {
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
        };
        validate_lock_entry(&entry)?;
        if !seen_refs.insert(entry.pkg_ref.clone()) {
            return Err(LockError::BadRequest(format!(
                "Duplicate package ref in lockfile: {}",
                entry.pkg_ref
            )));
        }
        packages.push(entry);
    }

    Ok(Lockfile {
        format: format.to_owned(),
        channels,
        packages,
    })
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

/// Deterministically serializes an `xpscapes-lock@1` lockfile to formatted JSON
/// (sorted channels and sorted package entries by `ref`).
pub fn serialize_lockfile_json(lock: &Lockfile) -> Result<String, LockError> {
    if lock.format != LOCK_FORMAT {
        return Err(LockError::BadRequest(format!(
            "Lockfile format must be \"{LOCK_FORMAT}\"."
        )));
    }
    if lock.packages.len() > MAX_LOCK_ENTRIES {
        return Err(LockError::BadRequest(format!(
            "Lockfile exceeds maximum of {MAX_LOCK_ENTRIES} entries."
        )));
    }
    let mut sorted_pkgs = lock.packages.clone();
    sorted_pkgs.sort_by(|a, b| a.pkg_ref.cmp(&b.pkg_ref));
    let mut seen = BTreeSet::new();
    for entry in &sorted_pkgs {
        validate_lock_entry(entry)?;
        if !seen.insert(entry.pkg_ref.as_str()) {
            return Err(LockError::BadRequest(format!(
                "Duplicate package ref in lockfile: {}",
                entry.pkg_ref
            )));
        }
    }

    let mut out = String::new();
    out.push_str("{\n  \"format\": ");
    push_json_str(&mut out, &lock.format);
    out.push_str(",\n  \"channels\": {");
    if !lock.channels.is_empty() {
        out.push('\n');
        for (i, (k, v)) in lock.channels.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            out.push_str("    ");
            push_json_str(&mut out, k);
            out.push_str(": ");
            push_json_str(&mut out, v);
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
            if !p.attribution.sources.is_empty() {
                out.push_str(",\n        \"sources\": [\n");
                for (si, src) in p.attribution.sources.iter().enumerate() {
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

/// Plans an update to `current` with `candidate`.
/// Strictly refuses `author` mismatch unless `allow_handover == true`, refuses kind swaps,
/// and refuses content changes at an identical SemVer version.
pub fn plan_lock_update(
    current: &Lockfile,
    candidate: &LockEntry,
    allow_handover: bool,
) -> Result<LockUpdatePlan, LockError> {
    validate_lock_entry(candidate)?;
    let existing = current
        .packages
        .iter()
        .find(|e| e.pkg_ref == candidate.pkg_ref);

    let Some(existing) = existing else {
        if current.packages.len() >= MAX_LOCK_ENTRIES {
            return Err(LockError::TooLarge(format!(
                "Lockfile already contains {MAX_LOCK_ENTRIES} packages."
            )));
        }
        return Ok(LockUpdatePlan {
            pkg_ref: candidate.pkg_ref.clone(),
            action: LockUpdateAction::Add,
            previous_version: None,
            next_version: candidate.version.clone(),
            semver_change: None,
            author_handover: false,
            requires_approval: false,
        });
    };

    let author_handover = if existing.author != candidate.author {
        if !allow_handover {
            return Err(LockError::AuthorMismatch {
                pkg_ref: candidate.pkg_ref.clone(),
                existing_author: existing.author.clone(),
                candidate_author: candidate.author.clone(),
            });
        }
        true
    } else {
        false
    };

    if existing.kind != candidate.kind {
        return Err(LockError::Conflict(format!(
            "Refusing lock update for {}: package kind changed from {} to {}.",
            candidate.pkg_ref, existing.kind, candidate.kind
        )));
    }

    let old_v =
        parse_semver(&existing.version).map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    let new_v = parse_semver(&candidate.version)
        .map_err(|e| LockError::BadRequest(e.message().to_owned()))?;
    let change = classify_semver_update(&old_v, &new_v);

    match change {
        SemverUpdate::Same => {
            if existing.release == candidate.release
                && existing.tree == candidate.tree
                && existing.manifest == candidate.manifest
                && !author_handover
            {
                Ok(LockUpdatePlan {
                    pkg_ref: candidate.pkg_ref.clone(),
                    action: LockUpdateAction::Unchanged,
                    previous_version: Some(existing.version.clone()),
                    next_version: candidate.version.clone(),
                    semver_change: Some(SemverUpdate::Same),
                    author_handover: false,
                    requires_approval: false,
                })
            } else {
                Err(LockError::Conflict(format!(
                    "Refusing lock update for {}: content changed without a SemVer version bump ({}).",
                    candidate.pkg_ref, candidate.version
                )))
            }
        }
        SemverUpdate::Downgrade => Ok(LockUpdatePlan {
            pkg_ref: candidate.pkg_ref.clone(),
            action: LockUpdateAction::Downgrade,
            previous_version: Some(existing.version.clone()),
            next_version: candidate.version.clone(),
            semver_change: Some(SemverUpdate::Downgrade),
            author_handover,
            requires_approval: true,
        }),
        SemverUpdate::Patch | SemverUpdate::Minor => Ok(LockUpdatePlan {
            pkg_ref: candidate.pkg_ref.clone(),
            action: LockUpdateAction::Upgrade,
            previous_version: Some(existing.version.clone()),
            next_version: candidate.version.clone(),
            semver_change: Some(change),
            author_handover,
            requires_approval: author_handover,
        }),
        SemverUpdate::Major => Ok(LockUpdatePlan {
            pkg_ref: candidate.pkg_ref.clone(),
            action: LockUpdateAction::Upgrade,
            previous_version: Some(existing.version.clone()),
            next_version: candidate.version.clone(),
            semver_change: Some(SemverUpdate::Major),
            author_handover,
            requires_approval: true,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(author_ch: char, version: &str, release_ch: char) -> LockEntry {
        LockEntry {
            pkg_ref: "@studio/ambient-pack".into(),
            name: "ambient-pack".into(),
            kind: PackageKind::Content,
            version: version.into(),
            author: format!("keylog1:{}", author_ch.to_string().repeat(64)),
            release: format!("stmt1:{}", release_ch.to_string().repeat(64)),
            tree: format!("tree1:{}", "c".repeat(64)),
            manifest: format!("sha256:{}", "d".repeat(64)),
            license: "CC-BY-4.0".into(),
            attribution: PackageAttribution {
                author: "Studio Collective".into(),
                person: Some(format!("keylog1:{}", author_ch.to_string().repeat(64))),
                sources: vec![PackageSource {
                    label: "Rain Loop".into(),
                    author: Some("Field Sound".into()),
                    url: Some("https://sounds.example.org/rain".into()),
                    license: "CC0-1.0".into(),
                }],
            },
            venue: Some(format!("venue1:{}", "e".repeat(64))),
            venue_issue: Some(format!("stmt1:{}", "f".repeat(64))),
            channel: Some("studio".into()),
        }
    }

    #[test]
    fn round_trips_lockfile_deterministically() {
        let mut channels = BTreeMap::new();
        channels.insert("studio".into(), format!("keylog1:{}", "a".repeat(64)));
        let lock = Lockfile {
            format: LOCK_FORMAT.into(),
            channels,
            packages: vec![entry('a', "1.0.0", '1')],
        };
        let serialized = serialize_lockfile_json(&lock).unwrap();
        let parsed = read_lockfile_json(&serialized).unwrap();
        assert_eq!(parsed, lock);
        assert_eq!(serialize_lockfile_json(&parsed).unwrap(), serialized);
    }

    #[test]
    fn plan_lock_update_refuses_author_mismatch_without_handover() {
        let lock = Lockfile {
            format: LOCK_FORMAT.into(),
            channels: BTreeMap::new(),
            packages: vec![entry('a', "1.0.0", '1')],
        };

        // Same author minor bump -> allowed without approval
        let minor = entry('a', "1.1.0", '2');
        let plan = plan_lock_update(&lock, &minor, false).unwrap();
        assert_eq!(plan.action, LockUpdateAction::Upgrade);
        assert_eq!(plan.semver_change, Some(SemverUpdate::Minor));
        assert!(!plan.requires_approval);

        // Same author major bump -> requires approval
        let major = entry('a', "2.0.0", '3');
        let plan_maj = plan_lock_update(&lock, &major, false).unwrap();
        assert!(plan_maj.requires_approval);

        // Different author WITHOUT handover -> REFUSED!
        let hijack = entry('b', "1.1.0", '4');
        let err = plan_lock_update(&lock, &hijack, false).unwrap_err();
        assert!(matches!(err, LockError::AuthorMismatch { .. }));

        // Different author WITH explicit handover -> allowed, requires approval
        let handover_plan = plan_lock_update(&lock, &hijack, true).unwrap();
        assert!(handover_plan.author_handover);
        assert!(handover_plan.requires_approval);

        // Same version with altered release digest -> REFUSED!
        let silent_swap = entry('a', "1.0.0", '9');
        assert!(matches!(
            plan_lock_update(&lock, &silent_swap, false),
            Err(LockError::Conflict(_))
        ));
    }
}
