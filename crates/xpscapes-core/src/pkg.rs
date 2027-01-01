//! Package Directory Validation (`xpscapes.pkg.json`) and Deterministic Attribution Roll-up.
//!
//! 100% pure Rust `std` (depending only on `xpscapes-protocol`):
//! - `validate_package_dir`: bounded 64 KiB manifest read, strict symlink rejection along every
//!   path component via `symlink_metadata`, entrypoint existence checks, `skill` entrypoint
//!   (`SKILL.md` or declared `entrypoints.skill`) verification, and deterministic file inventory.
//! - `collect_attributions`: deterministic, deduplicated roll-up of direct package authors and
//!   upstream sources across an `xpscapes-lock@1` lockfile.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use xpscapes_protocol::lock::Lockfile;
use xpscapes_protocol::pkg::{
    is_safe_relative_path, read_package_manifest_json, PackageKind, PackageManifest,
    MAX_PKG_MANIFEST_BYTES,
};
use xpscapes_protocol::sha256::{sha256, to_hex};

use crate::archive::{MAX_BYTES, MAX_FILES};

pub const PKG_MANIFEST_FILENAME: &str = "xpscapes.pkg.json";
pub const DEFAULT_SKILL_ENTRYPOINT: &str = "SKILL.md";
const MAX_SKILL_READ_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PkgDirError(pub String);

impl fmt::Display for PkgDirError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PkgDirError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPackageFile {
    pub path: String,
    pub bytes: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPackage {
    pub manifest: PackageManifest,
    pub manifest_sha256: String,
    pub files: Vec<ValidatedPackageFile>,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttributionCredit {
    pub upstream: bool,
    pub label: String,
    pub author: Option<String>,
    pub person: Option<String>,
    pub url: Option<String>,
    pub license: String,
    pub packages: Vec<String>,
}

/// Resolves a validated relative path under `root`, rejecting symlinks along EVERY path component
/// (including `root` itself) via `fs::symlink_metadata`.
fn resolve_non_symlink_file(root: &Path, rel: &str) -> Result<(PathBuf, fs::Metadata), PkgDirError> {
    if !is_safe_relative_path(rel) {
        return Err(PkgDirError(format!("Unsafe relative package path: {rel}")));
    }
    let root_meta = fs::symlink_metadata(root).map_err(|e| {
        PkgDirError(format!(
            "Cannot stat package directory {}: {e}",
            root.display()
        ))
    })?;
    if root_meta.file_type().is_symlink() {
        return Err(PkgDirError(format!(
            "Refusing symlink package root directory: {}",
            root.display()
        )));
    }
    if !root_meta.is_dir() {
        return Err(PkgDirError(format!(
            "Package path {} is not a directory.",
            root.display()
        )));
    }

    let mut cur = root.to_path_buf();
    let segments: Vec<&str> = rel.split('/').collect();
    for (idx, seg) in segments.iter().enumerate() {
        cur.push(seg);
        let meta = fs::symlink_metadata(&cur).map_err(|e| {
            PkgDirError(format!(
                "Missing or unreadable package path {rel} ({}): {e}",
                cur.display()
            ))
        })?;
        if meta.file_type().is_symlink() {
            return Err(PkgDirError(format!(
                "Refusing symlink along package path: {rel}"
            )));
        }
        let is_last = idx + 1 == segments.len();
        if is_last {
            if !meta.is_file() {
                return Err(PkgDirError(format!(
                    "Expected regular file at package path {rel}."
                )));
            }
            return Ok((cur, meta));
        } else if !meta.is_dir() {
            return Err(PkgDirError(format!(
                "Expected directory component along package path {rel}."
            )));
        }
    }
    Err(PkgDirError(format!("Empty relative path: {rel}")))
}

fn read_bounded_no_symlink(root: &Path, rel: &str, max_bytes: usize) -> Result<Vec<u8>, PkgDirError> {
    let (path, meta) = resolve_non_symlink_file(root, rel)?;
    if meta.len() > max_bytes as u64 {
        return Err(PkgDirError(format!(
            "File {rel} exceeds maximum allowed size ({} > {max_bytes} bytes).",
            meta.len()
        )));
    }
    let file = File::open(&path)
        .map_err(|e| PkgDirError(format!("Cannot open package file {rel}: {e}")))?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    let mut limited = file.take((max_bytes + 1) as u64);
    limited
        .read_to_end(&mut buf)
        .map_err(|e| PkgDirError(format!("Cannot read package file {rel}: {e}")))?;
    if buf.len() > max_bytes {
        return Err(PkgDirError(format!(
            "File {rel} grew past maximum allowed size ({max_bytes} bytes)."
        )));
    }
    Ok(buf)
}

fn walk_package_files(
    dir: &Path,
    rel: &str,
    files: &mut BTreeMap<String, ValidatedPackageFile>,
    total_bytes: &mut usize,
) -> Result<(), PkgDirError> {
    let entries = fs::read_dir(dir)
        .map_err(|e| PkgDirError(format!("Cannot read directory {}: {e}", dir.display())))?;
    let mut names: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| PkgDirError(format!("Directory entry error: {e}")))?;
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            return Err(PkgDirError("Package directory contains non-UTF-8 filename.".into()));
        };
        if name == ".git" || name == ".DS_Store" {
            continue;
        }
        names.push((name.to_owned(), entry.path()));
    }
    names.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, full) in names {
        let path_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let meta = fs::symlink_metadata(&full)
            .map_err(|e| PkgDirError(format!("Cannot stat {path_rel}: {e}")))?;
        if meta.file_type().is_symlink() {
            return Err(PkgDirError(format!(
                "Refusing symlink inside package directory: {path_rel}"
            )));
        }
        if meta.is_dir() {
            walk_package_files(&full, &path_rel, files, total_bytes)?;
        } else if meta.is_file() {
            if files.len() >= MAX_FILES {
                return Err(PkgDirError(format!(
                    "Package directory exceeds maximum of {MAX_FILES} files."
                )));
            }
            let len = usize::try_from(meta.len())
                .map_err(|_| PkgDirError("Package file too large.".into()))?;
            let next_total = total_bytes
                .checked_add(len)
                .ok_or_else(|| PkgDirError("Package total size overflow.".into()))?;
            if next_total > MAX_BYTES {
                return Err(PkgDirError("Package directory exceeds size budget.".into()));
            }
            let bytes = fs::read(&full)
                .map_err(|e| PkgDirError(format!("Cannot read {path_rel}: {e}")))?;
            *total_bytes = total_bytes
                .checked_add(bytes.len())
                .filter(|&n| n <= MAX_BYTES)
                .ok_or_else(|| PkgDirError("Package directory exceeds size budget.".into()))?;
            let digest = format!("sha256:{}", to_hex(&sha256(&bytes)));
            files.insert(
                path_rel.clone(),
                ValidatedPackageFile {
                    path: path_rel,
                    bytes: bytes.len(),
                    sha256: digest,
                },
            );
        }
    }
    Ok(())
}

/// Validates a local package directory containing `xpscapes.pkg.json`:
/// - Reads `xpscapes.pkg.json` bounded to 64 KiB, rejecting symlinks along every path component.
/// - Validates the manifest via `xpscapes_protocol::pkg::read_package_manifest_json`.
/// - Verifies every declared entrypoint exists as a non-symlink regular file inside `dir`.
/// - For `skill` packages, verifies a readable non-empty UTF-8 skill entrypoint (`entrypoints.skill`
///   or `SKILL.md`).
/// - Returns a deterministic `ValidatedPackage` with sorted file inventory and total byte count.
pub fn validate_package_dir(dir: &Path) -> Result<ValidatedPackage, PkgDirError> {
    let manifest_bytes =
        read_bounded_no_symlink(dir, PKG_MANIFEST_FILENAME, MAX_PKG_MANIFEST_BYTES)?;
    let manifest_sha256 = format!("sha256:{}", to_hex(&sha256(&manifest_bytes)));
    let manifest_str = std::str::from_utf8(&manifest_bytes)
        .map_err(|_| PkgDirError("xpscapes.pkg.json is not valid UTF-8.".into()))?;
    let manifest = read_package_manifest_json(manifest_str)
        .map_err(|e| PkgDirError(e.message().to_owned()))?;

    // Verify every declared entrypoint exists as a non-symlink regular file inside `dir`.
    for (slot, rel_path) in &manifest.entrypoints {
        resolve_non_symlink_file(dir, rel_path).map_err(|e| {
            PkgDirError(format!(
                "Declared entrypoint `{slot}` ({rel_path}) failed validation: {e}"
            ))
        })?;
    }

    // Skill packages MUST provide a readable skill markdown entrypoint (`entrypoints.skill` or `SKILL.md`).
    if manifest.kind == PackageKind::Skill {
        let skill_path = manifest
            .entrypoints
            .get("skill")
            .map(String::as_str)
            .unwrap_or(DEFAULT_SKILL_ENTRYPOINT);
        let skill_bytes = read_bounded_no_symlink(dir, skill_path, MAX_SKILL_READ_BYTES)
            .map_err(|e| {
                PkgDirError(format!(
                    "Skill package missing readable skill entrypoint `{skill_path}`: {e}"
                ))
            })?;
        let skill_text = std::str::from_utf8(&skill_bytes).map_err(|_| {
            PkgDirError(format!(
                "Skill entrypoint `{skill_path}` is not valid UTF-8."
            ))
        })?;
        if skill_text.trim().is_empty() {
            return Err(PkgDirError(format!(
                "Skill entrypoint `{skill_path}` must not be empty."
            )));
        }
    }

    let mut file_map = BTreeMap::new();
    let mut total_bytes = 0usize;
    walk_package_files(dir, "", &mut file_map, &mut total_bytes)?;

    Ok(ValidatedPackage {
        manifest,
        manifest_sha256,
        files: file_map.into_values().collect(),
        total_bytes,
    })
}

/// Deterministic, deduplicated attribution roll-up across all packages in an `xpscapes-lock@1` lockfile.
/// Includes both direct package authors and any upstream `attribution.sources[]` entries.
pub fn collect_attributions(lock: &Lockfile) -> Vec<AttributionCredit> {
    type Key = (
        bool,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    );
    let mut grouped: BTreeMap<Key, BTreeSet<String>> = BTreeMap::new();

    for entry in &lock.packages {
        let pkg_label = format!("{}@{}", entry.name, entry.version);

        // Direct package attribution
        let direct_key: Key = (
            false,
            entry.attribution.author.clone(),
            Some(entry.attribution.author.clone()),
            entry.attribution.person.clone(),
            None,
            entry.license.clone(),
        );
        grouped
            .entry(direct_key)
            .or_default()
            .insert(pkg_label.clone());

        // Upstream attribution sources
        for src in &entry.attribution.sources {
            let src_key: Key = (
                true,
                src.label.clone(),
                src.author.clone(),
                None,
                src.url.clone(),
                src.license.clone(),
            );
            grouped.entry(src_key).or_default().insert(pkg_label.clone());
        }
    }

    grouped
        .into_iter()
        .map(
            |((upstream, label, author, person, url, license), pkgs)| AttributionCredit {
                upstream,
                label,
                author,
                person,
                url,
                license,
                packages: pkgs.into_iter().collect(),
            },
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use xpscapes_protocol::lock::{LockEntry, LOCK_FORMAT};
    use xpscapes_protocol::pkg::{PackageAttribution, PackageSource};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_pkg_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xpscapes-pkg-core-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_skill_dir_and_rejects_missing_skill_or_entrypoint() {
        let dir = temp_pkg_dir("skill");
        let manifest = r#"{
            "format": "xpscapes-pkg@1",
            "name": "pal-lighting",
            "kind": "skill",
            "version": "1.0.0",
            "title": "Pal Lighting Skill",
            "description": "Reusable guide for soft ambient lighting curves.",
            "runtime": "markdown",
            "license": "CC-BY-4.0",
            "attribution": { "author": "Studio Author" },
            "entrypoints": { "skill": "SKILL.md" }
        }"#;
        fs::write(dir.join("xpscapes.pkg.json"), manifest).unwrap();
        // Missing SKILL.md -> MUST fail!
        assert!(validate_package_dir(&dir).is_err());

        fs::write(dir.join("SKILL.md"), "# Pal Lighting Skill\nUse sig/lfo.\n").unwrap();
        let validated = validate_package_dir(&dir).unwrap();
        assert_eq!(validated.manifest.name, "pal-lighting");
        assert_eq!(validated.files.len(), 2);
        assert!(validated.total_bytes > 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_manifest_and_entrypoint() {
        use std::os::unix::fs::symlink;
        let dir = temp_pkg_dir("symlink");
        let outside = temp_pkg_dir("outside");
        fs::write(outside.join("secret.txt"), "secret").unwrap();
        let manifest = r#"{
            "format": "xpscapes-pkg@1",
            "name": "bad-link",
            "kind": "content",
            "version": "1.0.0",
            "title": "Bad Link",
            "description": "Attempts symlink escape.",
            "runtime": "data",
            "license": "MIT",
            "attribution": { "author": "Tester" },
            "entrypoints": { "main": "data.txt" }
        }"#;
        fs::write(dir.join("xpscapes.pkg.json"), manifest).unwrap();
        symlink(outside.join("secret.txt"), dir.join("data.txt")).unwrap();

        let err = validate_package_dir(&dir).unwrap_err();
        assert!(err.0.contains("symlink"));

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn collects_and_deduplicates_attributions_deterministically() {
        let shared_source = PackageSource {
            label: "Open Field Audio".into(),
            author: Some("Field Collective".into()),
            url: Some("https://audio.example.org/field".into()),
            license: "CC0-1.0".into(),
        };
        let make_entry = |name: &str| LockEntry {
            pkg_ref: format!("@studio/{name}"),
            name: name.into(),
            kind: PackageKind::Content,
            version: "1.0.0".into(),
            author: format!("keylog1:{}", "a".repeat(64)),
            release: format!("stmt1:{}", "b".repeat(64)),
            tree: format!("tree1:{}", "c".repeat(64)),
            manifest: format!("sha256:{}", "d".repeat(64)),
            license: "CC-BY-4.0".into(),
            attribution: PackageAttribution {
                author: "Studio Author".into(),
                person: Some(format!("keylog1:{}", "a".repeat(64))),
                sources: vec![shared_source.clone()],
            },
            venue: None,
            venue_issue: None,
            channel: Some("studio".into()),
        };

        let lock = Lockfile {
            format: LOCK_FORMAT.into(),
            channels: BTreeMap::new(),
            packages: vec![make_entry("pack-b"), make_entry("pack-a")],
        };

        let credits = collect_attributions(&lock);
        assert_eq!(credits.len(), 2);
        // Direct author deduplicated across both packages, sorted deterministically
        assert!(!credits[0].upstream);
        assert_eq!(credits[0].label, "Studio Author");
        assert_eq!(credits[0].packages, vec!["pack-a@1.0.0", "pack-b@1.0.0"]);
        // Shared upstream source deduplicated across both packages
        assert!(credits[1].upstream);
        assert_eq!(credits[1].label, "Open Field Audio");
        assert_eq!(credits[1].packages, vec!["pack-a@1.0.0", "pack-b@1.0.0"]);
    }
}
